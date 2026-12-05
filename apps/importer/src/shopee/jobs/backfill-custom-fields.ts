/**
 * Custom-field gap backfill for published masters with fewer than 3 spec rows (DOS/Rate#2870).
 *
 * Usage (from apps/importer):
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-custom-fields.ts
 *       Dry run (the default): reads masters and their listings, prints the plan per category
 *       and writes nothing.
 *   ... backfill-custom-fields.ts --only <model_key,...>
 *       Plans only these masters.
 *   ... backfill-custom-fields.ts --apply --expect <n>
 *       Writes `specifications.custom_fields` of exactly the n masters the plan changes; it
 *       stops before the first write when the plan holds another number.
 *
 * What it writes: only keys the product page shows for the category (see
 * `GAP_FILL_KEYS_BY_CATEGORY`), only where the master has no value yet, only from a source
 * of that master (its metadata, its listings' metadata and `custom:*` attributes, the Tiki
 * "Made in" attribute, its titles). Nothing is invented and nothing already stored is
 * replaced or dropped (entries the sanitizer would not keep stay as they are and are
 * reported). Each write lands only while the row's `updated_at` is the one that was read;
 * a row changed since is skipped and reported. It touches `rate.master_products.specifications`
 * of masters in the plan and no other table or column.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { sanitizeCustomFields } from '@repo/shared-data/rules';
import {
  GAP_FILL_KEYS_BY_CATEGORY,
  planCustomFieldGapFill,
  type GapListing,
  type GapPlan,
} from '../custom-field-gap.js';
import { createImporterLogger } from '../logger.js';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('BackfillCustomFieldsJob');

/** Spec rows the page shows below this are "thin". */
export const MIN_SPEC_ROWS = 3;
const LISTING_CHUNK = 100;

export interface BackfillCustomFieldsArgs {
  readonly apply: boolean;
  readonly only?: readonly string[];
  readonly expect?: number;
}

/** Strict, like `backfill-specs`: an unknown argument or a repeat fails instead of widening a run. */
export function parseBackfillCustomFieldsArgs(argv: readonly string[]): BackfillCustomFieldsArgs {
  let apply = false;
  let onlyRaw: string | undefined;
  let expectRaw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error(`${arg} is repeated`);
      apply = true;
      continue;
    }
    if (arg === '--only' || arg === '--expect') {
      if ((arg === '--only' ? onlyRaw : expectRaw) !== undefined) {
        throw new Error(`${arg} is repeated`);
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--only') onlyRaw = next;
      else expectRaw = next;
      i++;
      continue;
    }
    throw new Error(
      `unknown argument ${JSON.stringify(arg)}: this job takes --apply, --only <model_key,...> and --expect <n>`
    );
  }
  let only: string[] | undefined;
  if (onlyRaw !== undefined) {
    only = [...new Set(onlyRaw.split(',').map(k => k.trim()))];
    if (only.some(k => k === '' || /[\s\p{Cc}]/u.test(k))) {
      throw new Error('--only needs a comma-separated list of model_keys');
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^(0|[1-9]\d{0,5})$/.test(expectRaw)) throw new Error('--expect needs a whole number');
    expect = Number(expectRaw);
  }
  if (apply && expect === undefined) {
    throw new Error('--apply needs --expect <n>: the number of masters the plan changes');
  }
  if (!apply && expect !== undefined) {
    // A dry run only reports whether the plan matches; it never needs the number.
    return { apply, ...(only ? { only } : {}), expect };
  }
  return { apply, ...(only ? { only } : {}), ...(expect !== undefined ? { expect } : {}) };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const isFilled = (v: unknown): boolean => {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '' && v.trim() !== '-';
  if (Array.isArray(v)) return v.length > 0;
  if (isRecord(v)) return Object.keys(v).length > 0;
  return true;
};

/**
 * The spec rows a master's page can show from its stored specs: every filled value in a
 * spec group, `availability` and `category_slug` not counted (the audit's rule, DOS/Rate#2864).
 */
