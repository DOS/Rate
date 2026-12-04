import assert from 'node:assert/strict';
import {
  bucketKey,
  buildFreshnessReport,
  loadFreshnessListings,
  oldestInStockAgeDays,
  parseFreshnessArgs,
  type FreshnessListing,
} from '../jobs/listing-freshness-report.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T00:00:00Z');
const at = (days: number): string => new Date(NOW - days * DAY).toISOString();
let seq = 0;
const listing = (
  platform: string | null,
  ageDays: number | null,
  availability: string | null = 'in_stock'
): FreshnessListing => ({
  id: `l${++seq}`,
  platform,
  availability,
  last_crawled_at: ageDays === null ? null : at(ageDays),
});

const rows: FreshnessListing[] = [
  listing('shopee', 0.5),
  listing('shopee', 2),
  listing('shopee', 5),
  listing('shopee', 20),
  listing('tiki', 4),
  listing('tiki', 8),
  listing('tiki', 15),
  listing('tiki', null),
  listing('Tiki ', 30),
  listing(null, 9),
  listing('shopee', 40, 'out_of_stock'),
  listing('shopee', 40, 'discontinued'),
  listing('shopee', 40, null),
];

const report = buildFreshnessReport(rows, NOW);
assert.deepEqual(report.buckets_days, [3, 7, 14]);
assert.equal(report.generated_at, '2026-12-04T00:00:00.000Z');
assert.deepEqual(Object.keys(report.by_platform), ['shopee', 'tiki', 'unknown']);
assert.deepEqual(report.by_platform.shopee, {
  in_stock: 4,
  never_crawled: 0,
  older_than_3d: 2,
  older_than_7d: 1,
  older_than_14d: 1,
});
assert.deepEqual(report.by_platform.tiki, {
  in_stock: 5,
  never_crawled: 1,
  older_than_3d: 4,
  older_than_7d: 3,
  older_than_14d: 2,
});
assert.deepEqual(report.by_platform.unknown, {
  in_stock: 1,
  never_crawled: 0,
  older_than_3d: 1,
  older_than_7d: 1,
  older_than_14d: 0,
});
assert.deepEqual(report.total, {
  in_stock: 10,
  never_crawled: 1,
  older_than_3d: 7,
  older_than_7d: 5,
  older_than_14d: 3,
});
assert.equal(report.stale_now, 3, 'older than the 14 day default');

// Sold-out and unknown-availability listings never count; an empty input is all zeros.
const empty = buildFreshnessReport([listing('shopee', 40, 'out_of_stock')], NOW);
assert.deepEqual(empty.total, {
  in_stock: 0,
  never_crawled: 0,
  older_than_3d: 0,
  older_than_7d: 0,
  older_than_14d: 0,
});
assert.deepEqual(empty.by_platform, {});
assert.equal(empty.stale_now, 0);

// Custom buckets; exactly N days old is not older than N days.
const custom = buildFreshnessReport([listing('shopee', 3), listing('shopee', 3.5)], NOW, [3]);
assert.equal(custom.total[bucketKey(3)], 1);

assert.equal(oldestInStockAgeDays(rows, NOW), 30);
assert.equal(oldestInStockAgeDays([], NOW), null);

parseFreshnessArgs([]);
assert.throws(() => parseFreshnessArgs(['--write']), /Unknown CLI argument/);

// Read-only by construction: the loader only SELECTs, filtered to in-stock listings.
async function testLoader(): Promise<void> {
  const calls: string[] = [];
  const query = {
    eq(column: string, value: string) {
      calls.push(`eq:${column}=${value}`);
      return query;
    },
    gt: () => query,
    order: () => query,
    limit: () => Promise.resolve({ data: [], error: null }),
  };
  const supabase = {
    from(table: string) {
      calls.push(`from:${table}`);
      return { select: (cols: string) => (calls.push(`select:${cols}`), query) };
    },
  };
  const got = await loadFreshnessListings(supabase as never);
  assert.deepEqual(got, []);
  assert.deepEqual(calls, [
    'from:products',
    'select:id, platform, availability, last_crawled_at',
    'eq:availability=in_stock',
  ]);
}

testLoader().then(
  () => console.warn('listing-freshness-report tests passed'),
  err => {
    console.error(err);
    process.exit(1);
  }
);
