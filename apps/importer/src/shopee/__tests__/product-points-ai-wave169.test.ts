/**
 * DOS/Rate#5645 (Wave 169): verify product-points-ai removes the silent 50,000-row
 * truncation cap across full catalog table loads (product_points, listings, reviews,
 * categories, masters, review_points, and currentAiRows) while preserving fail-closed
 * overflow protection at MAX_CATALOG_ARRAY_ITEMS (2,000,000) and existing non-catalog
 * MAX_DENSE_ARRAY_ITEMS bounds.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  denseArrayElements,
  isMasterDueForAiPoints,
  MAX_CATALOG_ARRAY_ITEMS,
  runProductPointsAiJob,
  type StoredProductPointRow,
} from '../jobs/product-points-ai.js';
import type { ReviewAiClient } from '../jobs/review-ai-points.js';
import type { RateSupabaseClient } from '../types.js';

const NOW = new Date('2026-12-27T09:00:00.000Z');
const M_PROTECTED = '11111111-1111-4111-8111-111111111111';
const M_DUE_TAIL = '22222222-2222-4222-8222-222222222222';
const M_TRUE_STALE = '33333333-3333-4333-8333-333333333333';
const M_LAST_LEX = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const INSERT_UUID_1 = '99999999-9999-4999-8999-000000000001';

function masterUuid(index: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`;
}

function binarySearchGt<T extends { id: string }>(
  sortedRows: readonly T[],
  cursor: string
): number {
  let lo = 0;
  let hi = sortedRows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedRows[mid]!.id <= cursor) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

interface IndexedTableMockOptions {
  readonly tables: Record<string, Array<Record<string, unknown> & { id: string }>>;
  readonly onDelete?: (table: string, ids: readonly string[]) => void;
  readonly onInsert?: (table: string, payload: readonly Record<string, unknown>[]) => void;
}

/**
 * Fast indexed keyset-pagination Supabase mock so 50,000+ row catalog tests run in milliseconds.
 */
function createIndexedSupabaseMock(opts: IndexedTableMockOptions): {
  client: RateSupabaseClient;
  inserts: Array<readonly Record<string, unknown>[]>;
  deletes: string[][];
} {
  const inserts: Array<readonly Record<string, unknown>[]> = [];
  const deletes: string[][] = [];
  const sortedByTable = new Map<string, Array<Record<string, unknown> & { id: string }>>();
  for (const [table, rows] of Object.entries(opts.tables)) {
    const copy = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    sortedByTable.set(table, copy);
  }

  const client = {
    from(table: string) {
      const tableRows = sortedByTable.get(table) ?? [];
      let eqFilters: Array<[string, unknown]> = [];
      let inFilters: Array<[string, Set<unknown>]> = [];
      let gtCursor: string | null = null;

      const builder = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          eqFilters.push([col, val]);
          return builder;
        },
        in: (col: string, vals: readonly unknown[]) => {
          inFilters.push([col, new Set(vals)]);
          return builder;
        },
        gt: (col: string, val: string) => {
          assert.equal(col, 'id', `expected keyset gt on id for ${table}`);
          gtCursor = val;
          return builder;
        },
        order: (col: string) => {
          assert.equal(col, 'id', `expected keyset order on id for ${table}`);
          return builder;
        },
        limit: (n: number) => {
          const cap = Math.min(n, 1000);
          const startIdx = gtCursor !== null ? binarySearchGt(tableRows, gtCursor) : 0;
          const out: Array<Record<string, unknown>> = [];
          for (let i = startIdx; i < tableRows.length && out.length < cap; i += 1) {
            const row = tableRows[i]!;
            let match = true;
            for (const [col, val] of eqFilters) {
              if (row[col] !== val) {
                match = false;
                break;
              }
            }
            if (!match) continue;
            for (const [col, set] of inFilters) {
              if (!set.has(row[col])) {
                match = false;
                break;
              }
            }
            if (!match) continue;
            out.push(row);
          }
          return Promise.resolve({ data: out, error: null, status: 200 });
        },
        insert: (payload: Record<string, unknown>[]) => {
          inserts.push(payload);
          opts.onInsert?.(table, payload);
          const created = payload.map((item, idx) => ({
            ...item,
            id:
              idx === 0
                ? INSERT_UUID_1
                : `99999999-9999-4999-8999-${String(idx + 1).padStart(12, '0')}`,
          })) as Array<Record<string, unknown> & { id: string }>;
          if (table === 'product_points') {
            tableRows.push(...created);
            tableRows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          }
          return {
            select: () =>
              Promise.resolve({
                data: created.map(c => ({ id: c.id })),
                error: null,
                status: 201,
              }),
          };
        },
        delete: () => ({
          in: (_col: string, ids: string[]) => {
            deletes.push([...ids]);
            opts.onDelete?.(table, ids);
            if (table === 'product_points') {
              const idSet = new Set(ids);
              for (let i = tableRows.length - 1; i >= 0; i -= 1) {
                if (idSet.has(tableRows[i]!.id)) {
                  tableRows.splice(i, 1);
                }
              }
            }
            return Promise.resolve({ data: null, error: null, status: 204 });
          },
        }),
      };

      // Reset filters per query instance.
      eqFilters = [];
      inFilters = [];
      gtCursor = null;
      return builder;
    },
  } as unknown as RateSupabaseClient;

  return { client, inserts, deletes };
}

