import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import {
  OG_TRUTH_CARD_CACHE_CONTROL,
  type BusinessTruthCardData,
  type ComboTruthCardData,
  type DealsTruthCardData,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import {
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import * as ogRoute from '../og/route';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = 'https://rate.vn/api/v1/rate/og';
const DEALS_URL = `${BASE_URL}?type=deals&locale=en`;
const PRODUCT_URL = `${BASE_URL}?type=product&slug=wave184-phone&locale=en`;
const VERSUS_URL = `${BASE_URL}?type=versus&versus=wave184-phone-a-vs-wave184-phone-b&locale=en`;
const COMBO_URL = `${BASE_URL}?type=combo&items=wave184-phone,wave184-buds&locale=en`;
const BUSINESS_URL = `${BASE_URL}?type=business&slug=cellphones-wave184&locale=en`;

const BIZ_ID = '33333333-3333-4333-8333-333333335846';
const BIZ_ORG_ITEM_ID = '44444444-4444-4444-8444-444444445846';

const BUSINESS_ROW = {
  id: BIZ_ID,
  slug: 'cellphones-wave184',
  name: 'CellphoneS Wave 184',
  legal_name: 'Cong ty TNHH CellphoneS Wave 184',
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
  slug: 'cellphones-wave184',
  name: 'CellphoneS Wave 184',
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
  slug: 'wave184-phone',
  categoryPath: '/smartphones',
  entityType: 'product',
  currency: 'VND',
  name: 'Wave 184 Phone',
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
  versusSlug: 'wave184-phone-a-vs-wave184-phone-b',
  itemA: {
    slug: 'wave184-phone-a',
    categoryPath: '/smartphones',
    entityType: 'product',
    currency: 'VND',
    name: 'Wave 184 Phone A',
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
    slug: 'wave184-phone-b',
    categoryPath: '/smartphones',
    entityType: 'product',
    currency: 'VND',
    name: 'Wave 184 Phone B',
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
    { slug: 'wave184-phone', name: 'Wave 184 Phone' },
    { slug: 'wave184-buds', name: 'Wave 184 Buds' },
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
  snapshotTimestampIso: '2026-12-27T00:00:00.000Z',
};

const SAMPLE_BUSINESS_CARD: BusinessTruthCardData = {
  type: 'business',
  slug: 'cellphones-wave184',
  name: 'CellphoneS Wave 184',
  primaryDomain: 'cellphones.com.vn',
  primaryType: 'seller',
  countryCode: 'VN',
  isDomainVerified: true,
  approvedListingCount: 142,
  approvedListingCountCapped: false,
  ratingValue5: 4.6,
  reviewCount: 120,
};

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${184 + (octet3 % 50)}.${octet4}`;
}

function makeFreshLimiter(maxRequests = 60): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests,
    maxBuckets: 500,
  });
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeResolvers(
  overrides: Partial<ogRoute.OgTruthCardResolvers> = {}
): ogRoute.OgTruthCardResolvers {
  return {
    resolveProduct: async () => SAMPLE_PRODUCT_CARD,
    resolveVersus: async () => SAMPLE_VERSUS_CARD,
    resolveDeals: async () => SAMPLE_DEALS_CARD,
    resolveCombo: async () => SAMPLE_COMBO_CARD,
    resolveBusiness: async () => ({ status: 'ok', card: SAMPLE_BUSINESS_CARD }),
    rateLimiter: makeFreshLimiter(),
    ...overrides,
  };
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

function assertErrorInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('x-robots-tag'),
    'noindex, nofollow',
    `${label}: expected X-Robots-Tag: noindex, nofollow`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'GET, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: GET, OPTIONS`
  );
  assert.equal(
    res.headers.get('x-rate-data-freshness'),
    'unknown',
    `${label}: expected X-Rate-Data-Freshness: unknown`
  );
  const exposed = (res.headers.get('access-control-expose-headers') ?? '')
    .split(',')
    .map((token) => token.trim());
  assert.ok(
    exposed.includes('X-Rate-Data-Freshness'),
    `${label}: expected X-Rate-Data-Freshness in Access-Control-Expose-Headers`
  );
}

interface OgRouteStubs {
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
  comboCart?: Record<string, unknown>;
  serverRate?: Record<string, unknown>;
  itemRoute?: Record<string, unknown>;
  itemCompare?: Record<string, unknown>;
  deals?: Record<string, unknown>;
}

async function withStubbedOgRoute(
  stubs: OgRouteStubs,
  fn: (route: typeof ogRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../og/route');
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;
  const realComboCart = require('@/server/rate/combo-cart') as Record<
    string,
    unknown
  >;
  const realServerRate = stubs.serverRate
    ? (require('@/server/rate') as Record<string, unknown>)
    : null;
  const realItemRoute = stubs.itemRoute
    ? (require('@/server/rate/item-route') as Record<string, unknown>)
    : null;
  const realItemCompare = stubs.itemCompare
    ? (require('@/server/rate/item-compare') as Record<string, unknown>)
    : null;
  const realDeals = stubs.deals
    ? (require('@/server/rate/deals') as Record<string, unknown>)
    : null;

  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    if (req === '@/server/rate/combo-cart' && stubs.comboCart) {
      return { ...realComboCart, ...stubs.comboCart };
    }
    if (req === '@/server/rate' && stubs.serverRate && realServerRate) {
      return { ...realServerRate, ...stubs.serverRate };
    }
    if (
      req === '@/server/rate/item-route' &&
      stubs.itemRoute &&
      realItemRoute
    ) {
      return { ...realItemRoute, ...stubs.itemRoute };
    }
    if (
      req === '@/server/rate/item-compare' &&
      stubs.itemCompare &&
      realItemCompare
    ) {
      return { ...realItemCompare, ...stubs.itemCompare };
    }
    if (req === '@/server/rate/deals' && stubs.deals && realDeals) {
      return { ...realDeals, ...stubs.deals };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof ogRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
    Object.defineProperty(proto, key, entries[key]!);
  }
  try {
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

afterEach(() => {
  resetBusinessesTestOverrides();
});

describe('Wave 184: GET /api/v1/rate/og 503 outages, URL bounds, CORS, nosniff, and null-proto envelopes (DOS/Rate#5846)', () => {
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
    assert.equal(
      routeSrc.includes('@repo/shared-data/server'),
      false,
      'og/route.ts must not import @repo/shared-data/server'
    );
    assert.equal(
      routeSrc.includes('SUPABASE_SECRET_KEY'),
      false,
      'og/route.ts must not reference SUPABASE_SECRET_KEY'
    );
  });

  describe('1. OPTIONS hardening and null-prototype envelopes across 200, 400, 404, 429, 500, 503', () => {
    it('emits nosniff, RateLimit-Policy: 60;w=60, null-proto ResponseInit on OPTIONS 204 without Cache-Control and handles immutable headers', async () => {
      const capturedInits: Array<ResponseInit | undefined> = [];

      class ImmutableOptionsResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init);
          capturedInits.push(init);
        }

        override get headers(): Headers {
          const base = super.headers;
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'set') {
                return () => {
                  throw new TypeError('Headers are immutable');
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
      }

      const res = await ogRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-allow-methods'),
        'GET, OPTIONS'
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-rate-data-freshness'), 'unknown');
      assert.ok(
        (res.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .map((token) => token.trim())
          .includes('X-Rate-Data-Freshness')
      );
      assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
      assert.equal(res.headers.get('ratelimit-limit'), '60');
      assert.equal(res.headers.get('ratelimit-remaining'), '60');
      assert.equal(res.headers.get('ratelimit-reset'), '60');
      assert.equal(res.headers.get('cache-control'), null);

      await withStubbedOgRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(
            immutableRes.headers.get('x-rate-data-freshness'),
            'unknown'
          );
          assert.ok(
            (immutableRes.headers.get('access-control-expose-headers') ?? '')
              .split(',')
              .map((token) => token.trim())
              .includes('X-Rate-Data-Freshness')
          );
          assert.equal(immutableRes.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(immutableRes.headers.get('cache-control'), null);
          const init = capturedInits.at(-1);
          assert.ok(init);
          assert.equal(Object.getPrototypeOf(init), null);
          assert.equal(Object.getPrototypeOf(init.headers), null);
        }
      );
    });

    it('emits PUBLIC_API_CORS_HEADERS, nosniff, aligned RateLimit-*, and null-prototype bodies/inits across 200, 400, 404, 429, 500, and 503', async () => {
      const capturedBodies: unknown[] = [];
      const capturedInits: Array<ResponseInit | undefined> = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          capturedInits.push(init);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedOgRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          // 200 cacheable PNG (public policy rate-limit headers, not per-caller)
          const res200 = await route.handleOgTruthCardRequest(
            new NextRequest(DEALS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers()
          );
          assert.equal(res200.status, 200);
          assert.equal(res200.headers.get('content-type'), 'image/png');
          assert.equal(
            res200.headers.get('cache-control'),
            OG_TRUTH_CARD_CACHE_CONTROL
          );
          assert.equal(res200.headers.get('access-control-allow-origin'), '*');
          assert.equal(
            res200.headers.get('access-control-allow-methods'),
            'GET, OPTIONS'
          );
          assert.equal(res200.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res200.headers.get('x-rate-data-freshness'), 'unknown');
          assert.ok(
            (res200.headers.get('access-control-expose-headers') ?? '')
              .split(',')
              .map((token) => token.trim())
              .includes('X-Rate-Data-Freshness')
          );
          assert.equal(res200.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(res200.headers.get('ratelimit-limit'), '60');
          assert.equal(res200.headers.get('ratelimit-remaining'), '60');
          assert.equal(res200.headers.get('ratelimit-reset'), '60');

          // 200 combo PNG does NOT fall back to snapshotTimestampIso (render time) when dataFreshness is absent
          const res200ComboNoFreshness = await route.handleOgTruthCardRequest(
            new NextRequest(COMBO_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers()
          );
          assert.equal(res200ComboNoFreshness.status, 200);
          assert.equal(
            res200ComboNoFreshness.headers.get('x-rate-data-freshness'),
            'unknown'
          );
          assert.ok(
            (
              res200ComboNoFreshness.headers.get(
                'access-control-expose-headers'
              ) ?? ''
            )
              .split(',')
              .map((token) => token.trim())
              .includes('X-Rate-Data-Freshness')
          );

          // 200 combo PNG emits explicit resolution dataFreshness (never snapshotTimestampIso)
          const oldObservedIso = '2026-11-15T08:30:00.000Z';
          const res200ComboWithFreshness = await route.handleOgTruthCardRequest(
            new NextRequest(COMBO_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveCombo: async () => ({
                card: {
                  ...SAMPLE_COMBO_CARD,
                  snapshotTimestampIso: '2026-12-30T06:00:00.000Z',
                },
                degraded: false,
                dataFreshness: oldObservedIso,
              }),
            })
          );
          assert.equal(res200ComboWithFreshness.status, 200);
          assert.equal(
            res200ComboWithFreshness.headers.get('x-rate-data-freshness'),
            oldObservedIso
          );

          // 200 combo PNG with invalid dataFreshness falls back to unknown
          const res200ComboInvalidFreshness =
            await route.handleOgTruthCardRequest(
              new NextRequest(COMBO_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeResolvers({
                resolveCombo: async () => ({
                  card: SAMPLE_COMBO_CARD,
                  degraded: false,
                  dataFreshness: 'not-a-timestamp',
                }),
              })
            );
          assert.equal(res200ComboInvalidFreshness.status, 200);
          assert.equal(
            res200ComboInvalidFreshness.headers.get('x-rate-data-freshness'),
            'unknown'
          );

          // 200 combo PNG through defaultResolveComboTruthCardWithStatus uses offerObservedAtByAllocationKey, not render time
          const observedOfferIso = '2026-10-01T12:00:00.000Z';
          const makeComboOptResult = (
            offerObservedAtByAllocationKey?: Record<string, string>
          ) => ({
            ok: true,
            ...(offerObservedAtByAllocationKey
              ? { offerObservedAtByAllocationKey }
              : {}),
            data: {
              items: [
                {
                  found: true,
                  requestedSlug: 'wave184-phone',
                  name: 'Wave 184 Phone',
                },
                {
                  found: true,
                  requestedSlug: 'wave184-buds',
                  name: 'Wave 184 Buds',
                },
              ],
              missingSlugs: [],
              query: {
                officialOnly: false,
                minTrust: 80,
                maxStores: 3,
                shippingVnd: 0,
              },
              singleStoreBest: {
                distinctStoreCount: 1,
                itemsSubtotalVnd: 10_000_000,
                shippingVnd: 0,
                totalVnd: 10_000_000,
                allOfficial: true,
                avgTrustScore: 95,
                verifiedSafeStoreCount: 1,
                allocations: [
                  {
                    itemSlug: 'wave184-phone',
                    offerId: 'offer-a',
                    merchantName: 'Shop A',
                  },
                ],
              },
              multiStoreOptimal: null,
              savingsVsSingleStoreVnd: 0,
              savingsVsSingleStorePct: 0,
            },
          });

          await withStubbedOgRoute(
            {
              comboCart: {
                executeComboCartOptimization: async () =>
                  makeComboOptResult({
                    'wave184-phone::offer-a': observedOfferIso,
                  }),
              },
            },
            async (comboRoute) => {
              const resObserved = await comboRoute.GET(
                new NextRequest(COMBO_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                })
              );
              assert.equal(resObserved.status, 200);
              assert.equal(
                resObserved.headers.get('x-rate-data-freshness'),
                observedOfferIso
              );
            }
          );

          await withStubbedOgRoute(
            {
              comboCart: {
                executeComboCartOptimization: async () => makeComboOptResult(),
              },
            },
            async (comboRoute) => {
              const resNoTs = await comboRoute.GET(
                new NextRequest(COMBO_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                })
              );
              assert.equal(resNoTs.status, 200);
              assert.equal(
                resNoTs.headers.get('x-rate-data-freshness'),
                'unknown'
              );
            }
          );

          // 200 degraded no-store PNG (carries per-caller remaining count)
          const res200Degraded = await route.handleOgTruthCardRequest(
            new NextRequest(DEALS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveDeals: async () => ({
                card: SAMPLE_DEALS_CARD,
                degraded: true,
              }),
            })
          );
          assert.equal(res200Degraded.status, 200);
          assert.equal(res200Degraded.headers.get('cache-control'), 'no-store');
          assert.equal(
            res200Degraded.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(
            res200Degraded.headers.get('x-rate-data-freshness'),
            'unknown'
          );
          assert.equal(
            res200Degraded.headers.get('access-control-allow-origin'),
            '*'
          );
          assert.equal(
            res200Degraded.headers.get('ratelimit-policy'),
            '60;w=60'
          );
          assert.equal(res200Degraded.headers.get('ratelimit-remaining'), '59');

          // 400 INVALID_QUERY (fail-fast URL bounds)
          const res400Url = await route.handleOgTruthCardRequest(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              url: '//evil.example/api/v1/rate/og?type=deals',
            } as unknown as NextRequest,
            makeResolvers()
          );
          assertErrorInvariants(res400Url, 400, '400 INVALID_QUERY url');
          assert.equal(res400Url.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
          assert.equal(
            Object.getPrototypeOf(capturedInits.at(-1)?.headers),
            null
          );
          assert.deepEqual(await res400Url.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid request query',
          });

          // 400 INVALID_QUERY (unsupported query param after rate limit)
          const res400Query = await route.handleOgTruthCardRequest(
            new NextRequest(`${DEALS_URL}&title=Fake`, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers()
          );
          assertErrorInvariants(res400Query, 400, '400 unsupported param');
          assert.equal(res400Query.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(res400Query.headers.get('ratelimit-remaining'), '59');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
          assert.deepEqual(await res400Query.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid or unsupported OG truth card query parameters.',
          });

          // 404 cacheable (entity not found)
          const res404 = await route.handleOgTruthCardRequest(
            new NextRequest(PRODUCT_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveProduct: async () => null,
            })
          );
          assert.equal(res404.status, 404);
          assert.equal(
            res404.headers.get('cache-control'),
            'public, max-age=0, s-maxage=60'
          );
          assert.equal(res404.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res404.headers.get('x-rate-data-freshness'), 'unknown');
          assert.ok(
            (res404.headers.get('access-control-expose-headers') ?? '')
              .split(',')
              .map((token) => token.trim())
              .includes('X-Rate-Data-Freshness')
          );
          assert.equal(res404.headers.get('x-robots-tag'), 'noindex, nofollow');
          assert.equal(res404.headers.get('access-control-allow-origin'), '*');
          assert.equal(res404.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(res404.headers.get('ratelimit-remaining'), '60');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
          assert.deepEqual(await res404.json(), {
            ok: false,
            error: 'Catalog entity not found for OG truth card.',
          });

          // 404 degraded no-store
          const res404Degraded = await route.handleOgTruthCardRequest(
            new NextRequest(PRODUCT_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveProduct: async () => ({ card: null, degraded: true }),
            })
          );
          assertErrorInvariants(res404Degraded, 404, '404 degraded');
          assert.equal(
            res404Degraded.headers.get('ratelimit-policy'),
            '60;w=60'
          );
          assert.equal(res404Degraded.headers.get('ratelimit-remaining'), '59');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);

          // 429 RATE_LIMIT_EXCEEDED: null-proto, emits and exposes RateLimit-Policy alongside Retry-After and RateLimit-*
          const origNow = Date.now;
          const pinnedNow = origNow();
          Date.now = () => pinnedNow;
          try {
            const burstIp = nextIp();
            const burstLimiter = makeFreshLimiter(3);
            let res429: Response | null = null;
            for (let i = 0; i < 4; i += 1) {
              const r = await route.handleOgTruthCardRequest(
                new NextRequest(PRODUCT_URL, {
                  headers: { 'x-forwarded-for': burstIp },
                }),
                makeResolvers({
                  resolveProduct: async () => null,
                  rateLimiter: burstLimiter,
                })
              );
              if (r.status === 429) {
                res429 = r;
                break;
              }
            }
            assert.ok(res429, 'expected 429 after exceeding limiter');
            assertErrorInvariants(res429, 429, '429 rate limited');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
            assert.equal(
              Object.getPrototypeOf(capturedInits.at(-1)?.headers),
              null
            );
            assert.equal(res429.headers.get('ratelimit-limit'), '3');
            assert.equal(res429.headers.get('ratelimit-remaining'), '0');
            assert.equal(res429.headers.get('ratelimit-reset'), '60');
            assert.equal(res429.headers.get('ratelimit-policy'), '3;w=60');
            assert.equal(res429.headers.get('retry-after'), '60');
            const exposed429 = (
              res429.headers.get('access-control-expose-headers') ?? ''
            )
              .split(',')
              .map((token) => token.trim());
            for (const headerName of [
              'Retry-After',
              'RateLimit-Limit',
              'RateLimit-Remaining',
              'RateLimit-Reset',
              'RateLimit-Policy',
              'X-Rate-Data-Freshness',
            ]) {
              assert.ok(
                exposed429.includes(headerName),
                `expected ${headerName} in Access-Control-Expose-Headers on 429`
              );
            }
            assert.deepEqual(await res429.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error:
                'Rate limit exceeded. Maximum 60 OG card renders per minute.',
            });
          } finally {
            Date.now = origNow;
          }

          // 503 SERVICE_UNAVAILABLE on business { status: 'degraded' }
          const res503Biz = await route.handleOgTruthCardRequest(
            new NextRequest(BUSINESS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveBusiness: async () => ({ status: 'degraded' }),
            })
          );
          assertErrorInvariants(res503Biz, 503, '503 business degraded');
          assert.equal(res503Biz.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(res503Biz.headers.get('ratelimit-remaining'), '59');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
          assert.deepEqual(await res503Biz.json(), {
            ok: false,
            code: 'SERVICE_UNAVAILABLE',
            error: 'Business directory is temporarily unavailable.',
          });

          // 500 internal error
          const res500 = await route.handleOgTruthCardRequest(
            new NextRequest(DEALS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveDeals: async () => {
                throw new Error('PGRST999 unexpected database failure');
              },
            })
          );
          assertErrorInvariants(res500, 500, '500 generic error');
          assert.equal(res500.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(res500.headers.get('ratelimit-remaining'), '59');
          assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
          assert.equal(Object.getPrototypeOf(capturedInits.at(-1)), null);
          assert.deepEqual(await res500.json(), {
            ok: false,
            error: 'Failed to generate OG truth card.',
          });
        }
      );
    });
  });

  describe('2. Guarded 503 SERVICE_UNAVAILABLE vs 500 error handling and Wave 118 preservation', () => {
    it('maps RateDataUnavailableError instances, cross-realm, and null-proto outage errors to 503 SERVICE_UNAVAILABLE across all card types', async () => {
      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('og_card', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.master_products" unavailable',
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError object',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
      ];

      const cardRoutes = [
        { name: 'product', url: PRODUCT_URL, key: 'resolveProduct' },
        { name: 'versus', url: VERSUS_URL, key: 'resolveVersus' },
        { name: 'combo', url: COMBO_URL, key: 'resolveCombo' },
        { name: 'deals', url: DEALS_URL, key: 'resolveDeals' },
        { name: 'business', url: BUSINESS_URL, key: 'resolveBusiness' },
      ] as const;

      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedOgRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          for (const rc of cardRoutes) {
            for (const [label, outageErr] of outageErrors) {
              const res = await route.handleOgTruthCardRequest(
                new NextRequest(rc.url, {
                  headers: { 'x-forwarded-for': nextIp() },
                }),
                makeResolvers({
                  [rc.key]: async () => {
                    throw outageErr;
                  },
                })
              );
              assertErrorInvariants(res, 503, `${rc.name} ${label}`);
              assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
              assert.equal(res.headers.get('ratelimit-remaining'), '59');
              assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
              const body = (await res.json()) as {
                ok: boolean;
                code: string;
                error: string;
              };
              assert.deepEqual(body, {
                ok: false,
                code: 'SERVICE_UNAVAILABLE',
                error: 'OG truth card data is temporarily unavailable.',
              });
              assert.equal(
                /PGRST|relation|schema|timeout/i.test(body.error),
                false
              );
            }
          }
        }
      );
    });

    it('fails safely to 500 on non-outage throws, hostile errors, and throwing isRateDataUnavailableError guard while preserving Wave 118 business count behavior', async () => {
      const throwingNameObj = Object.defineProperty({}, 'name', {
        enumerable: true,
        get() {
          throw new Error('hostile name getter');
        },
      });
      const revokedErr = makeRevokedProxy({
        name: 'RateDataUnavailableError',
      });

      const nonOutageThrows: Array<[string, unknown]> = [
        [
          'plain PGRST503 object without RateDataUnavailableError name',
          { code: 'PGRST503', status: 503, message: 'Upstream timeout' },
        ],
        ['generic Error', new Error('PGRST999 query failed')],
        ['throwing name getter object', throwingNameObj],
        ['revoked Proxy error', revokedErr],
      ];

      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      await withStubbedOgRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          for (const [label, err] of nonOutageThrows) {
            const res = await route.handleOgTruthCardRequest(
              new NextRequest(DEALS_URL, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
              makeResolvers({
                resolveDeals: async () => {
                  throw err;
                },
              })
            );
            assertErrorInvariants(res, 500, label);
            assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(Object.getPrototypeOf(capturedBodies.at(-1)), null);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to generate OG truth card.',
            });
          }
        }
      );

      // Throwing isRateDataUnavailableError guard falls safely to 500
      const guardBodies: unknown[] = [];
      class GuardCapture extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          guardBodies.push(body);
          return NextResponse.json(body, init);
        }
      }
      await withStubbedOgRoute(
        {
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('outage guard exploded');
            },
          },
          nextServer: { NextResponse: GuardCapture },
        },
        async (route) => {
          const res = await route.handleOgTruthCardRequest(
            new NextRequest(DEALS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            }),
            makeResolvers({
              resolveDeals: async () => {
                throw new RateDataUnavailableError('og', { message: 'down' });
              },
            })
          );
          assertErrorInvariants(res, 500, 'throwing outage guard');
          assert.equal(Object.getPrototypeOf(guardBodies.at(-1)), null);
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to generate OG truth card.',
          });
        }
      );

      // Wave 118 preservation: business exact count error-less 503 still renders 200 PNG with Cache-Control: no-store + nosniff + CORS
      setBusinessesTestOverrides({
        readClient: makeBusinessOgClient({
          count: 0,
          data: null,
          error: null,
          status: 503,
        }),
      });
      const wave118Res = await ogRoute.GET(
        new NextRequest(BUSINESS_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        })
      );
      assert.equal(wave118Res.status, 200);
      assert.equal(wave118Res.headers.get('content-type'), 'image/png');
      assert.equal(wave118Res.headers.get('cache-control'), 'no-store');
      assert.equal(wave118Res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(wave118Res.headers.get('access-control-allow-origin'), '*');
    });
  });

  describe('3. Hostile request and header guards fail closed to null-prototype 500', () => {
    it('does not throw uncaught on revoked Proxy requests or throwing headers/nextUrl/url getters', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      const hostileRequests: Array<[string, NextRequest]> = [
        ['revoked Proxy request', makeRevokedProxy(new NextRequest(DEALS_URL))],
        [
          'throwing request.headers getter',
          {
            get headers() {
              throw new Error('hostile headers getter');
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'revoked Proxy request.headers',
          {
            headers: makeRevokedProxy(
              new Headers({ 'x-forwarded-for': nextIp() })
            ),
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'throwing request.headers.get getter',
          {
            headers: {
              get get() {
                throw new Error('hostile headers.get getter');
              },
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'throwing request.nextUrl getter',
          {
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            get nextUrl() {
              throw new Error('hostile nextUrl getter');
            },
          } as unknown as NextRequest,
        ],
        [
          'throwing request.url getter with valid nextUrl.searchParams',
          {
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            nextUrl: {
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            get url() {
              throw new Error('hostile request.url getter');
            },
          } as unknown as NextRequest,
        ],
        ['null request', null as unknown as NextRequest],
        ['array request', [] as unknown as NextRequest],
      ];

      await withStubbedOgRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          for (const [label, req] of hostileRequests) {
            const res = await route.handleOgTruthCardRequest(
              req,
              makeResolvers()
            );
            assertErrorInvariants(res, 500, label);
            assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(
              Object.getPrototypeOf(capturedBodies.at(-1)),
              null,
              `${label}: expected null-prototype 500 body`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to generate OG truth card.',
            });
          }
        }
      );
    });
  });

  describe('4. Bounded URL and query validation (400 INVALID_QUERY) before rate limiting', () => {
    it('supports standard Request, relative URLs, 8192-char URLs, nextUrl.href-only, nextUrl.searchParams override, and rejects __proto__/empty query keys', async () => {
      const seenSlugs: string[] = [];
      const resolvers = makeResolvers({
        resolveProduct: async (slug) => {
          seenSlugs.push(slug);
          return SAMPLE_PRODUCT_CARD;
        },
      });

      // Standard Web Request (no nextUrl)
      const stdRes = await ogRoute.handleOgTruthCardRequest(
        new Request(PRODUCT_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        }),
        resolvers
      );
      assert.equal(stdRes.status, 200);
      assert.equal(stdRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(seenSlugs.at(-1), 'wave184-phone');

      // Relative URL
      const relRes = await ogRoute.handleOgTruthCardRequest(
        {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: '/api/v1/rate/og?type=product&slug=wave184-phone&locale=en',
        } as unknown as Request,
        resolvers
      );
      assert.equal(relRes.status, 200);
      assert.equal(seenSlugs.at(-1), 'wave184-phone');

      // Exact 8,192-char URL (with fragment padding so search stays within OG query cap)
      const fragPrefix = `${PRODUCT_URL}#`;
      const exact8192 = fragPrefix + 'a'.repeat(8_192 - fragPrefix.length);
      assert.equal(exact8192.length, 8_192);
      const res8192 = await ogRoute.handleOgTruthCardRequest(
        {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          url: exact8192,
        } as unknown as Request,
        resolvers
      );
      assert.equal(res8192.status, 200);

      // nextUrl.searchParams override priority
      const overrideRes = await ogRoute.handleOgTruthCardRequest(
        {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          nextUrl: {
            href: `${BASE_URL}?type=product&slug=original-slug&locale=en`,
            searchParams: new URLSearchParams(
              'type=product&slug=override-slug&locale=en'
            ),
          },
          url: `${BASE_URL}?type=product&slug=original-slug&locale=en`,
        } as unknown as NextRequest,
        resolvers
      );
      assert.equal(overrideRes.status, 200);
      assert.equal(seenSlugs.at(-1), 'override-slug');

      // nextUrl.href without searchParams or request.url
      const hrefOnlyRes = await ogRoute.handleOgTruthCardRequest(
        {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          nextUrl: {
            href: `${BASE_URL}?type=product&slug=href-only-slug&locale=en`,
          },
        } as unknown as NextRequest,
        resolvers
      );
      assert.equal(hrefOnlyRes.status, 200);
      assert.equal(seenSlugs.at(-1), 'href-only-slug');

      // Explicit undefined nextUrl.href stays valid
      const undefHrefRes = await ogRoute.handleOgTruthCardRequest(
        {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          nextUrl: {
            href: undefined,
            searchParams: new URLSearchParams(
              'type=product&slug=undef-href-slug&locale=en'
            ),
          },
          url: PRODUCT_URL,
        } as unknown as NextRequest,
        resolvers
      );
      assert.equal(undefHrefRes.status, 200);
      assert.equal(seenSlugs.at(-1), 'undef-href-slug');

      // Percent-encoded invalid UTF-8 (%ED%A0%80) returns clean 400
      const pctRes = await ogRoute.handleOgTruthCardRequest(
        new NextRequest(
          `${BASE_URL}?type=product&slug=wave184%ED%A0%80phone&locale=en`,
          { headers: { 'x-forwarded-for': nextIp() } }
        ),
        resolvers
      );
      assertErrorInvariants(pctRes, 400, '%ED%A0%80 slug');

      // Extra __proto__ or empty query keys must be rejected (never silently stripped to 200)
      for (const badKeyUrl of [
        `${DEALS_URL}&__proto__=1`,
        `${DEALS_URL}&constructor=1`,
        `${DEALS_URL}&=1`,
      ]) {
        const res = await ogRoute.handleOgTruthCardRequest(
          new NextRequest(badKeyUrl, {
            headers: { 'x-forwarded-for': nextIp() },
          }),
          resolvers
        );
        assertErrorInvariants(res, 400, `unsafe query key ${badKeyUrl}`);
      }
    });

    it('rejects >8192-char URLs, >64 params, non-string nextUrl.href, protocol-relative, backslash, non-http(s), control chars, and lone surrogates with 400 INVALID_QUERY BEFORE charging rate limiter', async () => {
      let resolverCalls = 0;
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return NextResponse.json(body, init);
        }
      }

      const sharedIp = nextIp();
      const mkHeaders = () => new Headers({ 'x-forwarded-for': sharedIp });
      // Tiny 3-request limiter proves >30 invalid URLs do NOT consume any quota
      const tightLimiter = makeFreshLimiter(3);

      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const overPrefix = `${DEALS_URL}&p=`;
      const overUrl = overPrefix + 'a'.repeat(8_193 - overPrefix.length);
      assert.equal(overUrl.length, 8_193);

      const invalidRequests: Array<[string, NextRequest]> = [
        [
          '65 params on NextRequest',
          new NextRequest(`${BASE_URL}?${params65}`, { headers: mkHeaders() }),
        ],
        [
          '65 params on request.url',
          {
            headers: mkHeaders(),
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.href with empty searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: `${BASE_URL}?${params65}`,
              searchParams: new URLSearchParams(),
            },
          } as unknown as NextRequest,
        ],
        [
          '65 params on nextUrl.searchParams with valid url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: DEALS_URL,
              searchParams: new URLSearchParams(params65),
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          '8193-char NextRequest',
          new NextRequest(overUrl, { headers: mkHeaders() }),
        ],
        [
          '8193-char request.url',
          { headers: mkHeaders(), url: overUrl } as unknown as NextRequest,
        ],
        [
          '8193-char nextUrl.href with valid searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: overUrl,
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 8193-char request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: DEALS_URL,
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            url: overUrl,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with 65-param request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: DEALS_URL,
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            url: `${BASE_URL}?${params65}`,
          } as unknown as NextRequest,
        ],
        [
          'valid nextUrl.searchParams paired with protocol-relative request.url',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: DEALS_URL,
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            url: '//evil.example/api/v1/rate/og?type=deals',
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (number)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: 12345,
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (null)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: null,
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'non-string nextUrl.href (object)',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: {},
              searchParams: new URLSearchParams('type=deals&locale=en'),
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'non-string request.url',
          { headers: mkHeaders(), url: 99999 } as unknown as NextRequest,
        ],
        [
          'null nextUrl',
          {
            headers: mkHeaders(),
            nextUrl: null,
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'protocol-relative //',
          {
            headers: mkHeaders(),
            url: '//evil.example/api/v1/rate/og?type=deals',
          } as unknown as NextRequest,
        ],
        [
          'leading-space protocol-relative //',
          {
            headers: mkHeaders(),
            url: '  //evil.example/api/v1/rate/og?type=deals',
          } as unknown as NextRequest,
        ],
        [
          'backslash protocol-relative /\\',
          {
            headers: mkHeaders(),
            url: '/\\evil.example/api/v1/rate/og?type=deals',
          } as unknown as NextRequest,
        ],
        [
          'leading backslash \\',
          {
            headers: mkHeaders(),
            url: '\\evil.example/api/v1/rate/og?type=deals',
          } as unknown as NextRequest,
        ],
        [
          'javascript scheme',
          {
            headers: mkHeaders(),
            url: 'javascript:alert(1)',
          } as unknown as NextRequest,
        ],
        [
          'file scheme',
          {
            headers: mkHeaders(),
            url: 'file:///etc/passwd',
          } as unknown as NextRequest,
        ],
        [
          'ftp scheme',
          {
            headers: mkHeaders(),
            url: 'ftp://example.com/og?type=deals',
          } as unknown as NextRequest,
        ],
        [
          'data scheme',
          {
            headers: mkHeaders(),
            url: 'data:text/plain,hello',
          } as unknown as NextRequest,
        ],
        [
          'CRLF control char in URL',
          {
            headers: mkHeaders(),
            url: `${DEALS_URL}\r\nX-Inject: 1`,
          } as unknown as NextRequest,
        ],
        [
          'NUL byte control char in URL',
          {
            headers: mkHeaders(),
            url: `${DEALS_URL}\u0000`,
          } as unknown as NextRequest,
        ],
        [
          'TAB control char in URL',
          {
            headers: mkHeaders(),
            url: `${DEALS_URL}\t1`,
          } as unknown as NextRequest,
        ],
        [
          'control char in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: DEALS_URL,
              searchParams: {
                entries: () => [['type', 'deals\r\n']],
              },
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'raw lone high surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${DEALS_URL}\uD800`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone low surrogate in request.url',
          {
            headers: mkHeaders(),
            url: `${DEALS_URL}\uDC00`,
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.href',
          {
            headers: mkHeaders(),
            nextUrl: { href: `${DEALS_URL}\uD800` },
          } as unknown as NextRequest,
        ],
        [
          'raw lone surrogate in nextUrl.searchParams',
          {
            headers: mkHeaders(),
            nextUrl: {
              href: DEALS_URL,
              searchParams: {
                entries: () => [['type', 'deals\uD800']],
              },
            },
            url: DEALS_URL,
          } as unknown as NextRequest,
        ],
        [
          'empty URL',
          { headers: mkHeaders(), url: '' } as unknown as NextRequest,
        ],
        [
          'whitespace-only URL',
          { headers: mkHeaders(), url: '   ' } as unknown as NextRequest,
        ],
        [
          'missing url and nextUrl',
          { headers: mkHeaders() } as unknown as NextRequest,
        ],
      ];

      assert.ok(invalidRequests.length > 30);

      await withStubbedOgRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const resolvers = makeResolvers({
            resolveDeals: async () => {
              resolverCalls += 1;
              return SAMPLE_DEALS_CARD;
            },
            rateLimiter: tightLimiter,
          });

          for (const [label, req] of invalidRequests) {
            const prevCount = capturedBodies.length;
            const res = await route.handleOgTruthCardRequest(req, resolvers);
            assertErrorInvariants(res, 400, label);
            assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
            assert.equal(capturedBodies.length, prevCount + 1);
            assert.equal(
              Object.getPrototypeOf(capturedBodies.at(-1)),
              null,
              `${label}: expected null-prototype 400 body`
            );
            assert.deepEqual(await res.json(), {
              ok: false,
              code: 'INVALID_QUERY',
              error: 'Invalid request query',
            });
          }

          assert.equal(
            resolverCalls,
            0,
            'rejected 400 INVALID_QUERY requests must never invoke resolvers'
          );

          // Same IP must still have all 3 untouched requests in tightLimiter
          for (let i = 0; i < 3; i += 1) {
            const okRes = await route.handleOgTruthCardRequest(
              new NextRequest(DEALS_URL, { headers: mkHeaders() }),
              resolvers
            );
            assert.equal(okRes.status, 200);
          }
          assert.equal(resolverCalls, 3);

          // 4th valid request from same IP now hits 429
          const fourthRes = await route.handleOgTruthCardRequest(
            new NextRequest(DEALS_URL, { headers: mkHeaders() }),
            resolvers
          );
          assertErrorInvariants(fourthRes, 429, '4th valid request hits 429');
        }
      );
    });
  });

  describe('5. Object.prototype pollution isolation', () => {
    it('ignores polluted Object.prototype properties on request, nextUrl, headers, and response init', async () => {
      // Non-enumerable prototype pollution (avoids breaking third-party Satori CSS style for..in)
      await withPollutedObjectProto(
        {
          nextUrl: {
            value: {
              href: '//evil.example/polluted',
              searchParams: new URLSearchParams('type=bad'),
            },
            writable: true,
            configurable: true,
          },
          url: {
            value: '//evil.example/polluted-url',
            writable: true,
            configurable: true,
          },
          href: {
            value: '//evil.example/polluted-href',
            writable: true,
            configurable: true,
          },
          searchParams: {
            value: new URLSearchParams('type=bad'),
            writable: true,
            configurable: true,
          },
          headers: {
            value: new Headers({ 'x-forwarded-for': '203.0.113.99' }),
            writable: true,
            configurable: true,
          },
        },
        async () => {
          // Valid request succeeds with 200 PNG despite polluted Object.prototype
          const res = await ogRoute.handleOgTruthCardRequest(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: {},
              url: '/api/v1/rate/og?type=deals&locale=en',
            } as unknown as NextRequest,
            makeResolvers()
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('content-type'), 'image/png');
          assert.equal(
            res.headers.get('cache-control'),
            OG_TRUTH_CARD_CACHE_CONTROL
          );
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );

      // Enumerable prototype pollution on all JSON / 204 responses proves null-proto init & headers leak zero keys
      await withPollutedObjectProto(
        {
          nextUrl: {
            value: {
              href: '//evil.example/polluted',
              searchParams: new URLSearchParams('type=bad'),
            },
            writable: true,
            enumerable: true,
            configurable: true,
          },
          url: {
            value: '//evil.example/polluted-url',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          href: {
            value: '//evil.example/polluted-href',
            writable: true,
            enumerable: true,
            configurable: true,
          },
          searchParams: {
            value: new URLSearchParams('type=bad'),
            writable: true,
            enumerable: true,
            configurable: true,
          },
          headers: {
            value: new Headers({ 'x-forwarded-for': '203.0.113.99' }),
            writable: true,
            enumerable: true,
            configurable: true,
          },
          'X-Polluted': {
            value: 'injected',
            writable: true,
            enumerable: true,
            configurable: true,
          },
        },
        async () => {
          // Valid 404 request ignores polluted nextUrl/url/href/searchParams/headers and leaks zero X-Polluted
          const notFoundRes = await ogRoute.handleOgTruthCardRequest(
            {
              headers: new Headers({ 'x-forwarded-for': nextIp() }),
              nextUrl: {},
              url: '/api/v1/rate/og?type=product&slug=missing-polluted&locale=en',
            } as unknown as NextRequest,
            makeResolvers({ resolveProduct: async () => null })
          );
          assert.equal(notFoundRes.status, 404);
          assert.equal(
            notFoundRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(notFoundRes.headers.get('x-polluted'), null);

          // Empty request does NOT inherit polluted Object.prototype.url/nextUrl
          const emptyRes = await ogRoute.handleOgTruthCardRequest(
            {} as unknown as NextRequest,
            makeResolvers()
          );
          assertErrorInvariants(emptyRes, 400, 'empty req under pollution');
          assert.equal(emptyRes.headers.get('x-polluted'), null);

          // OPTIONS under enumerable pollution leaks zero polluted headers
          const optRes = await ogRoute.OPTIONS();
          assert.equal(optRes.status, 204);
          assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(optRes.headers.get('x-polluted'), null);
        }
      );
    });
  });

  describe('6. Default resolver X-Rate-Data-Freshness (DOS/Rate#6789)', () => {
    const CATEGORY_ID = 'cat-smartphones';

    function makeMasterProduct(
      id: string,
      slug: string,
      name: string,
      updatedAt: string
    ) {
      return {
        id,
        slug,
        name,
        model: name,
        brand: 'RateLab',
        status: 'published',
        category_id: CATEGORY_ID,
        entity_type: 'product',
        rating_score: 4.5,
        user_rating_weighted: 4.5,
        average_rating: 4.5,
        expert_rating: 8.6,
        total_reviews: 40,
        authentic_review_count: 36,
        min_price: 15_000_000,
        max_price: 17_000_000,
        merchant_count: 2,
        criteria_scores: {},
        expert_criteria_scores: {},
        metadata: { category_slug: 'smartphones' },
        specifications: {},
        key_specs: {},
        thumbnail: null,
        images: [],
        updated_at: updatedAt,
      };
    }

    function makeOffer(id: string, observedAt: string, price = 15_000_000) {
      return {
        id,
        merchant_id: 'merchant-1',
        merchant_name: 'Shop A',
        platform: 'shopee',
        availability: 'in_stock',
        price_current: price,
        observed_at: observedAt,
      };
    }

    it('product default resolver reports newest timestamp for single product and chunked offers', async () => {
      const productUpdatedAt = '2026-12-01T08:00:00.000Z';
      const olderOfferIso = '2026-12-05T10:00:00.000Z';
      const newestChunkedOfferIso = '2026-12-20T14:30:00.000Z';
      const singleProduct = makeMasterProduct(
        'prod-single',
        'wave184-phone',
        'Wave 184 Single Phone',
        productUpdatedAt
      );
      const chunkedOffers = Array.from({ length: 205 }, (_, idx) =>
        makeOffer(
          `offer-single-${idx}`,
          idx === 204 ? newestChunkedOfferIso : olderOfferIso
        )
      );

      await withStubbedOgRoute(
        {
          itemRoute: {
            getCachedCatalogSlugResolution: async () => null,
            getCachedCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
            getCachedItemVariants: async () => [],
          },
          serverRate: {
            getCachedMasterProductBySlug: async (slug: string) =>
              slug === singleProduct.slug ? singleProduct : null,
            getCachedMasterProductOffers: async (id: string) =>
              id === singleProduct.id ? chunkedOffers : [],
            getCachedFilteredReviewCountsByMaster: async () => ({}),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(PRODUCT_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('content-type'), 'image/png');
          assert.equal(
            res.headers.get('x-rate-data-freshness'),
            newestChunkedOfferIso
          );
        }
      );
    });

    it('product default resolver reports newest timestamp across all Item variants (including non-default variant chunked offers and product timestamps)', async () => {
      const defaultProductIso = '2026-12-02T00:00:00.000Z';
      const defaultOfferIso = '2026-12-04T00:00:00.000Z';
      const secondaryProductIso = '2026-12-12T09:15:00.000Z';
      const secondaryOfferOldIso = '2026-12-06T00:00:00.000Z';
      const secondaryOfferNewestIso = '2026-12-23T18:45:00.000Z';

      const defaultProduct = makeMasterProduct(
        'prod-var-a',
        'wave184-phone-128gb',
        'Wave 184 Phone 128GB',
        defaultProductIso
      );
      const secondaryProduct = makeMasterProduct(
        'prod-var-b',
        'wave184-phone-256gb',
        'Wave 184 Phone 256GB',
        secondaryProductIso
      );
      const itemRecord = {
        id: 'item-wave184-phone',
        slug: 'wave184-phone',
        name: 'Wave 184 Phone',
        default_variant_id: 'var-a',
      };
      const variants = [
        {
          id: 'var-a',
          slug: 'wave184-phone-128gb',
          variant_key: '128gb',
          min_price: 15_000_000,
          max_price: 16_000_000,
          merchant_count: 2,
        },
        {
          id: 'var-b',
          slug: 'wave184-phone-256gb',
          variant_key: '256gb',
          min_price: 18_000_000,
          max_price: 19_000_000,
          merchant_count: 2,
        },
      ];
      const bySlug = new Map([
        [defaultProduct.slug, defaultProduct],
        [secondaryProduct.slug, secondaryProduct],
      ]);

      // Case A: non-default variant offer past index 200 wins
      await withStubbedOgRoute(
        {
          itemRoute: {
            getCachedCatalogSlugResolution: async () => ({
              kind: 'item',
              item: itemRecord,
            }),
            getCachedCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
            getCachedItemVariants: async () => variants,
          },
          serverRate: {
            getCachedMasterProductBySlug: async (slug: string) =>
              bySlug.get(slug) ?? null,
            getCachedMasterProductOffers: async (id: string) => {
              if (id === defaultProduct.id) {
                return [makeOffer('offer-a-1', defaultOfferIso, 15_000_000)];
              }
              if (id === secondaryProduct.id) {
                return Array.from({ length: 210 }, (_, idx) =>
                  makeOffer(
                    `offer-b-${idx}`,
                    idx === 209
                      ? secondaryOfferNewestIso
                      : secondaryOfferOldIso,
                    18_000_000
                  )
                );
              }
              return [];
            },
            getCachedFilteredReviewCountsByMaster: async () => ({}),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(PRODUCT_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('x-rate-data-freshness'),
            secondaryOfferNewestIso
          );
        }
      );

      // Case B: variant fallback branch records non-default variant product.updated_at when newer than offers
      await withStubbedOgRoute(
        {
          itemRoute: {
            getCachedCatalogSlugResolution: async () => ({
              kind: 'variant',
              item: itemRecord,
              variant: {
                id: 'var-missing',
                slug: 'wave184-phone-512gb',
                variant_key: '512gb',
              },
            }),
            getCachedCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
            getCachedItemVariants: async () => variants,
          },
          serverRate: {
            getCachedMasterProductBySlug: async (slug: string) =>
              bySlug.get(slug) ?? null,
            getCachedMasterProductOffers: async (id: string) => {
              if (id === defaultProduct.id) {
                return [makeOffer('offer-a-1', defaultOfferIso, 15_000_000)];
              }
              if (id === secondaryProduct.id) {
                return [
                  makeOffer('offer-b-1', secondaryOfferOldIso, 18_000_000),
                ];
              }
              return [];
            },
            getCachedFilteredReviewCountsByMaster: async () => ({}),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?type=product&slug=wave184-phone-512gb&locale=en`,
              { headers: { 'x-forwarded-for': nextIp() } }
            )
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('x-rate-data-freshness'),
            secondaryProductIso
          );
        }
      );
    });

    it('versus default resolver reports newest timestamp across both compared products', async () => {
      const prodAIso = '2026-12-08T06:00:00.000Z';
      const prodBIso = '2026-12-19T11:20:00.000Z';
      const prodA = makeMasterProduct(
        'prod-vs-a',
        'wave184-phone-a',
        'Wave 184 Phone A',
        prodAIso
      );
      const prodB = makeMasterProduct(
        'prod-vs-b',
        'wave184-phone-b',
        'Wave 184 Phone B',
        prodBIso
      );

      await withStubbedOgRoute(
        {
          itemCompare: {
            resolveVersusPlan: async () => ({
              kind: 'render',
              slugA: prodA.slug,
              slugB: prodB.slug,
              canonical: `/compare/${prodA.slug}-vs-${prodB.slug}`,
            }),
          },
          itemRoute: {
            getCachedCategorySlugById: async () =>
              new Map([[CATEGORY_ID, 'smartphones']]),
          },
          serverRate: {
            getCachedCompareMasterProducts: async () => [prodA, prodB],
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(VERSUS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('content-type'), 'image/png');
          assert.equal(res.headers.get('x-rate-data-freshness'), prodBIso);
        }
      );
    });

    it('deals default resolver reports newest timestamp from deal radar records', async () => {
      const olderDealIso = '2026-12-07T03:00:00.000Z';
      const newestTrapIso = '2026-12-21T16:05:00.000Z';

      await withStubbedOgRoute(
        {
          deals: {
            getCrossPlatformDealRadarWithStatus: async () => ({
              radar: {
                genuineDeals: [
                  {
                    productName: 'Wave 184 Deal Phone',
                    categorySlug: 'smartphones',
                    currency: 'VND',
                    priceCurrent: 12_000_000,
                    savingsVsMedianPct: 18,
                    marketOfferCount: 4,
                    observed_at: olderDealIso,
                  },
                ],
                fakeSaleTraps: [
                  {
                    productName: 'Wave 184 Trap Phone',
                    observed_at: newestTrapIso,
                  },
                ],
                totalOffersAnalyzed: 40,
                totalClustersAnalyzed: 12,
              },
              degraded: false,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(DEALS_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('content-type'), 'image/png');
          assert.equal(res.headers.get('x-rate-data-freshness'), newestTrapIso);
        }
      );
    });

    it('business default resolver reports newest timestamp across business row and approved listings', async () => {
      const newestListingIso = '2026-12-24T22:10:00.000Z';
      const businessWithNewerListing = {
        ...BUSINESS_ROW,
        updated_at: '2026-12-10T00:00:00.000Z',
      };
      const listingsWithNewer = HUNDRED_BUSINESS_LISTINGS.map((row, idx) =>
        idx === 42 ? { ...row, updated_at: newestListingIso } : row
      );
      const client = {
        schema: () => ({
          from: (table: string) => {
            const filters: Array<(row: Record<string, unknown>) => boolean> =
              [];
            let headCountMode = false;
            const execute = () => {
              const source: Array<Record<string, unknown>> =
                table === 'businesses'
                  ? [businessWithNewerListing]
                  : table === 'business_listings'
                    ? listingsWithNewer
                    : table === 'items'
                      ? [BUSINESS_ITEM_ROW]
                      : [];
              return source.filter((row) => filters.every((fn) => fn(row)));
            };
            const builder: Record<string, unknown> = {
              select(
                _cols?: string,
                opts?: { count?: string; head?: boolean }
              ) {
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
                const rows = execute();
                if (table === 'business_listings' && headCountMode) {
                  return Promise.resolve({
                    data: null,
                    count: rows.length,
                    error: null,
                    status: 200,
                  }).then(onfulfilled, onrejected);
                }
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

      setBusinessesTestOverrides({ readClient: client });
      const res = await ogRoute.GET(
        new NextRequest(BUSINESS_URL, {
          headers: { 'x-forwarded-for': nextIp() },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert.equal(res.headers.get('x-rate-data-freshness'), newestListingIso);
    });
  });
});
