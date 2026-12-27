import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { RateSchemaClient } from '@/lib/rate-api';
import type { BusinessesClient } from '@/server/rate/businesses';

Object.assign(globalThis, { AsyncLocalStorage });

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a24968';
const PLACE_MASTER_ID = '11111111-1111-4111-8111-111111114968';
const PLACE_MASTER_ID_MISSING = '22222222-2222-4222-8222-222222224968';
const BIZ_ID = '33333333-3333-4333-8333-333333334968';
const BIZ_ORG_ITEM_ID = '44444444-4444-4444-8444-444444444968';

const PLACE_MASTER_ROW = {
  id: PLACE_MASTER_ID,
  item_id: null,
  slug: 'katinat-dong-khoi-wave118',
  name: 'Katinat Dong Khoi',
  brand: 'Katinat',
  model: 'Katinat Dong Khoi',
  category_id: null,
  status: 'published',
  entity_type: 'place',
  rating_score: 4.5,
  user_rating_weighted: 4.5,
  average_rating: 4.5,
  expert_rating: null,
  total_reviews: 24,
  authentic_review_count: 20,
  min_price: 55_000,
  max_price: 89_000,
  merchant_count: 0,
  metadata: { category_slug: 'cafes' },
  specifications: {},
  key_specs: {},
  thumbnail: null,
  images: [],
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
};

const PLACE_MASTER_ROW_MISSING = {
  ...PLACE_MASTER_ROW,
  id: PLACE_MASTER_ID_MISSING,
  slug: 'katinat-absent-place-wave118',
  name: 'Katinat Absent Place',
};

const VALID_PLACE_DETAIL_ROW = {
  master_id: PLACE_MASTER_ID,
  place_key: 'vn:hcm:katinat-dong-khoi-wave118',
  branch_group_key: 'katinat-chain-wave118',
  geo_lat: 10.7769,
  geo_lng: 106.7009,
  geohash7: 'w3gv123',
  address: '101 Dong Khoi, Quan 1',
  province_code: 'ho-chi-minh',
  district_code: 'quan-1',
  price_min: 55_000,
  price_max: 89_000,
  price_tier: '$$',
  price_unit: 'vnd_per_person',
  opening_hours: '07:00-22:30',
  phone: '+84 28 3823 6688',
  website: 'https://katinat.vn',
  cuisine: 'Coffee & Tea',
  star_rating: 4.5,
  overture_confidence: 0.91,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-20T00:00:00.000Z',
};

const BUSINESS_ROW = {
  id: BIZ_ID,
  slug: 'cellphones-wave118',
  name: 'CellphoneS Wave 118',
  legal_name: 'Cong ty TNHH CellphoneS Wave 118',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: [],
  logo_url: null,
  description: 'Authorized electronics retail chain in Vietnam.',
  verification_status: 'verified',
  approved_listing_count: 100,
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-10T00:00:00.000Z',
};

const HUNDRED_BUSINESS_LISTINGS = Array.from({ length: 100 }, (_, idx) => ({
  id: `55555555-5555-4555-8555-${String(idx + 1).padStart(12, '0')}`,
  business_id: BIZ_ID,
  item_id: idx === 0 ? BIZ_ORG_ITEM_ID : null,
  master_product_id: null,
  merchant_id: null,
  listing_kind: idx === 0 ? 'organization' : 'product',
  relationship_role: 'owner',
  title: `CellphoneS Listing ${idx + 1}`,
  category_slug: idx === 0 ? 'chains' : 'smartphones',
  summary: 'Approved business listing',
  website_url: 'https://cellphones.com.vn',
  address: null,
  province: null,
  price_vnd: null,
  status: 'approved',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-10T00:00:00.000Z',
}));

const BUSINESS_ITEM_ROW = {
  id: BIZ_ORG_ITEM_ID,
  slug: 'cellphones-wave118',
  name: 'CellphoneS Wave 118',
  entity_type: 'organization',
  category_id: null,
  thumbnail: null,
  average_rating: 4.6,
  user_rating_weighted: 4.6,
  authentic_review_count: 120,
  total_reviews: 130,
  min_price: null,
};

