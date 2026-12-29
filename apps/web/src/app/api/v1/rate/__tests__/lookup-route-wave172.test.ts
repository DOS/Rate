import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  computeProductRadarSignal,
  getMasterProductCategorySlug,
} from '@/server/rate';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { withApiDisplayName } from '../display-name';
import * as lookupRoute from '../lookup/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/lookup';
const FRESH_OBSERVED_AT = new Date(Date.now() - 3_600_000).toISOString();
const MASTER_UPDATED_AT = new Date(Date.now() - 86_400_000).toISOString();

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  const third = Math.floor(ipCounter / 250) + 20;
  const fourth = (ipCounter % 250) + 1;
  return `198.51.${third}.${fourth}`;
}

function makeMasterProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111115688',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    status: 'published',
    min_price: 22_000_000,
    max_price: 32_000_000,
    merchant_count: 300,
    rating_score: 4.7,
    authentic_review_count: 24,
    updated_at: MASTER_UPDATED_AT,
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
    key_specs: {},
    ...overrides,
  };
}

function makeOffer(
  index: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const platform =
    typeof overrides.platform === 'string' ? overrides.platform : 'shopee';
  return {
    id: `offer-5688-${index}`,
    cluster_id: '11111111-1111-4111-8111-111111115688',
    platform,
    title: 'Samsung QA65QN70H Official',
    price_current: 26_000_000,
    price_original: null,
    currency: 'VND',
    in_stock: true,
    availability: 'in_stock',
    url: `https://${platform}.vn/product/8821/${568800 + index}`,
    observed_at: FRESH_OBSERVED_AT,
    merchant: {
      id: `merchant-5688-${index}`,
      name: `Store ${index}`,
      platform,
      is_official: true,
      risk_score: 5,
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
    },
    ...overrides,
  };
}

function make300OffersWithDealBeyond250(): Array<Record<string, unknown>> {
  const offers: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 300; i += 1) {
    if (i === 280) {
      offers.push(
        makeOffer(i, {
          platform: 'lazada',
          price_current: 22_000_000,
          price_original: 26_000_000,
          merchant: {
            id: 'merchant-5688-280',
            name: 'Lazada Official Flagship',
            platform: 'lazada',
            is_official: true,
            risk_score: 4,
            dosafe_risk_score: 4,
            dosafe_risk_known: true,
            review_risk_score: 4,
            review_risk_breakdown: { total_reviews: 40 },
          },
        })
      );
      continue;
    }
    if (i === 290) {
      offers.push(
        makeOffer(i, {
          platform: 'tiki',
          price_current: 32_000_000,
          price_original: 39_000_000,
          merchant: {
            id: 'merchant-5688-290',
            name: 'Tiki Inflated Store',
            platform: 'tiki',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 5,
            dosafe_risk_known: true,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 20 },
          },
        })
      );
      continue;
    }
    offers.push(makeOffer(i));
  }
  return offers;
}

interface RouteModuleStubs {
  rate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof lookupRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../lookup/route');
  const realRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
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
    if (req === '@/server/rate' && stubs.rate) {
      return { ...realRate, ...stubs.rate };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const freshRoute = require(routePath) as typeof lookupRoute;
    await fn(freshRoute);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

describe('GET /api/v1/rate/lookup full-offers radarSignal before 250-item payload cap (DOS/Rate#5688)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    assert.deepEqual(Object.keys(lookupRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof lookupRoute.OPTIONS, 'function');
    assert.equal(typeof lookupRoute.GET, 'function');
  });

