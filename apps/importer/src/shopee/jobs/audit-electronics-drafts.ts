/**
 * Read-only audit of the draft masters in the electronics categories (DOS/Rate#2607): for each
 * draft, which publish rule keeps it unpublished. Nothing is written, so it runs against
 * Production with a read-only key (the anon key; the target's RLS decides whether it can see
 * drafts, and the job never writes either way).
 *
 * The reasons combine the publish predicate (DOS/Rate#1996: a fully sourced seed and 2 chains
 * with a priced, in-stock listing above the floor) with what the seed-mode publish job needs
 * (an image, DOS/Rate#1756) and two key problems the audit found on Production:
 *
 * - `no_seed`: no seed has the draft's model_key. A crawler made the draft.
 * - `stale_seed_key`: no seed has the key, but one has the key the draft was re-keyed from
 *   (`metadata.m0_rekeyed_from`, DOS.Me M0). The seed file still carries the pre-M0 key.
 * - `unknown_variant_key`: the key ends `:unknown` (the listings state no storage) while seeds
 *   exist for the same brand and model with a storage in the key.
 * - `seed_not_sourced`: the seed is only in `flagship-seed-data.ts`, or some filled spec group
 *   has no https source.
 * - `seed_has_no_images`: the seed lists no image (a JOY decision, DOS/Rate#1756).
 * - `draft_has_no_images`, `no_listings`, `insufficient_chains`: the draft itself.
 * - `publish_job_blockers`: nothing above applies but the seed-mode publish job would still
 *   refuse the draft. The verdict reuses the job's own `publishBlockers` (slug, category,
 *   images and thumbnail equal to the seed's, specification schema, required groups, cameras)
 *   so the audit and the job cannot drift; the messages are in `jobBlockers`.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-electronics-drafts.ts [--category <slug[,slug2]>]
 * stdout is one JSON document: the per-draft rows and the counts by reason.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { minimumListingPriceVnd } from '@repo/shared-data/rules';
import {
  evaluateElectronicsDraftPublish,
  SOURCED_SEED_SETS,
  type PublishListing,
} from '../publish-predicate.js';
import { FLAGSHIP_DEVICES_TO_SEED, type FlagshipDeviceSeed } from '../flagship-seed-data.js';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import { publishBlockers } from './publish-masters.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditElectronicsDraftsJob');

export const DEFAULT_AUDIT_CATEGORIES: readonly string[] = [
  'smartphones',
  'tablets',
  'smartwatches',
  'laptops',
  'earbuds',
  'air-purifiers',
];

export type DraftReason =
  | 'no_seed'
  | 'stale_seed_key'
  | 'unknown_variant_key'
  | 'seed_not_sourced'
  | 'seed_has_no_images'
  | 'draft_has_no_images'
  | 'no_listings'
  | 'insufficient_chains'
  | 'publish_job_blockers';

export interface DraftAuditInput {
  readonly model_key: string;
  readonly category_slug: string;
  readonly images: readonly string[] | null;
  readonly slug?: string | null;
  readonly category_id?: string | null;
  readonly thumbnail?: string | null;
  readonly specifications?: unknown;
  readonly metadata?: unknown;
  readonly listings: readonly PublishListing[];
}

export interface DraftAuditRow {
  readonly model_key: string;
  readonly category_slug: string;
  readonly seed: 'sourced' | 'flagship_only' | 'none';
  readonly chains: number;
  readonly listings: number;
  readonly reasons: readonly DraftReason[];
  /** What the seed-mode publish job's own check says; empty when it would accept the draft. */
  readonly jobBlockers: readonly string[];
  readonly publishable: boolean;
}

export interface AuditSeeds {
  readonly sourced: readonly FlagshipDeviceSeed[];
  readonly flagship: readonly FlagshipDeviceSeed[];
}

export const DEFAULT_AUDIT_SEEDS: AuditSeeds = {
  sourced: SOURCED_SEED_SETS.flat(),
  flagship: FLAGSHIP_DEVICES_TO_SEED,
};

const norm = (value: string) => value.trim().toLowerCase();

