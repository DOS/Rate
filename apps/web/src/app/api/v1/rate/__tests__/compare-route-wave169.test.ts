import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError, type MasterProduct } from '@/lib/rate-api';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as compareRoute from '../compare/route';

const PHONE_1 = {
  id: '11111111-1111-4111-8111-111111115647',
  slug: 'iphone-16-wave169',
  name: 'iPhone 16 Wave169',
  brand: 'Apple',
  model: 'iPhone 16',
  status: 'published',
  entity_type: 'product',
  rating_score: 4.6,
  user_rating_weighted: 4.6,
  average_rating: 4.6,
  total_reviews: 25,
  min_price: 21_990_000,
  max_price: 24_990_000,
  merchant_count: 2,
  ram_gb: 8,
  storage_gb: 256,
  battery_mah: 3561,
  screen_size_inch: 6.1,
  has_5g: true,
  has_nfc: true,
  updated_at: '2026-12-27T08:00:00.000Z',
  specifications: {
    category_slug: 'smartphones',
    custom_fields: {},
  },
  key_specs: {},
} as unknown as MasterProduct;

const PHONE_2 = {
  id: '22222222-2222-4222-8222-222222225647',
  slug: 'galaxy-s25-wave169',
  name: 'Samsung Galaxy S25 Wave169',
  brand: 'Samsung',
  model: 'Galaxy S25',
  status: 'published',
  entity_type: 'product',
  rating_score: 4.5,
  user_rating_weighted: 4.5,
  average_rating: 4.5,
  total_reviews: 19,
  min_price: 19_990_000,
  max_price: 22_490_000,
  merchant_count: 2,
  ram_gb: 12,
  storage_gb: 256,
  battery_mah: 4000,
  screen_size_inch: 6.2,
  has_5g: true,
  has_nfc: true,
  updated_at: '2026-12-27T08:30:00.000Z',
  specifications: {
    category_slug: 'smartphones',
    custom_fields: {},
  },
  key_specs: {},
} as unknown as MasterProduct;

const LAPTOP_1 = {
  id: '33333333-3333-4333-8333-333333335647',
  slug: 'macbook-air-m4-wave169',
  name: 'MacBook Air M4 Wave169',
  brand: 'Apple',
  model: 'MacBook Air M4',
  status: 'published',
  entity_type: 'product',
  rating_score: 4.8,
  user_rating_weighted: 4.8,
  average_rating: 4.8,
  total_reviews: 15,
  min_price: 28_990_000,
  max_price: 31_990_000,
  merchant_count: 2,
  updated_at: '2026-12-27T08:45:00.000Z',
  specifications: {
    category_slug: 'laptops',
    custom_fields: {},
  },
  key_specs: {},
} as unknown as MasterProduct;

