/**
 * Wave 147 regression suite for DOS/Rate#5360:
 * Hardens PostgREST count envelopes, HTTP status guards, helper result checks,
 * and resolver output validation in `apps/web/src/app/api/v1/rate/og/route.ts`
 * so 0/1xx/204/205/3xx/4xx/>=500, non-plain envelopes, falsy non-null errors,
 * and malformed resolver payloads never poison Vercel CDN cache (`s-maxage`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import {
  OG_TRUTH_CARD_CACHE_CONTROL,
  type BusinessTruthCardData,
  type ComboTruthCardData,
  type DealsTruthCardData,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import {
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import * as ogRoute from '../og/route';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIZ_ID = '33333333-3333-4333-8333-333333335360';
const BIZ_ORG_ITEM_ID = '44444444-4444-4444-8444-444444445360';

const BUSINESS_ROW = {
  id: BIZ_ID,
  slug: 'cellphones-wave147',
  name: 'CellphoneS Wave 147',
  legal_name: 'Cong ty TNHH CellphoneS Wave 147',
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
  slug: 'cellphones-wave147',
  name: 'CellphoneS Wave 147',
  entity_type: 'organization',
  category_id: null,
  thumbnail: null,
  average_rating: 4.6,
  user_rating_weighted: 4.6,
  authentic_review_count: 120,
  total_reviews: 130,
  min_price: null,
};

const SAMPLE_PRODUCT_CARD: ProductTruthCardData = {
  type: 'product',
  slug: 'wave147-phone',
  categoryPath: '/smartphones',
  entityType: 'product',
  currency: 'VND',
  name: 'Wave 147 Phone',
  brand: 'RateLab',
  locationLabel: undefined,
  minPriceVnd: 15_000_000,
  maxPriceVnd: 18_000_000,
  sellerCount: 3,
  userScore5: 4.6,
  expertScore10: 8.6,
  isAutomatedBenchmark: false,
  authenticReviews: 40,
  filteredReviews: 2,
  radarKind: 'verified',
  savingsPct: 0,
  fakeMarkupPct: 0,
  hasFakeSaleTrap: false,
};

const SAMPLE_VERSUS_CARD: VersusTruthCardData = {
  type: 'versus',
  versusSlug: 'wave147-phone-a-vs-wave147-phone-b',
  itemA: {
    slug: 'wave147-phone-a',
    categoryPath: '/smartphones',
    entityType: 'product',
    currency: 'VND',
    name: 'Wave 147 Phone A',
    brand: 'RateLab',
    locationLabel: undefined,
    score5: 4.6,
    minPriceVnd: 15_000_000,
    sellerCount: 3,
    criterionWins: 3,
    authenticReviews: 40,
    expertScore10: 8.6,
    isAutomatedBenchmark: false,
  },
  itemB: {
    slug: 'wave147-phone-b',
    categoryPath: '/smartphones',
    entityType: 'product',
    currency: 'VND',
    name: 'Wave 147 Phone B',
    brand: 'RateLab',
    locationLabel: undefined,
    score5: 4.4,
    minPriceVnd: 14_000_000,
    sellerCount: 2,
    criterionWins: 2,
    authenticReviews: 30,
    expertScore10: 8.2,
    isAutomatedBenchmark: false,
  },
  winnerSide: 'A',
  scoreDelta: '0.2',
};

const SAMPLE_DEALS_CARD: DealsTruthCardData = {
  type: 'deals',
  genuineDealCount: 4,
  fakeSaleTrapCount: 2,
  totalOffersAnalyzed: 40,
  totalClustersAnalyzed: 12,
  topDeals: [],
};

const SAMPLE_COMBO_CARD: ComboTruthCardData = {
  type: 'combo',
  items: [
    { slug: 'wave147-phone', name: 'Wave 147 Phone' },
    { slug: 'wave147-buds', name: 'Wave 147 Buds' },
  ],
  query: {
    officialOnly: false,
    minTrust: 80,
    maxStores: 3,
    shippingVnd: 0,
  },
  singleStoreBest: null,
  multiStoreOptimal: null,
  savingsVsSingleStoreVnd: 0,
  savingsVsSingleStorePct: 0,
  snapshotTimestampIso: '2026-12-26T00:00:00.000Z',
};

const SAMPLE_BUSINESS_CARD: BusinessTruthCardData = {
  type: 'business',
  slug: 'cellphones-wave147',
  name: 'CellphoneS Wave 147',
  primaryDomain: 'cellphones.com.vn',
  primaryType: 'seller',
  countryCode: 'VN',
  isDomainVerified: true,
  approvedListingCount: 142,
  approvedListingCountCapped: false,
  ratingValue5: 4.6,
  reviewCount: 120,
};

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 500,
    maxBuckets: 500,
  });
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeHostileOwnKeysProxy(target: Record<string, unknown>): object {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeOwnProtoObject(base: Record<string, unknown>): object {
  const obj = { ...base };
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeThrowingGetterObject(
  base: Record<string, unknown>,
  prop: string
): object {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on ${prop}`);
    },
  });
  return obj;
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

async function withPollutedObjectPrototype<T>(
  entries: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(entries)) {
    originals.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, {
      value: entries[key],
      writable: true,
      configurable: true,
    });
  }
  try {
    return await fn();
  } finally {
    for (const [key, desc] of originals.entries()) {
      if (desc) {
        Object.defineProperty(proto, key, desc);
      } else {
        delete proto[key];
      }
    }
  }
}

afterEach(() => {
  resetBusinessesTestOverrides();
});

describe('Wave 147 OG route PostgREST envelope & resolver cache guards (DOS/Rate#5360)', () => {
  it('preserves exact named export surface and source hygiene on og/route.ts', () => {
    assert.deepEqual(Object.keys(ogRoute).sort(), [
      'GET',
      'OPTIONS',
      'defaultResolveComboTruthCard',
      'defaultResolveProductTruthCard',
      'defaultResolveVersusTruthCard',
      'handleOgTruthCardRequest',
      'ogTruthCardRateLimiter',
      'runtime',
    ]);
    assert.equal(ogRoute.runtime, 'nodejs');

    const routeSrc = readFileSync(
      path.resolve(TEST_DIR, '../og/route.ts'),
      'utf8'
    );
    assert.equal(
      routeSrc.includes('\u2014') || routeSrc.includes('\u2013'),
      false,
      'og/route.ts must not contain em/en dashes'
    );
  });

  it('GET /api/v1/rate/og?type=business accepts only 200, 206, or omitted status on exact count envelopes', async () => {
    const nullProtoEnvelope = Object.create(null) as Record<string, unknown>;
    nullProtoEnvelope.count = 142;
    nullProtoEnvelope.data = null;
    nullProtoEnvelope.error = null;
    nullProtoEnvelope.status = 200;

    const healthyCases: Array<{ label: string; response: unknown }> = [
      {
        label: 'HTTP 200 number',
        response: { count: 142, data: null, error: null, status: 200 },
      },
      {
        label: 'HTTP 206 number',
        response: { count: 142, data: null, error: null, status: 206 },
      },
      {
        label: 'HTTP 200 string',
        response: { count: 142, data: null, error: null, status: '200' },
      },
      {
        label: 'HTTP 206 padded ASCII string',
        response: { count: 142, data: null, error: null, status: ' 206 ' },
      },
      {
        label: 'omitted status (legacy mock)',
        response: { count: 142, data: null, error: null },
      },
      {
        label: 'explicit undefined status',
        response: { count: 142, data: null, error: null, status: undefined },
      },
      {
        label: 'null-prototype plain envelope',
        response: nullProtoEnvelope,
      },
    ];

    for (const [idx, testCase] of healthyCases.entries()) {
      setBusinessesTestOverrides({
        readClient: makeBusinessOgClient(testCase.response),
      });
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/og?type=business&slug=${BUSINESS_ROW.slug}&locale=en`,
        { headers: { 'x-forwarded-for': `203.0.113.${10 + idx}` } }
      );
      const res = await ogRoute.GET(req);
      assert.equal(res.status, 200, `${testCase.label} must return HTTP 200`);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(
        res.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL,
        `${testCase.label} must preserve public OG cache control`
      );
    }
  });

  it('GET /api/v1/rate/og?type=business forces Cache-Control: no-store on rejected statuses, falsy errors, and non-plain envelopes', async () => {
    class CustomEnvelope {
      count = 142;
      data = null;
      error = null;
      status = 200;
    }

    const dateEnvelope = Object.assign(new Date(), {
      count: 142,
      data: null,
      error: null,
      status: 200,
    });
    const mapEnvelope = Object.assign(new Map(), {
      count: 142,
      data: null,
      error: null,
      status: 200,
    });
    const regexEnvelope = Object.assign(/ok/, {
      count: 142,
      data: null,
      error: null,
      status: 200,
    });

    const badCountCases: Array<{ label: string; response: unknown }> = [
      // Rejected HTTP statuses
      {
        label: 'status 0',
        response: { count: 142, data: null, error: null, status: 0 },
      },
      {
        label: 'status -0',
        response: { count: 142, data: null, error: null, status: -0 },
      },
      {
        label: 'status 100 (1xx)',
        response: { count: 142, data: null, error: null, status: 100 },
      },
      {
        label: 'status 101 (1xx)',
        response: { count: 142, data: null, error: null, status: 101 },
      },
      {
        label: 'status 201',
        response: { count: 142, data: null, error: null, status: 201 },
      },
      {
        label: 'status 204',
        response: { count: 142, data: null, error: null, status: 204 },
      },
      {
        label: 'status 205',
        response: { count: 142, data: null, error: null, status: 205 },
      },
      {
        label: 'status 301 (3xx)',
        response: { count: 142, data: null, error: null, status: 301 },
      },
      {
        label: 'status 304 (3xx)',
        response: { count: 142, data: null, error: null, status: 304 },
      },
      {
        label: 'status 400 (4xx)',
        response: { count: 142, data: null, error: null, status: 400 },
      },
      {
        label: 'status 401 (4xx)',
        response: { count: 142, data: null, error: null, status: 401 },
      },
      {
        label: 'status 403 (4xx)',
        response: { count: 142, data: null, error: null, status: 403 },
      },
      {
        label: 'status 404 (4xx)',
        response: { count: 142, data: null, error: null, status: 404 },
      },
      {
        label: 'status 429 (4xx)',
        response: { count: 142, data: null, error: null, status: 429 },
      },
      {
        label: 'status 500',
        response: { count: 142, data: null, error: null, status: 500 },
      },
      {
        label: 'status 503',
        response: { count: 142, data: null, error: null, status: 503 },
      },
      {
        label: 'status 600',
        response: { count: 142, data: null, error: null, status: 600 },
      },
      {
        label: 'float status 200.5',
        response: { count: 142, data: null, error: null, status: 200.5 },
      },
      {
        label: 'NaN status',
        response: { count: 142, data: null, error: null, status: Number.NaN },
      },
      {
        label: 'Infinity status',
        response: {
          count: 142,
          data: null,
          error: null,
          status: Number.POSITIVE_INFINITY,
        },
      },
      {
        label: 'null status',
        response: { count: 142, data: null, error: null, status: null },
      },
      {
        label: 'boolean false status',
        response: { count: 142, data: null, error: null, status: false },
      },
      {
        label: 'empty string status',
        response: { count: 142, data: null, error: null, status: '' },
      },
      {
        label: 'control-char newline status',
        response: { count: 142, data: null, error: null, status: '200\n' },
      },
      {
        label: 'control-char tab status',
        response: { count: 142, data: null, error: null, status: '200\t' },
      },
      {
        label: 'control-char NUL status',
        response: { count: 142, data: null, error: null, status: '200\u0000' },
      },
      {
        label: 'lone surrogate status',
        response: { count: 142, data: null, error: null, status: '200\uD800' },
      },
      {
        label: 'leading-plus string status',
        response: { count: 142, data: null, error: null, status: '+200' },
      },
      {
        label: 'leading-zero string status',
        response: { count: 142, data: null, error: null, status: '0200' },
      },
      {
        label: 'string status 404',
        response: { count: 142, data: null, error: null, status: '404' },
      },
      {
        label: 'string status 204',
        response: { count: 142, data: null, error: null, status: '204' },
      },
      // Falsy non-null errors
      {
        label: 'falsy empty string error',
        response: { count: 142, data: null, error: '', status: 200 },
      },
      {
        label: 'falsy zero error',
        response: { count: 142, data: null, error: 0, status: 200 },
      },
      {
        label: 'falsy negative-zero error',
        response: { count: 142, data: null, error: -0, status: 200 },
      },
      {
        label: 'falsy boolean false error',
        response: { count: 142, data: null, error: false, status: 200 },
      },
      {
        label: 'falsy NaN error',
        response: { count: 142, data: null, error: Number.NaN, status: 200 },
      },
      // Non-plain envelopes & hostile proxies
      { label: 'Date instance envelope', response: dateEnvelope },
      { label: 'Map instance envelope', response: mapEnvelope },
      { label: 'RegExp instance envelope', response: regexEnvelope },
      { label: 'class instance envelope', response: new CustomEnvelope() },
      {
        label: 'own __proto__ envelope',
        response: makeOwnProtoObject({
          count: 142,
          data: null,
          error: null,
          status: 200,
        }),
      },
      { label: 'revoked Proxy envelope', response: makeRevokedProxy() },
      {
        label: 'hostile ownKeys Proxy envelope',
        response: makeHostileOwnKeysProxy({
          count: 142,
          data: null,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'throwing getter on count',
        response: makeThrowingGetterObject(
          { data: null, error: null, status: 200 },
          'count'
        ),
      },
      {
        label: 'throwing getter on error',
        response: makeThrowingGetterObject(
          { count: 142, data: null, status: 200 },
          'error'
        ),
      },
      {
        label: 'throwing getter on data',
        response: makeThrowingGetterObject(
          { count: 142, error: null, status: 200 },
          'data'
        ),
      },
      {
        label: 'throwing getter on status',
        response: makeThrowingGetterObject(
          { count: 142, data: null, error: null },
          'status'
        ),
      },
      // Malformed count / data payloads
      {
        label: 'negative-zero count',
        response: { count: -0, data: null, error: null, status: 200 },
      },
      {
        label: 'HTML string data payload',
        response: {
          count: 142,
          data: '<html>503</html>',
          error: null,
          status: 200,
        },
      },
      {
        label: 'error object stuffed into data',
        response: {
          count: 142,
          data: { message: 'upstream failed' },
          error: null,
          status: 200,
        },
      },
    ];

    for (const [idx, testCase] of badCountCases.entries()) {
      setBusinessesTestOverrides({
        readClient: makeBusinessOgClient(testCase.response),
      });
      const req = new NextRequest(
        `https://rate.vn/api/v1/rate/og?type=business&slug=${BUSINESS_ROW.slug}&locale=en`,
        { headers: { 'x-forwarded-for': `198.51.100.${10 + (idx % 200)}` } }
      );
      const res = await ogRoute.GET(req);
      assert.equal(
        res.status,
        200,
        `${testCase.label} should still render capped business OG card`
      );
      assert.equal(res.headers.get('content-type'), 'image/png');
      const cacheControl = res.headers.get('cache-control') ?? '';
      assert.equal(
        cacheControl,
        'no-store',
        `${testCase.label} must return Cache-Control: no-store (got "${cacheControl}")`
      );
      assert.equal(
        cacheControl.includes('s-maxage'),
        false,
        `${testCase.label} must never emit s-maxage`
      );
    }
  });

  it('handleOgTruthCardRequest rejects malformed resolver outputs without emitting s-maxage across all card types', async () => {
    class FakeCard {
      type = 'product';
    }

    const malformedPayloads: Array<{ label: string; value: unknown }> = [
      { label: 'Date instance', value: new Date() },
      { label: 'Map instance', value: new Map() },
      { label: 'Array payload', value: [] },
      { label: 'string payload', value: '<html>502</html>' },
      { label: 'number payload', value: 503 },
      { label: 'class instance', value: new FakeCard() },
      {
        label: 'own __proto__ object',
        value: makeOwnProtoObject({
          card: SAMPLE_PRODUCT_CARD,
          degraded: false,
        }),
      },
      { label: 'revoked Proxy', value: makeRevokedProxy() },
      {
        label: 'hostile ownKeys Proxy',
        value: makeHostileOwnKeysProxy({ card: SAMPLE_PRODUCT_CARD }),
      },
      { label: 'empty plain object', value: {} },
      {
        label: 'mismatched card type wrapper',
        value: { card: { type: 'unknown' }, degraded: false },
      },
      {
        label: 'wrapper with Date card',
        value: { card: new Date(), degraded: false },
      },
      {
        label: 'wrapper with own __proto__ card',
        value: {
          card: makeOwnProtoObject(
            SAMPLE_PRODUCT_CARD as unknown as Record<string, unknown>
          ),
          degraded: false,
        },
      },
      {
        label: 'throwing getter on card',
        value: makeThrowingGetterObject({ degraded: false }, 'card'),
      },
    ];

    const routeCases = [
      {
        name: 'product',
        url: 'https://rate.vn/api/v1/rate/og?type=product&slug=wave147-phone&locale=en',
        key: 'resolveProduct',
        validCard: SAMPLE_PRODUCT_CARD,
      },
      {
        name: 'versus',
        url: 'https://rate.vn/api/v1/rate/og?type=versus&versus=wave147-phone-a-vs-wave147-phone-b&locale=en',
        key: 'resolveVersus',
        validCard: SAMPLE_VERSUS_CARD,
      },
      {
        name: 'combo',
        url: 'https://rate.vn/api/v1/rate/og?type=combo&items=wave147-phone,wave147-buds&locale=en',
        key: 'resolveCombo',
        validCard: SAMPLE_COMBO_CARD,
      },
      {
        name: 'deals',
        url: 'https://rate.vn/api/v1/rate/og?type=deals&locale=en',
        key: 'resolveDeals',
        validCard: SAMPLE_DEALS_CARD,
      },
      {
        name: 'business',
        url: 'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-wave147&locale=en',
        key: 'resolveBusiness',
        validCard: SAMPLE_BUSINESS_CARD,
      },
    ] as const;

    for (const rc of routeCases) {
      for (const bad of malformedPayloads) {
        const res = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(rc.url),
          {
            resolveProduct: async () => null,
            resolveVersus: async () => null,
            resolveDeals: async () => SAMPLE_DEALS_CARD,
            resolveCombo: async () => null,
            resolveBusiness: async () => null,
            [rc.key]: async () => bad.value,
            rateLimiter: makeFreshLimiter(),
          } as unknown as ogRoute.OgTruthCardResolvers
        );
        const cacheControl = res.headers.get('cache-control') ?? '';
        assert.equal(
          cacheControl,
          'no-store',
          `${rc.name} with ${bad.label} must emit Cache-Control: no-store (got "${cacheControl}")`
        );
        assert.equal(
          cacheControl.includes('s-maxage'),
          false,
          `${rc.name} with ${bad.label} must never emit s-maxage`
        );
      }

      // Wrapper with non-boolean or throwing `degraded` flag must still emit no-store.
      for (const badDegradedPayload of [
        rc.name === 'business'
          ? { status: 'ok', card: rc.validCard, degraded: 'yes' }
          : { card: rc.validCard, degraded: 'yes' },
        rc.name === 'business'
          ? makeThrowingGetterObject(
              { status: 'ok', card: rc.validCard },
              'degraded'
            )
          : makeThrowingGetterObject({ card: rc.validCard }, 'degraded'),
      ]) {
        const res = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(rc.url),
          {
            resolveProduct: async () => null,
            resolveVersus: async () => null,
            resolveDeals: async () => SAMPLE_DEALS_CARD,
            resolveCombo: async () => null,
            resolveBusiness: async () => null,
            [rc.key]: async () => badDegradedPayload,
            rateLimiter: makeFreshLimiter(),
          } as unknown as ogRoute.OgTruthCardResolvers
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }

      // Healthy direct card keeps public OG cache headers.
      const okRes = await ogRoute.handleOgTruthCardRequest(
        new NextRequest(rc.url),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => SAMPLE_DEALS_CARD,
          resolveCombo: async () => null,
          resolveBusiness: async () => null,
          [rc.key]: async () => rc.validCard,
          rateLimiter: makeFreshLimiter(),
        } as unknown as ogRoute.OgTruthCardResolvers
      );
      assert.equal(okRes.status, 200);
      assert.equal(
        okRes.headers.get('cache-control'),
        OG_TRUTH_CARD_CACHE_CONTROL
      );
    }

    // Business-specific unknown status / null card / throwing status getter -> no-store
    const businessBadResolutions: unknown[] = [
      { status: 'error' },
      { status: 500 },
      { status: '' },
      { status: 'ok', card: null },
      { status: 'ok', card: SAMPLE_PRODUCT_CARD },
      makeThrowingGetterObject({ card: SAMPLE_BUSINESS_CARD }, 'status'),
    ];
    for (const payload of businessBadResolutions) {
      const res = await ogRoute.handleOgTruthCardRequest(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-wave147&locale=en'
        ),
        {
          resolveProduct: async () => null,
          resolveVersus: async () => null,
          resolveDeals: async () => SAMPLE_DEALS_CARD,
          resolveBusiness: async () =>
            payload as unknown as BusinessTruthCardData,
          rateLimiter: makeFreshLimiter(),
        }
      );
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // Non-function custom resolver fails closed with 500 no-store instead of falling through
    const badFnRes = await ogRoute.handleOgTruthCardRequest(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=product&slug=wave147-phone&locale=en'
      ),
      {
        resolveProduct: null,
        resolveVersus: async () => null,
        resolveDeals: async () => SAMPLE_DEALS_CARD,
        rateLimiter: makeFreshLimiter(),
      } as unknown as ogRoute.OgTruthCardResolvers
    );
    assert.equal(badFnRes.status, 500);
    assert.equal(badFnRes.headers.get('cache-control'), 'no-store');
  });

  it('stays immune to Object.prototype pollution on count envelopes and resolver results', async () => {
    await withPollutedObjectPrototype(
      {
        count: 999,
        error: 'polluted',
        degraded: true,
        card: SAMPLE_PRODUCT_CARD,
      },
      async () => {
        // Healthy exact-count envelope ignores polluted Object.prototype.degraded / error
        setBusinessesTestOverrides({
          readClient: makeBusinessOgClient({
            count: 142,
            data: null,
            error: null,
            status: 200,
          }),
        });
        const healthyBizRes = await ogRoute.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/og?type=business&slug=${BUSINESS_ROW.slug}&locale=en`,
            { headers: { 'x-forwarded-for': '198.51.100.250' } }
          )
        );
        assert.equal(healthyBizRes.status, 200);
        assert.equal(
          healthyBizRes.headers.get('cache-control'),
          OG_TRUTH_CARD_CACHE_CONTROL
        );

        // Empty count envelope must NOT inherit Object.prototype.count
        setBusinessesTestOverrides({
          readClient: makeBusinessOgClient({}),
        });
        const emptyBizRes = await ogRoute.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/og?type=business&slug=${BUSINESS_ROW.slug}&locale=en`,
            { headers: { 'x-forwarded-for': '198.51.100.251' } }
          )
        );
        assert.equal(emptyBizRes.status, 200);
        assert.equal(emptyBizRes.headers.get('cache-control'), 'no-store');

        // Empty resolver result must NOT inherit Object.prototype.card
        const emptyProdRes = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=product&slug=wave147-phone&locale=en'
          ),
          {
            resolveProduct: async () => ({}) as unknown as ProductTruthCardData,
            resolveVersus: async () => null,
            resolveDeals: async () => SAMPLE_DEALS_CARD,
            rateLimiter: makeFreshLimiter(),
          }
        );
        assert.equal(emptyProdRes.status, 404);
        assert.equal(emptyProdRes.headers.get('cache-control'), 'no-store');

        // Healthy direct card must NOT inherit Object.prototype.degraded
        const cleanProdRes = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=product&slug=wave147-phone&locale=en'
          ),
          {
            resolveProduct: async () => SAMPLE_PRODUCT_CARD,
            resolveVersus: async () => null,
            resolveDeals: async () => SAMPLE_DEALS_CARD,
            rateLimiter: makeFreshLimiter(),
          }
        );
        assert.equal(cleanProdRes.status, 200);
        assert.equal(
          cleanProdRes.headers.get('cache-control'),
          OG_TRUTH_CARD_CACHE_CONTROL
        );
      }
    );

    // Polluted Object.prototype.status / type must NOT turn empty resolver results into valid cards or cached 404s
    await withPollutedObjectPrototype(
      {
        status: 'not_found',
        type: 'product',
        card: SAMPLE_BUSINESS_CARD,
      },
      async () => {
        const bizRes = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-wave147&locale=en'
          ),
          {
            resolveProduct: async () => null,
            resolveVersus: async () => null,
            resolveDeals: async () => SAMPLE_DEALS_CARD,
            resolveBusiness: async () =>
              ({}) as unknown as BusinessTruthCardData,
            rateLimiter: makeFreshLimiter(),
          }
        );
        assert.equal(bizRes.status, 404);
        assert.equal(bizRes.headers.get('cache-control'), 'no-store');

        const prodRes = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(
            'https://rate.vn/api/v1/rate/og?type=product&slug=wave147-phone&locale=en'
          ),
          {
            resolveProduct: async () => ({}) as unknown as ProductTruthCardData,
            resolveVersus: async () => null,
            resolveDeals: async () => SAMPLE_DEALS_CARD,
            rateLimiter: makeFreshLimiter(),
          }
        );
        assert.equal(prodRes.status, 404);
        assert.equal(prodRes.headers.get('cache-control'), 'no-store');
      }
    );
  });
});
