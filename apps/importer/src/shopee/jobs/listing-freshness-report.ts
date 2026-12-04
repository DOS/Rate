/**
 * Read-only listing freshness report (DOS/Rate#2531).
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/listing-freshness-report.ts
 *
 * Reads `rate.products` with the public anon key (SUPABASE_URL + SUPABASE_ANON_KEY, or the
 * NEXT_PUBLIC_ pair the web uses) and prints, per platform, how many `in_stock` listings were
 * last crawled more than 3, 7 and 14 days ago (`OFFER_FRESHNESS_REPORT_DAYS`), plus how many
 * were never crawled. A listing older than its platform's threshold (14 days by default,
 * `OFFER_STALE_AFTER_DAYS_BY_PLATFORM`) is "stale": rate.vn leaves it out of the current
 * minimum price, merchant count and best price.
 *
 * Safety invariant: SELECTs only. There is no write path and no flag that adds one.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  OFFER_FRESHNESS_REPORT_DAYS,
  isObservationStale,
  observationAgeDays,
  parseObservedAt,
} from '@repo/shared-data/rules';
import { createImporterLogger } from '../logger.js';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ListingFreshnessReport');

export interface FreshnessListing {
  id: string;
  platform: string | null;
  availability: string | null;
  last_crawled_at: string | null;
}

export interface PlatformFreshness {
  /** In-stock listings of the platform. */
  in_stock: number;
  /** In-stock listings with no valid `last_crawled_at`. */
  never_crawled: number;
  /** In-stock listings older than N days, keyed `older_than_<N>d`. */
  [bucket: string]: number;
}

export interface FreshnessReport {
  generated_at: string;
  buckets_days: number[];
  /** In-stock listings past their platform's threshold, which the web treats as stale. */
  stale_now: number;
  total: PlatformFreshness;
  by_platform: Record<string, PlatformFreshness>;
}

export const bucketKey = (days: number): string => `older_than_${days}d`;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function emptyRow(days: readonly number[]): PlatformFreshness {
  const row: PlatformFreshness = { in_stock: 0, never_crawled: 0 };
  for (const d of days) row[bucketKey(d)] = 0;
  return row;
}

/** Counts in-stock listings older than each bucket, per platform. `now` is epoch ms. */
export function buildFreshnessReport(
  listings: readonly FreshnessListing[],
  now: number,
  days: readonly number[] = OFFER_FRESHNESS_REPORT_DAYS
): FreshnessReport {
  const total = emptyRow(days);
  const byPlatform = new Map<string, PlatformFreshness>();
  let staleNow = 0;
  for (const listing of listings) {
    if (listing.availability !== 'in_stock') continue;
    const platform = (listing.platform ?? '').trim().toLowerCase() || 'unknown';
    const row = byPlatform.get(platform) ?? emptyRow(days);
    byPlatform.set(platform, row);
    const rows = [total, row];
    for (const r of rows) r.in_stock += 1;
    if (parseObservedAt(listing.last_crawled_at) === null) {
      for (const r of rows) r.never_crawled += 1;
      continue;
    }
    const observed = parseObservedAt(listing.last_crawled_at)!;
    for (const d of days) {
      if (now - observed > d * MS_PER_DAY) for (const r of rows) r[bucketKey(d)]! += 1;
    }
    if (isObservationStale(listing.last_crawled_at, platform, now)) staleNow += 1;
  }
  return {
    generated_at: new Date(now).toISOString(),
    buckets_days: [...days],
    stale_now: staleNow,
    total,
    by_platform: Object.fromEntries(
      [...byPlatform.entries()].sort(([a], [b]) => a.localeCompare(b))
    ),
  };
}

/** Whole days since the oldest in-stock crawl, for the stderr summary line. */
export function oldestInStockAgeDays(
  listings: readonly FreshnessListing[],
  now: number
): number | null {
  let oldest: number | null = null;
  for (const l of listings) {
    if (l.availability !== 'in_stock') continue;
    const age = observationAgeDays(l.last_crawled_at, now);
    if (age !== null && (oldest === null || age > oldest)) oldest = age;
  }
  return oldest;
}

export function parseFreshnessArgs(argv: readonly string[]): void {
  if (argv.length > 0) {
    throw new Error(`Unknown CLI argument: ${JSON.stringify(argv[0])}.`);
  }
}

export async function loadFreshnessListings(
  supabase: RateSupabaseClient
): Promise<FreshnessListing[]> {
  return fetchByKey<FreshnessListing>(
    supabase,
    'products',
    'id, platform, availability, last_crawled_at',
    'id',
    query => query.eq('availability', 'in_stock')
  );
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
    parseFreshnessArgs(process.argv.slice(2));
    const { createClient } = await import('@supabase/supabase-js');
    const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    // The anon key on purpose: the report must see what any visitor sees, and nothing more.
    const key = (
      process.env.SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      ''
    ).trim();
    if (!rawUrl.trim() || !key) {
      throw new Error('Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment.');
    }
    const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
    const supabase = scopeSupabaseToRate(
      createClient(url, key, { auth: { persistSession: false } })
    );
    // stderr, so stdout stays one JSON document.
    process.stderr.write(`Target: ${host} (read-only)\n`);
    const listings = await loadFreshnessListings(supabase);
    const now = Date.now();
    const oldest = oldestInStockAgeDays(listings, now);
    process.stderr.write(
      `Oldest in-stock crawl: ${oldest === null ? 'unknown' : `${oldest} days`}\n`
    );
    process.stdout.write(`${JSON.stringify(buildFreshnessReport(listings, now), null, 2)}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'freshness.fatal',
      `Listing freshness report failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
