import assert from 'node:assert/strict';
import test from 'node:test';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import { parseGsmArenaHtmlToSpecs, syncArenaSpecsToItem } from '../arena-spec-syncer.js';
import { loadAndScoreMerchant, uniqueIds } from '../merchant-review-risk.js';
import type { RateSupabaseClient } from '../types.js';

const SECRET_TOKEN = 'SECRET_GETTER_TOKEN_WAVE132';

function withThrowingGetter<T extends object>(target: T, key: string, message = SECRET_TOKEN): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
  return target;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function withPollutedProtoProp<T>(prop: string, value: unknown, fn: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(proto, prop);
  const prevDesc = Object.getOwnPropertyDescriptor(proto, prop);
  Object.defineProperty(proto, prop, {
    value,
    configurable: true,
    writable: true,
  });
  return fn().finally(() => {
    if (hadOwn && prevDesc) {
      Object.defineProperty(proto, prop, prevDesc);
    } else {
      delete proto[prop];
    }
  });
}

type FilterOp = ['eq' | 'in' | 'gt', string, unknown];

interface RecordedCall {
  table: string;
  op: 'select' | 'update';
  select?: string;
  filters: FilterOp[];
  limit?: number;
}

function makeMerchantRiskClient(handler: (call: RecordedCall) => unknown): RateSupabaseClient {
  const client = {
    from(table: string) {
      const filters: FilterOp[] = [];
      let selectExpr = '';
      const builder = {
        select(expr: string) {
          selectExpr = expr;
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push(['eq', col, val]);
          return builder;
        },
        in(col: string, vals: unknown) {
          filters.push(['in', col, vals]);
          return builder;
        },
        gt(col: string, val: unknown) {
          filters.push(['gt', col, val]);
          return builder;
        },
        order() {
          return builder;
        },
        async maybeSingle() {
          return handler({ table, op: 'select', select: selectExpr, filters });
        },
        async limit(n: number) {
          return handler({ table, op: 'select', select: selectExpr, filters, limit: n });
        },
      };
      return builder;
    },
  };
  return client as unknown as RateSupabaseClient;
}