function makeFakeAiForMaster(masterId: string, pointId: string, sentence: string): ReviewAiClient {
  return {
    async createBatch() {
      return { id: 'batch-wave169' };
    },
    async batchStatus() {
      return 'ended';
    },
    async *results() {
      yield {
        custom_id: masterId,
        result: {
          type: 'succeeded',
          message: {
            stop_reason: 'end_turn',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  groups: [{ cluster_keys: [`battery:pro:${pointId}`], sentence }],
                  verdict: sentence,
                }),
              },
            ],
            usage: {},
          },
        },
      };
    },
    async cancelBatch() {},
  };
}

describe('DOS/Rate#5645 (Wave 169): denseArrayElements catalog cap and fail-closed overflow', () => {
  it('exports MAX_CATALOG_ARRAY_ITEMS = 2_000_000 and honors maxItems above 50,000', () => {
    assert.equal(MAX_CATALOG_ARRAY_ITEMS, 2_000_000);

    const over50k = Array.from({ length: 50_050 }, (_, i) => i);

    // Default call preserves non-catalog 50,000 truncation bound without throwing.
    const defaultDense = denseArrayElements<number>(over50k);
    assert.equal(defaultDense.length, 50_000);
    assert.equal(defaultDense[0], 0);
    assert.equal(defaultDense[49_999], 49_999);

    // Explicit MAX_CATALOG_ARRAY_ITEMS retains all 50,050 items without truncation.
    const catalogDense = denseArrayElements<number>(over50k, MAX_CATALOG_ARRAY_ITEMS, true);
    assert.equal(catalogDense.length, 50_050);
    assert.equal(catalogDense[50_000], 50_000);
    assert.equal(catalogDense[50_049], 50_049);

    // Sparse array past 50,000 preserves tail element without reading holes.
    const sparseOver50k = new Array<string>(50_050);
    sparseOver50k[50_049] = 'tail-item';
    assert.deepEqual(denseArrayElements<string>(sparseOver50k, MAX_CATALOG_ARRAY_ITEMS, true), [
      'tail-item',
    ]);
  });

  it('throws fail-closed when failOnExceed = true and input exceeds safeMax', () => {
    // Exact boundary succeeds.
    assert.deepEqual(denseArrayElements([1, 2, 3], 3, true), [1, 2, 3]);
    assert.deepEqual(denseArrayElements([], 0, true), []);

    // Custom small maxItems throws on overflow.
    assert.throws(
      () => denseArrayElements([1, 2, 3, 4], 3, true),
      /Catalog array exceeds maximum length 3/
    );
    assert.throws(() => denseArrayElements([1], 0, true), /Catalog array exceeds maximum length 0/);
    assert.throws(
      () => denseArrayElements([1], -0, true),
      /Catalog array exceeds maximum length 0/
    );

    // Oversized catalog array (> MAX_CATALOG_ARRAY_ITEMS) throws immediately without scanning.
    const oversized = new Array<unknown>(MAX_CATALOG_ARRAY_ITEMS + 1);
    assert.throws(
      () => denseArrayElements(oversized, MAX_CATALOG_ARRAY_ITEMS, true),
      /Catalog array exceeds maximum length 2000000/
    );

    // Passing maxItems > MAX_CATALOG_ARRAY_ITEMS still clamps ceiling at MAX_CATALOG_ARRAY_ITEMS.
    assert.throws(
      () => denseArrayElements(oversized, MAX_CATALOG_ARRAY_ITEMS + 500_000, true),
      /Catalog array exceeds maximum length 2000000/
    );

    // Invalid maxItems falls back to MAX_DENSE_ARRAY_ITEMS (50_000) and fails closed when exceeded.
    const over50kSparse = new Array<unknown>(50_001);
    for (const badMax of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => denseArrayElements(over50kSparse, badMax, true),
        /Catalog array exceeds maximum length 50000/
      );
    }

    // Non-boolean truthy failOnExceed does not trigger fail-closed throw.
    const truncated = denseArrayElements([1, 2, 3, 4], 2, 'yes' as unknown as boolean);
    assert.deepEqual(truncated, [1, 2]);
  });

  it('preserves non-catalog 50,000 bound in isMasterDueForAiPoints', () => {
    const codeRows = Array.from({ length: 50_005 }, (_, i) => ({
      updated_at: i < 50_000 ? '2026-12-20T00:00:00.000Z' : '2026-12-26T00:00:00.000Z',
    }));
    const aiRows = [{ updated_at: '2026-12-22T00:00:00.000Z' }];
    // Non-catalog per-master check stays capped at 50,000 rows as before.
    assert.equal(isMasterDueForAiPoints(codeRows, aiRows, false), false);
  });
});

