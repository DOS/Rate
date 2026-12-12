/**
 * `audit:duplicates` (DOS/Rate#3641): a read-only report of published masters that share a strong
 * source id (Overture, OSM, Mytour, Pasgo or Google place id for places, GTIN for products, the
 * official site's host for organisations), with a survivor proposal for each group and the
 * `copy=survivor` pairs that `place-merges-apply` takes. Nothing is written: it runs against
 * Production: it makes no write call (read-only by construction; a key that can only read also works).
 *
 * A report, not a gate: findings never change the exit code (0). Only a failure to run (a missing
 * env, a failed read) exits 1.
 *
 * The strong ids come from what the database holds today: `place_details.source_ids` for places,
 * a GTIN/EAN/barcode key in `master_products.metadata` or `.specifications` for products, a
 * website key in `metadata` or `specifications` for organisations, and `place_details.google_place_id`
 * (a column that may not exist yet) for places. The
 * report states how many masters carry each kind, so "0 groups" is never mistaken for "checked
 * and clean" when a kind has no data.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-duplicates.ts [--format markdown|json|pairs]
 * `pairs` prints only the clear-cut place pairs, one `copy=survivor` per line. `rekey-pairs` prints
 * `old_key=survivor_key` per line for the published product masters left with no listing because
 * their listing moved to another key (DOS/Rate#3681): the input of `rekey-previous-slugs --pairs`.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  buildReport,
  collectStrongIds,
  findSharedIdMemberSets,
  formatMarkdown,
  formatPairs,
  formatRekeyPairs,
  PLACE_SOURCE_ID_KINDS,
  planDuplicateGroups,
  planEmptiedMasters,
  type AuditMaster,
  type DuplicateAuditReport,
  type EmptiedMasterCandidate,
  type ProductMasterState,
  type EntityKind,
  type OrphanCitations,
  type StrongIdKind,
} from '../duplicate-audit.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditDuplicatesJob');

type Row = Record<string, unknown>;

const PAGE_SIZE = 1000;
const MAX_PAGES = 1000;
const ID_CHUNK = 100;
const ENTITY_KINDS: readonly EntityKind[] = ['place', 'product', 'organization'];
const GTIN_KEYS = ['gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'ean', 'ean13', 'barcode'];
const SITE_KEYS = ['website', 'officialsite', 'officialwebsite', 'official_website', 'domain'];

export type OutputFormat = 'markdown' | 'json' | 'pairs' | 'rekey-pairs';

export function parseArgs(argv: readonly string[]): { format: OutputFormat } {
  let format: OutputFormat = 'markdown';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = arg.startsWith('--format=') ? arg.slice('--format='.length) : argv[i + 1];
    if (arg === '--format' || arg.startsWith('--format=')) {
      if (
        value !== 'markdown' &&
        value !== 'json' &&
        value !== 'pairs' &&
        value !== 'rekey-pairs'
      ) {
        throw new Error(
          `--format must be markdown, json, pairs or rekey-pairs, got ${JSON.stringify(value)}`
        );
      }
      format = value;
      if (arg === '--format') i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return { format };
}

const str = (row: Row, key: string): string => {
  const v = row[key];
  return typeof v === 'string' ? v : '';
};
const strOrNull = (row: Row, key: string): string | null => {
  const v = row[key];
  return typeof v === 'string' && v !== '' ? v : null;
};
const num = (row: Row, key: string): number | null => {
  const v = row[key];
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const obj = (row: Row, key: string): Row => {
  const v = row[key];
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Row) : {};
};
/** The value under the first key that matches `keys` case-insensitively. */
const pick = (source: Row, keys: readonly string[]): unknown => {
  for (const [k, v] of Object.entries(source)) {
    if (keys.includes(k.toLowerCase()) && v !== null && v !== undefined && v !== '') return v;
  }
  return undefined;
};

async function readAll(
  label: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>
): Promise<Row[]> {
  const out: Row[] = [];
  for (let p = 0; p < MAX_PAGES; p += 1) {
    const { data, error } = await page(p * PAGE_SIZE, p * PAGE_SIZE + PAGE_SIZE - 1);
    if (error) {
      const message = (error as { message?: unknown }).message;
      throw new Error(
        `Failed to read ${label}: ${typeof message === 'string' ? message : 'error'}`
      );
    }
    const rows = Array.isArray(data) ? (data as Row[]) : [];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
  }
  throw new Error(`Failed to read ${label}: more than ${MAX_PAGES} pages`);
}

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

