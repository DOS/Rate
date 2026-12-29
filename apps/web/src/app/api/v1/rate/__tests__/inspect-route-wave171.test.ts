import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { DATA_FRESHNESS_HEADER } from '@/server/rate/agent-telemetry';
import * as inspectRoute from '../inspect/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/inspect';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function relativeIsoAgo(offsetMs: number): string {
  return new Date(Date.now() - offsetMs).toISOString();
}

let ipCounter = 1;
function nextTestIp(): string {
  ipCounter += 1;
  const third = Math.floor(ipCounter / 250) + 10;
  const fourth = (ipCounter % 250) + 1;
  return `198.51.${third}.${fourth}`;
}

function makeMasterProduct(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111115674',
    slug: 'samsung-qa65qn70h',
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    status: 'published',
    min_price: 20_000_000,
    max_price: 32_000_000,
    merchant_count: 300,
    rating_score: 4.7,
    authentic_review_count: 24,
    updated_at: relativeIsoAgo(DAY_MS),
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
    id: `offer-5674-${index}`,
    cluster_id: '11111111-1111-4111-8111-111111115674',
    platform,
    title: 'Samsung QA65QN70H Official',
    price_current: 20_000_000,
    price_original: null,
    currency: 'VND',
    in_stock: true,
    availability: 'in_stock',
    url: `https://${platform}.vn/product/8821/${567400 + index}`,
    observed_at: relativeIsoAgo(HOUR_MS),
    merchant: {
      id: `merchant-5674-${index}`,
      name: `Store ${index}`,
      platform,
      is_official: true,
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 0 },
    },
    ...overrides,
  };
}

function make300SortedOffers(): Array<Record<string, unknown>> {
  const offers: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 140; i += 1) {
    offers.push(
      makeOffer(i, {
        platform: 'shopee',
        price_current: 22_500_000,
        price_original: 25_000_000,
        merchant: {
          id: `merchant-5674-${i}`,
          name: `Store ${i}`,
          platform: 'shopee',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 20 },
        },
      })
    );
  }
  for (let i = 140; i < 250; i += 1) {
    offers.push(
      makeOffer(i, {
        platform: 'shopee',
        price_current: 26_000_000,
        price_original: null,
        merchant: {
          id: `merchant-5674-${i}`,
          name: `Store ${i}`,
          platform: 'shopee',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 20 },
        },
      })
    );
  }
  for (let i = 250; i < 300; i += 1) {
    offers.push(
      makeOffer(i, {
        platform: 'lazada',
        price_current: 32_000_000,
        price_original: 39_000_000,
        merchant: {
          id: `merchant-5674-${i}`,
          name: `Store ${i}`,
          platform: 'lazada',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          dosafe_risk_known: true,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 20 },
        },
      })
    );
  }
  return offers;
}

