/**
 * `audit:listing-categories` (DOS/Rate#3658): a read-only report of listings whose category
 * differs from the category of their master. Nothing is written (no write call is made). A
 * report, not a gate: findings never change the exit code; only a failed run exits 1.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-listing-categories.ts [--format markdown|json|ids]
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  buildListingCategoryReport,
  findCategoryMismatches,
  formatListingCategoryMarkdown,
  formatListingIds,
  type AuditListing,
  type AuditListingMaster,
  type ListingCategoryReport,
} from '../listing-category-audit.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditListingCategoriesJob');

type Row = Record<string, unknown>;
const PAGE_SIZE = 1000;
const MAX_PAGES = 2000;

export type OutputFormat = 'markdown' | 'json' | 'ids';

export function parseArgs(argv: readonly string[]): { format: OutputFormat } {
  let format: OutputFormat = 'markdown';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = arg.startsWith('--format=') ? arg.slice('--format='.length) : argv[i + 1];
    if (arg === '--format' || arg.startsWith('--format=')) {
      if (value !== 'markdown' && value !== 'json' && value !== 'ids') {
        throw new Error(`--format must be markdown, json or ids, got ${JSON.stringify(value)}`);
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

export async function runListingCategoryAudit(
  supabase: RateSupabaseClient,
  now: Date = new Date()
): Promise<ListingCategoryReport> {
  const categories = await readAll('categories', (from, to) =>
    supabase.from('categories').select('id, slug').order('id').range(from, to)
  );
  const categorySlugById = new Map(categories.map(c => [str(c, 'id'), str(c, 'slug')]));
  const masterRows = await readAll('master_products', (from, to) =>
    supabase.from('master_products').select('id, status, category_id').order('id').range(from, to)
  );
  const masters: AuditListingMaster[] = masterRows.map(r => ({
    id: str(r, 'id'),
    status: str(r, 'status'),
    categoryId: strOrNull(r, 'category_id'),
  }));
  const listingRows = await readAll('listings', (from, to) =>
    supabase
      .from('products')
      .select('id, platform, title, cluster_id, category_id')
      .not('cluster_id', 'is', null)
      .order('id')
      .range(from, to)
  );
  const listings: AuditListing[] = listingRows.map(r => ({
    id: str(r, 'id'),
    platform: str(r, 'platform'),
    title: str(r, 'title'),
    masterId: str(r, 'cluster_id'),
    categoryId: strOrNull(r, 'category_id'),
  }));
  const mismatches = findCategoryMismatches(listings, masters, categorySlugById);
  const report = buildListingCategoryReport({
    generatedAt: now.toISOString(),
    listingsChecked: listings.length,
    mismatches,
  });
  logger.info(
    'audit_listing_categories.done',
    `${mismatches.length} of ${listings.length} linked listing(s) differ from their master's category`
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
    const report = await runListingCategoryAudit(await createRateSupabaseClientFromEnv());
    const text =
      format === 'json'
        ? JSON.stringify(report, null, 2)
        : format === 'ids'
          ? formatListingIds(report)
          : formatListingCategoryMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_listing_categories.fatal',
      `Listing category audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