type Raw = Array<{ kind: StrongIdKind; value: unknown }>;

function masterIds(
  kind: EntityKind,
  master: Row,
  detail: Row | undefined,
  googlePlaceId: string | undefined
): Raw {
  const raw: Raw = [];
  const metadata = obj(master, 'metadata');
  const specs = obj(master, 'specifications');
  if (kind === 'place') {
    const sourceIds = detail ? obj(detail, 'source_ids') : {};
    for (const k of PLACE_SOURCE_ID_KINDS) raw.push({ kind: k, value: sourceIds[k] });
    raw.push({ kind: 'google_place_id', value: googlePlaceId });
  } else if (kind === 'product') {
    raw.push(
      { kind: 'gtin', value: pick(metadata, GTIN_KEYS) },
      { kind: 'gtin', value: pick(specs, GTIN_KEYS) }
    );
  } else {
    raw.push(
      { kind: 'domain', value: pick(metadata, SITE_KEYS) },
      { kind: 'domain', value: pick(specs, SITE_KEYS) }
    );
  }
  return raw;
}

interface MasterRow {
  readonly itemId: string | null;
  readonly audit: AuditMaster;
}

/**
 * `place_details.google_place_id`, a column of its own, nullable and not unique (two catalog rows
 * can describe one Google place). It is read apart so a database that has no such column yet
 * (the migration is a proposal) gives an empty map, and the report shows no master carrying it.
 */
export async function readGooglePlaceIds(
  supabase: RateSupabaseClient
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let rows: Row[];
  try {
    rows = await readAll('Google place ids', (from, to) =>
      supabase
        .from('place_details')
        .select('master_id, google_place_id')
        .not('google_place_id', 'is', null)
        .order('master_id')
        .range(from, to)
    );
  } catch (err) {
    // Only "the column is not there" (Postgres 42703) means no Google ids yet; a timeout, a
    // permission error or a 5xx must fail the run, not look like a clean audit.
    if (
      err instanceof Error &&
      /column [\w."]*google_place_id[\w."]* does not exist/i.test(err.message)
    ) {
      return out;
    }
    throw err;
  }
  for (const r of rows) {
    const id = str(r, 'master_id');
    const g = str(r, 'google_place_id');
    if (id !== '' && g !== '') out.set(id, g);
  }
  return out;
}

/** Published masters of the three kinds, with their strong ids, before any counts. */
export async function readPublishedMasters(supabase: RateSupabaseClient): Promise<MasterRow[]> {
  const masters = await readAll('masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id, slug, name, entity_type, created_at, item_id, metadata, specifications')
      .eq('status', 'published')
      .in('entity_type', [...ENTITY_KINDS])
      .order('id')
      .range(from, to)
  );
  const details = await readAll('place_details', (from, to) =>
    supabase
      .from('place_details')
      .select('master_id, source_ids, province_code, address, geo_lat, geo_lng')
      .order('master_id')
      .range(from, to)
  );
  const googleIds = await readGooglePlaceIds(supabase);
  const detailByMaster = new Map<string, Row>();
  for (const d of details) {
    const id = str(d, 'master_id');
    if (id !== '') detailByMaster.set(id, d);
  }
  const out: MasterRow[] = [];
  for (const master of masters) {
    const id = str(master, 'id');
    const kind = str(master, 'entity_type') as EntityKind;
    if (id === '' || !ENTITY_KINDS.includes(kind)) continue;
    const detail = detailByMaster.get(id);
    const audit: AuditMaster = {
      id,
      slug: str(master, 'slug'),
      name: str(master, 'name'),
      entityKind: kind,
      createdAt: str(master, 'created_at'),
      provinceCode: detail ? str(detail, 'province_code') : '',
      address: detail ? strOrNull(detail, 'address') : null,
      lat: detail ? num(detail, 'geo_lat') : null,
      lng: detail ? num(detail, 'geo_lng') : null,
      ids: collectStrongIds(masterIds(kind, master, detail, googleIds.get(id))),
      reviews: 0,
      citations: 0,
      priceAlerts: 0,
      listings: 0,
    };
    out.push({ itemId: strOrNull(master, 'item_id'), audit });
  }
  return out;
}