function rekeyedFrom(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>).m0_rekeyed_from;
  return typeof value === 'string' && value.trim() ? norm(value) : null;
}

/** Which rules keep one draft unpublished. Pure: no database, no clock. */
export function explainDraft(
  draft: DraftAuditInput,
  seeds: AuditSeeds = DEFAULT_AUDIT_SEEDS,
  categoryIds: ReadonlyMap<string, string> = new Map()
): DraftAuditRow {
  const key = norm(draft.model_key);
  const allSeeds = [...seeds.sourced, ...seeds.flagship];
  const sourcedMatch = seeds.sourced.filter(s => norm(s.model_key) === key);
  const flagshipMatch = seeds.flagship.filter(s => norm(s.model_key) === key);
  const seedMatch = sourcedMatch[0] ?? flagshipMatch[0] ?? null;
  const floor = minimumListingPriceVnd([], { categorySlug: draft.category_slug });
  const decision = evaluateElectronicsDraftPublish({
    master: { model_key: draft.model_key },
    listings: draft.listings,
    categoryPriceFloor: floor,
    seeds: sourcedMatch.length > 0 ? sourcedMatch : [],
  });

  const reasons: DraftReason[] = [];
  if (!seedMatch) {
    const from = rekeyedFrom(draft.metadata);
    const [brand, model] = key.split(':');
    if (from && allSeeds.some(s => norm(s.model_key) === from)) reasons.push('stale_seed_key');
    else if (
      key.endsWith(':unknown') &&
      allSeeds.some(s => {
        const [b, m] = norm(s.model_key).split(':');
        return b === brand && m === model;
      })
    ) {
      reasons.push('unknown_variant_key');
    } else reasons.push('no_seed');
  } else if (!decision.seedSourced) {
    reasons.push('seed_not_sourced');
  }
  if (seedMatch && seedMatch.images.length === 0) reasons.push('seed_has_no_images');
  if (!draft.images || draft.images.length === 0) reasons.push('draft_has_no_images');
  if (draft.listings.length === 0) reasons.push('no_listings');
  else if (decision.blockers.includes('insufficient_chains')) reasons.push('insufficient_chains');

  const jobBlockers = seedMatch
    ? publishBlockers(
        {
          id: '',
          model_key: draft.model_key,
          slug: draft.slug ?? null,
          status: 'draft',
          category_id: draft.category_id ?? null,
          images: draft.images,
          thumbnail: draft.thumbnail ?? null,
          specifications: (draft.specifications ?? null) as never,
        },
        seedMatch,
        categoryIds.get(seedMatch.categorySlug) ?? null
      )
    : [];
  if (reasons.length === 0 && jobBlockers.length > 0) reasons.push('publish_job_blockers');

  return {
    model_key: draft.model_key,
    category_slug: draft.category_slug,
    seed: sourcedMatch.length > 0 ? 'sourced' : flagshipMatch.length > 0 ? 'flagship_only' : 'none',
    chains: decision.chains.length,
    listings: draft.listings.length,
    reasons,
    jobBlockers,
    publishable: reasons.length === 0,
  };
}

export interface DraftAuditSummary {
  readonly drafts: number;
  readonly publishable: number;
  /** Drafts per exact reason combination (reasons joined with `+`), largest first. */
  readonly byReasons: ReadonlyArray<{ readonly reasons: string; readonly count: number }>;
  /** Drafts that carry each single reason. */
  readonly byReason: Readonly<Record<string, number>>;
}

export function summarizeDraftAudit(rows: readonly DraftAuditRow[]): DraftAuditSummary {
  const combos = new Map<string, number>();
  const single: Record<string, number> = {};
  for (const row of rows) {
    const label = row.reasons.length === 0 ? 'publishable' : row.reasons.join('+');
    combos.set(label, (combos.get(label) ?? 0) + 1);
    for (const reason of row.reasons) single[reason] = (single[reason] ?? 0) + 1;
  }
  return {
    drafts: rows.length,
    publishable: rows.filter(r => r.publishable).length,
    byReasons: [...combos.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([reasons, count]) => ({ reasons, count })),
    byReason: single,
  };
}