export function countSpecRows(specifications: unknown): number {
  if (!isRecord(specifications)) return 0;
  let rows = 0;
  for (const [group, value] of Object.entries(specifications)) {
    if (group === 'availability' || group === 'category_slug') continue;
    if (isRecord(value)) {
      for (const leaf of Object.values(value)) if (isFilled(leaf)) rows++;
    } else if (isFilled(value)) {
      rows++;
    }
  }
  return rows;
}

export interface MasterRow {
  readonly id: string;
  readonly model_key: string;
  readonly name: string;
  readonly categorySlug: string;
  readonly specifications: unknown;
  readonly metadata: unknown;
  /** `updated_at` as read: the write only lands while the row still has this value. */
  readonly updatedAt?: string | null;
}

/** Same bound the sanitizer puts on a `custom_fields` record. */
const MAX_CUSTOM_FIELDS = 64;

export interface PlannedMaster {
  readonly id: string;
  readonly modelKey: string;
  readonly name: string;
  readonly categorySlug: string;
  readonly rowsBefore: number;
  readonly rowsAfter: number;
  readonly updatedAt?: string | null;
  readonly plan: GapPlan;
  /** Stored entries the sanitizer would drop. They are kept as they are, and reported. */
  readonly keptUnsanitized: readonly string[];
  /** Why the master was left alone, when it was. */
  readonly note?: string;
  /** The full `specifications` to write. */
  readonly specifications: Record<string, unknown>;
}

/** The plan for the thin masters among `masters`, with their listings keyed by master id. */
export function planBackfill(
  masters: readonly MasterRow[],
  listingsByMaster: ReadonlyMap<string, readonly GapListing[]>,
  only?: readonly string[]
): { planned: PlannedMaster[]; thin: PlannedMaster[] } {
  const scope = only ? new Set(only) : undefined;
  const planned: PlannedMaster[] = [];
  const thin: PlannedMaster[] = [];
  for (const m of masters) {
    if (scope && !scope.has(m.model_key)) continue;
    if (!Object.hasOwn(GAP_FILL_KEYS_BY_CATEGORY, m.categorySlug)) continue;
    const specs = isRecord(m.specifications) ? m.specifications : {};
    const rowsBefore = countSpecRows(specs);
    if (rowsBefore >= MIN_SPEC_ROWS) continue;
    const stored = specs.custom_fields;
    const storedIsObject = isRecord(stored);
    const blocked = stored !== undefined && stored !== null && !storedIsObject;
    const metaCustom = isRecord(m.metadata) ? m.metadata.custom_fields : undefined;
    const plan: GapPlan = blocked
      ? { add: {}, sources: {} }
      : planCustomFieldGapFill({
          categorySlug: m.categorySlug,
          name: m.name,
          storedCustomFields: stored,
          metadataCustomFields: metaCustom,
          listings: listingsByMaster.get(m.id) ?? [],
        });
    // Only add keys: the stored object is the base as it is, so no stored entry is dropped,
    // reordered or rewritten, including those the sanitizer would not keep.
    const base: Record<string, unknown> = storedIsObject ? { ...stored } : {};
    const room = Math.max(0, MAX_CUSTOM_FIELDS - Object.keys(base).length);
    const add = Object.fromEntries(Object.entries(plan.add).slice(0, room));
    const keptUnsanitized = storedIsObject
      ? Object.entries(stored)
          .filter(
            ([k, v], i) => i >= MAX_CUSTOM_FIELDS || sanitizeCustomFields({ [k]: v }) === undefined
          )
          .map(([k]) => k)
      : [];
    const effective: GapPlan =
      Object.keys(add).length === Object.keys(plan.add).length
        ? plan
        : {
            add,
            sources: Object.fromEntries(Object.entries(plan.sources).filter(([k]) => k in add)),
          };
    const specifications: Record<string, unknown> = { ...specs };
    if (Object.keys(effective.add).length > 0) {
      specifications.custom_fields = { ...base, ...effective.add };
    }
    const row: PlannedMaster = {
      id: m.id,
      modelKey: m.model_key,
      name: m.name,
      categorySlug: m.categorySlug,
      rowsBefore,
      rowsAfter: countSpecRows(specifications),
      updatedAt: m.updatedAt ?? null,
      plan: effective,
      keptUnsanitized,
      ...(blocked ? { note: 'custom_fields is not an object; left alone' } : {}),
      specifications,
    };
    thin.push(row);
    if (Object.keys(plan.add).length > 0) planned.push(row);
  }
  return { planned, thin };
}