interface CacheTrace {
  sets: Array<{ cacheKey: string; value: unknown }>;
  store: Map<string, unknown>;
}

async function withStubIncrementalCache(
  fn: (trace: CacheTrace) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const trace: CacheTrace = {
    sets: [],
    store: new Map<string, unknown>(),
  };

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      if (!trace.store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(trace.store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        const parsed: unknown = JSON.parse(rawBody);
        trace.sets.push({ cacheKey, value: parsed });
        trace.store.set(cacheKey, parsed);
      }
    },
  };

  try {
    await fn(trace);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

function makeThrowingGetterEnvelope(prop: 'status' | 'error' | 'data'): object {
  const obj: Record<string, unknown> = { data: null, error: null, status: 200 };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeOriginEvidenceClient(response: unknown): RateSchemaClient {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    maybeSingle: () => Promise.resolve(response),
  };
  return {
    from: () => builder,
  } as unknown as RateSchemaClient;
}

function makeMarkdownPlaceClient(
  getPlaceDetailResponse: (masterId: string) => unknown
): RateSchemaClient {
  return {
    from(table: string) {
      const eqFilters = new Map<string, unknown>();
      const resolveQuery = (single: boolean) => {
        if (table === 'place_details') {
          const id = String(eqFilters.get('master_id') ?? '');
          return Promise.resolve(getPlaceDetailResponse(id));
        }
        if (table === 'master_products') {
          const slug = eqFilters.get('slug');
          const row =
            slug === PLACE_MASTER_ROW.slug
              ? PLACE_MASTER_ROW
              : slug === PLACE_MASTER_ROW_MISSING.slug
                ? PLACE_MASTER_ROW_MISSING
                : null;
          return Promise.resolve({
            data: single ? row : row ? [row] : [],
            error: null,
            status: 200,
          });
        }
        if (table === 'items') {
          return Promise.resolve({
            data: single ? null : [],
            error: null,
            status: 200,
          });
        }
        if (table === 'reviews' || table === 'categories') {
          return Promise.resolve({
            data: single ? null : [],
            error: null,
            status: 200,
          });
        }
        return Promise.resolve({
          data: single ? null : [],
          error: null,
          status: 200,
        });
      };

      const builder: Record<string, unknown> = {
        select: () => builder,
        eq(col: string, val: unknown) {
          eqFilters.set(col, val);
          return builder;
        },
        neq: () => builder,
        gt: () => builder,
        gte: () => builder,
        lt: () => builder,
        lte: () => builder,
        like: () => builder,
        ilike: () => builder,
        in: () => builder,
        is: () => builder,
        not: () => builder,
        or: () => builder,
        filter: () => builder,
        contains: () => builder,
        overlaps: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        single: () => resolveQuery(true),
        maybeSingle: () => resolveQuery(true),
        then: <TResult1 = unknown>(
          onfulfilled?:
            ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?:
            ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
        ) => resolveQuery(false).then(onfulfilled, onrejected),
      };
      return builder;
    },
    rpc: () => Promise.resolve({ data: [], error: null, status: 200 }),
  } as unknown as RateSchemaClient;
}

function makeBusinessOgClient(headCountResponse: unknown): BusinessesClient {
  return {
    schema: () => ({
      from: (table: string) => {
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let headCountMode = false;
        const execute = () => {
          const source: Array<Record<string, unknown>> =
            table === 'businesses'
              ? [BUSINESS_ROW]
              : table === 'business_listings'
                ? HUNDRED_BUSINESS_LISTINGS
                : table === 'items'
                  ? [BUSINESS_ITEM_ROW]
                  : [];
          return source.filter((row) => filters.every((fn) => fn(row)));
        };

        const builder: Record<string, unknown> = {
          select(_cols?: string, opts?: { count?: string; head?: boolean }) {
            if (opts?.head === true && opts?.count === 'exact') {
              headCountMode = true;
            }
            return builder;
          },
          eq(col: string, val: unknown) {
            filters.push((row) => row[col] === val);
            return builder;
          },
          in(col: string, vals: readonly unknown[]) {
            filters.push((row) => vals.includes(row[col]));
            return builder;
          },
          order: () => builder,
          limit: (n: number) => {
            const rows = execute();
            return Promise.resolve({
              data: rows.slice(0, n),
              count: rows.length,
              error: null,
              status: 200,
            });
          },
          range: (from: number, to: number) => {
            const rows = execute();
            return Promise.resolve({
              data: rows.slice(from, to + 1),
              count: rows.length,
              error: null,
              status: 200,
            });
          },
          maybeSingle: () =>
            Promise.resolve({
              data: execute()[0] ?? null,
              error: null,
              status: 200,
            }),
          then: <TResult1 = unknown>(
            onfulfilled?:
              ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
            onrejected?:
              ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
          ) => {
            if (table === 'business_listings' && headCountMode) {
              return Promise.resolve(headCountResponse).then(
                onfulfilled,
                onrejected
              );
            }
            const rows = execute();
            return Promise.resolve({
              data: rows,
              count: rows.length,
              error: null,
              status: 200,
            }).then(onfulfilled, onrejected);
          },
        };
        return builder;
      },
    }),
  } as unknown as BusinessesClient;
}

afterEach(async () => {
  const { resetRateClientForTests, setRateClientForTests } =
    await import('@/lib/rate-api');
  const { resetBusinessesTestOverrides } =
    await import('@/server/rate/businesses');
  setRateClientForTests(null);
  resetRateClientForTests();
  resetBusinessesTestOverrides();
});

describe('origin-evidence, markdown, and OG 5xx envelope guards (DOS/Rate#4968)', () => {
  it('GET /api/v1/rate/origin-evidence/[uid] returns 503 on gateway 502/503 envelopes and 500 on malformed envelopes (both with Cache-Control: no-store, never 404)', async () => {
    const { NextRequest } = await import('next/server');
    const { setRateClientForTests } = await import('@/lib/rate-api');
    const originEvidenceRoute = await import('../origin-evidence/[uid]/route');
    const failClosedCases: Array<{
      label: string;
      response: unknown;
      expectedStatus: 500 | 503;
    }> = [
      {
        label: 'error-less 503',
        response: { data: null, error: null, status: 503 },
        expectedStatus: 503,
      },
      {
        label: 'error-less string 502',
        response: { data: null, error: null, status: '502' },
        expectedStatus: 503,
      },
      {
        label: 'PGRST205 with envelope status 503',
        response: { data: null, error: { code: 'PGRST205' }, status: 503 },
        expectedStatus: 503,
      },
      {
        label: 'PGRST205 with error.status 503',
        response: {
          data: null,
          error: { code: 'PGRST205', status: 503 },
          status: 503,
        },
        expectedStatus: 503,
      },
      { label: 'null envelope', response: null, expectedStatus: 500 },
      { label: 'array envelope', response: [], expectedStatus: 500 },
      { label: 'empty envelope', response: {}, expectedStatus: 500 },
      {
        label: 'throwing getter on status',
        response: makeThrowingGetterEnvelope('status'),
        expectedStatus: 500,
      },
      {
        label: 'throwing getter on data',
        response: makeThrowingGetterEnvelope('data'),
        expectedStatus: 500,
      },
      {
        label: 'revoked proxy envelope',
        response: makeRevokedProxy(),
        expectedStatus: 500,
      },
      {
        label: 'malformed string data',
        response: { data: '<html>503</html>', error: null, status: 200 },
        expectedStatus: 500,
      },
      {
        label: 'malformed array data',
        response: { data: [], error: null, status: 200 },
        expectedStatus: 500,
      },
    ];

    for (const [idx, testCase] of failClosedCases.entries()) {
      setRateClientForTests(makeOriginEvidenceClient(testCase.response));
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
        { headers: { 'x-forwarded-for': `198.51.100.${10 + idx}` } }
      );
      const res = await originEvidenceRoute.GET(req, {
        params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
      });
      assert.equal(
        res.status,
        testCase.expectedStatus,
        `${testCase.label} must return HTTP ${testCase.expectedStatus} instead of 404`
      );
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `${testCase.label} must set Cache-Control: no-store`
      );
      if (testCase.expectedStatus === 503) {
        const body = (await res.json()) as { ok?: unknown; code?: unknown };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'SERVICE_UNAVAILABLE');
      }
    }

    // Genuine pre-rollout PGRST205 (404) and genuine not-found (200, null) still return 404 + short public cache.
    for (const [idx, response] of [
      {
        data: null,
        error: { code: 'PGRST205', message: 'Could not find the table' },
        status: 404,
      },
      { data: null, error: null, status: 200 },
    ].entries()) {
      setRateClientForTests(makeOriginEvidenceClient(response));
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json`,
        { headers: { 'x-forwarded-for': `198.51.100.${80 + idx}` } }
      );
      const res = await originEvidenceRoute.GET(req, {
        params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
      });
      assert.equal(res.status, 404);
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=120'
      );
    }
  });

  it('GET /api/v1/rate/markdown never caches null in Data Cache on place_details error-less 5xx or malformed envelopes/data', async () => {
    const { NextRequest } = await import('next/server');
    const { setRateClientForTests } = await import('@/lib/rate-api');
    const markdownRoute = await import('../markdown/route');
    const badPlaceResponses: Array<{ label: string; response: unknown }> = [
      {
        label: 'error-less 503',
        response: { data: null, error: null, status: 503 },
      },
      {
        label: 'error-less string 504',
        response: { data: null, error: null, status: '504' },
      },
      { label: 'null envelope', response: null },
      { label: 'empty envelope', response: {} },
      {
        label: 'throwing getter on status',
        response: makeThrowingGetterEnvelope('status'),
      },
      {
        label: 'malformed string data',
        response: {
          data: '<html>502 Bad Gateway</html>',
          error: null,
          status: 200,
        },
      },
      {
        label: 'malformed non-row object data',
        response: {
          data: { message: 'Service Unavailable' },
          error: null,
          status: 200,
        },
      },
    ];

    await withStubIncrementalCache(async (trace) => {
      for (const [idx, testCase] of badPlaceResponses.entries()) {
        setRateClientForTests(makeMarkdownPlaceClient(() => testCase.response));
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?path=/cafes/${PLACE_MASTER_ROW.slug}`,
          { headers: { 'x-forwarded-for': `198.51.100.${100 + idx}` } }
        );
        const res = await markdownRoute.GET(req);
        const bodyPreview = res.status === 200 ? '' : await res.clone().text();
        assert.equal(
          res.status,
          200,
          `${testCase.label} should degrade gracefully (got ${res.status}: ${bodyPreview})`
        );
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${testCase.label} must return Cache-Control: no-store`
        );
        const poisonedEntries = trace.sets.filter((entry) =>
          entry.cacheKey.includes('rate-markdown-place-detail')
        );
        assert.equal(
          poisonedEntries.length,
          0,
          `${testCase.label} must never write rate-markdown-place-detail to Data Cache`
        );
      }

      // After recovery, the unpoisoned cache fetches and caches the valid place detail row.
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: VALID_PLACE_DETAIL_ROW,
          error: null,
          status: 200,
        }))
      );
      const recoveredReq = new NextRequest(
        `https://rate.vn/api/v1/rate/markdown?path=/cafes/${PLACE_MASTER_ROW.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.150' } }
      );
      const recoveredRes = await markdownRoute.GET(recoveredReq);
      assert.equal(recoveredRes.status, 200);
      assert.match(
        recoveredRes.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      const recoveredText = await recoveredRes.text();
      assert.match(recoveredText, /101 Dong Khoi/);
      assert.ok(
        trace.sets.some((entry) =>
          entry.cacheKey.includes('rate-markdown-place-detail')
        ),
        'recovered valid place_details row should be cached in Data Cache'
      );

      // Genuine missing place_details row (200 + data: null) is cached as null and publicly cacheable.
      const setsBeforeMissing = trace.sets.length;
      setRateClientForTests(
        makeMarkdownPlaceClient(() => ({
          data: null,
          error: null,
          status: 200,
        }))
      );
      const missingReq = new NextRequest(
        `https://rate.vn/api/v1/rate/markdown?path=/cafes/${PLACE_MASTER_ROW_MISSING.slug}`,
        { headers: { 'x-forwarded-for': '198.51.100.151' } }
      );
      const missingRes = await markdownRoute.GET(missingReq);
      assert.equal(missingRes.status, 200);
      assert.match(
        missingRes.headers.get('cache-control') ?? '',
        /public, s-maxage=300/
      );
      assert.ok(
        trace.sets
          .slice(setsBeforeMissing)
          .some(
            (entry) =>
              entry.cacheKey.includes('rate-markdown-place-detail') &&
              entry.value === null
          ),
        'genuine absent place_details row should cache null normally'
      );
    });
  });

  it('GET /api/v1/rate/og?type=business returns no-store and capped count when exact count returns error-less 503 with count: 0 or malformed envelope', async () => {
    const { NextRequest } = await import('next/server');
    const { OG_TRUTH_CARD_CACHE_CONTROL } = await import('@/lib/og-truth-card');
    const { setBusinessesTestOverrides } =
      await import('@/server/rate/businesses');
    const ogRoute = await import('../og/route');
    const badCountResponses: Array<{ label: string; response: unknown }> = [
      {
        label: 'error-less 503 with count: 0',
        response: { count: 0, data: null, error: null, status: 503 },
      },
      {
        label: 'error-less string 502 with count: 0',
        response: { count: 0, data: null, error: null, status: '502' },
      },
      {
        label: 'error-less 500 with positive count',
        response: { count: 142, data: null, error: null, status: 500 },
      },
      { label: 'null envelope', response: null },
      { label: 'empty envelope', response: {} },
      { label: 'array envelope', response: [] },
      {
        label: 'prototype-only count envelope',
        response: Object.create({ count: 0, error: null, status: 200 }),
      },
      {
        label: 'throwing getter on status',
        response: Object.defineProperty({ count: 0, error: null }, 'status', {
          enumerable: true,
          get() {
            throw new Error('status getter boom');
          },
        }),
      },
    ];

    for (const [idx, testCase] of badCountResponses.entries()) {
      setBusinessesTestOverrides({
        readClient: makeBusinessOgClient(testCase.response),
      });
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/og?type=business&slug=${BUSINESS_ROW.slug}&locale=en`,
        { headers: { 'x-forwarded-for': `198.51.100.${200 + idx}` } }
      );
      const res = await ogRoute.GET(req);
      assert.equal(res.status, 200, `${testCase.label} should render OG card`);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(
        res.headers.get('cache-control'),
        'no-store',
        `${testCase.label} must mark OG card degraded with Cache-Control: no-store instead of caching exact count 0`
      );
    }

    // Healthy 200 exact count returns public OG cache headers.
    setBusinessesTestOverrides({
      readClient: makeBusinessOgClient({
        count: 142,
        data: null,
        error: null,
        status: 200,
      }),
    });
    const okReq = new NextRequest(
      `https://rate.vn/api/v1/rate/og?type=business&slug=${BUSINESS_ROW.slug}&locale=en`,
      { headers: { 'x-forwarded-for': '198.51.100.240' } }
    );
    const okRes = await ogRoute.GET(okReq);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'image/png');
    assert.equal(
      okRes.headers.get('cache-control'),
      OG_TRUTH_CARD_CACHE_CONTROL
    );
  });
});