/**
 * Review, citation, alert and listing counts for the given members only. A listing is a row of
 * `products` under the master's Item; `reviews.product_id` points at a listing, not at a master,
 * so a master's reviews are those of its listings plus any filed on its Item (`reviews.item_id`).
 */
export async function readMemberCounts(
  supabase: RateSupabaseClient,
  members: ReadonlyArray<{ id: string; itemId: string | null }>
): Promise<
  Map<string, { reviews: number; citations: number; priceAlerts: number; listings: number }>
> {
  const counts = new Map(
    members.map(m => [m.id, { reviews: 0, citations: 0, priceAlerts: 0, listings: 0 }])
  );
  const byItem = new Map<string, string[]>();
  for (const m of members) {
    if (m.itemId) byItem.set(m.itemId, [...(byItem.get(m.itemId) ?? []), m.id]);
  }
  const ids = members.map(m => m.id);
  const itemIds = [...byItem.keys()];
  // Masters that share one Item (variants) are each credited with the Item's listings and
  // reviews, so a copy can look `has_content` because of the survivor's reviews: the safe side.
  const credit = (itemId: string, field: 'reviews' | 'listings') => {
    for (const id of byItem.get(itemId) ?? []) counts.get(id)![field] += 1;
  };

  for (const chunk of chunks(ids, ID_CHUNK)) {
    const citations = await readAll('expert_citations', (from, to) =>
      supabase
        .from('expert_citations')
        .select('master_product_id')
        .in('master_product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of citations) counts.get(str(r, 'master_product_id'))!.citations += 1;
    const alerts = await readAll('price_alerts', (from, to) =>
      supabase
        .from('price_alerts')
        .select('master_product_id')
        .in('master_product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of alerts) counts.get(str(r, 'master_product_id'))!.priceAlerts += 1;
  }
  const listingItem = new Map<string, string>();
  for (const chunk of chunks(itemIds, ID_CHUNK)) {
    const listings = await readAll('listings', (from, to) =>
      supabase
        .from('products')
        .select('id, item_id')
        .in('item_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of listings) {
      listingItem.set(str(r, 'id'), str(r, 'item_id'));
      credit(str(r, 'item_id'), 'listings');
    }
    const itemReviews = await readAll('item reviews', (from, to) =>
      supabase.from('reviews').select('item_id').in('item_id', chunk).order('id').range(from, to)
    );
    for (const r of itemReviews) credit(str(r, 'item_id'), 'reviews');
  }
  for (const chunk of chunks([...listingItem.keys()], ID_CHUNK)) {
    const reviews = await readAll('listing reviews', (from, to) =>
      supabase
        .from('reviews')
        .select('product_id')
        .in('product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of reviews) credit(listingItem.get(str(r, 'product_id'))!, 'reviews');
  }
  return counts;
}

/** Expert citations on archived masters: how many, on how many masters. Count only. */
export async function readOrphanCitations(supabase: RateSupabaseClient): Promise<OrphanCitations> {
  const archived = await readAll('archived masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id')
      .eq('status', 'archived')
      .order('id')
      .range(from, to)
  );
  const archivedIds = archived.map(r => str(r, 'id')).filter(id => id !== '');
  let count = 0;
  const withCitation = new Set<string>();
  for (const chunk of chunks(archivedIds, ID_CHUNK)) {
    const rows = await readAll('orphan citations', (from, to) =>
      supabase
        .from('expert_citations')
        .select('master_product_id')
        .in('master_product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of rows) {
      count += 1;
      withCitation.add(str(r, 'master_product_id'));
    }
  }
  return { count, masters: withCitation.size };
}

/**
 * Product masters of every status with their listing counts, the published ones with no listing
 * as candidates, and who holds each listing now (DOS/Rate#3681). A listing is a `products` row;
 * `cluster_id` is the master it sits on, and a master's `metadata` names the listing it was
 * created from (`platform`, `externalId`).
 */
export async function readEmptiedMasterInputs(supabase: RateSupabaseClient): Promise<{
  candidates: EmptiedMasterCandidate[];
  masters: ProductMasterState[];
  listingOwner: Map<string, string>;
}> {
  const rows = await readAll('product masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id, slug, model_key, status, entity_type, metadata')
      .eq('entity_type', 'product')
      .order('id')
      .range(from, to)
  );
  const listings = await readAll('listing owners', (from, to) =>
    supabase
      .from('products')
      .select('id, platform, platform_item_id, cluster_id')
      .order('id')
      .range(from, to)
  );
  const listingOwner = new Map<string, string>();
  const listingCount = new Map<string, number>();
  for (const l of listings) {
    const owner = str(l, 'cluster_id');
    if (owner === '') continue;
    listingCount.set(owner, (listingCount.get(owner) ?? 0) + 1);
    const platform = str(l, 'platform');
    const external = str(l, 'platform_item_id');
    if (platform !== '' && external !== '') listingOwner.set(`${platform}:${external}`, owner);
  }
  const masters: ProductMasterState[] = [];
  const candidates: EmptiedMasterCandidate[] = [];
  for (const r of rows) {
    const id = str(r, 'id');
    const modelKey = str(r, 'model_key');
    if (id === '' || modelKey === '') continue;
    const state: ProductMasterState = {
      id,
      modelKey,
      slug: str(r, 'slug'),
      status: str(r, 'status'),
      listings: listingCount.get(id) ?? 0,
    };
    masters.push(state);
    if (state.status !== 'published' || state.listings > 0) continue;
    const meta = obj(r, 'metadata');
    const platform = typeof meta.platform === 'string' ? meta.platform : '';
    const external =
      typeof meta.externalId === 'string' || typeof meta.externalId === 'number'
        ? String(meta.externalId)
        : '';
    candidates.push({
      id,
      modelKey,
      slug: state.slug,
      sourceListing: platform !== '' && external !== '' ? `${platform}:${external}` : null,
      rekeyedInto:
        typeof meta.rekeyed_into === 'string' && meta.rekeyed_into !== ''
          ? meta.rekeyed_into
          : null,
    });
  }
  return { candidates, masters, listingOwner };
}

export async function runDuplicateAudit(
  supabase: RateSupabaseClient,
  now: Date = new Date()
): Promise<DuplicateAuditReport> {
  const rows = await readPublishedMasters(supabase);
  const sets = findSharedIdMemberSets(rows.map(r => r.audit));
  const memberIds = new Set(sets.flatMap(s => s.members.map(m => m.id)));
  const members = rows.filter(r => memberIds.has(r.audit.id));
  const counts = await readMemberCounts(
    supabase,
    members.map(r => ({ id: r.audit.id, itemId: r.itemId }))
  );
  const masters = rows.map(r => {
    const c = counts.get(r.audit.id);
    return c ? { ...r.audit, ...c } : r.audit;
  });
  const orphanCitations = await readOrphanCitations(supabase);
  const emptied = planEmptiedMasters(await readEmptiedMasterInputs(supabase));
  const report = buildReport({
    generatedAt: now.toISOString(),
    masters,
    orphanCitations,
    groups: planDuplicateGroups(masters),
    emptied,
  });
  logger.info(
    'audit_duplicates.done',
    `${report.groups.length} group(s) from ${masters.length} published master(s): ${report.counts.clear_cut} clear-cut, ${report.counts.has_content} with content, ${report.counts.not_provably_same} not provably the same; ${orphanCitations.count} orphan citation(s); ${report.emptiedMasters.length} published master(s) emptied by a re-key`
  );
  return report;
}

async function createRateSupabaseClientFromEnv(): Promise<RateSupabaseClient> {
  const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '').trim();
  if (!rawUrl.trim() || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const { format } = parseArgs(process.argv.slice(2));
    const report = await runDuplicateAudit(await createRateSupabaseClientFromEnv());
    const text =
      format === 'json'
        ? JSON.stringify(report, null, 2)
        : format === 'pairs'
          ? formatPairs(report)
          : format === 'rekey-pairs'
            ? formatRekeyPairs(report)
            : formatMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_duplicates.fatal',
      `Duplicate audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
