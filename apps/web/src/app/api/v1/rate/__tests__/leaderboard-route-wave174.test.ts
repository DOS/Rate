import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  RateDataUnavailableError,
  type MasterProduct,
  type MerchantOffer,
} from '@/lib/rate-api';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import * as leaderboardRoute from '../leaderboard/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/leaderboard';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PHONE_1_ID = '11111111-1111-4111-8111-174000000001';
const PHONE_2_ID = '11111111-1111-4111-8111-174000000002';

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
    brand: 'Wave174Brand',
    model: name,
    category_slug: 'smartphones',
    category_id: 'cat-smartphones',
    entity_type: 'product',
    thumbnail: `https://cdn.example.com/${slug}.jpg`,
    min_price: 16_990_000,
    max_price: 18_990_000,
    merchant_count: 3,
    rating_score: 4.7,
    average_rating: 4.7,
    review_count: 42,
    expert_score_10: 8.8,
    expert_score_origin: null,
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

function makeOffer(id: string, masterId: string): MerchantOffer {
  return {
    id,
    master_product_id: masterId,
    cluster_id: masterId,
    platform: 'shopee',
    merchant_id: 'merchant-wave174-1',
    merchant_name: 'Wave174 Official Store',
    price_current: 16_990_000,
    price_original: 19_990_000,
    is_official_mall: true,
    in_stock: true,
    availability: 'in_stock',
    url: 'https://shopee.vn/wave174-item',
    merchant: {
      id: 'merchant-wave174-1',
      name: 'Wave174 Official Store',
      platform: 'shopee',
      trust_score: 92,
      is_official_mall: true,
    },
  } as unknown as MerchantOffer;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertErrorResponseInvariants(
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
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '120;w=60',
    `${label}: expected RateLimit-Policy: 120;w=60`
  );
}

interface RouteModuleStubs {
  serverRate?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  sharedRules?: Record<string, unknown>;
  displayTitle?: Record<string, unknown>;
  expertCitations?: Record<string, unknown>;
}

