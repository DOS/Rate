/**
 * `audit:variant-mix` (DOS/Rate#3670): a read-only report of masters whose linked listings, keyed
 * again from their titles with today's normalizer, land on 2 or more distinct keys (a laptop with
 * mixed RAM, a phone with mixed storage, a watch with mixed size, a tablet with mixed Wi-Fi/LTE).
 * Nothing is written (no write call is made). A report, not a gate: findings never change the
 * exit code; only a failed run exits 1.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm run audit:variant-mix [--format markdown|json|moves] [--status published|all]
 *     [--category <slug>]
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { ProductNormalizer } from '../product-normalizer.js';
import {
  buildVariantMixReport,
  findVariantMixes,
  formatVariantMixMarkdown,
  formatVariantMixMoves,
  type MixKeyOf,
  type MixListing,
  type MixMaster,
  type VariantMixReport,
} from '../variant-mix-audit.js';
import { normalizedCandidateOf } from './item-inventory-report.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditVariantMixJob');

type Row = Record<string, unknown>;
const PAGE_SIZE = 1000;
const MAX_PAGES = 2000;

export type OutputFormat = 'markdown' | 'json' | 'moves';
export type StatusScope = 'published' | 'all';

export interface VariantMixArgs {
  readonly format: OutputFormat;
  readonly status: StatusScope;
  readonly category: string | null;
}

export function parseArgs(argv: readonly string[]): VariantMixArgs {
  let format: OutputFormat = 'markdown';
  let status: StatusScope = 'published';
  let category: string | null = null;
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (name !== '--format' && name !== '--status' && name !== '--category') {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
    if (seen.has(name)) throw new Error(`${name} is repeated`);
    seen.add(name);
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[i + 1];
    if (!arg.includes('=')) i += 1;
    if (name === '--format') {
      if (value !== 'markdown' && value !== 'json' && value !== 'moves') {
        throw new Error(`--format must be markdown, json or moves, got ${JSON.stringify(value)}`);
      }
      format = value;
    } else if (name === '--status') {
      if (value !== 'published' && value !== 'all') {
        throw new Error(`--status must be published or all, got ${JSON.stringify(value)}`);
      }
      status = value;
    } else {
      if (!value || !/^[a-z0-9-]+$/.test(value)) {
        throw new Error(`--category must be a category slug, got ${JSON.stringify(value)}`);
      }
      category = value;
    }
  }
  return { format, status, category };
}

const str = (row: Row, key: string): string => {
  const v = row[key];
  return typeof v === 'string' ? v : '';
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

/** The key today's normalizer gives a bare title in a category ('' when it gives none). */
export function normalizerKeyOf(normalizer: ProductNormalizer = new ProductNormalizer()): MixKeyOf {
  return (title, categorySlug) => {
    const result = normalizedCandidateOf(normalizer, title, categorySlug || null);
    const key =
      result && typeof result === 'object' ? (result as { model_key?: unknown }).model_key : '';
    return typeof key === 'string' ? key : '';
  };
}

export async function runVariantMixAudit(
  supabase: RateSupabaseClient,
  args: Pick<VariantMixArgs, 'status' | 'category'> = { status: 'published', category: null },
  now: Date = new Date(),
  keyOf: MixKeyOf = normalizerKeyOf()
): Promise<VariantMixReport> {
  const categories = await readAll('categories', (from, to) =>
    supabase.from('categories').select('id, slug').order('id').range(from, to)
  );
  const categorySlugById = new Map(categories.map(c => [str(c, 'id'), str(c, 'slug')]));
  const masterRows = await readAll('master_products', (from, to) =>
    supabase
      .from('master_products')
      .select('id, model_key, name, status, category_id')
      .order('id')
      .range(from, to)
  );
  if (args.category !== null && !categories.some(c => str(c, 'slug') === args.category)) {
    throw new Error(`--category ${args.category}: no such category`);
  }
  const masters: MixMaster[] = masterRows
    .map(r => ({
      id: str(r, 'id'),
      modelKey: str(r, 'model_key'),
      name: str(r, 'name'),
      status: str(r, 'status'),
      categorySlug: categorySlugById.get(str(r, 'category_id')) ?? '',
    }))
    .filter(
      m =>
        m.modelKey !== '' &&
        (args.status === 'all' || m.status === 'published') &&
        (args.category === null || m.categorySlug === args.category)
    );
  const masterIds = new Set(masters.map(m => m.id));
  const listingRows = await readAll('listings', (from, to) =>
    supabase
      .from('products')
      .select('id, platform, title, cluster_id, variant_source')
      .not('cluster_id', 'is', null)
      .order('id')
      .range(from, to)
  );
  const listings: MixListing[] = listingRows
    .map(r => ({
      id: str(r, 'id'),
      platform: str(r, 'platform'),
      title: str(r, 'title'),
      masterId: str(r, 'cluster_id'),
      variantSource: typeof r.variant_source === 'string' ? r.variant_source : null,
    }))
    .filter(l => masterIds.has(l.masterId));
  const mixes = findVariantMixes(listings, masters, keyOf);
  const report = buildVariantMixReport({
    generatedAt: now.toISOString(),
    mastersChecked: masters.length,
    listingsChecked: listings.length,
    mixes,
  });
  logger.info(
    'audit_variant_mix.done',
    `${mixes.length} of ${masters.length} master(s) hold listings of 2 or more variants`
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
    const args = parseArgs(process.argv.slice(2));
    const report = await runVariantMixAudit(await createRateSupabaseClientFromEnv(), args);
    const text =
      args.format === 'json'
        ? JSON.stringify(report, null, 2)
        : args.format === 'moves'
          ? formatVariantMixMoves(report)
          : formatVariantMixMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_variant_mix.fatal',
      `Variant mix audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