export interface CategorySummary {
  readonly category: string;
  readonly thin: number;
  readonly changed: number;
  readonly reach3: number;
  readonly stillThin: number;
}

export function summarizeByCategory(thin: readonly PlannedMaster[]): CategorySummary[] {
  const by = new Map<string, { thin: number; changed: number; reach3: number }>();
  for (const t of thin) {
    const s = by.get(t.categorySlug) ?? { thin: 0, changed: 0, reach3: 0 };
    s.thin++;
    if (Object.keys(t.plan.add).length > 0) s.changed++;
    if (t.rowsAfter >= MIN_SPEC_ROWS) s.reach3++;
    by.set(t.categorySlug, s);
  }
  return [...by.entries()]
    .map(([category, s]) => ({ category, ...s, stillThin: s.thin - s.reach3 }))
    .sort((a, b) => b.thin - a.thin);
}

async function readMasters(supabase: RateSupabaseClient): Promise<MasterRow[]> {
  const slugs = Object.keys(GAP_FILL_KEYS_BY_CATEGORY);
  const { data: cats, error } = await supabase
    .from('categories')
    .select('id, slug')
    .in('slug', slugs);
  if (error) throw new Error(`Failed to read categories: ${error.message}`);
  const slugById = new Map((cats ?? []).map((c: { id: string; slug: string }) => [c.id, c.slug]));
  const rows = await fetchByKey<{
    id: string;
    model_key: string;
    name: string;
    category_id: string;
    specifications: unknown;
    metadata: unknown;
    updated_at: string | null;
  }>(
    supabase,
    'master_products',
    'id, model_key, name, category_id, specifications, metadata, updated_at',
    'id',
    q =>
      (
        q as unknown as {
          eq: (c: string, v: string) => { in: (c: string, v: string[]) => unknown };
        }
      )
        .eq('status', 'published')
        .in('category_id', [...slugById.keys()])
  );
  return rows.map(r => ({
    id: r.id,
    model_key: r.model_key,
    name: r.name,
    categorySlug: slugById.get(r.category_id) ?? '',
    specifications: r.specifications,
    metadata: r.metadata,
    updatedAt: r.updated_at,
  }));
}

async function readListings(
  supabase: RateSupabaseClient,
  masterIds: readonly string[]
): Promise<Map<string, GapListing[]>> {
  const out = new Map<string, GapListing[]>();
  for (let i = 0; i < masterIds.length; i += LISTING_CHUNK) {
    const chunk = masterIds.slice(i, i + LISTING_CHUNK);
    const rows = await fetchByKey<{
      id: string;
      cluster_id: string;
      title: string | null;
      metadata: unknown;
      attributes: unknown;
    }>(supabase, 'products', 'id, cluster_id, title, metadata, attributes', 'id', q =>
      (q as unknown as { in: (c: string, v: string[]) => unknown }).in('cluster_id', chunk)
    );
    for (const r of rows) {
      const list = out.get(r.cluster_id) ?? [];
      list.push({ title: r.title, metadata: r.metadata, attributes: r.attributes });
      out.set(r.cluster_id, list);
    }
  }
  return out;
}