interface RouteModuleStubs {
  rate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof inspectRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../inspect/route');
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
    const freshRoute = require(routePath) as typeof inspectRoute;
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

describe('GET /api/v1/rate/inspect full-offers verdict and radar before 250-item cap (DOS/Rate#5674)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    assert.deepEqual(Object.keys(inspectRoute).sort(), ['GET', 'OPTIONS']);
    assert.equal(typeof inspectRoute.OPTIONS, 'function');
    assert.equal(typeof inspectRoute.GET, 'function');
  });

  it('computes priceVerdict and radarSignal across all 300 offers while capping allOffers response at 250', async () => {
    const offers300 = make300SortedOffers();
    const matchedOffer = offers300[0]!;

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct(),
            matchedOffer,
            merchantProfile: null,
            allOffers: offers300,
            suggestions: [],
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(
            `${BASE_URL}?q=samsung-qa65qn70h&price=23000000&locale=en`,
            {
              headers: { 'x-forwarded-for': nextTestIp() },
            }
          )
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: Array<{
              id: string;
              merchant?: {
                review_risk_score: number | null;
                dosafe_risk_score: number | null;
              };
            }>;
            priceVerdict: {
              verdict: string;
              marketMinPrice: number | null;
              marketMedianPrice: number | null;
              marketMaxPrice: number | null;
              vsMarketMedianPct: number | null;
            };
            radarSignal: {
              genuineDeal: {
                marketMedianPrice: number;
                marketMaxPrice: number;
                marketOfferCount: number;
              } | null;
              fakeSaleTrap: {
                priceCurrent: number;
                marketMedianPrice: number;
                marketOfferCount: number;
              } | null;
              priceSpread: {
                minPrice: number;
                maxPrice: number;
                medianPrice: number;
                offerCount: number;
                platformCount: number;
                priciestPlatform: string;
              } | null;
            } | null;
          };
        };

        assert.equal(body.ok, true);
        // Response payload stays bounded at 250 sanitized offers.
        assert.equal(body.data.allOffers.length, 250);
        assert.equal(body.data.allOffers[0]?.id, 'offer-5674-0');
        assert.equal(body.data.allOffers[249]?.id, 'offer-5674-249');
        assert.equal(
          'dosafe_risk_known' in (body.data.allOffers[0]?.merchant ?? {}),
          false
        );

        // Full 300-offer distribution: 140 at 22.5M, 110 at 26M, 50 at 32M.
        // If truncated at 250, median would be 22.5M, max 26M, and 23M would be fair_price (+2.2%).
        // With all 300 offers, median is 26M, max 32M, and 23M is a genuine_deal (-11.5%).
        assert.equal(body.data.priceVerdict.marketMinPrice, 22_500_000);
        assert.equal(body.data.priceVerdict.marketMedianPrice, 26_000_000);
        assert.equal(body.data.priceVerdict.marketMaxPrice, 32_000_000);
        assert.equal(body.data.priceVerdict.verdict, 'genuine_deal');

        // Radar signal also sees offers 250..299 (lazada at 32M with 39M fake markup).
        assert.ok(body.data.radarSignal !== null);
        assert.equal(
          body.data.radarSignal.genuineDeal?.marketMedianPrice,
          26_000_000
        );
        assert.equal(
          body.data.radarSignal.genuineDeal?.marketMaxPrice,
          32_000_000
        );
        assert.equal(body.data.radarSignal.genuineDeal?.marketOfferCount, 300);
        assert.ok(body.data.radarSignal.priceSpread !== null);
        assert.equal(body.data.radarSignal.priceSpread.minPrice, 22_500_000);
        assert.equal(body.data.radarSignal.priceSpread.maxPrice, 32_000_000);
        assert.equal(body.data.radarSignal.priceSpread.medianPrice, 26_000_000);
        assert.equal(body.data.radarSignal.priceSpread.offerCount, 300);
        assert.equal(body.data.radarSignal.priceSpread.platformCount, 2);
        assert.equal(
          body.data.radarSignal.priceSpread.priciestPlatform,
          'lazada'
        );
        assert.ok(body.data.radarSignal.fakeSaleTrap !== null);
        assert.equal(
          body.data.radarSignal.fakeSaleTrap.priceCurrent,
          32_000_000
        );
        assert.equal(body.data.radarSignal.fakeSaleTrap.marketOfferCount, 300);
      }
    );
  });

  it('infers listing currency from offers beyond index 250 when earlier offers omit currency', async () => {
    const offers: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 260; i += 1) {
      offers.push(
        makeOffer(i, {
          price_current: 5.5,
          price_original: null,
          currency: i >= 255 ? 'PCT' : undefined,
        })
      );
    }

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct({
              min_price: 5.5,
              max_price: 5.5,
            }),
            matchedOffer: offers[0]!,
            merchantProfile: null,
            allOffers: offers,
            suggestions: [],
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=savings-plan-pct&price=5.5`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: unknown[];
            priceVerdict: { currency: string };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.priceVerdict.currency, 'PCT');
        assert.equal(body.data.allOffers.length, 250);
      }
    );
  });

  it('fills 250 valid publicAllOffers when malformed offers are dropped before index 250 and stops at 250', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as {
      withPublicOfferReviewRisk: (offer: Record<string, unknown>) => unknown;
    };

    const rawOffers: unknown[] = [];
    // 5 non-plain-record entries (filtered before safeAllOffers)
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
    // 280 valid offers (250 should be emitted; last 30 should never be sanitized)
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
            priceHistory: null,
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
        // stops immediately once publicAllOffers reaches 250 (never touches offer-valid-250..279).
        assert.equal(sanitizerCalls, 261);
      }
    );
  });

  it('keeps suggestions capped at 250 items', async () => {
    const manySuggestions: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 280; i += 1) {
      manySuggestions.push(
        makeMasterProduct({
          id: `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
          slug: `samsung-qa65qn70h-${i}`,
          name: `Samsung QA65QN70H ${i}`,
        })
      );
    }

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'keyword',
            masterProduct: null,
            matchedOffer: null,
            merchantProfile: null,
            allOffers: [],
            suggestions: manySuggestions,
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=samsung&locale=en`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            suggestions: Array<{ slug: string; display_name?: string }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.suggestions.length, 250);
        assert.equal(body.data.suggestions[0]?.slug, 'samsung-qa65qn70h-0');
        assert.equal(body.data.suggestions[249]?.slug, 'samsung-qa65qn70h-249');
        assert.equal(typeof body.data.suggestions[0]?.display_name, 'string');
      }
    );
  });

  it('scans sparse allOffers without touching holes and enforces the 20,000-offer verdict cap', async () => {
    // 1. Sparse array with 300 populated offers at high indices: zero hole scans.
    const watch = createHoleWatch();
    const sparseOffers = new Array<Record<string, unknown>>(1_000_000);
    const offers300 = make300SortedOffers();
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
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=sparse-300&price=20000000`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: unknown[];
            priceVerdict: {
              marketMedianPrice: number | null;
              marketMaxPrice: number | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
        assert.equal(body.data.priceVerdict.marketMedianPrice, 26_000_000);
        assert.equal(body.data.priceVerdict.marketMaxPrice, 32_000_000);
        // Exactly 300 populated indices in a 1,000,000-slot sparse array -> 300 index reads, 0 holes touched.
        assert.equal(watch.indexReads, 300);
        watch.assertNoHoleScan(350);
      }
    );

    // 2. Upper bound MAX_INSPECT_VERDICT_OFFERS = 20_000 excludes entries at index >= 20_000.
    const oversizedOffers: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 20_005; i += 1) {
      oversizedOffers.push(
        makeOffer(i, {
          price_current: i < 20_000 ? 25_000_000 : 35_000_000,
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
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=cap-20000&price=25000000`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            allOffers: unknown[];
            priceVerdict: {
              marketMaxPrice: number | null;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
        assert.equal(body.data.priceVerdict.marketMaxPrice, 25_000_000);
      }
    );
  });

  it('keeps masterProduct.updated_at in X-Rate-Data-Freshness when 250+ offers are older (DOS/Rate#5700)', async () => {
    const olderOfferIso = relativeIsoAgo(48 * HOUR_MS);
    const newerMasterIso = relativeIsoAgo(5 * 60 * 1000);
    const olderMerchantIso = relativeIsoAgo(36 * HOUR_MS);
    const offers = make300SortedOffers().map((offer) => ({
      ...offer,
      observed_at: olderOfferIso,
    }));

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct({
              updated_at: newerMasterIso,
            }),
            matchedOffer: offers[0]!,
            merchantProfile: {
              id: 'merchant-profile-5700-master',
              name: 'Official Flagship',
              platform: 'shopee',
              updated_at: olderMerchantIso,
              dosafe_risk_score: 5,
              dosafe_risk_known: true,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
            allOffers: offers,
            suggestions: [],
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=freshness-master-priority`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), newerMasterIso);
        const body = (await res.json()) as {
          ok: boolean;
          data: { allOffers: unknown[] };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
      }
    );
  });

  it('keeps merchantProfile.updated_at in X-Rate-Data-Freshness when 250+ offers are older (DOS/Rate#5700)', async () => {
    const olderOfferIso = relativeIsoAgo(48 * HOUR_MS);
    const olderMasterIso = relativeIsoAgo(24 * HOUR_MS);
    const newerMerchantIso = relativeIsoAgo(2 * 60 * 1000);
    const offers = make300SortedOffers().map((offer) => ({
      ...offer,
      observed_at: olderOfferIso,
    }));

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct({
              updated_at: olderMasterIso,
            }),
            matchedOffer: offers[0]!,
            merchantProfile: {
              id: 'merchant-profile-5700-merchant',
              name: 'Official Flagship',
              platform: 'shopee',
              updated_at: newerMerchantIso,
              dosafe_risk_score: 5,
              dosafe_risk_known: true,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
            allOffers: offers,
            suggestions: [],
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=freshness-merchant-priority`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), newerMerchantIso);
        const body = (await res.json()) as {
          ok: boolean;
          data: { allOffers: unknown[] };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.allOffers.length, 250);
      }
    );
  });

  it('keeps matchedOffer and earlier publicAllOffers eligible for newest X-Rate-Data-Freshness (DOS/Rate#5700)', async () => {
    const olderOfferIso = relativeIsoAgo(48 * HOUR_MS);
    const olderMasterIso = relativeIsoAgo(36 * HOUR_MS);
    const olderMerchantIso = relativeIsoAgo(30 * HOUR_MS);
    const newerMatchedOfferIso = relativeIsoAgo(10 * 60 * 1000);
    const newestOfferIso = relativeIsoAgo(60 * 1000);

    const offersForMatchedCase = make300SortedOffers().map((offer) => ({
      ...offer,
      observed_at: olderOfferIso,
    }));
    const matchedTailOffer = {
      ...offersForMatchedCase[280]!,
      observed_at: newerMatchedOfferIso,
    };

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct({ updated_at: olderMasterIso }),
            matchedOffer: matchedTailOffer,
            merchantProfile: {
              id: 'merchant-profile-5700-matched',
              name: 'Official Flagship',
              platform: 'shopee',
              updated_at: olderMerchantIso,
              dosafe_risk_score: 5,
              dosafe_risk_known: true,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
            allOffers: offersForMatchedCase,
            suggestions: [],
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=freshness-matched-priority`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get(DATA_FRESHNESS_HEADER),
          newerMatchedOfferIso
        );
      }
    );

    const offersWithNewestFirst = make300SortedOffers().map((offer, idx) => ({
      ...offer,
      observed_at: idx === 10 ? newestOfferIso : olderOfferIso,
    }));

    await withStubbedRouteDeps(
      {
        rate: {
          getCachedInspectProductOrShopUrl: async () => ({
            matchedType: 'product',
            masterProduct: makeMasterProduct({ updated_at: olderMasterIso }),
            matchedOffer: offersWithNewestFirst[0]!,
            merchantProfile: {
              id: 'merchant-profile-5700-offer',
              name: 'Official Flagship',
              platform: 'shopee',
              updated_at: olderMerchantIso,
              dosafe_risk_score: 5,
              dosafe_risk_known: true,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
            allOffers: offersWithNewestFirst,
            suggestions: [],
            priceHistory: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?q=freshness-offer-still-scanned`, {
            headers: { 'x-forwarded-for': nextTestIp() },
          })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get(DATA_FRESHNESS_HEADER), newestOfferIso);
      }
    );
  });

  it('emits RateLimit-Policy: 30;w=60 matching RateLimit-Limit on post-limiter 400/500/503 errors (DOS/Rate#6510)', async () => {
    const res400 = await inspectRoute.GET(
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
