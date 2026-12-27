import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { radarExportFields } from '@/lib/deal-radar';
import type { MasterProduct, MerchantOffer } from '@/lib/rate-api';
import {
  computeProductRadarSignal,
  getMasterProductCategorySlug,
} from '@/server/rate';
import * as leaderboardRoute from '../leaderboard/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/leaderboard';
const FRESH_OBSERVED_AT = new Date(Date.now() - 3_600_000).toISOString();
const MASTER_UPDATED_AT = new Date(Date.now() - 86_400_000).toISOString();
const PHONE_ID = '11111111-1111-4111-8111-177000005754';

function makePhone(
  id: string,
  slug: string,
  name: string,
  overrides: Record<string, unknown> = {}
): MasterProduct {
  return {
    id,
    slug,
    name,
    brand: 'Wave177Brand',
    model: name,
    category_slug: 'smartphones',
    category_id: 'cat-smartphones',
    entity_type: 'product',
    status: 'published',
    thumbnail: `https://cdn.example.com/${slug}.jpg`,
    min_price: 22_000_000,
    max_price: 32_000_000,
    merchant_count: 600,
    rating_score: 4.7,
    average_rating: 4.7,
    review_count: 42,
    authentic_review_count: 42,
    expert_score_10: 8.8,
    expert_score_origin: null,
    updated_at: MASTER_UPDATED_AT,
    key_specs: { chip: 'Snapdragon 8 Elite', ram: '16GB' },
    metadata: {
      category_slug: 'smartphones',
      display_names: {
        vi: `Dien thoai ${name}`,
        en: `${name} EN`,
      },
    },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeOffer(
  index: number,
  masterId: string,
  overrides: Record<string, unknown> = {}
): MerchantOffer {
  const platform =
    typeof overrides.platform === 'string' ? overrides.platform : 'shopee';
  return {
    id: `offer-5754-${index}`,
    master_product_id: masterId,
    cluster_id: masterId,
    platform,
    title: 'Wave177 Phone Alpha Official',
    price_current: 26_000_000,
    price_original: null,
    currency: 'VND',
    in_stock: true,
    availability: 'in_stock',
    url: `https://${platform}.vn/product/5754/${100_000 + index}`,
    observed_at: FRESH_OBSERVED_AT,
    merchant_id: `merchant-5754-${index}`,
    merchant_name: `Store ${index}`,
    is_official_mall: true,
    merchant: {
      id: `merchant-5754-${index}`,
      name: `Store ${index}`,
      platform,
      is_official: true,
      is_official_mall: true,
      risk_score: 5,
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
    },
    ...overrides,
  } as unknown as MerchantOffer;
}

function make600OffersWithDealBeyond500(masterId: string): MerchantOffer[] {
  const offers: MerchantOffer[] = [];
  for (let i = 0; i < 600; i += 1) {
    if (i === 550) {
      offers.push(
        makeOffer(i, masterId, {
          platform: 'lazada',
          price_current: 22_000_000,
          price_original: 26_000_000,
          merchant_id: 'merchant-5754-550',
          merchant_name: 'Lazada Official Flagship',
          merchant: {
            id: 'merchant-5754-550',
            name: 'Lazada Official Flagship',
            platform: 'lazada',
            is_official: true,
            is_official_mall: true,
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
    if (i === 575) {
      offers.push(
        makeOffer(i, masterId, {
          platform: 'tiki',
          price_current: 32_000_000,
          price_original: 39_000_000,
          merchant_id: 'merchant-5754-575',
          merchant_name: 'Tiki Inflated Store',
          merchant: {
            id: 'merchant-5754-575',
            name: 'Tiki Inflated Store',
            platform: 'tiki',
            is_official: true,
            is_official_mall: true,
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
    offers.push(makeOffer(i, masterId));
  }
  return offers;
}

function assertInvalidQueryResponse(res: Response, label: string): void {
  assert.equal(res.status, 400, `${label}: expected status 400`);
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
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
}

interface RouteModuleStubs {
  serverRate?: Record<string, unknown>;
}

async function withStubbedLeaderboardRoute(
  stubs: RouteModuleStubs,
  fn: (route: typeof leaderboardRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../leaderboard/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;

  const defaultProducts = [
    makePhone(PHONE_ID, 'wave177-phone-alpha', 'Wave177 Phone Alpha'),
  ];

  const defaultServerRate: Record<string, unknown> = {
    getCachedMasterProducts: async () => defaultProducts,
    getCachedFilteredReviewCountsByMaster: async () => ({ [PHONE_ID]: 2 }),
    getMasterProductOffersBatch: async (ids: readonly string[]) => {
      const map = new Map<string, MerchantOffer[]>();
      for (const id of ids) {
        map.set(id, [makeOffer(0, id)]);
      }
      return map;
    },
  };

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
    if (req === '@/server/rate') {
      return {
        ...realServerRate,
        ...defaultServerRate,
        ...stubs.serverRate,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof leaderboardRoute;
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

describe('Wave 177: /api/v1/rate/leaderboard 20,000 radar offer cap and symmetric nextUrl.href guards (DOS/Rate#5754)', () => {
  it('exports strictly GET, OPTIONS, and revalidate with zero extra named exports', () => {
    assert.deepEqual(Object.keys(leaderboardRoute).sort(), [
      'GET',
      'OPTIONS',
      'revalidate',
    ]);
    assert.equal(typeof leaderboardRoute.GET, 'function');
    assert.equal(typeof leaderboardRoute.OPTIONS, 'function');
    assert.equal(leaderboardRoute.revalidate, 300);
  });

  describe('1. Uncapped radar offer computation up to 20,000 while keeping 500 product cap', () => {
    it('computes deal_radar and radar_signal across 600 offers when deals sit past index 500', async () => {
      const product = makePhone(
        PHONE_ID,
        'wave177-phone-alpha',
        'Wave177 Phone Alpha'
      );
      const offers600 = make600OffersWithDealBeyond500(PHONE_ID);
      const categorySlug = getMasterProductCategorySlug(product);
      const scoped = applyCategorySpecTemplate(categorySlug, product);
      const truncated500Radar = computeProductRadarSignal(
        scoped,
        offers600.slice(0, 500)
      );
      const expectedFullRadar = computeProductRadarSignal(scoped, offers600);

      // Verify the fixture distinguishes 600 offers from the old 500-offer cap.
      assert.equal(truncated500Radar.genuineDeal, null);
      assert.equal(truncated500Radar.fakeSaleTrap, null);
      assert.equal(truncated500Radar.priceSpread, null);
      assert.ok(expectedFullRadar.genuineDeal !== null);
      assert.ok(expectedFullRadar.fakeSaleTrap !== null);
      assert.ok(expectedFullRadar.priceSpread !== null);

      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => [product],
            getMasterProductOffersBatch: async () =>
              new Map<string, MerchantOffer[]>([[PHONE_ID, offers600]]),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?category=smartphones&limit=5&locale=en`
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

          const body = (await res.json()) as {
            ok: boolean;
            items: Array<{
              slug: string;
              deal_radar: Record<string, unknown>;
              radar_signal: Record<string, unknown>;
            }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.items.length, 1);

          const expectedFields = radarExportFields(expectedFullRadar);
          assert.deepEqual(body.items[0]?.deal_radar, expectedFields);
          assert.deepEqual(body.items[0]?.radar_signal, expectedFields);
        }
      );
    });

    it('caps offers passed to computeProductRadarSignal at 20,000 and scans sparse arrays densely', async () => {
      const product = makePhone(
        PHONE_ID,
        'wave177-phone-alpha',
        'Wave177 Phone Alpha'
      );
      let observedOfferCount = -1;
      let lastObservedOfferId: string | undefined;
      let sawOverflowOffer = false;
      const hugeOffers: MerchantOffer[] = Array.from(
        { length: 20_005 },
        (_, i) => makeOffer(i, PHONE_ID)
      );

      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => [product],
            getMasterProductOffersBatch: async () =>
              new Map<string, MerchantOffer[]>([[PHONE_ID, hugeOffers]]),
            computeProductRadarSignal: (
              _p: MasterProduct,
              offers: MerchantOffer[]
            ) => {
              observedOfferCount = offers.length;
              lastObservedOfferId = offers[offers.length - 1]?.id;
              sawOverflowOffer = offers.some(
                (offer) => offer.id === 'offer-5754-20000'
              );
              return computeProductRadarSignal(product, offers.slice(0, 1));
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones&limit=5`)
          );
          assert.equal(res.status, 200);
          assert.equal(observedOfferCount, 20_000);
          assert.equal(lastObservedOfferId, 'offer-5754-19999');
          assert.equal(sawOverflowOffer, false);
        }
      );

      const watch = createHoleWatch();
      const sparseOffers = new Array<MerchantOffer>(1_000_000);
      sparseOffers[999_999] = makeOffer(999_999, PHONE_ID);
      const trackedOffers = watch.track(sparseOffers);
      let sparseObservedCount = -1;

      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => [product],
            getMasterProductOffersBatch: async () =>
              new Map<string, MerchantOffer[]>([[PHONE_ID, trackedOffers]]),
            computeProductRadarSignal: (
              _p: MasterProduct,
              offers: MerchantOffer[]
            ) => {
              sparseObservedCount = offers.length;
              return computeProductRadarSignal(product, offers);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones&limit=5`)
          );
          assert.equal(res.status, 200);
          assert.equal(sparseObservedCount, 1);
        }
      );
      watch.assertNoHoleScan();
    });

    it('retains the 500-item product list and ranked-row cap when upstream returns >500 products', async () => {
      const products550 = Array.from({ length: 550 }, (_, i) =>
        makePhone(
          `11111111-1111-4111-8111-${String(177000000000 + i).padStart(12, '0')}`,
          `wave177-phone-${i}`,
          `Wave177 Phone ${i}`
        )
      );

      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => products550,
            getMasterProductOffersBatch: async () => new Map(),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones&limit=10`)
          );
          assert.equal(res.status, 200);
          const body = (await res.json()) as {
            ok: boolean;
            total_matched: number;
            returned_count: number;
          };
          assert.equal(body.ok, true);
          assert.equal(body.total_matched, 500);
          assert.equal(body.returned_count, 10);
        }
      );
    });
  });

  describe('2. Symmetric isMalformedRawUrl guards on nextUrl.href and request.url', () => {
    const malformedUrls: Array<[string, string]> = [
      ['empty string', ''],
      ['whitespace only', '   '],
      ['protocol-relative //', '//evil.example/api/v1/rate/leaderboard'],
      [
        'leading whitespace + //',
        '  //evil.example/api/v1/rate/leaderboard?category=smartphones',
      ],
      ['slash-backslash /\\', '/\\evil.example/api/v1/rate/leaderboard'],
      [
        'leading whitespace + /\\',
        ' /\\evil.example/api/v1/rate/leaderboard?category=smartphones',
      ],
      ['leading backslash \\', '\\evil.example/api/v1/rate/leaderboard'],
      [
        'leading whitespace + \\',
        ' \\evil.example/api/v1/rate/leaderboard?category=smartphones',
      ],
      ['lone high surrogate', `${BASE_URL}?category=smartphones&q=\uD800`],
      ['lone low surrogate', `${BASE_URL}?category=smartphones&q=\uDC00`],
      [
        'control char CRLF',
        `${BASE_URL}?category=smartphones\r\nX-Injected: 1`,
      ],
      ['control char NUL', `${BASE_URL}?category=smartphones\x00`],
      ['non-HTTP javascript: scheme', 'javascript:alert(1)'],
      ['non-HTTP ftp: scheme', 'ftp://rate.vn/api/v1/rate/leaderboard'],
      [
        'oversized > 8192 chars',
        `${BASE_URL}?category=smartphones&q=${'a'.repeat(8_193)}`,
      ],
    ];

    it('rejects malformed nextUrl.href with 400 INVALID_QUERY, no-store, CORS, and nosniff', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        for (const [label, badHref] of malformedUrls) {
          const res = await route.GET({
            nextUrl: {
              href: badHref,
              searchParams: new URLSearchParams('category=smartphones'),
            },
            url: `${BASE_URL}?category=smartphones`,
            headers: new Headers(),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(res, `nextUrl.href (${label})`);
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Invalid request URL',
            code: 'INVALID_QUERY',
          });
        }

        const nonStringHrefRes = await route.GET({
          nextUrl: {
            href: 42,
            searchParams: new URLSearchParams('category=smartphones'),
          },
          headers: new Headers(),
        } as unknown as NextRequest);
        assertInvalidQueryResponse(
          nonStringHrefRes,
          'nextUrl.href (non-string)'
        );
        assert.equal(
          ((await nonStringHrefRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );
      });
    });

    it('rejects malformed request.url symmetrically (both standalone and alongside valid nextUrl)', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        for (const [label, badUrl] of malformedUrls) {
          const standaloneRes = await route.GET({
            url: badUrl,
            headers: new Headers(),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(
            standaloneRes,
            `request.url standalone (${label})`
          );
          const standaloneBody = (await standaloneRes.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(standaloneBody, {
            ok: false,
            error: 'Invalid request URL',
            code: 'INVALID_QUERY',
          });

          const dualRes = await route.GET({
            nextUrl: {
              href: `${BASE_URL}?category=smartphones`,
              searchParams: new URLSearchParams('category=smartphones'),
            },
            url: badUrl,
            headers: new Headers(),
          } as unknown as NextRequest);
          assertInvalidQueryResponse(
            dualRes,
            `request.url with valid nextUrl (${label})`
          );
          assert.equal(
            ((await dualRes.json()) as { code: string }).code,
            'INVALID_QUERY'
          );
        }
        const nonStringDualUrlRes = await route.GET({
          nextUrl: {
            href: `${BASE_URL}?category=smartphones`,
            searchParams: new URLSearchParams('category=smartphones'),
          },
          url: 12345,
          headers: new Headers(),
        } as unknown as NextRequest);
        assertInvalidQueryResponse(
          nonStringDualUrlRes,
          'request.url non-string with valid nextUrl'
        );
        assert.equal(
          ((await nonStringDualUrlRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        let urlGetterCalls = 0;
        const throwingDualUrlRes = await route.GET({
          nextUrl: {
            href: `${BASE_URL}?category=smartphones`,
            searchParams: new URLSearchParams('category=smartphones'),
          },
          get url() {
            urlGetterCalls += 1;
            throw new Error('url getter failed once');
          },
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(throwingDualUrlRes.status, 500);
        assert.equal(
          throwingDualUrlRes.headers.get('cache-control'),
          'no-store'
        );
        assert.equal(
          throwingDualUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(urlGetterCalls, 1);
      });
    });

    it('allows valid astral Unicode surrogate pairs, falls back when nextUrl.href throws, and ignores polluted Object.prototype.href/url', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        const validEmojiUrl = `${BASE_URL}?category=smartphones&q=\uD83D\uDD25`;
        const nextUrlRes = await route.GET({
          nextUrl: {
            href: validEmojiUrl,
            searchParams: new URLSearchParams('category=smartphones&q=Wave177'),
          },
          url: validEmojiUrl,
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(nextUrlRes.status, 200);
        assert.equal(
          nextUrlRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        const throwingHrefRes = await route.GET({
          nextUrl: {
            get href() {
              throw new Error('href getter threw');
            },
            searchParams: new URLSearchParams('category=smartphones'),
          },
          url: `${BASE_URL}?category=smartphones`,
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(throwingHrefRes.status, 200);
        assert.equal(
          throwingHrefRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        await withPollutedObjectProto(
          {
            href: {
              value: '//evil.example/polluted',
              configurable: true,
              writable: true,
            },
            url: {
              value: '//evil.example/polluted-url',
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const pollutedRes = await route.GET({
              nextUrl: {
                searchParams: new URLSearchParams('category=smartphones'),
              },
              headers: new Headers(),
            } as unknown as NextRequest);
            assert.equal(pollutedRes.status, 200);
          }
        );
      });
    });
  });
});