describe('DOS/Rate#5645 (Wave 169): runProductPointsAiJob > 50,000 catalog rows', () => {
  it('does not drop code rows past 50,000 or delete valid AI points as stale under --apply', async () => {
    const productPoints: StoredProductPointRow[] = [];

    // Row 0: valid AI point for M_PROTECTED (its matching code row appears past row 50,000).
    productPoints.push({
      id: '000000-ai-protected',
      master_id: M_PROTECTED,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin ben ca ngay',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-12-20T00:00:00.000Z',
      last_seen: '2026-12-21T00:00:00.000Z',
      method: 'ai',
      updated_at: '2026-12-26T12:00:00.000Z',
    });

    // Row 1: older AI point for M_DUE_TAIL (its newer code row appears past row 50,000).
    productPoints.push({
      id: '000001-ai-due-tail-old',
      master_id: M_DUE_TAIL,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'Pin cu can cap nhat',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-12-20T00:00:00.000Z',
      last_seen: '2026-12-21T00:00:00.000Z',
      method: 'ai',
      updated_at: '2026-12-24T12:00:00.000Z',
    });

    // Rows 2..50001: 25,000 unchanged masters (1 code + 1 newer ai each = 50,000 filler rows).
    const FILLER_MASTERS = 25_000;
    for (let i = 0; i < FILLER_MASTERS; i += 1) {
      const mId = masterUuid(i + 1);
      const seq = String(i + 2).padStart(6, '0');
      productPoints.push(
        {
          id: `${seq}-a-code`,
          master_id: mId,
          criterion_key: 'battery',
          kind: 'pro',
          label: 'pin on',
          support: 2,
          reviewer_count: 2,
          has_expert: false,
          first_seen: '2026-12-20T00:00:00.000Z',
          last_seen: '2026-12-21T00:00:00.000Z',
          method: 'code',
          updated_at: '2026-12-24T00:00:00.000Z',
        },
        {
          id: `${seq}-b-ai`,
          master_id: mId,
          criterion_key: 'battery',
          kind: 'pro',
          label: 'Pin on dinh',
          support: 2,
          reviewer_count: 2,
          has_expert: false,
          first_seen: '2026-12-20T00:00:00.000Z',
          last_seen: '2026-12-21T00:00:00.000Z',
          method: 'ai',
          updated_at: '2026-12-25T00:00:00.000Z',
        }
      );
    }

    // Past index 50,000:
    // - M_PROTECTED code row (older than its AI row -> unchanged, MUST NOT be treated as stale)
    // - M_DUE_TAIL code row (newer than its AI row -> due, MUST be updated, NOT stale)
    // - M_TRUE_STALE ai row (zero code rows -> truly stale, MUST be cleared)
    productPoints.push(
      {
        id: '090001-code-protected',
        master_id: M_PROTECTED,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'pin ben ca ngay',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code',
        updated_at: '2026-12-25T12:00:00.000Z',
      },
      {
        id: '090002-code-due-tail',
        master_id: M_DUE_TAIL,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'pin trau dung ca ngay',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code',
        updated_at: '2026-12-26T10:00:00.000Z',
      },
      {
        id: '090003-ai-true-stale',
        master_id: M_TRUE_STALE,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin stale that su',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-01T00:00:00.000Z',
        last_seen: '2026-12-02T00:00:00.000Z',
        method: 'ai',
        updated_at: '2026-12-03T00:00:00.000Z',
      }
    );

    assert.equal(productPoints.length, 50_005);

    const baseTables = {
      product_points: productPoints as unknown as Array<Record<string, unknown> & { id: string }>,
      master_products: [{ id: M_DUE_TAIL, category_id: 'cat-phones' }],
      categories: [{ id: 'cat-phones', slug: 'smartphones' }],
      products: [{ id: 'prod-tail', cluster_id: M_DUE_TAIL, origin: 'crawl' }],
      reviews: [
        {
          id: 'rev-tail-1',
          product_id: 'prod-tail',
          origin: 'crawl',
          reviewer_type: 'buyer',
          helpfulness_weight: 1,
          created_at: '2026-12-20T00:00:00.000Z',
          platform_created_at: '2026-12-20T00:00:00.000Z',
          review_flags: { include_in_rating: true, verdict: 'clean' },
        },
        {
          id: 'rev-tail-2',
          product_id: 'prod-tail',
          origin: 'crawl',
          reviewer_type: 'buyer',
          helpfulness_weight: 1,
          created_at: '2026-12-21T00:00:00.000Z',
          platform_created_at: '2026-12-21T00:00:00.000Z',
          review_flags: { include_in_rating: true, verdict: 'clean' },
        },
      ],
      review_points: [
        {
          id: 'rp-tail-1',
          review_id: 'rev-tail-1',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'pin trau dung ca ngay',
          method: 'writer',
        },
        {
          id: 'rp-tail-2',
          review_id: 'rev-tail-2',
          criterion_key: 'battery',
          kind: 'pro',
          body: 'pin trau dung ca ngay',
          method: 'writer',
        },
      ],
    };

    // 1) Dry-run accurately sees M_PROTECTED as unchanged, M_DUE_TAIL as due, M_TRUE_STALE as stale.
    const dryMock = createIndexedSupabaseMock({ tables: baseTables });
    const dry = await runProductPointsAiJob(dryMock.client, { apply: false, now: NOW });
    assert.equal(dry.dueMasters, 1);
    assert.equal(dry.skippedUnchanged, FILLER_MASTERS + 1);
    assert.equal(dry.staleClearedMasters, 1);
    assert.equal(dry.deleted, 0);
    assert.equal(dryMock.deletes.length, 0);

    // 2) --apply never deletes M_PROTECTED's AI point, updates M_DUE_TAIL, and clears M_TRUE_STALE.
    const applyMock = createIndexedSupabaseMock({ tables: baseTables });
    const applied = await runProductPointsAiJob(applyMock.client, {
      apply: true,
      now: NOW,
      aiClient: makeFakeAiForMaster(M_DUE_TAIL, 'rp-tail-1', 'Pin trau dung ca ngay'),
    });

    assert.equal(applied.dueMasters, 1);
    assert.equal(applied.skippedUnchanged, FILLER_MASTERS + 1);
    assert.equal(applied.staleClearedMasters, 1);
    assert.equal(applied.inserted, 1);
    assert.equal(applied.deleted, 2);

    const deletedIds = applyMock.deletes.flat().sort();
    assert.deepEqual(deletedIds, ['000001-ai-due-tail-old', '090003-ai-true-stale']);
    assert.equal(
      deletedIds.includes('000000-ai-protected'),
      false,
      'M_PROTECTED AI point must NEVER be deleted as stale when its code row is past row 50,000'
    );
    assert.match(applied.verdicts[M_DUE_TAIL] ?? '', /Tóm tắt từ 2 review$/);
  });

  it('loads categories, listings, reviews, and review_points past row 50,000 without truncation', async () => {
    const categories: Array<Record<string, unknown> & { id: string }> = Array.from(
      { length: 50_005 },
      (_, i) => ({
        id: `cat-${String(i).padStart(6, '0')}`,
        slug: i === 50_004 ? 'smartphones' : `other-${i}`,
      })
    );
    const targetCategoryId = 'cat-050004';

    const listings: Array<Record<string, unknown> & { id: string }> = Array.from(
      { length: 50_005 },
      (_, i) => ({
        id: `prod-${String(i).padStart(6, '0')}`,
        cluster_id: M_DUE_TAIL,
        origin: i === 50_004 ? 'crawl' : 'seed',
      })
    );
    const targetListingId = 'prod-050004';

    const reviews: Array<Record<string, unknown> & { id: string }> = Array.from(
      { length: 50_005 },
      (_, i) => ({
        id: `rev-${String(i).padStart(6, '0')}`,
        product_id: targetListingId,
        origin: i >= 50_003 ? 'crawl' : 'seed',
        reviewer_type: 'buyer',
        helpfulness_weight: 1,
        created_at: '2026-12-20T00:00:00.000Z',
        platform_created_at: '2026-12-20T00:00:00.000Z',
        review_flags: { include_in_rating: true, verdict: 'clean' },
      })
    );
    const targetReview1 = 'rev-050003';
    const targetReview2 = 'rev-050004';

    const reviewPoints: Array<Record<string, unknown> & { id: string }> = Array.from(
      { length: 50_005 },
      (_, i) => ({
        id: `rp-${String(i).padStart(6, '0')}`,
        review_id: i === 50_004 ? targetReview2 : i === 50_003 ? targetReview1 : 'rev-unmatched',
        criterion_key: 'battery',
        kind: 'pro',
        body: 'pin trau dung ca ngay',
        method: 'writer',
      })
    );

    // Also include > 50,000 existing AI rows for M_DUE_TAIL so currentAiRows at post-insert sweep
    // proves it honors MAX_CATALOG_ARRAY_ITEMS and deletes rows past index 50,000.
    const productPoints: Array<Record<string, unknown> & { id: string }> = [
      {
        id: '000000-code-due',
        master_id: M_DUE_TAIL,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'pin trau dung ca ngay',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code',
        updated_at: '2026-12-26T12:00:00.000Z',
      },
    ];
    for (let i = 0; i < 50_002; i += 1) {
      productPoints.push({
        id: `ai-old-${String(i).padStart(6, '0')}`,
        master_id: M_DUE_TAIL,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Pin cu',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'ai',
        updated_at: '2026-12-24T12:00:00.000Z',
      });
    }

    const mock = createIndexedSupabaseMock({
      tables: {
        product_points: productPoints,
        master_products: [{ id: M_DUE_TAIL, category_id: targetCategoryId }],
        categories,
        products: listings,
        reviews,
        review_points: reviewPoints,
      },
    });

    const result = await runProductPointsAiJob(mock.client, {
      apply: true,
      now: NOW,
      aiClient: makeFakeAiForMaster(M_DUE_TAIL, 'rp-050003', 'Pin trau dung ca ngay'),
    });

    assert.equal(result.dueMasters, 1);
    assert.equal(result.points, 1);
    assert.equal(result.inserted, 1);
    assert.equal(result.deleted, 50_002);
    assert.match(result.verdicts[M_DUE_TAIL] ?? '', /Tóm tắt từ 2 review$/);
    const deletedSet = new Set(mock.deletes.flat());
    assert.equal(deletedSet.has('ai-old-050001'), true, 'AI row past 50,000 must be swept');
    assert.equal(deletedSet.has(INSERT_UUID_1), false, 'newly inserted AI row must be kept');
  });

  it('loads master_products past row 50,000 and fails closed when selectIn exceeds MAX_CATALOG_ARRAY_ITEMS', async () => {
    // 1) master_products with > 50,000 rows where M_LAST_LEX sorts past index 50,000.
    const fillerMasters = Array.from({ length: 50_004 }, (_, i) => ({
      id: masterUuid(i + 1),
      category_id: 'cat-other',
    }));
    const targetMasterRow = { id: M_LAST_LEX, category_id: 'cat-phones' };
    const productPoints: StoredProductPointRow[] = [
      ...fillerMasters.map((m, i) => ({
        id: `code-${String(i).padStart(6, '0')}`,
        master_id: m.id,
        criterion_key: 'battery',
        kind: 'pro' as const,
        label: 'pin on',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code' as const,
        updated_at: '2026-12-26T12:00:00.000Z',
      })),
      {
        id: 'code-099999',
        master_id: M_LAST_LEX,
        criterion_key: 'battery',
        kind: 'pro',
        label: 'pin trau dung ca ngay',
        support: 2,
        reviewer_count: 2,
        has_expert: false,
        first_seen: '2026-12-20T00:00:00.000Z',
        last_seen: '2026-12-21T00:00:00.000Z',
        method: 'code',
        updated_at: '2026-12-26T12:00:00.000Z',
      },
    ];

    const mastersMock = createIndexedSupabaseMock({
      tables: {
        product_points: productPoints as unknown as Array<Record<string, unknown> & { id: string }>,
        master_products: [...fillerMasters, targetMasterRow],
        categories: [
          { id: 'cat-other', slug: 'laptops' },
          { id: 'cat-phones', slug: 'smartphones' },
        ],
        products: [{ id: 'prod-tail', cluster_id: M_LAST_LEX, origin: 'crawl' }],
        reviews: [
          {
            id: 'rev-1',
            product_id: 'prod-tail',
            origin: 'crawl',
            reviewer_type: 'buyer',
            helpfulness_weight: 1,
            created_at: '2026-12-20T00:00:00.000Z',
            platform_created_at: '2026-12-20T00:00:00.000Z',
            review_flags: { include_in_rating: true, verdict: 'clean' },
          },
          {
            id: 'rev-2',
            product_id: 'prod-tail',
            origin: 'crawl',
            reviewer_type: 'buyer',
            helpfulness_weight: 1,
            created_at: '2026-12-21T00:00:00.000Z',
            platform_created_at: '2026-12-21T00:00:00.000Z',
            review_flags: { include_in_rating: true, verdict: 'clean' },
          },
        ],
        review_points: [
          {
            id: 'rp-1',
            review_id: 'rev-1',
            criterion_key: 'battery',
            kind: 'pro',
            body: 'pin trau dung ca ngay',
            method: 'writer',
          },
          {
            id: 'rp-2',
            review_id: 'rev-2',
            criterion_key: 'battery',
            kind: 'pro',
            body: 'pin trau dung ca ngay',
            method: 'writer',
          },
        ],
      },
    });

    const origLog = console.log;
    console.log = () => {};
    let dryRes;
    try {
      dryRes = await runProductPointsAiJob(mastersMock.client, { apply: false, now: NOW });
    } finally {
      console.log = origLog;
    }
    assert.equal(dryRes.dueMasters, 50_005);
    assert.equal(dryRes.points, 1);
    assert.match(dryRes.verdicts[M_LAST_LEX] ?? '', /Tóm tắt từ 2 review$/);

    // 2) selectIn fail-closed when cumulative rows across chunks exceed MAX_CATALOG_ARRAY_ITEMS.
    const dueIds = Array.from({ length: 301 }, (_, i) => masterUuid(i + 1));
    const storedForSelectIn: StoredProductPointRow[] = dueIds.map((id, i) => ({
      id: `pp-${String(i).padStart(5, '0')}`,
      master_id: id,
      criterion_key: 'battery',
      kind: 'pro',
      label: 'pin on',
      support: 2,
      reviewer_count: 2,
      has_expert: false,
      first_seen: '2026-12-20T00:00:00.000Z',
      last_seen: '2026-12-21T00:00:00.000Z',
      method: 'code',
      updated_at: '2026-12-26T12:00:00.000Z',
    }));

    const CHUNK_PAGE_SIZE = 100_000;
    let masterChunkPages = 0;
    const selectInOverflowClient = {
      from(table: string) {
        let gtCursor: string | null = null;
        const builder = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          gt: (_col: string, val: string) => {
            gtCursor = val;
            return builder;
          },
          order: () => builder,
          limit: () => {
            if (table === 'product_points') {
              return Promise.resolve({
                data: gtCursor === null ? storedForSelectIn : [],
                error: null,
                status: 200,
              });
            }
            if (table === 'master_products') {
              // 7 pages x 100,000 rows per selectIn chunk x 3 chunks = 2,100,000 > 2,000,000.
              const pageInChunk = masterChunkPages % 8;
              masterChunkPages += 1;
              if (pageInChunk === 7) {
                return Promise.resolve({ data: [], error: null, status: 200 });
              }
              const tag = String(masterChunkPages).padStart(4, '0');
              const shared = { id: `m-${tag}-00000`, category_id: null };
              const page = new Array<Record<string, unknown>>(CHUNK_PAGE_SIZE).fill(shared);
              page[CHUNK_PAGE_SIZE - 1] = { id: `m-${tag}-99999`, category_id: null };
              return Promise.resolve({ data: page, error: null, status: 200 });
            }
            return Promise.resolve({ data: [], error: null, status: 200 });
          },
        };
        return builder;
      },
    } as unknown as RateSupabaseClient;

    await assert.rejects(
      () => runProductPointsAiJob(selectInOverflowClient, { apply: false, now: NOW }),
      /Catalog array exceeds maximum length 2000000/
    );
  });

  it('fails closed before deleting anything when a catalog load exceeds MAX_CATALOG_ARRAY_ITEMS', async () => {
    // 21 pages x 100,000 rows = 2,100,000 > MAX_CATALOG_ARRAY_ITEMS (2,000,000).
    // Each page uses a compact 100,000-row array with unique cursor tail so fetchByKey
    // advances cleanly and triggers denseArrayElements(..., MAX_CATALOG_ARRAY_ITEMS, true).
    const PAGE_SIZE = 100_000;
    const TOTAL_PAGES = 21;
    let deletesCalled = 0;
    let pageCalls = 0;

    const overflowClient = {
      from(table: string) {
        assert.equal(table, 'product_points');
        const builder = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          gt: () => builder,
          order: () => builder,
          limit: () => {
            if (pageCalls >= TOTAL_PAGES) {
              return Promise.resolve({ data: [], error: null, status: 200 });
            }
            pageCalls += 1;
            const pageTag = String(pageCalls).padStart(4, '0');
            const sharedRow = {
              id: `row-${pageTag}-00000`,
              master_id: M_PROTECTED,
              method: 'code',
              updated_at: '2026-12-25T00:00:00.000Z',
            };
            const page = new Array<Record<string, unknown>>(PAGE_SIZE).fill(sharedRow);
            page[PAGE_SIZE - 1] = {
              id: `row-${pageTag}-99999`,
              master_id: M_PROTECTED,
              method: 'code',
              updated_at: '2026-12-25T00:00:00.000Z',
            };
            return Promise.resolve({ data: page, error: null, status: 200 });
          },
          delete: () => ({
            in: () => {
              deletesCalled += 1;
              return Promise.resolve({ data: null, error: null, status: 204 });
            },
          }),
        };
        return builder;
      },
    } as unknown as RateSupabaseClient;

    await assert.rejects(
      () => runProductPointsAiJob(overflowClient, { apply: true, now: NOW }),
      /Catalog array exceeds maximum length 2000000/
    );
    assert.equal(deletesCalled, 0, 'overflow must abort before any delete runs');
  });
});