export async function runBackfillCustomFields(args: BackfillCustomFieldsArgs): Promise<number> {
  const { createClient } = await import('@supabase/supabase-js');
  const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '').trim();
  if (!rawUrl.trim() || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const supabase = scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));

  const masters = await readMasters(supabase);
  const scoped = args.only ? masters.filter(m => args.only!.includes(m.model_key)) : masters;
  if (args.only) {
    const found = new Set(masters.map(m => m.model_key));
    const missing = args.only.filter(k => !found.has(k));
    if (missing.length > 0) {
      throw new Error(
        `--only names no published master in these categories: ${missing.join(', ')}`
      );
    }
  }
  const listings = await readListings(
    supabase,
    scoped.map(m => m.id)
  );
  const { planned, thin } = planBackfill(scoped, listings, args.only);

  for (const s of summarizeByCategory(thin)) {
    logger.info(
      'backfill_custom_fields.category',
      `${s.category}: thin ${s.thin}, changed ${s.changed}, reach ${MIN_SPEC_ROWS}+ rows ${s.reach3}, still thin ${s.stillThin}`,
      { ...s }
    );
  }
  for (const t of thin) {
    if (t.keptUnsanitized.length > 0 || t.note) {
      logger.warn(
        'backfill_custom_fields.kept_entries',
        `${t.modelKey}: ${t.note ?? `keeps ${t.keptUnsanitized.length} stored custom_fields entr(ies) the sanitizer would drop: ${t.keptUnsanitized.join(', ')}`}`
      );
    }
  }
  for (const p of planned) {
    logger.info(
      'backfill_custom_fields.master',
      `${p.modelKey}: ${p.rowsBefore} -> ${p.rowsAfter} rows, adds ${JSON.stringify(p.plan.add)}`,
      { modelKey: p.modelKey, sources: p.plan.sources }
    );
  }

  if (args.expect !== undefined && planned.length !== args.expect) {
    const message = `the plan changes ${planned.length} master(s), not the expected ${args.expect}`;
    if (args.apply) throw new Error(`Stopping before any write: ${message}`);
    logger.warn('backfill_custom_fields.expect_mismatch', `DRY-RUN: ${message}`);
  }
  if (!args.apply) {
    logger.info(
      'backfill_custom_fields.dry_run',
      `DRY-RUN: ${planned.length} master(s) would change; nothing written. Re-run with --apply --expect ${planned.length} to write.`
    );
    return planned.length;
  }
  const { updated, changed } = await applyPlanned(supabase as unknown as MasterWriter, planned);
  if (changed.length > 0) {
    logger.warn(
      'backfill_custom_fields.skipped_changed',
      `SKIPPED ${changed.length} master(s) changed since they were read: ${changed.join(', ')}. Re-run the dry run to plan them again.`
    );
  }
  logger.info(
    'backfill_custom_fields.applied',
    `UPDATED ${updated} master(s); skipped ${changed.length} changed since read.`
  );
  return updated;
}

interface UpdateChain {
  eq(column: string, value: string): UpdateChain;
  is(column: string, value: null): UpdateChain;
  select(columns: string): PromiseLike<{
    data: readonly unknown[] | null;
    error: { message: string } | null;
  }>;
}

/** The slice of the Supabase client the write needs (a test passes a fake). */
export interface MasterWriter {
  from(table: 'master_products'): { update(values: Record<string, unknown>): UpdateChain };
}

/**
 * Writes one master's specs only while the row still has the `updated_at` it was read with
 * (the table's trigger moves it on every update), so a change made after the read is never
 * overwritten from the stale snapshot. 'changed' means the row no longer matched: no write.
 */
export async function updateMasterIfUnchanged(
  writer: MasterWriter,
  p: Pick<PlannedMaster, 'id' | 'modelKey' | 'updatedAt' | 'specifications'>
): Promise<'updated' | 'changed'> {
  const base = writer.from('master_products').update({ specifications: p.specifications });
  const guarded = p.updatedAt
    ? base.eq('id', p.id).eq('updated_at', p.updatedAt)
    : base.eq('id', p.id).is('updated_at', null);
  const { data, error } = await guarded.select('id');
  if (error) throw new Error(`Failed to update specs of ${p.modelKey}: ${error.message}`);
  return data && data.length > 0 ? 'updated' : 'changed';
}

export async function applyPlanned(
  writer: MasterWriter,
  planned: readonly PlannedMaster[]
): Promise<{ updated: number; changed: string[] }> {
  let updated = 0;
  const changed: string[] = [];
  for (const p of planned) {
    if ((await updateMasterIfUnchanged(writer, p)) === 'updated') updated++;
    else changed.push(p.modelKey);
  }
  return { updated, changed };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  runBackfillCustomFields(parseBackfillCustomFieldsArgs(process.argv.slice(2))).catch(
    (err: unknown) => {
      logger.error(
        'backfill_custom_fields.fatal',
        `Custom-field backfill failed: ${err instanceof Error ? err.message : String(err)}`
      );
      process.exit(1);
    }
  );
}
