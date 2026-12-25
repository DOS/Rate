import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  getMerchantsList,
  RateDataUnavailableError,
  resetRateClientForTests,
} from '../rate-api';

const originalFetch = globalThis.fetch;
const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const prevSupabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

function setupStubEnv(): void {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-anon-key';
  resetRateClientForTests();
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (prevSupabaseUrl === undefined) {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  } else {
    process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
  }
  if (prevSupabaseKey === undefined) {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  } else {
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupabaseKey;
  }
  resetRateClientForTests();
});

interface MockMerchantRow {
  id: string;
  platform: string;
  platform_shop_id: string;
  name: string;
  slug: string;
  url: string;
  is_official: boolean | null;
  rating_star: number;
  follower_count: number | null;
  location: string;
  risk_score: number | null;
  review_risk_score: number;
  review_risk_breakdown: Record<string, unknown>;
  metadata: Record<string, unknown>;
  updated_at: string;
}

function makeMerchantId(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `48680000-0000-4000-8000-${hex}`;
}

function makeMerchantRow(
  index: number,
  overrides: Partial<MockMerchantRow> = {}
): MockMerchantRow {
  return {
    id: makeMerchantId(index),
    platform: 'shopee',
    platform_shop_id: `shop-${String(index).padStart(5, '0')}`,
    name: `Merchant ${index}`,
    slug: `merchant-${index}`,
    url: `https://shopee.vn/shop/${index}`,
    is_official: index % 2 === 0,
    rating_star: 4.8,
    follower_count: 100_000 - index,
    location: 'HCM',
    risk_score: null,
    review_risk_score: 5,
    review_risk_breakdown: { total_reviews: 20, authentic_count: 20 },
    metadata: {},
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function parseInFilterValues(query: string, column: string): string[] | null {
  const match = query.match(
    new RegExp(`(?:^|[?&])${column}=in\\.\\(([^)]*)\\)(?:&|$)`)
  );
  if (!match) return null;
  return (match[1] ?? '')
    .split(',')
    .map((v) => v.replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function sortMerchantsSqlOrder(
  rows: readonly MockMerchantRow[]
): MockMerchantRow[] {
  return [...rows].sort((a, b) => {
    const off = Number(b.is_official === true) - Number(a.is_official === true);
    if (off !== 0) return off;
    const af = a.follower_count ?? Number.NEGATIVE_INFINITY;
    const bf = b.follower_count ?? Number.NEGATIVE_INFINITY;
    if (bf !== af) {
      return bf - af;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function installPostgrestMerchantMock(
  allMerchants: readonly MockMerchantRow[],
  options: {
    maxRowsCap?: number;
    failMerchantPageAtOffset?: number;
    returnPgrst103PastEnd?: boolean;
  } = {}
) {
  const maxRowsCap = options.maxRowsCap ?? 1000;
  const merchantRequests: Array<{
    query: string;
    offset: number;
    end: number;
    requestedCount: number;
    idInValues: string[] | null;
    shopIdInValues: string[] | null;
  }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    const table = url.pathname.replace('/rest/v1/', '');
    const query = decodeURIComponent(url.search);
    const headers = new Headers(init?.headers);
    const range = headers.get('range') ?? '';
    const [rawStart, rawEnd] = range.split('-');
    const offset = Number(rawStart || url.searchParams.get('offset') || 0);
    const rawLimitParam = url.searchParams.get('limit');
    const end =
      rawEnd !== undefined && rawEnd !== ''
        ? Number(rawEnd)
        : rawLimitParam !== null && rawLimitParam !== ''
          ? offset + Number(rawLimitParam) - 1
          : offset + 999;
    const requestedCount = Math.max(0, end - offset + 1);

    if (table === 'merchants') {
      const idInValues = parseInFilterValues(query, 'id');
      const shopIdInValues = parseInFilterValues(query, 'platform_shop_id');
      merchantRequests.push({
        query,
        offset,
        end,
        requestedCount,
        idInValues,
        shopIdInValues,
      });

      assert.match(
        query,
        /order=is_official\.desc\.nullslast,follower_count\.desc\.nullslast,id\.asc/,
        'merchants query must include nullslast and deterministic id.asc tiebreak'
      );

      if (
        options.failMerchantPageAtOffset !== undefined &&
        offset >= options.failMerchantPageAtOffset
      ) {
        return new Response(
          JSON.stringify({
            code: '57014',
            message: 'canceling statement due to statement timeout',
          }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }

      let filtered = sortMerchantsSqlOrder(allMerchants);
      if (idInValues) {
        const set = new Set(idInValues);
        filtered = filtered.filter((m) => set.has(m.id));
      }
      if (shopIdInValues) {
        const set = new Set(shopIdInValues);
        filtered = filtered.filter((m) => set.has(m.platform_shop_id));
      }

      if (
        options.returnPgrst103PastEnd &&
        offset >= filtered.length &&
        offset > 0
      ) {
        return new Response(
          JSON.stringify({
            code: 'PGRST103',
            message: 'Requested range not satisfiable',
          }),
          { status: 416, headers: { 'content-type': 'application/json' } }
        );
      }

      // Enforce strict PostgREST max-rows cap (1000) per request.
      const effectiveLimit = Math.min(maxRowsCap, requestedCount);
      const slice = filtered.slice(offset, offset + effectiveLimit);
      return new Response(JSON.stringify(slice), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Empty downstream hydration tables (products, trust view, bait rpc).
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  return { merchantRequests };
}

describe('DOS/Rate#4868: getMerchantsList directLimit pagination and .in() chunking', () => {
  it('paginates directLimit > 1000 in <=1000-row slices without PostgREST truncation', async () => {
    setupStubEnv();
    const dataset = Array.from({ length: 2600 }, (_, i) =>
      makeMerchantRow(i + 1)
    );
    const { merchantRequests } = installPostgrestMerchantMock(dataset, {
      maxRowsCap: 1000,
    });

    const result = await getMerchantsList({ limit: 2350 });

    assert.equal(result.length, 2350);
    assert.equal(
      new Set(result.map((m) => m.id)).size,
      2350,
      'all returned merchant ids must be unique'
    );
    assert.deepEqual(
      merchantRequests.map((r) => [r.offset, r.end]),
      [
        [0, 999],
        [1000, 1999],
        [2000, 2349],
      ]
    );
    const expectedOrder = sortMerchantsSqlOrder(dataset)
      .slice(0, 2350)
      .map((m) => m.id);
    assert.deepEqual(
      result.map((m) => m.id),
      expectedOrder
    );
  });

  it('stops on a short page and handles PGRST103 cleanly when directLimit exceeds row count', async () => {
    setupStubEnv();
    const shortDataset = Array.from({ length: 1450 }, (_, i) =>
      makeMerchantRow(i + 1)
    );
    const shortMock = installPostgrestMerchantMock(shortDataset, {
      maxRowsCap: 1000,
    });
    const shortResult = await getMerchantsList({ limit: 2500 });
    assert.equal(shortResult.length, 1450);
    assert.deepEqual(
      shortMock.merchantRequests.map((r) => [r.offset, r.end]),
      [
        [0, 999],
        [1000, 1999],
      ]
    );

    const exactMultipleDataset = Array.from({ length: 2000 }, (_, i) =>
      makeMerchantRow(i + 1)
    );
    const exactMock = installPostgrestMerchantMock(exactMultipleDataset, {
      maxRowsCap: 1000,
      returnPgrst103PastEnd: true,
    });
    const exactResult = await getMerchantsList({ limit: 2500 });
    assert.equal(exactResult.length, 2000);
    assert.deepEqual(
      exactMock.merchantRequests.map((r) => [r.offset, r.end]),
      [
        [0, 999],
        [1000, 1999],
        [2000, 2499],
      ]
    );
  });

  it('fails closed on mid-pagination DB errors for directLimit > 1000', async () => {
    setupStubEnv();
    const dataset = Array.from({ length: 1500 }, (_, i) =>
      makeMerchantRow(i + 1)
    );
    installPostgrestMerchantMock(dataset, {
      maxRowsCap: 1000,
      failMerchantPageAtOffset: 1000,
    });

    const originalConsoleError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(
        () => getMerchantsList({ limit: 1500 }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    } finally {
      console.error = originalConsoleError;
    }
  });

  it('chunks sanitizedIds (>200) within IN_FILTER_CHUNK_SIZE and preserves global sort + directLimit', async () => {
    setupStubEnv();
    // Place highest-follower official merchants in the final chunk to prove
    // global re-sorting across chunks works before directLimit slicing.
    const dataset = Array.from({ length: 340 }, (_, i) =>
      makeMerchantRow(i + 1, {
        is_official: i >= 300,
        follower_count: i + 1,
      })
    );
    const { merchantRequests } = installPostgrestMerchantMock(dataset, {
      maxRowsCap: 1000,
    });
    const allIds = dataset.map((m) => m.id);

    const fullResult = await getMerchantsList({ ids: allIds });
    assert.equal(fullResult.length, 340);
    assert.ok(merchantRequests.length >= 3, '340 ids must be chunked');
    for (const req of merchantRequests) {
      assert.ok(req.idInValues && req.idInValues.length <= 150);
    }
    assert.deepEqual(
      fullResult.map((m) => m.id),
      sortMerchantsSqlOrder(dataset).map((m) => m.id)
    );

    merchantRequests.length = 0;
    const limitedResult = await getMerchantsList({ ids: allIds, limit: 25 });
    assert.equal(limitedResult.length, 25);
    for (const req of merchantRequests) {
      assert.ok(req.idInValues && req.idInValues.length <= 150);
    }
    assert.deepEqual(
      limitedResult.map((m) => m.id),
      sortMerchantsSqlOrder(dataset)
        .slice(0, 25)
        .map((m) => m.id),
      'directLimit across chunked ids must return global top 25, not chunk-1 top 25'
    );
  });

  it('chunks sanitizedPlatformShopIds (>200) and preserves AND semantics when combined with large sanitizedIds', async () => {
    setupStubEnv();
    const dataset = Array.from({ length: 360 }, (_, i) =>
      makeMerchantRow(i + 1, {
        is_official: i % 5 === 0,
        follower_count: (i + 1) * 10,
      })
    );
    const { merchantRequests } = installPostgrestMerchantMock(dataset, {
      maxRowsCap: 1000,
    });

    // 1. Large platformShopIds alone (>200).
    const allShopIds = dataset.map((m) => m.platform_shop_id);
    const byShopIds = await getMerchantsList({ platformShopIds: allShopIds });
    assert.equal(byShopIds.length, 360);
    assert.ok(merchantRequests.length >= 3);
    for (const req of merchantRequests) {
      assert.ok(req.shopIdInValues && req.shopIdInValues.length <= 150);
    }

    // 2. Combined large ids (220 items) AND large platformShopIds (260 items)
    // with partial overlap (indices 100..219 -> 120 matching rows) + directLimit.
    merchantRequests.length = 0;
    const idsSubset = dataset.slice(0, 220).map((m) => m.id);
    const shopIdsSubset = dataset
      .slice(100, 360)
      .map((m) => m.platform_shop_id);

    const combined = await getMerchantsList({
      ids: idsSubset,
      platformShopIds: shopIdsSubset,
      limit: 50,
    });
    assert.ok(merchantRequests.length >= 2);
    for (const req of merchantRequests) {
      if (req.idInValues) {
        assert.ok(req.idInValues.length <= 150);
      }
      if (req.shopIdInValues) {
        assert.ok(req.shopIdInValues.length <= 150);
      }
    }
    const expectedOverlap = sortMerchantsSqlOrder(dataset.slice(100, 220))
      .slice(0, 50)
      .map((m) => m.id);
    assert.deepEqual(
      combined.map((m) => m.id),
      expectedOverlap,
      'combined large ids + platformShopIds must apply AND semantics before directLimit'
    );

    // 3. Reverse sizes (platformShopIds smaller than ids, both >150).
    merchantRequests.length = 0;
    const largeIds = dataset.slice(0, 320).map((m) => m.id);
    const smallerLargeShopIds = dataset
      .slice(140, 360)
      .map((m) => m.platform_shop_id);
    const combinedReverse = await getMerchantsList({
      ids: largeIds,
      platformShopIds: smallerLargeShopIds,
    });
    for (const req of merchantRequests) {
      if (req.idInValues) {
        assert.ok(req.idInValues.length <= 150);
      }
      if (req.shopIdInValues) {
        assert.ok(req.shopIdInValues.length <= 150);
      }
    }
    assert.deepEqual(
      combinedReverse.map((m) => m.id),
      sortMerchantsSqlOrder(dataset.slice(140, 320)).map((m) => m.id)
    );

    // 4. Combined ids (100) + platformShopIds (100) where each <=150 but sum
    // >150 still keeps total .in() items per GET request <=150.
    merchantRequests.length = 0;
    const midIds = dataset.slice(0, 100).map((m) => m.id);
    const midShopIds = dataset.slice(50, 150).map((m) => m.platform_shop_id);
    const combinedMid = await getMerchantsList({
      ids: midIds,
      platformShopIds: midShopIds,
    });
    for (const req of merchantRequests) {
      const totalIn =
        (req.idInValues?.length ?? 0) + (req.shopIdInValues?.length ?? 0);
      assert.ok(
        totalIn <= 150,
        `total .in() filter values (${totalIn}) must stay <= 150`
      );
    }
    assert.deepEqual(
      combinedMid.map((m) => m.id),
      sortMerchantsSqlOrder(dataset.slice(50, 100)).map((m) => m.id)
    );
  });

  it('orders NULL follower_count/is_official last consistently across chunked directLimit queries', async () => {
    setupStubEnv();
    const dataset = Array.from({ length: 220 }, (_, i) =>
      makeMerchantRow(i + 1, {
        is_official: i < 160 ? null : true,
        follower_count: i < 160 ? null : 500 + i,
      })
    );
    installPostgrestMerchantMock(dataset, { maxRowsCap: 1000 });
    const top10 = await getMerchantsList({
      ids: dataset.map((m) => m.id),
      limit: 10,
    });
    assert.equal(top10.length, 10);
    assert.deepEqual(
      top10.map((m) => m.id),
      sortMerchantsSqlOrder(dataset)
        .slice(0, 10)
        .map((m) => m.id),
      'NULL rows must sort last so high-follower official merchants win chunked directLimit'
    );
  });
});