  it('computes radarSignal across all 300 offers when the best deal sits at offer #280 while capping data.allOffers at 250', async () => {
    const rawMaster = makeMasterProduct() as unknown as Parameters<
      typeof computeProductRadarSignal
    >[0];
    const offers300 = make300OffersWithDealBeyond250();
    const categorySlug = getMasterProductCategorySlug(rawMaster);
    const enrichedMaster = withApiDisplayName(
      applyCategorySpecTemplate(categorySlug, rawMaster),
      'en',
      { categorySlug }
    );
    const expectedFullRadar = computeProductRadarSignal(
      enrichedMaster,
      offers300 as unknown as Parameters<typeof computeProductRadarSignal>[1]
    );
    const truncated250Radar = computeProductRadarSignal(
      enrichedMaster,
      offers300.slice(0, 250) as unknown as Parameters<
        typeof computeProductRadarSignal
      >[1]
    );

    // Confirm the fixture actually distinguishes 300 offers from 250 offers.
    assert.equal(truncated250Radar.genuineDeal, null);
    assert.equal(truncated250Radar.fakeSaleTrap, null);
    assert.equal(truncated250Radar.priceSpread, null);
    assert.ok(expectedFullRadar.genuineDeal !== null);
    assert.ok(expectedFullRadar.fakeSaleTrap !== null);
    assert.ok(expectedFullRadar.priceSpread !== null);

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: rawMaster,
            matchedOffer: offers300[0]!,
            merchantProfile: null,
            allOffers: offers300,
            suggestions: [],
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=samsung-qa65qn70h&locale=en`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: Array<{
              id: string;
              merchant?: Record<string, unknown>;
            }>;
            radarSignal: typeof expectedFullRadar | null;
          };
        };

        assert.equal(body.ok, true);
        // Response payload remains bounded at 250 sanitized offers.
        assert.equal(body.data.allOffers.length, 250);
        assert.equal(body.data.allOffers[0]?.id, 'offer-5688-0');
        assert.equal(body.data.allOffers[249]?.id, 'offer-5688-249');
        assert.equal(
          'dosafe_risk_known' in (body.data.allOffers[0]?.merchant ?? {}),
          false
        );

        // radarSignal matches computeProductRadarSignal(masterProduct, all300Offers).
        assert.deepEqual(body.data.radarSignal, expectedFullRadar);
        assert.equal(
          body.data.radarSignal?.genuineDeal?.priceCurrent,
          22_000_000
        );
        assert.equal(body.data.radarSignal?.genuineDeal?.platform, 'lazada');
        assert.equal(
          body.data.radarSignal?.genuineDeal?.merchantId,
          'merchant-5688-280'
        );
        assert.equal(body.data.radarSignal?.genuineDeal?.marketOfferCount, 300);
        assert.equal(
          body.data.radarSignal?.fakeSaleTrap?.priceCurrent,
          32_000_000
        );
        assert.equal(
          body.data.radarSignal?.fakeSaleTrap?.marketOfferCount,
          300
        );
        assert.equal(body.data.radarSignal?.priceSpread?.minPrice, 22_000_000);
        assert.equal(body.data.radarSignal?.priceSpread?.maxPrice, 32_000_000);
        assert.equal(body.data.radarSignal?.priceSpread?.offerCount, 300);
        assert.equal(
          body.data.radarSignal?.priceSpread?.cheapestPlatform,
          'lazada'
        );
        assert.equal(
          body.data.radarSignal?.priceSpread?.priciestPlatform,
          'tiki'
        );
      }
    );
  });

  it('fills 250 valid publicAllOffers when malformed offers appear before index 250 and stops at 250', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as {
      withPublicOfferReviewRisk: (offer: Record<string, unknown>) => unknown;
    };

    const rawOffers: unknown[] = [];
    // 5 non-plain-record entries (dropped before safeAllOffers)
    for (let i = 0; i < 5; i += 1) {
      rawOffers.push(`not-an-offer-${i}`);
    }
    // 5 offers that throw inside withPublicOfferReviewRisk
    for (let i = 0; i < 5; i += 1) {
      rawOffers.push(makeOffer(i, { id: `offer-throw-${i}` }));
    }
    // 5 offers whose risk sanitizer returns a non-plain-record
    for (let i = 0; i < 5; i += 1) {
      rawOffers.push(makeOffer(i, { id: `offer-bad-return-${i}` }));
    }
    // 280 valid offers (250 emitted; remaining 30 must not invoke sanitizer)
    for (let i = 0; i < 280; i += 1) {
      rawOffers.push(makeOffer(i, { id: `offer-valid-${i}` }));
    }

    let sanitizerCalls = 0;

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct(),
            matchedOffer: rawOffers[15],
            merchantProfile: null,
            allOffers: rawOffers,
            suggestions: [],
          }),
        },
        apiHandler: {
          withPublicOfferReviewRisk: (offer: Record<string, unknown>) => {
            sanitizerCalls += 1;
            const id = String(offer.id ?? '');
            if (id.startsWith('offer-throw-')) {
              throw new Error('synthetic offer sanitizer boom');
            }
            if (id.startsWith('offer-bad-return-')) {
              return 'not-a-plain-record';
            }
            return realApiHandler.withPublicOfferReviewRisk(offer);
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=malformed-before-250`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: Array<{ id: string }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
        assert.equal(body.data.allOffers[0]?.id, 'offer-valid-0');
        assert.equal(body.data.allOffers[249]?.id, 'offer-valid-249');
        // 5 throwing + 5 bad-return + 250 valid + 1 matchedOffer = 261 calls;
        // loop terminates immediately once publicAllOffers reaches 250.
        assert.equal(sanitizerCalls, 261);
      }
    );
  });

  it('scans sparse allOffers without touching holes, survives throwing element getters, and enforces the 20,000-offer radar cap', async () => {
    // 1. Sparse array with 300 populated offers at high indices plus throwing element getters.
    const watch = createHoleWatch();
    const sparseOffers = new Array<Record<string, unknown>>(1_000_000);
    const offers300 = make300OffersWithDealBeyond250();
    Object.defineProperty(sparseOffers, 10, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('synthetic element getter boom');
      },
    });
    for (let i = 0; i < offers300.length; i += 1) {
      sparseOffers[999_000 + i] = offers300[i]!;
    }
    const trackedSparse = watch.track(sparseOffers);

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct(),
            matchedOffer: offers300[0]!,
            merchantProfile: null,
            allOffers: trackedSparse,
            suggestions: [],
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=sparse-300-throwing`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: unknown[];
            radarSignal: {
              genuineDeal: {
                priceCurrent: number;
                marketOfferCount: number;
              } | null;
              priceSpread: {
                minPrice: number;
                maxPrice: number;
                offerCount: number;
              } | null;
            } | null;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
        assert.equal(
          body.data.radarSignal?.genuineDeal?.priceCurrent,
          22_000_000
        );
        assert.equal(body.data.radarSignal?.genuineDeal?.marketOfferCount, 300);
        assert.equal(body.data.radarSignal?.priceSpread?.minPrice, 22_000_000);
        assert.equal(body.data.radarSignal?.priceSpread?.maxPrice, 32_000_000);
        assert.equal(body.data.radarSignal?.priceSpread?.offerCount, 300);
        // 1 throwing getter + 300 populated indices in a 1,000,000-slot sparse array -> 301 reads, 0 holes touched.
        assert.equal(watch.indexReads, 301);
        watch.assertNoHoleScan(350);
      }
    );

    // 2. Upper bound MAX_LOOKUP_RADAR_OFFERS = 20_000 excludes entries at index >= 20_000.
    const oversizedOffers: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 20_005; i += 1) {
      oversizedOffers.push(
        makeOffer(i, {
          platform: i < 20_000 ? 'shopee' : 'lazada',
          price_current: i < 20_000 ? 26_000_000 : 21_000_000,
          price_original: i < 20_000 ? null : 26_000_000,
        })
      );
    }

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct(),
            matchedOffer: oversizedOffers[0]!,
            merchantProfile: null,
            allOffers: oversizedOffers,
            suggestions: [],
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=cap-20000`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: unknown[];
            radarSignal: {
              genuineDeal: unknown;
              priceSpread: unknown;
            } | null;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
        // All first 20,000 offers are identical 26M shopee listings; offers 20,000..20,004 (21M lazada) are excluded.
        assert.equal(body.data.radarSignal?.genuineDeal, null);
        assert.equal(body.data.radarSignal?.priceSpread, null);
      }
    );
  });

  it('emits RateLimit-Policy: 30;w=60 matching RateLimit-Limit on post-limiter 400/500/503 errors (DOS/Rate#6510)', async () => {
    const res400 = await lookupRoute.GET(
      new NextRequest(BASE_URL, {
        headers: { 'x-forwarded-for': nextTestIp() },
      })
    );
    assert.equal(res400.status, 400);
    assert.equal(res400.headers.get('ratelimit-limit'), '30');
    assert.equal(res400.headers.get('ratelimit-policy'), '30;w=60');

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => null,
        },
      },
      async (route) => {
        const res500Invalid = await route.GET(
          new NextRequest(`${BASE_URL}?q=non-record`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res500Invalid.status, 500);
        assert.equal(res500Invalid.headers.get('ratelimit-limit'), '30');
        assert.equal(res500Invalid.headers.get('ratelimit-policy'), '30;w=60');
      }
    );

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw new RateDataUnavailableError('db outage', null);
          },
        },
      },
      async (route) => {
        const res503 = await route.GET(
          new NextRequest(`${BASE_URL}?q=outage`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res503.status, 503);
        assert.equal(res503.headers.get('ratelimit-limit'), '30');
        assert.equal(res503.headers.get('ratelimit-policy'), '30;w=60');
      }
    );

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => {
            throw new Error('boom');
          },
        },
      },
      async (route) => {
        const res500Catch = await route.GET(
          new NextRequest(`${BASE_URL}?q=boom`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res500Catch.status, 500);
        assert.equal(res500Catch.headers.get('ratelimit-limit'), '30');
        assert.equal(res500Catch.headers.get('ratelimit-policy'), '30;w=60');
      }
    );
  });
});