function makeArenaItemSyncClient(handler: (call: RecordedCall) => unknown): RateSupabaseClient {
  const client = {
    from(table: string) {
      const filters: FilterOp[] = [];
      let selectExpr = '';
      let op: 'select' | 'update' = 'select';
      const builder = {
        select(expr: string) {
          selectExpr = expr;
          return builder;
        },
        update() {
          op = 'update';
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push(['eq', col, val]);
          return builder;
        },
        is(col: string, val: unknown) {
          filters.push(['eq', col, val]);
          return builder;
        },
        async maybeSingle() {
          return handler({ table, op, select: selectExpr, filters });
        },
        then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
          Promise.resolve()
            .then(() => handler({ table, op, select: selectExpr, filters }))
            .then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return client as unknown as RateSupabaseClient;
}

const VALID_ARENA_SPEC = parseGsmArenaHtmlToSpecs(
  `<h1 data-spec="modelname">Xiaomi 18 Pro Max</h1>
   <td data-spec="nettech">GSM / HSPA / LTE / 5G</td>
   <td data-spec="chipset">Snapdragon 8 Elite Gen 6</td>
   <td data-spec="internalmemory">256GB 12GB RAM, 512GB 16GB RAM</td>
   <td data-spec="batdescription1">Si/C 7500 mAh</td>`
);

test('merchant-review-risk: uniqueIds preserves > 50,000 items without silent truncation and fails closed above 2,000,000', () => {
  // Dense > 50,000 ids are all preserved.
  const denseCount = 50_005;
  const denseIds: string[] = new Array(denseCount);
  for (let i = 0; i < denseCount; i += 1) {
    denseIds[i] = `id-${String(i).padStart(6, '0')}`;
  }
  const uniqueDense = uniqueIds(denseIds);
  assert.equal(uniqueDense.length, denseCount);
  assert.equal(uniqueDense[0], 'id-000000');
  assert.equal(uniqueDense[denseCount - 1], 'id-050004');

  // Sparse array with valid id past index 50,000 is preserved.
  const sparseIds = new Array<string>(50_005);
  sparseIds[0] = 'first-id';
  sparseIds[50_004] = 'tail-id';
  assert.deepEqual(uniqueIds(sparseIds), ['first-id', 'tail-id']);

  // Oversized (> MAX_CATALOG_ARRAY_ITEMS = 2,000,000) fails closed by throwing.
  const oversized = new Array<string>(2_000_001);
  assert.throws(() => uniqueIds(oversized), /Catalog array exceeds maximum length 2000000/);
});

test('merchant-review-risk: fetchAllByIds and loadAndScoreMerchant preserve > 50,000 listings, peers, reviews, and masters without silent truncation', async () => {
  const analyzer = new AiReviewAnalyzer();
  const validMerchant = {
    id: 'seller-big',
    platform: 'shopee',
    is_official: false,
    follower_count: 100,
  };

  // 1. Dense > 50,000 reviews paginated through fetchAllByIds are all counted (no silent 50k cap).
  const totalReviews = 50_005;
  const pageSize = 1000;
  const reviewsDb = makeMerchantRiskClient(call => {
    if (call.table === 'merchants') {
      return { data: validMerchant, error: null, status: 200 };
    }
    if (call.table === 'products' && call.filters.some(([, col]) => col === 'merchant_id')) {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return {
        data: [
          {
            id: 'prod-1',
            merchant_id: 'seller-big',
            cluster_id: 'clus-1',
            price_current: 5_000_000,
          },
        ],
        error: null,
        status: 200,
      };
    }
    if (call.table === 'products') {
      return { data: [], error: null, status: 200 };
    }
    if (call.table === 'reviews') {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      const start = gtFilter ? Number(String(gtFilter[2]).slice(4)) + 1 : 0;
      if (start >= totalReviews) {
        return { data: [], error: null, status: 200 };
      }
      const end = Math.min(start + pageSize, totalReviews);
      const batch = [];
      for (let i = start; i < end; i += 1) {
        batch.push({
          id: `rev-${String(i).padStart(6, '0')}`,
          product_id: 'prod-1',
          rating_star: 5,
          comment: 'Great product',
          review_flags: {
            verdict: 'authentic',
            flag_category: 'authentic',
            include_in_rating: true,
          },
        });
      }
      return { data: batch, error: null, status: 200 };
    }
    if (call.table === 'master_products') {
      return { data: [], error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  });

  let capturedReviewResultsCount = 0;
  let capturedRawReviewsCount = 0;
  let capturedTailReviewId = '';
  const capturingAnalyzer = {
    evaluateMerchantRisk(input: Parameters<AiReviewAnalyzer['evaluateMerchantRisk']>[0]) {
      capturedReviewResultsCount = input.reviewResults.length;
      capturedRawReviewsCount = input.rawReviews?.length ?? 0;
      capturedTailReviewId = input.reviewResults[input.reviewResults.length - 1]?.review_id ?? '';
      return analyzer.evaluateMerchantRisk(input);
    },
  } as unknown as AiReviewAnalyzer;

  const bigReviewScore = await loadAndScoreMerchant(reviewsDb, capturingAnalyzer, 'seller-big');
  assert.ok(bigReviewScore);
  assert.equal(capturedReviewResultsCount, totalReviews);
  assert.equal(capturedRawReviewsCount, totalReviews);
  assert.equal(capturedTailReviewId, 'rev-050004');

  // 2. Sparse > 50,000 listings and peers (with empty masters) preserve tail entries past index 50,000.
  const sparseListings = new Array<unknown>(50_005);
  sparseListings[50_004] = {
    id: 'prod-tail',
    merchant_id: 'seller-big',
    cluster_id: 'clus-tail',
    price_current: 4_000_000,
  };

  const sparsePeers = new Array<unknown>(50_005);
  sparsePeers[50_004] = {
    id: 'peer-tail',
    merchant_id: 'official-peer',
    cluster_id: 'clus-tail',
    price_current: 12_000_000,
    merchants: { is_official: true },
  };

  let seenListingChunk = false;
  let seenClusterChunk = false;
  let capturedPeerCanonicalFloor: number | undefined;
  const peerCapturingAnalyzer = {
    evaluateMerchantRisk(input: Parameters<AiReviewAnalyzer['evaluateMerchantRisk']>[0]) {
      capturedPeerCanonicalFloor = input.canonicalMinPrice;
      return analyzer.evaluateMerchantRisk(input);
    },
  } as unknown as AiReviewAnalyzer;

  const sparsePeerDb = makeMerchantRiskClient(call => {
    if (call.table === 'merchants') {
      return { data: validMerchant, error: null, status: 200 };
    }
    if (call.table === 'products' && call.filters.some(([, col]) => col === 'merchant_id')) {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return { data: sparseListings, error: null, status: 200 };
    }
    if (call.table === 'products' && call.filters.some(([, col]) => col === 'cluster_id')) {
      seenClusterChunk = true;
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return { data: sparsePeers, error: null, status: 200 };
    }
    if (call.table === 'reviews') {
      seenListingChunk = true;
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return {
        data: [
          {
            id: 'rev-tail',
            product_id: 'prod-tail',
            rating_star: 5,
            comment: 'Good',
            review_flags: {
              verdict: 'authentic',
              flag_category: 'authentic',
              include_in_rating: true,
            },
          },
        ],
        error: null,
        status: 200,
      };
    }
    return { data: [], error: null, status: 200 };
  });

  const sparsePeerScore = await loadAndScoreMerchant(
    sparsePeerDb,
    peerCapturingAnalyzer,
    'seller-big'
  );
  assert.ok(sparsePeerScore);
  assert.equal(seenListingChunk, true);
  assert.equal(seenClusterChunk, true);
  assert.equal(sparsePeerScore.risk.total_reviews, 1);
  assert.equal(capturedPeerCanonicalFloor, 12_000_000);
  assert.equal(sparsePeerScore.risk.price_anomaly_detected, true);

  // 3. Sparse > 50,000 masters (with empty peers) independently preserve tail entries past index 50,000.
  const sparseMasters = new Array<unknown>(50_005);
  sparseMasters[50_004] = {
    id: 'clus-tail',
    min_price: 15_000_000,
  };
  let capturedMasterCanonicalFloor: number | undefined;
  const masterCapturingAnalyzer = {
    evaluateMerchantRisk(input: Parameters<AiReviewAnalyzer['evaluateMerchantRisk']>[0]) {
      capturedMasterCanonicalFloor = input.canonicalMinPrice;
      return analyzer.evaluateMerchantRisk(input);
    },
  } as unknown as AiReviewAnalyzer;

  const sparseMasterDb = makeMerchantRiskClient(call => {
    if (call.table === 'merchants') {
      return { data: validMerchant, error: null, status: 200 };
    }
    if (call.table === 'products' && call.filters.some(([, col]) => col === 'merchant_id')) {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return { data: sparseListings, error: null, status: 200 };
    }
    if (call.table === 'products' && call.filters.some(([, col]) => col === 'cluster_id')) {
      return { data: [], error: null, status: 200 };
    }
    if (call.table === 'reviews') {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return {
        data: [
          {
            id: 'rev-tail',
            product_id: 'prod-tail',
            rating_star: 5,
            comment: 'Good',
            review_flags: {
              verdict: 'authentic',
              flag_category: 'authentic',
              include_in_rating: true,
            },
          },
        ],
        error: null,
        status: 200,
      };
    }
    if (call.table === 'master_products') {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (gtFilter) return { data: [], error: null, status: 200 };
      return { data: sparseMasters, error: null, status: 200 };
    }
    return { data: [], error: null, status: 200 };
  });

  const sparseMasterScore = await loadAndScoreMerchant(
    sparseMasterDb,
    masterCapturingAnalyzer,
    'seller-big'
  );
  assert.ok(sparseMasterScore);
  assert.equal(sparseMasterScore.risk.total_reviews, 1);
  assert.equal(capturedMasterCanonicalFloor, 15_000_000);
  assert.equal(sparseMasterScore.risk.price_anomaly_detected, true);
});

test('merchant-review-risk: loadAndScoreMerchant fails closed when listings, peers, reviews, or masters exceed 2,000,000', async () => {
  const analyzer = new AiReviewAnalyzer();
  const validMerchant = {
    id: 'seller-1',
    platform: 'shopee',
    is_official: false,
    follower_count: 10,
  };
  const validProduct = {
    id: 'prod-1',
    merchant_id: 'seller-1',
    cluster_id: 'clus-1',
    price_current: 5_000_000,
  };

  for (const target of ['listings', 'peers', 'reviews', 'masters'] as const) {
    const db = makeMerchantRiskClient(call => {
      const gtFilter = call.filters.find(([op]) => op === 'gt');
      if (call.table === 'merchants') {
        return { data: validMerchant, error: null, status: 200 };
      }
      if (call.table === 'products' && call.filters.some(([, col]) => col === 'merchant_id')) {
        if (gtFilter) return { data: [], error: null, status: 200 };
        return {
          data: target === 'listings' ? new Array<unknown>(2_000_001) : [validProduct],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'products' && call.filters.some(([, col]) => col === 'cluster_id')) {
        if (gtFilter) return { data: [], error: null, status: 200 };
        return {
          data: target === 'peers' ? new Array<unknown>(2_000_001) : [],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'reviews') {
        if (gtFilter) return { data: [], error: null, status: 200 };
        return {
          data: target === 'reviews' ? new Array<unknown>(2_000_001) : [],
          error: null,
          status: 200,
        };
      }
      if (call.table === 'master_products') {
        if (gtFilter) return { data: [], error: null, status: 200 };
        return {
          data: target === 'masters' ? new Array<unknown>(2_000_001) : [],
          error: null,
          status: 200,
        };
      }
      return { data: [], error: null, status: 200 };
    });

    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      /Catalog array exceeds maximum length 2000000/,
      `expected oversized ${target} array to fail closed`
    );
  }
});

test('merchant-review-risk: loadAndScoreMerchant treats ONLY data === null as not-found and rejects non-plain or id-less maybeSingle payloads', async () => {
  const analyzer = new AiReviewAnalyzer();

  // Valid not-found: data === null returns null.
  for (const envelope of [
    { data: null, error: null, status: 200 },
    { data: null, error: null },
  ]) {
    const db = makeMerchantRiskClient(() => envelope);
    assert.equal(await loadAndScoreMerchant(db, analyzer, 'seller-1'), null);
  }

  // Non-null malformed data values MUST throw (never silently return null).
  const malformedDataCases: ReadonlyArray<{ label: string; data: () => unknown }> = [
    { label: 'undefined', data: () => undefined },
    { label: 'array []', data: () => [] },
    { label: 'string', data: () => 'bad' },
    { label: 'number', data: () => 123 },
    { label: 'boolean true', data: () => true },
    { label: 'boolean false', data: () => false },
    { label: 'Date instance', data: () => new Date() },
    { label: 'Map instance', data: () => new Map() },
    { label: 'revoked Proxy', data: () => makeRevokedProxy({}) },
    { label: 'plain object missing id', data: () => ({}) },
    { label: 'plain object empty id', data: () => ({ id: '' }) },
    { label: 'plain object whitespace id', data: () => ({ id: '   ' }) },
    { label: 'plain object non-string id', data: () => ({ id: 42 }) },
    { label: 'plain object unsafe id __proto__', data: () => ({ id: '__proto__' }) },
    { label: 'plain object control-char id', data: () => ({ id: 'seller-\u0000' }) },
  ];

  for (const { label, data } of malformedDataCases) {
    const db = makeMerchantRiskClient(() => ({ data: data(), error: null, status: 200 }));
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      /merchants: PostgREST returned a malformed response envelope/,
      `expected rejection for malformed merchant data (${label})`
    );
  }

  // Throwing getter on merchant.id fails closed without leaking getter error message.
  const throwingIdDb = makeMerchantRiskClient(() => ({
    data: withThrowingGetter({}, 'id'),
    error: null,
    status: 200,
  }));
  await assert.rejects(
    () => loadAndScoreMerchant(throwingIdDb, analyzer, 'seller-1'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /merchants: PostgREST returned a malformed response envelope/);
      assert.equal(err.message.includes(SECRET_TOKEN), false);
      return true;
    }
  );

  // Inherited Object.prototype.id does NOT satisfy own valid merchant id.
  await withPollutedProtoProp('id', 'seller-1', async () => {
    const db = makeMerchantRiskClient(() => ({ data: {}, error: null, status: 200 }));
    await assert.rejects(
      () => loadAndScoreMerchant(db, analyzer, 'seller-1'),
      /merchants: PostgREST returned a malformed response envelope/
    );
  });
});

test('arena-spec-syncer: syncArenaSpecsToItem treats ONLY data === null as item_missing and rejects non-plain or id-less maybeSingle payloads', async () => {
  // Valid not-found: data === null returns item_missing.
  for (const envelope of [
    { data: null, error: null, status: 200 },
    { data: null, error: null },
  ]) {
    const db = makeArenaItemSyncClient(() => envelope);
    const res = await syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' });
    assert.equal(res.status, 'item_missing');
  }

  // Non-null malformed data values MUST throw (never silently return item_missing).
  const malformedDataCases: ReadonlyArray<{ label: string; data: () => unknown }> = [
    { label: 'undefined', data: () => undefined },
    { label: 'array []', data: () => [] },
    { label: 'string', data: () => 'bad' },
    { label: 'number', data: () => 123 },
    { label: 'boolean true', data: () => true },
    { label: 'boolean false', data: () => false },
    { label: 'Date instance', data: () => new Date() },
    { label: 'Map instance', data: () => new Map() },
    { label: 'revoked Proxy', data: () => makeRevokedProxy({}) },
    { label: 'plain object missing id', data: () => ({ specifications: {} }) },
    { label: 'plain object empty id', data: () => ({ id: '', specifications: {} }) },
    { label: 'plain object whitespace id', data: () => ({ id: '   ', specifications: {} }) },
    { label: 'plain object non-string id', data: () => ({ id: 123, specifications: {} }) },
    { label: 'plain object unsafe id __proto__', data: () => ({ id: '__proto__' }) },
    { label: 'plain object control-char id', data: () => ({ id: 'item-\u0000' }) },
  ];

  for (const { label, data } of malformedDataCases) {
    const db = makeArenaItemSyncClient(() => ({ data: data(), error: null, status: 200 }));
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      /Failed to look up Item xiaomi:18-pro-max: PostgREST returned a malformed response envelope/,
      `expected rejection for malformed item data (${label})`
    );
  }

  // Throwing getter on item.id fails closed without leaking getter error message.
  const throwingIdDb = makeArenaItemSyncClient(() => ({
    data: withThrowingGetter({}, 'id'),
    error: null,
    status: 200,
  }));
  await assert.rejects(
    () => syncArenaSpecsToItem(throwingIdDb, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(
        err.message,
        /Failed to look up Item xiaomi:18-pro-max: PostgREST returned a malformed response envelope/
      );
      assert.equal(err.message.includes(SECRET_TOKEN), false);
      return true;
    }
  );

  // Inherited Object.prototype.id does NOT satisfy own valid item id.
  await withPollutedProtoProp('id', 'item-x18', async () => {
    const db = makeArenaItemSyncClient(() => ({
      data: { specifications: {} },
      error: null,
      status: 200,
    }));
    await assert.rejects(
      () => syncArenaSpecsToItem(db, VALID_ARENA_SPEC, { key: 'xiaomi:18-pro-max' }),
      /Failed to look up Item xiaomi:18-pro-max: PostgREST returned a malformed response envelope/
    );
  });
});