const OFFER_1 = {
  id: '44444444-4444-4444-8444-444444445647',
  cluster_id: PHONE_1.id,
  master_product_id: PHONE_1.id,
  merchant_name: 'Shopee Mall',
  platform: 'shopee',
  price: 21_990_000,
  original_price: 24_990_000,
  in_stock: true,
  availability: 'in_stock',
  url: 'https://shopee.vn/iphone-16-wave169',
  observed_at: '2026-12-27T09:00:00.000Z',
  updated_at: '2026-12-27T09:00:00.000Z',
};

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeCompareRequest(
  query = `slugs=${PHONE_1.slug},${PHONE_2.slug}`,
  headers?: Record<string, string>
): NextRequest {
  const suffix = query ? `?${query}` : '';
  return new NextRequest(`https://rate.vn/api/v1/rate/compare${suffix}`, {
    headers: {
      'user-agent': 'ChatGPT-User/1.0',
      ...headers,
    },
  });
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
    res.headers.get(DATA_FRESHNESS_HEADER),
    DATA_FRESHNESS_UNKNOWN,
    `${label}: expected X-Rate-Data-Freshness: unknown`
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

interface CompareRouteStubs {
  serverRate?: Record<string, unknown>;
  deals?: Record<string, unknown>;
  dealRadar?: Record<string, unknown>;
  sharedRules?: Record<string, unknown>;
  saleState?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  itemCompareServer?: Record<string, unknown>;
  itemDirectory?: Record<string, unknown>;
  itemRoute?: Record<string, unknown>;
  agentTelemetry?: Record<string, unknown>;
  displayName?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
}

async function withStubbedCompareRoute(
  stubs: CompareRouteStubs,
  fn: (route: typeof compareRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../compare/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realDeals = require('@/server/rate/deals') as Record<string, unknown>;
  const realDealRadar = require('@/lib/deal-radar') as Record<string, unknown>;
  const realSharedRules = require('@repo/shared-data/rules') as Record<
    string,
    unknown
  >;
  const realSaleState = require('@/lib/sale-state') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realItemCompareServer = require('@/server/rate/item-compare') as Record<
    string,
    unknown
  >;
  const realItemDirectory = require('@/server/rate/item-directory') as Record<
    string,
    unknown
  >;
  const realItemRoute = require('@/server/rate/item-route') as Record<
    string,
    unknown
  >;
  const realAgentTelemetry = require('@/server/rate/agent-telemetry') as Record<
    string,
    unknown
  >;
  const realDisplayName = require('../display-name') as Record<string, unknown>;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;

  const defaultServerRate = {
    getCachedCompareMasterProducts: async () => [PHONE_1, PHONE_2],
    getCachedMasterProductBySlug: async (slug: string) =>
      slug === LAPTOP_1.slug ? LAPTOP_1 : null,
    getMasterProductOffersBatch: async () => new Map([[PHONE_1.id, [OFFER_1]]]),
  };
  const defaultItemCompareServer = {
    resolveCompareSlugs: async () => null,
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
  ) {
    if (req === '@/server/rate') {
      return { ...realServerRate, ...defaultServerRate, ...stubs.serverRate };
    }
    if (req === '@/server/rate/deals' && stubs.deals) {
      return { ...realDeals, ...stubs.deals };
    }
    if (req === '@/lib/deal-radar' && stubs.dealRadar) {
      return { ...realDealRadar, ...stubs.dealRadar };
    }
    if (req === '@repo/shared-data/rules' && stubs.sharedRules) {
      return { ...realSharedRules, ...stubs.sharedRules };
    }
    if (req === '@/lib/sale-state' && stubs.saleState) {
      return { ...realSaleState, ...stubs.saleState };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/server/rate/item-compare') {
      return {
        ...realItemCompareServer,
        ...defaultItemCompareServer,
        ...stubs.itemCompareServer,
      };
    }
    if (req === '@/server/rate/item-directory' && stubs.itemDirectory) {
      return { ...realItemDirectory, ...stubs.itemDirectory };
    }
    if (req === '@/server/rate/item-route' && stubs.itemRoute) {
      return { ...realItemRoute, ...stubs.itemRoute };
    }
    if (req === '@/server/rate/agent-telemetry' && stubs.agentTelemetry) {
      return { ...realAgentTelemetry, ...stubs.agentTelemetry };
    }
    if (req === '../display-name' && stubs.displayName) {
      return { ...realDisplayName, ...stubs.displayName };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require('../compare/route') as typeof compareRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

describe('Wave 169: /api/v1/rate/compare outage fail-closed, cache guards, and telemetry (DOS/Rate#5647)', () => {
  it('exports strictly OPTIONS and GET (zero exported helper functions)', () => {
    assert.deepEqual(Object.keys(compareRoute).sort(), ['GET', 'OPTIONS']);
  });

  describe('1. nosniff and Cache-Control header invariants across OPTIONS, 200, and errors', () => {
    it('enforces X-Content-Type-Options: nosniff on OPTIONS, 200, and 400 responses', async () => {
      await withStubbedCompareRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => [PHONE_1],
            getCachedMasterProductBySlug: async (slug: string) =>
              slug === LAPTOP_1.slug ? LAPTOP_1 : null,
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS();
          assert.equal(optRes.status, 204);
          assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

          const okRes = await route.GET(
            makeCompareRequest(
              `slugs=${PHONE_1.slug},${LAPTOP_1.slug},missing-slug-wave169`
            )
          );
          assert.equal(okRes.status, 200);
          assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            okRes.headers.get('cache-control'),
            'public, s-maxage=60, stale-while-revalidate=300'
          );
          assert.equal(
            okRes.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T09:00:00.000Z'
          );
          assert.equal(okRes.headers.get('ratelimit-policy'), '120;w=60');
          const body = (await okRes.json()) as {
            ok: boolean;
            count: number;
            excluded_cross_category_slugs: string[];
            not_found_slugs: string[];
          };
          assert.equal(body.ok, true);
          assert.equal(body.count, 1);
          assert.deepEqual(body.excluded_cross_category_slugs, [LAPTOP_1.slug]);
          assert.deepEqual(body.not_found_slugs, ['missing-slug-wave169']);

          const badRes = await route.GET(makeCompareRequest(''));
          assertErrorResponseInvariants(badRes, 400, 'missing slugs 400');
          const badBody = (await badRes.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.equal(badBody.ok, false);
          assert.equal(badBody.code, 'INVALID_QUERY');
        }
      );
    });
  });

  describe('2. DB outage fail-closed (503 no-store, zero outage masking or cache poisoning)', () => {
    it('fails closed with 503 no-store instead of misclassifying missing slug rejections into excluded_cross_category_slugs', async () => {
      await withStubbedCompareRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => [PHONE_1],
            getCachedMasterProductBySlug: async () => {
              throw new RateDataUnavailableError('master product by slug', {
                message: 'PGRST002 schema cache unavailable',
              });
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeCompareRequest(`slugs=${PHONE_1.slug},other-slug-wave169`)
          );
          assertErrorResponseInvariants(
            res,
            503,
            'getCachedMasterProductBySlug 503 outage'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.equal(body.ok, false);
          assert.equal(
            body.error,
            'Product comparison is temporarily unavailable'
          );
          assert.equal(body.code, 'SERVICE_UNAVAILABLE');
          assert.equal(body.error.includes('PGRST002'), false);
        }
      );
    });

    it('fails closed with 500 no-store when getCachedMasterProductBySlug rejects with a generic DB error', async () => {
      await withStubbedCompareRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => [PHONE_1],
            getCachedMasterProductBySlug: async () => {
              throw new Error('sensitive relation "rate.master_products" down');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeCompareRequest(`slugs=${PHONE_1.slug},other-slug-wave169`)
          );
          assertErrorResponseInvariants(
            res,
            500,
            'getCachedMasterProductBySlug generic error'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to compare products',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });

    it('fails closed with 500 no-store when getCachedMasterProductBySlug returns corrupt non-null envelopes', async () => {
      const corruptValues: unknown[] = [
        undefined,
        'corrupt',
        123,
        [],
        makeRevokedProxy({ id: 'x' }),
        JSON.parse('{"__proto__":{"polluted":true},"slug":"bad"}'),
        { slug: 'bad', toJSON: () => 'hijack' },
      ];

      for (const badVal of corruptValues) {
        await withStubbedCompareRoute(
          {
            serverRate: {
              getCachedCompareMasterProducts: async () => [PHONE_1],
              getCachedMasterProductBySlug: async () => badVal,
            },
          },
          async (route) => {
            const res = await route.GET(
              makeCompareRequest(`slugs=${PHONE_1.slug},other-slug-wave169`)
            );
            assertErrorResponseInvariants(
              res,
              500,
              'corrupt getCachedMasterProductBySlug envelope'
            );
          }
        );
      }
    });

    it('returns 503 no-store when getCachedCompareMasterProducts or getMasterProductOffersBatch throws RateDataUnavailableError', async () => {
      await withStubbedCompareRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => {
              throw new RateDataUnavailableError('compare products', {
                message: 'Supabase 503',
              });
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assertErrorResponseInvariants(
            res,
            503,
            'getCachedCompareMasterProducts 503'
          );
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error.includes('Supabase 503'), false);
        }
      );

      await withStubbedCompareRoute(
        {
          serverRate: {
            getMasterProductOffersBatch: async () => {
              throw new RateDataUnavailableError('offers batch', {
                message: 'statement timeout 57014',
              });
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assertErrorResponseInvariants(
            res,
            503,
            'getMasterProductOffersBatch 503'
          );
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(body.error.includes('57014'), false);
        }
      );
    });

    it('returns 503 no-store when item-model compare resolution is degraded, while preserving passthrough when schema is inactive', async () => {
      await withStubbedCompareRoute(
        {
          itemCompareServer: {
            resolveCompareSlugs: async () => [],
          },
          itemDirectory: {
            whenItemModelResult: async () => ({
              value: null,
              itemModelActive: true,
              degraded: true,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assertErrorResponseInvariants(res, 503, 'item model degraded 503');
        }
      );

      await withStubbedCompareRoute(
        {
          itemCompareServer: {
            resolveCompareSlugs: async () => [],
          },
          itemDirectory: {
            whenItemModelResult: async () => ({
              value: null,
              itemModelActive: false,
              degraded: false,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );
    });

    it('returns sanitized 500 no-store when isRateDataUnavailableError itself throws in catch', async () => {
      await withStubbedCompareRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => {
              throw new Error('db connection reset');
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assertErrorResponseInvariants(
            res,
            500,
            'throwing isRateDataUnavailableError'
          );
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to compare products',
            code: 'INTERNAL_ERROR',
          });
        }
      );
    });
  });

  describe('3. Corrupt helper envelope rejection (non-array products and non-Map offers)', () => {
    it('fails closed with 500 no-store on non-array or corrupt getCachedCompareMasterProducts envelopes', async () => {
      const throwingArray = [PHONE_1];
      Object.defineProperty(throwingArray, '0', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('product index getter exploded');
        },
      });

      const protoKeyArray: unknown[] = [PHONE_1];
      Object.defineProperty(protoKeyArray, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });

      const corruptProductEnvelopes: unknown[] = [
        null,
        undefined,
        {},
        'not-an-array',
        42,
        new Map(),
        makeRevokedProxy([PHONE_1]),
        protoKeyArray,
        throwingArray,
        [null],
        ['corrupt-row'],
        [makeRevokedProxy({ id: PHONE_1.id })],
        [{ ...PHONE_1, toJSON: () => 'evil' }],
      ];

      for (const badEnvelope of corruptProductEnvelopes) {
        await withStubbedCompareRoute(
          {
            serverRate: {
              getCachedCompareMasterProducts: async () => badEnvelope,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'corrupt getCachedCompareMasterProducts envelope'
            );
          }
        );
      }
    });

    it('fails closed with 500 no-store on non-Map getMasterProductOffersBatch envelopes and corrupt Map values', async () => {
      const spoofedMap = Object.create(Map.prototype) as Map<string, unknown>;
      const throwingGetMap = new Map<string, unknown>([
        [PHONE_1.id, [OFFER_1]],
      ]);
      throwingGetMap.get = () => {
        throw new Error('Map.get exploded');
      };

      const badMaps: unknown[] = [
        null,
        undefined,
        {},
        [],
        'not-a-map',
        42,
        spoofedMap,
        makeRevokedProxy(new Map([[PHONE_1.id, [OFFER_1]]])),
        throwingGetMap,
        new Map<string, unknown>([[PHONE_1.id, null]]),
        new Map<string, unknown>([[PHONE_1.id, 'bad-offers']]),
        new Map<string, unknown>([[PHONE_1.id, {}]]),
        new Map<string, unknown>([[PHONE_1.id, makeRevokedProxy([OFFER_1])]]),
      ];

      for (const badOffersMap of badMaps) {
        await withStubbedCompareRoute(
          {
            serverRate: {
              getMasterProductOffersBatch: async () => badOffersMap,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'corrupt getMasterProductOffersBatch envelope'
            );
          }
        );
      }
    });

    it('preserves zero hole scanning on valid sparse offer arrays inside a valid Map', async () => {
      const holeWatch = createHoleWatch();
      const sparseOffers = new Array<typeof OFFER_1>(500_000);
      sparseOffers[0] = OFFER_1;
      const tracked = holeWatch.track(sparseOffers);

      await withStubbedCompareRoute(
        {
          serverRate: {
            getMasterProductOffersBatch: async () =>
              new Map([[PHONE_1.id, tracked]]),
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          holeWatch.assertNoHoleScan();
        }
      );
    });
  });

  describe('4. Per-product transform guards (spec template, href, radar, sale state, display name)', () => {
    it('fails closed with 500 no-store when applyCategorySpecTemplate throws or returns non-record envelopes', async () => {
      const cases: Array<() => unknown> = [
        () => {
          throw new Error('spec template boom');
        },
        () => null,
        () => [],
        () => 'bad',
        () => makeRevokedProxy({ slug: PHONE_1.slug }),
        () => ({ ...PHONE_1, toJSON: () => 'hijack' }),
      ];
      for (const impl of cases) {
        await withStubbedCompareRoute(
          {
            sharedRules: {
              applyCategorySpecTemplate: impl,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'guarded applyCategorySpecTemplate'
            );
          }
        );
      }
    });

    it('fails closed with 500 no-store when getMasterProductHref throws or returns unsafe/non-path values', async () => {
      const badHrefs: Array<() => unknown> = [
        () => {
          throw new Error('href boom');
        },
        () => '',
        () => null,
        () => 123,
        () => 'javascript:alert(1)',
        () => 'https://evil.example/iphone-16',
        () => '//evil.example/iphone-16',
        () => '/smartphones/bad\r\nheader',
        () => '/smartphones/bad\uD800slug',
      ];
      for (const impl of badHrefs) {
        await withStubbedCompareRoute(
          {
            serverRate: {
              getMasterProductHref: impl,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'guarded getMasterProductHref'
            );
          }
        );
      }
    });

    it('fails closed with 500 no-store when computeProductRadarSignal or radarExportFields throws or returns corrupt envelopes', async () => {
      for (const impl of [
        () => {
          throw new Error('radar boom');
        },
        () => null,
        () => [],
        () => makeRevokedProxy({}),
      ]) {
        await withStubbedCompareRoute(
          {
            deals: {
              computeProductRadarSignal: impl,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'guarded computeProductRadarSignal'
            );
          }
        );
      }

      await withStubbedCompareRoute(
        {
          dealRadar: {
            radarExportFields: () => null,
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assertErrorResponseInvariants(res, 500, 'guarded radarExportFields');
        }
      );
    });

    it('fails closed with 500 no-store when saleStateOfMaster throws or returns invalid sale state', async () => {
      for (const impl of [
        () => {
          throw new Error('sale state boom');
        },
        () => null,
        () => 42,
        () => 'unknown_state',
      ]) {
        await withStubbedCompareRoute(
          {
            saleState: {
              saleStateOfMaster: impl,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'guarded saleStateOfMaster'
            );
          }
        );
      }
    });

    it('fails closed with 500 no-store when withApiDisplayName throws or returns corrupt display payload', async () => {
      for (const impl of [
        () => {
          throw new Error('display name boom');
        },
        () => null,
        () => [],
        () => ({ slug: PHONE_1.slug }),
        () => ({ slug: PHONE_1.slug, display_name: 'broken\uD800' }),
        () => makeRevokedProxy({ display_name: 'ok' }),
      ]) {
        await withStubbedCompareRoute(
          {
            displayName: {
              withApiDisplayName: impl,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assertErrorResponseInvariants(
              res,
              500,
              'guarded withApiDisplayName'
            );
          }
        );
      }
    });
  });

  describe('5. Outer GET wrapper telemetry and header mutation isolation', () => {
    it('does not reject when extractRequestUserAgent, classifyHttpOutcome, or recordPublicApiCallMetric throw', async () => {
      const recorded: Array<Record<string, unknown>> = [];

      await withStubbedCompareRoute(
        {
          agentTelemetry: {
            extractRequestUserAgent: () => {
              throw new Error('UA extraction exploded');
            },
            recordPublicApiCallMetric: (input: Record<string, unknown>) => {
              recorded.push(input);
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.userAgent, null);
          assert.equal(recorded[0]?.outcome, 'success');
        }
      );

      await withStubbedCompareRoute(
        {
          agentTelemetry: {
            recordPublicApiCallMetric: () => {
              throw new Error('telemetry sink exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );

      await withStubbedCompareRoute(
        {
          agentTelemetry: {
            classifyHttpOutcome: () => {
              throw new Error('outcome classifier exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest());
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );
    });

    it('falls back to unknown freshness without failing 200 when extractRecordsFreshness throws or returns invalid values', async () => {
      for (const impl of [
        () => {
          throw new Error('freshness boom');
        },
        () => null,
        () => '\r\n',
      ]) {
        await withStubbedCompareRoute(
          {
            agentTelemetry: {
              extractRecordsFreshness: impl,
            },
          },
          async (route) => {
            const res = await route.GET(makeCompareRequest());
            assert.equal(res.status, 200);
            assert.equal(
              res.headers.get(DATA_FRESHNESS_HEADER),
              DATA_FRESHNESS_UNKNOWN
            );
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          }
        );
      }
    });

    it('isolates throwing response.headers.set and throwing jsonApiError without unhandled rejections', async () => {
      await withStubbedCompareRoute(
        {
          apiHandler: {
            jsonApiError: (status: number, message: string) => {
              const resp = NextResponse.json(
                { ok: false, error: message },
                { status }
              );
              resp.headers.set = () => {
                throw new Error('immutable headers.set boom');
              };
              return resp;
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest(''));
          assertErrorResponseInvariants(
            res,
            400,
            'throwing response.headers.set cloned cleanly'
          );
        }
      );

      await withStubbedCompareRoute(
        {
          apiHandler: {
            jsonApiError: () => {
              throw new Error('jsonApiError exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeCompareRequest(''));
          assertErrorResponseInvariants(
            res,
            400,
            'throwing jsonApiError fallback'
          );
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
        }
      );
    });
  });
});