export interface LoadedDrafts {
  readonly drafts: DraftAuditInput[];
  /** Every category's slug to id, as the publish job's `publishBlockers` expects. */
  readonly categoryIds: ReadonlyMap<string, string>;
}

/** Listings per request chunk: `cluster_id IN (...)` stays well under the URL length limit. */
const MASTER_CHUNK = 150;

/**
 * Reads the drafts of `categories` with their listings. Reads only. Every read is keyset
 * paged (`fetchByKey`): one PostgREST response stops silently at 1000 rows, and a master
 * chunk can hold more listings than that, which would show as false `no_listings` or
 * `insufficient_chains`.
 */
export async function loadDrafts(
  supabase: RateSupabaseClient,
  categories: readonly string[]
): Promise<LoadedDrafts> {
  const cats = await fetchByKey<{ id: string; slug: string }>(
    supabase,
    'categories',
    'id, slug',
    'id'
  );
  const categoryIds = new Map(cats.map(c => [c.slug, c.id]));
  const wanted = new Set(categories);
  const slugById = new Map(cats.filter(c => wanted.has(c.slug)).map(c => [c.id, c.slug]));
  const drafts = await fetchByKey<{
    id: string;
    model_key: string;
    slug: string | null;
    category_id: string;
    images: string[] | null;
    thumbnail: string | null;
    specifications: unknown;
    metadata: unknown;
  }>(
    supabase,
    'master_products',
    'id, model_key, slug, category_id, images, thumbnail, specifications, metadata',
    'id',
    query => query.eq('status', 'draft').in('category_id', [...slugById.keys()])
  );
  const listingsByMaster = new Map<string, PublishListing[]>();
  for (const draft of drafts) listingsByMaster.set(draft.id, []);
  const ids = drafts.map(d => d.id);
  for (let i = 0; i < ids.length; i += MASTER_CHUNK) {
    const chunk = ids.slice(i, i + MASTER_CHUNK);
    const rows = await fetchByKey<PublishListing & { id: string; cluster_id: string }>(
      supabase,
      'products',
      'id, cluster_id, platform, price_current, currency, availability, stock, origin',
      'id',
      query => query.in('cluster_id', chunk)
    );
    for (const row of rows) listingsByMaster.get(row.cluster_id)?.push(row);
  }
  return {
    categoryIds,
    drafts: drafts.map(d => ({
      model_key: d.model_key,
      category_slug: slugById.get(d.category_id) ?? '',
      images: d.images,
      slug: d.slug,
      category_id: d.category_id,
      thumbnail: d.thumbnail,
      specifications: d.specifications,
      metadata: d.metadata,
      listings: listingsByMaster.get(d.id) ?? [],
    })),
  };
}

export interface AuditArgs {
  readonly categories: readonly string[];
}

export function parseAuditArgs(argv: readonly string[]): AuditArgs {
  let categories: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg !== '--category') throw new Error(`Unknown argument: ${arg}`);
    if (categories !== undefined) throw new Error('--category is repeated');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('--category needs a value');
    categories = value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (categories.length === 0) throw new Error('--category needs a value');
  }
  return { categories: categories ?? DEFAULT_AUDIT_CATEGORIES };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  (async () => {
    const args = parseAuditArgs(process.argv.slice(2));
    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    // The anon key only: this audit never needs a write-capable key.
    const key = (
      process.env.SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      ''
    ).trim();
    if (!rawUrl.trim() || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_ANON_KEY.');
    const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
    const supabase = scopeSupabaseToRate(
      createClient(url, key, { auth: { persistSession: false } })
    );
    process.stderr.write(`Target: ${host} (read-only)\n`);
    const { drafts, categoryIds } = await loadDrafts(supabase, args.categories);
    const rows = drafts.map(d => explainDraft(d, DEFAULT_AUDIT_SEEDS, categoryIds));
    process.stdout.write(
      `${JSON.stringify({ summary: summarizeDraftAudit(rows), rows }, null, 2)}\n`
    );
  })().catch((err: unknown) => {
    logger.error(
      'audit.fatal',
      `Draft audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