async function withStubbedLeaderboardRoute(
  stubs: RouteModuleStubs,
  fn: (route: typeof leaderboardRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../leaderboard/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realSharedRules = require('@repo/shared-data/rules') as Record<
    string,
    unknown
  >;
  const realDisplayTitle = require('@/lib/product-display-title') as Record<
    string,
    unknown
  >;
  const realExpertCitations = require('@/lib/expert-citations') as Record<
    string,
    unknown
  >;

  const defaultProducts = [
    makePhone(PHONE_1_ID, 'wave174-phone-alpha', 'Wave174 Phone Alpha'),
    makePhone(PHONE_2_ID, 'wave174-phone-beta', 'Wave174 Phone Beta', {
      rating_score: 4.5,
      average_rating: 4.5,
      min_price: 15_990_000,
    }),
  ];

  const defaultServerRate: Record<string, unknown> = {
    getCachedMasterProducts: async () => defaultProducts,
    getCachedFilteredReviewCountsByMaster: async () => ({
      [PHONE_1_ID]: 3,
      [PHONE_2_ID]: 1,
    }),
    getMasterProductOffersBatch: async (ids: readonly string[]) => {
      const map = new Map<string, MerchantOffer[]>();
      for (const id of ids) {
        map.set(id, [makeOffer(`offer-${id}`, id)]);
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
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === '@repo/shared-data/rules' && stubs.sharedRules) {
      return { ...realSharedRules, ...stubs.sharedRules };
    }
    if (req === '@/lib/product-display-title' && stubs.displayTitle) {
      return { ...realDisplayTitle, ...stubs.displayTitle };
    }
    if (req === '@/lib/expert-citations' && stubs.expertCitations) {
      return { ...realExpertCitations, ...stubs.expertCitations };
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

describe('Wave 174: /api/v1/rate/leaderboard 503 outages, URL bounds, nosniff, and row guards (DOS/Rate#5714)', () => {
  it('exports strictly GET, OPTIONS, and revalidate with zero extra helper exports', () => {
    assert.deepEqual(Object.keys(leaderboardRoute).sort(), [
      'GET',
      'OPTIONS',
      'revalidate',
    ]);
    assert.equal(typeof leaderboardRoute.GET, 'function');
    assert.equal(typeof leaderboardRoute.OPTIONS, 'function');
    assert.equal(leaderboardRoute.revalidate, 300);
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200 healthy, and 200 degraded', () => {
    it('sets X-Content-Type-Options: nosniff on OPTIONS 204 without Cache-Control', async () => {
      const res = await leaderboardRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
    });

    it('returns 200 with public cache headers, nosniff, and clean payload', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?category=smartphones&limit=5&locale=en`)
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');

        const rawText = await res.text();
        assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
        assert.equal(rawText.includes(`/${'10'}`), false);

        const body = JSON.parse(rawText) as {
          ok: boolean;
          returned_count: number;
          items: Array<{ slug: string; display_name: string }>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.returned_count, 2);
        assert.equal(body.items[0]?.slug, 'wave174-phone-alpha');
      });
    });

    it('preserves Cache-Control: no-store and nosniff when filtered review counts degrade (async or sync throw)', async () => {
      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedFilteredReviewCountsByMaster: async () => {
              throw new Error('filtered count timeout');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');
        }
      );

      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedFilteredReviewCountsByMaster: () => {
              throw new Error('sync filtered count failure');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );
    });
  });

  describe('2. RateDataUnavailableError -> 503 SERVICE_UNAVAILABLE fail-closed handling', () => {
    it('returns 503 SERVICE_UNAVAILABLE with no-store and nosniff when getCachedMasterProducts throws RateDataUnavailableError', async () => {
      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => {
              throw new RateDataUnavailableError('master_products', {
                message: 'PGRST002: schema cache unavailable',
              });
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones`)
          );
          assertErrorResponseInvariants(
            res,
            503,
            'getCachedMasterProducts RateDataUnavailableError'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Leaderboard data is temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
          assert.equal(body.error.includes('PGRST002'), false);
        }
      );
    });

    it('returns 503 SERVICE_UNAVAILABLE when getMasterProductOffersBatch throws RateDataUnavailableError or cross-realm shape', async () => {
      for (const outageError of [
        new RateDataUnavailableError('v_products_with_merchant_trust', {
          message: 'Upstream 503',
        }),
        { name: 'RateDataUnavailableError', message: 'Cross-realm outage' },
      ]) {
        await withStubbedLeaderboardRoute(
          {
            serverRate: {
              getMasterProductOffersBatch: async () => {
                throw outageError;
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?category=smartphones`)
            );
            assertErrorResponseInvariants(
              res,
              503,
              'getMasterProductOffersBatch outage'
            );
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.equal(body.ok, false);
            assert.equal(body.code, 'SERVICE_UNAVAILABLE');
            assert.equal(body.error.includes('Upstream'), false);
          }
        );
      }
    });

    it('falls back safely to 500 no-store and nosniff if isRateDataUnavailableError throws or on unexpected errors', async () => {
      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            getCachedMasterProducts: async () => {
              throw new Error('internal SQL stack trace');
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard blew up');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones`)
          );
          assertErrorResponseInvariants(
            res,
            500,
            'throwing isRateDataUnavailableError guard'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to compute Rate leaderboard ranking',
            code: 'INTERNAL_ERROR',
          });
          assert.equal(body.error.includes('SQL'), false);
        }
      );
    });
  });

  describe('3. Bounded, prototype-safe URL/query extraction and 400 INVALID_QUERY rejections', () => {
    it('supports relative /api/... URLs, nextUrl.searchParams, and fallback when nextUrl.searchParams throws', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        const relRes = await route.GET({
          url: '/api/v1/rate/leaderboard?category=smartphones&limit=1&locale=en',
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(relRes.status, 200);
        assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');
        const relBody = (await relRes.json()) as {
          ok: boolean;
          returned_count: number;
          items: Array<{ display_name: string }>;
        };
        assert.equal(relBody.ok, true);
        assert.equal(relBody.returned_count, 1);
        assert.equal(
          relBody.items[0]?.display_name.includes('Wave174 Phone Alpha'),
          true
        );

        const nextUrlOnlyRes = await route.GET({
          nextUrl: {
            searchParams: new URLSearchParams(
              'category=smartphones&limit=1&locale=en'
            ),
          },
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(nextUrlOnlyRes.status, 200);
        assert.equal(
          nextUrlOnlyRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        const fallbackRes = await route.GET({
          nextUrl: {
            get searchParams() {
              throw new Error('searchParams failed');
            },
          },
          url: '/api/v1/rate/leaderboard?category=smartphones&limit=1',
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(fallbackRes.status, 200);
        assert.equal(
          fallbackRes.headers.get('x-content-type-options'),
          'nosniff'
        );
      });
    });

    it('accepts exact boundary URLs (8192 chars and 64 query params) with 200', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        const prefix = `${BASE_URL}?category=smartphones&q=`;
        const boundaryUrl = prefix + 'a'.repeat(8_192 - prefix.length);
        assert.equal(boundaryUrl.length, 8_192);
        const maxLenRes = await route.GET({
          url: boundaryUrl,
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(maxLenRes.status, 200);
        assert.equal(
          maxLenRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        const params64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const maxParamsRes = await route.GET(
          new NextRequest(`${BASE_URL}?${params64}`)
        );
        assert.equal(maxParamsRes.status, 200);
        assert.equal(
          maxParamsRes.headers.get('x-content-type-options'),
          'nosniff'
        );
      });
    });

    it('rejects malformed, protocol-relative, non-HTTP, control-char, oversized (>8192), and >64-param URLs with 400 INVALID_QUERY', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        const badUrls = [
          'not-a-valid-url',
          '',
          '   ',
          'http://[::1',
          '//evil.example/api/v1/rate/leaderboard?category=smartphones',
          ' //evil.example/api/v1/rate/leaderboard',
          '/\\evil.example/api/v1/rate/leaderboard',
          '\\evil.example/api/v1/rate/leaderboard',
          'javascript:alert(1)',
          'ftp://rate.vn/api/v1/rate/leaderboard',
          `${BASE_URL}?category=smartphones\r\nX-Injected: 1`,
          `${BASE_URL}?category=smartphones\x00`,
        ];

        for (const badUrl of badUrls) {
          const res = await route.GET({
            url: badUrl,
            headers: new Headers(),
          } as unknown as NextRequest);
          assertErrorResponseInvariants(res, 400, `bad url (${badUrl})`);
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

        const nonStringUrlRes = await route.GET({
          url: 12345,
          headers: new Headers(),
        } as unknown as NextRequest);
        assertErrorResponseInvariants(nonStringUrlRes, 400, 'non-string url');
        assert.equal(
          ((await nonStringUrlRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const prefix = `${BASE_URL}?category=smartphones&q=`;
        const oversizedUrl = prefix + 'a'.repeat(8_193 - prefix.length);
        assert.equal(oversizedUrl.length, 8_193);
        const oversizedRawRes = await route.GET({
          url: oversizedUrl,
          headers: new Headers(),
        } as unknown as NextRequest);
        assertErrorResponseInvariants(
          oversizedRawRes,
          400,
          'oversized raw req.url'
        );
        assert.equal(
          ((await oversizedRawRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const oversizedNextRes = await route.GET(new NextRequest(oversizedUrl));
        assertErrorResponseInvariants(
          oversizedNextRes,
          400,
          'oversized NextRequest'
        );
        assert.equal(
          ((await oversizedNextRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
          '&'
        );
        const tooManyNextRes = await route.GET(
          new NextRequest(`${BASE_URL}?${params65}`)
        );
        assertErrorResponseInvariants(
          tooManyNextRes,
          400,
          '65 query params NextRequest'
        );
        assert.equal(
          ((await tooManyNextRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const tooManyRawRes = await route.GET({
          url: `/api/v1/rate/leaderboard?${params65}`,
          headers: new Headers(),
        } as unknown as NextRequest);
        assertErrorResponseInvariants(
          tooManyRawRes,
          400,
          '65 query params relative url'
        );
        assert.equal(
          ((await tooManyRawRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );
      });
    });

    it('handles null, primitive, array, revoked-Proxy, and throwing-getter requests safely with 500 no-store and nosniff', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        const revokedReq = makeRevokedProxy(
          new NextRequest(`${BASE_URL}?category=smartphones`)
        );
        const throwingNextUrlReq = new NextRequest(
          `${BASE_URL}?category=smartphones`
        );
        Object.defineProperty(throwingNextUrlReq, 'nextUrl', {
          get() {
            throw new Error('nextUrl getter failed');
          },
        });
        const throwingUrlReq = {
          get url() {
            throw new Error('url getter failed');
          },
        };

        for (const badReq of [
          null,
          undefined,
          'bad-req',
          [],
          revokedReq,
          throwingNextUrlReq,
          throwingUrlReq,
        ]) {
          const res = await route.GET(badReq as unknown as NextRequest);
          assertErrorResponseInvariants(res, 500, 'invalid/revoked request');
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
        }
      });
    });

    it('stays immune to Object.prototype pollution on URL and product fields', async () => {
      await withStubbedLeaderboardRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: { href: 'http://polluted.invalid/' + 'x'.repeat(9_000) },
              configurable: true,
              writable: true,
            },
            url: {
              value: 'not-a-valid-url',
              configurable: true,
              writable: true,
            },
            entries: {
              value: () => {
                throw new Error('polluted entries');
              },
              configurable: true,
              writable: true,
            },
            entity_type: {
              value: 'organization',
              configurable: true,
              writable: true,
            },
          },
          async () => {
            const res = await route.GET({
              headers: new Headers(),
            } as unknown as NextRequest);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            const body = (await res.json()) as {
              ok: boolean;
              returned_count: number;
            };
            assert.equal(body.ok, true);
            assert.equal(body.returned_count, 2);
          }
        );
      });
    });
  });

  describe('4. Per-product row isolation for spec templates, radar, display titles, and expert origins', () => {
    it('isolates per-product applyCategorySpecTemplate failures without aborting the leaderboard', async () => {
      const realRules = require('@repo/shared-data/rules') as {
        applyCategorySpecTemplate: (
          slug: string,
          product: MasterProduct
        ) => MasterProduct;
      };
      await withStubbedLeaderboardRoute(
        {
          sharedRules: {
            applyCategorySpecTemplate: (
              slug: string,
              product: MasterProduct
            ) => {
              if (product.id === PHONE_1_ID) {
                throw new Error('corrupted spec template row');
              }
              return realRules.applyCategorySpecTemplate(slug, product);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones&limit=5`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            returned_count: number;
            items: Array<{ slug: string }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.returned_count, 2);
          assert.deepEqual(body.items.map((item) => item.slug).sort(), [
            'wave174-phone-alpha',
            'wave174-phone-beta',
          ]);
        }
      );
    });

    it('isolates per-product computeProductRadarSignal failures with EMPTY_RADAR_SIGNAL fallback', async () => {
      const realServerRate = require('@/server/rate') as {
        computeProductRadarSignal: (
          product: MasterProduct,
          offers: MerchantOffer[]
        ) => unknown;
      };
      await withStubbedLeaderboardRoute(
        {
          serverRate: {
            computeProductRadarSignal: (
              product: MasterProduct,
              offers: MerchantOffer[]
            ) => {
              if (product.id === PHONE_1_ID) {
                throw new Error('radar price anomaly crash');
              }
              return realServerRate.computeProductRadarSignal(product, offers);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?category=smartphones&limit=5`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            returned_count: number;
            items: Array<{
              slug: string;
              deal_radar: Record<string, unknown>;
            }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.returned_count, 2);
          const alpha = body.items.find(
            (i) => i.slug === 'wave174-phone-alpha'
          );
          assert.ok(alpha);
          assert.equal(alpha.deal_radar.verdict, EMPTY_RADAR_SIGNAL.verdict);
        }
      );
    });

    it('isolates per-product formatProductDisplayTitle and readExpertScoreOrigin failures', async () => {
      const realDisplayTitle = require('@/lib/product-display-title') as {
        formatProductDisplayTitle: (
          product: MasterProduct,
          locale: string,
          opts?: { categorySlug?: string }
        ) => string;
      };
      const realExpertCitations = require('@/lib/expert-citations') as {
        readExpertScoreOrigin: (record: unknown) => string | null;
      };

      await withStubbedLeaderboardRoute(
        {
          displayTitle: {
            formatProductDisplayTitle: (
              product: MasterProduct,
              locale: string,
              opts?: { categorySlug?: string }
            ) => {
              if (product.id === PHONE_1_ID) {
                throw new Error('display title formatter failed');
              }
              return realDisplayTitle.formatProductDisplayTitle(
                product,
                locale,
                opts
              );
            },
          },
          expertCitations: {
            readExpertScoreOrigin: (record: unknown) => {
              if (
                record &&
                typeof record === 'object' &&
                (record as { id?: unknown }).id === PHONE_1_ID
              ) {
                throw new Error('expert origin read failed');
              }
              return realExpertCitations.readExpertScoreOrigin(record);
            },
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
            returned_count: number;
            items: Array<{
              slug: string;
              name: string;
              display_name: string;
              expert_score_origin: string | null;
            }>;
          };
          assert.equal(body.ok, true);
          assert.equal(body.returned_count, 2);
          const alpha = body.items.find(
            (i) => i.slug === 'wave174-phone-alpha'
          );
          assert.ok(alpha);
          assert.equal(alpha.display_name, alpha.name);
          assert.equal(alpha.expert_score_origin, null);
        }
      );
    });
  });
});
