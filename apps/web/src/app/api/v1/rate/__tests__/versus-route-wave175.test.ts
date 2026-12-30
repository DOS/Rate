import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as versusRoute from '../versus/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/versus';
const PAIR_QUERY = 'pair=wave175-phone-a-vs-wave175-phone-b';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PHONE_A_ID = '11111111-1111-4111-8111-111111115728';
const PHONE_B_ID = '22222222-2222-4222-8222-222222225728';

function makePhoneRow(
  id: string,
  slug: string,
  name: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id,
    slug,
    name,
    display_names: {
      vi: `Dien thoai ${name}`,
      en: `${name} EN`,
    },
    brand: 'WaveBrand',
    model: name,
    category_id: null,
    category: 'smartphones',
    category_slug: 'smartphones',
    metadata: { category_slug: 'smartphones' },
    entity_type: 'product',
    status: 'published',
    thumbnail: 'https://cdn.rate.test/wave175-phone.jpg',
    images: ['https://cdn.rate.test/wave175-phone.jpg'],
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    rating_avg: 4.6,
    rating_count: 42,
    review_count: 42,
    total_reviews: 42,
    authentic_review_count: 42,
    expert_rating: 8.6,
    min_price: 15_990_000,
    max_price: 18_990_000,
    merchant_count: 2,
    updated_at: '2026-12-27T09:00:00.000Z',
    key_specs: {
      chip: 'Snapdragon 8 Elite',
      ram: '12GB',
      storage: '256GB',
    },
    specifications: {
      category_slug: 'smartphones',
    },
    criteria_scores: {
      screen: 4.7,
      performance: 4.8,
      camera: 4.5,
      battery: 4.6,
      value: 4.4,
    },
    expert_criteria_scores: {
      screen: 8.6,
      performance: 9.0,
      camera: 8.4,
      battery: 8.6,
      value: 8.2,
    },
    ...overrides,
  };
}

function makeDefaultPhones(): Record<string, unknown>[] {
  return [
    makePhoneRow(PHONE_A_ID, 'wave175-phone-a', 'Wave175 Phone A', {
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      average_rating: 4.7,
      rating_avg: 4.7,
      min_price: 15_990_000,
      updated_at: '2026-12-27T09:15:00.000Z',
    }),
    makePhoneRow(PHONE_B_ID, 'wave175-phone-b', 'Wave175 Phone B', {
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      rating_avg: 4.5,
      min_price: 17_490_000,
      updated_at: '2026-12-27T09:30:00.000Z',
    }),
  ];
}

function makeDefaultOffersMap(): Map<string, Array<Record<string, unknown>>> {
  return new Map([
    [
      PHONE_A_ID,
      [
        {
          id: 'offer-wave175-a-1',
          cluster_id: PHONE_A_ID,
          platform: 'shopee',
          price_current: 15_990_000,
          price_original: 18_990_000,
          in_stock: true,
          observed_at: '2026-12-27T11:45:00.000Z',
        },
      ],
    ],
    [
      PHONE_B_ID,
      [
        {
          id: 'offer-wave175-b-1',
          cluster_id: PHONE_B_ID,
          platform: 'lazada',
          price_current: 17_490_000,
          price_original: 19_990_000,
          in_stock: true,
          observed_at: '2026-12-27T10:30:00.000Z',
        },
      ],
    ],
  ]);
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
    res.headers.get(DATA_FRESHNESS_HEADER),
    DATA_FRESHNESS_UNKNOWN,
    `${label}: expected ${DATA_FRESHNESS_HEADER}: ${DATA_FRESHNESS_UNKNOWN}`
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
  const exposeHeaders = res.headers.get('access-control-expose-headers') ?? '';
  assert.ok(
    exposeHeaders.includes(DATA_FRESHNESS_HEADER),
    `${label}: expected Access-Control-Expose-Headers to include ${DATA_FRESHNESS_HEADER}`
  );
}

interface VersusRouteStubs {
  serverRate?: Record<string, unknown>;
  itemCompare?: Record<string, unknown>;
  itemDirectory?: Record<string, unknown>;
  itemRoute?: Record<string, unknown>;
  agentTelemetry?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  displayName?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedVersusRoute(
  stubs: VersusRouteStubs,
  fn: (route: typeof versusRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../versus/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realItemCompare = require('@/server/rate/item-compare') as Record<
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
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realDisplayName = require('../display-name') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    getCachedCompareMasterProducts: async () => makeDefaultPhones(),
    getCachedFilteredReviewCountsByMaster: async () => ({
      [PHONE_A_ID]: 2,
      [PHONE_B_ID]: 1,
    }),
    getMasterProductOffersBatch: async () => makeDefaultOffersMap(),
  };

  const defaultItemCompare = {
    resolveVersusPlanResult: async () => ({
      plan: null,
      itemModelActive: true,
      degraded: false,
    }),
    resolveCompareSlugs: async () => [],
  };

  const defaultItemDirectory = {
    getItemSlugsForResult: async () => ({
      slugs: null,
      degraded: false,
    }),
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
    if (req === '@/server/rate/item-compare') {
      return {
        ...realItemCompare,
        ...defaultItemCompare,
        ...stubs.itemCompare,
      };
    }
    if (req === '@/server/rate/item-directory') {
      return {
        ...realItemDirectory,
        ...defaultItemDirectory,
        ...stubs.itemDirectory,
      };
    }
    if (req === '@/server/rate/item-route' && stubs.itemRoute) {
      return {
        ...realItemRoute,
        ...stubs.itemRoute,
      };
    }
    if (req === '@/server/rate/agent-telemetry' && stubs.agentTelemetry) {
      return {
        ...realAgentTelemetry,
        ...stubs.agentTelemetry,
      };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return {
        ...realIsrGuards,
        ...stubs.isrGuards,
      };
    }
    if (req === '../display-name' && stubs.displayName) {
      return {
        ...realDisplayName,
        ...stubs.displayName,
      };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return {
        ...realNextServer,
        ...stubs.nextServer,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof versusRoute;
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

describe('Wave 175: /api/v1/rate/versus 503 outages, URL bounds, nosniff, and telemetry (DOS/Rate#5728)', () => {
  it('preserves exact App Router named exports with zero new exports', () => {
    assert.deepEqual(Object.keys(versusRoute).sort(), [
      'GET',
      'OPTIONS',
      'parseVersusQueryParams',
      'revalidate',
    ]);
    assert.equal(versusRoute.revalidate, 300);
    assert.equal(typeof versusRoute.GET, 'function');
    assert.equal(typeof versusRoute.OPTIONS, 'function');
    assert.equal(typeof versusRoute.parseVersusQueryParams, 'function');
  });

  describe('1. OPTIONS, 200 healthy, 200 degraded auxiliary, and header invariants', () => {
    it('sets nosniff, freshness unknown, and CORS expose headers on OPTIONS 204 without Cache-Control', async () => {
      const res = await versusRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(res.headers.get('cache-control'), null);
      const exposeHeaders =
        res.headers.get('access-control-expose-headers') ?? '';
      assert.ok(exposeHeaders.includes(DATA_FRESHNESS_HEADER));
    });

    it('preserves OPTIONS 204 if response.headers.set throws', async () => {
      class ImmutableOptionsResponse extends NextResponse {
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

      await withStubbedVersusRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
        }
      );
    });

    it('returns 200 with public cache headers, nosniff, newest freshness, expose headers, and telemetry', async () => {
      const recorded: Array<Record<string, unknown>> = [];
      await withStubbedVersusRoute(
        {
          agentTelemetry: {
            recordPublicApiCallMetric: (input: Record<string, unknown>) => {
              recorded.push(input);
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}&locale=en`, {
              headers: { 'user-agent': 'ClaudeBot/1.0' },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T11:45:00.000Z'
          );
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');
          const exposeHeaders =
            res.headers.get('access-control-expose-headers') ?? '';
          assert.ok(exposeHeaders.includes(DATA_FRESHNESS_HEADER));

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          const body = JSON.parse(rawText) as {
            ok: boolean;
            product_a: { slug: string; filtered_noise_review_count: number };
            product_b: { slug: string; filtered_noise_review_count: number };
          };
          assert.equal(body.ok, true);
          assert.equal(body.product_a.slug, 'wave175-phone-a');
          assert.equal(body.product_a.filtered_noise_review_count, 2);
          assert.equal(body.product_b.slug, 'wave175-phone-b');
          assert.equal(body.product_b.filtered_noise_review_count, 1);

          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.endpoint, '/api/v1/rate/versus');
          assert.equal(recorded[0]?.userAgent, 'ClaudeBot/1.0');
          assert.equal(recorded[0]?.outcome, 'success');
          assert.equal(typeof recorded[0]?.durationMs, 'number');
          assert.ok((recorded[0]?.durationMs as number) >= 0);
        }
      );
    });

    it('preserves degraded auxiliary 200 with Cache-Control: no-store and nosniff (#4895)', async () => {
      // 1. getCachedFilteredReviewCountsByMaster fails -> degraded 200 no-store
      await withStubbedVersusRoute(
        {
          serverRate: {
            getCachedFilteredReviewCountsByMaster: async () => {
              throw new RateDataUnavailableError('filtered review counts', {
                message: 'statement timeout',
              });
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('ratelimit-policy'), '120;w=60');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            '2026-12-27T11:45:00.000Z'
          );
          const body = (await res.json()) as {
            ok: boolean;
            product_a: { filtered_noise_review_count: number };
          };
          assert.equal(body.ok, true);
          assert.equal(body.product_a.filtered_noise_review_count, 0);
        }
      );

      // 2. getItemSlugsForResult rejects -> degraded 200 no-store
      await withStubbedVersusRoute(
        {
          itemDirectory: {
            getItemSlugsForResult: async () => {
              throw new RateDataUnavailableError('item slugs', {
                message: 'items timeout',
              });
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as { ok: boolean };
          assert.equal(body.ok, true);
        }
      );

      // 3. getItemSlugsForResult returns degraded: true -> degraded 200 no-store
      await withStubbedVersusRoute(
        {
          itemDirectory: {
            getItemSlugsForResult: async () => ({
              slugs: null,
              degraded: true,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );

      // 4. resolveVersusPlanResult degraded on valid master-product variant pair -> 200 no-store
      await withStubbedVersusRoute(
        {
          itemCompare: {
            resolveVersusPlanResult: async () => ({
              plan: null,
              itemModelActive: true,
              degraded: true,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );
    });

    it('emits nosniff and freshness unknown on 400 missing pair and 404 not found', async () => {
      const recorded: Array<Record<string, unknown>> = [];
      await withStubbedVersusRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => [],
          },
          agentTelemetry: {
            recordPublicApiCallMetric: (input: Record<string, unknown>) => {
              recorded.push(input);
            },
          },
        },
        async (route) => {
          const res400 = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(res400, 400, 'missing pair 400');

          const res404 = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assertErrorResponseInvariants(res404, 404, 'missing products 404');

          assert.equal(recorded.length, 2);
          assert.equal(recorded[0]?.outcome, 'client_error');
          assert.equal(recorded[1]?.outcome, 'client_error');
        }
      );
    });
  });

  describe('2. 503 SERVICE_UNAVAILABLE primary outage handling', () => {
    const primaryOutageCases: Array<{
      readonly label: string;
      readonly url: string;
      readonly stubs: VersusRouteStubs;
    }> = [
      {
        label: 'resolveVersusPlanResult outage (thrown)',
        url: `${BASE_URL}?${PAIR_QUERY}`,
        stubs: {
          itemCompare: {
            resolveVersusPlanResult: async () => {
              throw new RateDataUnavailableError('resolveVersusPlanResult', {
                message: 'PGRST002 schema cache unavailable',
              });
            },
          },
        },
      },
      {
        label: 'resolveVersusPlanResult degraded outage on Item-level slugs',
        url: `${BASE_URL}?pair=item-slug-a-vs-item-slug-b`,
        stubs: {
          itemCompare: {
            resolveVersusPlanResult: async () => ({
              plan: null,
              itemModelActive: true,
              degraded: true,
            }),
          },
          serverRate: {
            getCachedCompareMasterProducts: async () => [],
          },
        },
      },
      {
        label: 'resolveCompareSlugs outage',
        url: `${BASE_URL}?slugA=wave175-phone-a@256gb&slugB=wave175-phone-b@256gb`,
        stubs: {
          itemCompare: {
            resolveCompareSlugs: async () => {
              throw new RateDataUnavailableError('resolveCompareSlugs', {
                message: 'upstream connection reset',
              });
            },
          },
        },
      },
      {
        label: 'resolveExtendedVersusTargets outage via catalog lookup',
        url: `${BASE_URL}?slugA=wave175-phone-a@256gb&slugB=wave175-phone-b@256gb`,
        stubs: {
          itemRoute: {
            getCachedCatalogSlugResolution: async () => {
              throw new RateDataUnavailableError('catalog slug lookup', {
                message: 'relation lookup timeout',
              });
            },
          },
        },
      },
      {
        label: 'resolveExtendedVersusTargets transient network error',
        url: `${BASE_URL}?slugA=wave175-phone-a@256gb&slugB=wave175-phone-b@256gb`,
        stubs: {
          itemRoute: {
            getCachedCatalogSlugResolution: async () => {
              throw new TypeError('fetch failed');
            },
          },
        },
      },
      {
        label: 'getCachedCompareMasterProducts outage',
        url: `${BASE_URL}?${PAIR_QUERY}`,
        stubs: {
          serverRate: {
            getCachedCompareMasterProducts: async () => {
              throw new RateDataUnavailableError('master products', {
                message: 'PGRST002: connection refused',
              });
            },
          },
        },
      },
      {
        label: 'getMasterProductOffersBatch outage',
        url: `${BASE_URL}?${PAIR_QUERY}`,
        stubs: {
          serverRate: {
            getMasterProductOffersBatch: async () => {
              throw new RateDataUnavailableError('merchant offers', {
                message: 'Supabase pooler unavailable',
              });
            },
          },
        },
      },
    ];

    for (const tc of primaryOutageCases) {
      it(`maps ${tc.label} to HTTP 503 SERVICE_UNAVAILABLE without leaking DB details`, async () => {
        const recorded: Array<Record<string, unknown>> = [];
        await withStubbedVersusRoute(
          {
            ...tc.stubs,
            agentTelemetry: {
              recordPublicApiCallMetric: (input: Record<string, unknown>) => {
                recorded.push(input);
              },
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(tc.url));
            assertErrorResponseInvariants(res, 503, tc.label);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Versus comparison is temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(body.error.includes('PGRST'), false);
            assert.equal(recorded.length, 1);
            assert.equal(recorded[0]?.endpoint, '/api/v1/rate/versus');
            assert.equal(recorded[0]?.outcome, 'error');
          }
        );
      });
    }

    it('detects duck-typed RateDataUnavailableError even when isRateDataUnavailableError throws', async () => {
      await withStubbedVersusRoute(
        {
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard malfunction');
            },
          },
          serverRate: {
            getCachedCompareMasterProducts: async () => {
              throw {
                name: 'RateDataUnavailableError',
                message: 'cross-realm outage',
              };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assertErrorResponseInvariants(res, 503, 'duck-typed 503 fallback');
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(body, {
            ok: false,
            error: 'Versus comparison is temporarily unavailable',
            code: 'SERVICE_UNAVAILABLE',
          });
        }
      );
    });

    it('falls back to 500 for ordinary errors when isRateDataUnavailableError throws and resists Object.prototype.name pollution', async () => {
      await withStubbedVersusRoute(
        {
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard malfunction');
            },
          },
          serverRate: {
            getCachedCompareMasterProducts: async () => {
              throw { message: 'ordinary non-outage failure' };
            },
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              name: {
                value: 'RateDataUnavailableError',
                configurable: true,
                writable: true,
                enumerable: true,
              },
            },
            async () => {
              const res = await route.GET(
                new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
              );
              assertErrorResponseInvariants(
                res,
                500,
                'polluted Object.prototype.name must not forge 503'
              );
              const body = (await res.json()) as {
                ok: boolean;
                error: string;
                code: string;
              };
              assert.equal(body.ok, false);
              assert.equal(
                body.error,
                'Failed to compute 1v1 Head-to-Head Rate versus verdict'
              );
              assert.equal(body.code, 'INTERNAL_ERROR');
            }
          );
        }
      );
    });
  });

  describe('3. Bounded URL parsing, relative URL support, and prototype-pollution immunity', () => {
    it('supports relative req.url and applies locale from query params', async () => {
      const tvRows = [
        makePhoneRow(PHONE_A_ID, 'wave175-tv-a', 'Samsung Neo QLED QA65QN70H', {
          brand: 'Samsung',
          model: 'QA65QN70H',
          category: 'tvs',
          category_slug: 'tvs',
          metadata: { category_slug: 'tvs' },
          specifications: {
            category_slug: 'tvs',
            custom_fields: {
              panel_tech: 'Neo QLED',
              resolution: '4K',
              screen_size_inch: 65,
            },
          },
        }),
        makePhoneRow(PHONE_B_ID, 'wave175-tv-b', 'LG OLED OLED55C4PSA', {
          brand: 'LG',
          model: 'OLED55C4PSA',
          category: 'tvs',
          category_slug: 'tvs',
          metadata: { category_slug: 'tvs' },
          specifications: {
            category_slug: 'tvs',
            custom_fields: {
              panel_tech: 'OLED',
              resolution: '4K',
              screen_size_inch: 55,
            },
          },
        }),
      ];
      await withStubbedVersusRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => tvRows,
          },
        },
        async (route) => {
          const relativeReq = {
            url: '/api/v1/rate/versus?pair=wave175-tv-a-vs-wave175-tv-b&locale=en',
            headers: new Headers(),
          } as unknown as NextRequest;
          const res = await route.GET(relativeReq);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            product_a: { display_name: string };
          };
          assert.equal(body.ok, true);
          assert.equal(
            body.product_a.display_name,
            'Samsung Neo QLED 4K 65" TV QA65QN70H'
          );
        }
      );
    });

    it('rejects oversized URLs, >64 params, protocol-relative URLs, control chars, and malformed URLs with 400 INVALID_QUERY', async () => {
      const oversizedQuery = `${BASE_URL}?${PAIR_QUERY}&pad=${'a'.repeat(8_200)}`;
      const sixtyFiveParams = Array.from(
        { length: 65 },
        (_, i) => `k${i}=v${i}`
      ).join('&');

      const invalidRequests: Array<{
        readonly label: string;
        readonly req: unknown;
      }> = [
        {
          label: 'oversized req.url (>8192)',
          req: { url: oversizedQuery, headers: new Headers() },
        },
        {
          label: 'oversized req.nextUrl.href (>8192)',
          req: {
            nextUrl: {
              href: oversizedQuery,
              searchParams: new URLSearchParams(PAIR_QUERY),
            },
            headers: new Headers(),
          },
        },
        {
          label: '>64 query params on req.url',
          req: {
            url: `${BASE_URL}?${sixtyFiveParams}`,
            headers: new Headers(),
          },
        },
        {
          label: '>64 query params on req.nextUrl.searchParams',
          req: {
            nextUrl: {
              href: `${BASE_URL}?${sixtyFiveParams}`,
              searchParams: new URLSearchParams(sixtyFiveParams),
            },
            headers: new Headers(),
          },
        },
        {
          label: 'protocol-relative //evil.example URL',
          req: {
            url: `//evil.example/api/v1/rate/versus?${PAIR_QUERY}`,
            headers: new Headers(),
          },
        },
        {
          label: 'leading whitespace protocol-relative URL',
          req: {
            url: ` //evil.example/api/v1/rate/versus?${PAIR_QUERY}`,
            headers: new Headers(),
          },
        },
        {
          label: 'backslash-prefixed relative URL',
          req: {
            url: `/\\evil.example/api/v1/rate/versus?${PAIR_QUERY}`,
            headers: new Headers(),
          },
        },
        {
          label: 'protocol-relative nextUrl.href',
          req: {
            nextUrl: {
              href: `//evil.example/api/v1/rate/versus?${PAIR_QUERY}`,
              searchParams: new URLSearchParams(PAIR_QUERY),
            },
            headers: new Headers(),
          },
        },
        {
          label: 'malformed URL syntax',
          req: {
            url: 'not-a-valid-url',
            headers: new Headers(),
          },
        },
        {
          label: 'non-http scheme',
          req: {
            url: 'javascript:alert(1)',
            headers: new Headers(),
          },
        },
        {
          label: 'control characters in URL',
          req: {
            url: `${BASE_URL}?${PAIR_QUERY}\r\nX-Injected: 1`,
            headers: new Headers(),
          },
        },
        {
          label: 'empty string url',
          req: {
            url: '',
            headers: new Headers(),
          },
        },
      ];

      await withStubbedVersusRoute({}, async (route) => {
        for (const tc of invalidRequests) {
          const res = await route.GET(tc.req as NextRequest);
          assertErrorResponseInvariants(res, 400, tc.label);
          const body = (await res.json()) as {
            ok: boolean;
            error: string;
            code: string;
          };
          assert.deepEqual(
            body,
            {
              ok: false,
              error: 'Invalid request URL or query parameters',
              code: 'INVALID_QUERY',
            },
            `${tc.label}: expected INVALID_QUERY body`
          );
        }
      });
    });

    it('accepts exactly 64 query params without rejecting valid requests', async () => {
      const extraSixtyThree = Array.from(
        { length: 63 },
        (_, i) => `k${i}=v${i}`
      ).join('&');
      await withStubbedVersusRoute({}, async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?${PAIR_QUERY}&${extraSixtyThree}`)
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      });
    });

    it('is immune to Object.prototype.nextUrl and Object.prototype.entries pollution', async () => {
      await withStubbedVersusRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                href: 'https://evil.example/hijacked?pair=evil-a-vs-evil-b',
                searchParams: new URLSearchParams('pair=evil-a-vs-evil-b'),
              },
              configurable: true,
              writable: true,
              enumerable: true,
            },
            entries: {
              value: () => [['pair', 'evil-a-vs-evil-b']],
              configurable: true,
              writable: true,
              enumerable: true,
            },
          },
          async () => {
            const plainReq = {
              url: `${BASE_URL}?${PAIR_QUERY}`,
              headers: new Headers(),
            } as unknown as NextRequest;
            const res = await route.GET(plainReq);
            assert.equal(res.status, 200);
            const body = (await res.json()) as {
              ok: boolean;
              product_a: { slug: string };
            };
            assert.equal(body.ok, true);
            assert.equal(body.product_a.slug, 'wave175-phone-a');
          }
        );
      });
    });

    it('falls back safely to vi when req.headers is missing or throws or parseApiDisplayLocale throws', async () => {
      await withStubbedVersusRoute({}, async (route) => {
        const throwingHeadersReq = {
          url: `${BASE_URL}?${PAIR_QUERY}`,
          get headers() {
            throw new Error('headers unavailable');
          },
        } as unknown as NextRequest;
        const res1 = await route.GET(throwingHeadersReq);
        assert.equal(res1.status, 200);
        assert.equal(res1.headers.get('x-content-type-options'), 'nosniff');

        const missingHeadersReq = {
          url: `${BASE_URL}?${PAIR_QUERY}`,
        } as unknown as NextRequest;
        const res2 = await route.GET(missingHeadersReq);
        assert.equal(res2.status, 200);
        assert.equal(res2.headers.get('x-content-type-options'), 'nosniff');
      });

      const tvRows = [
        makePhoneRow(PHONE_A_ID, 'wave175-tv-a', 'Samsung Neo QLED QA65QN70H', {
          brand: 'Samsung',
          model: 'QA65QN70H',
          category: 'tvs',
          category_slug: 'tvs',
          metadata: { category_slug: 'tvs' },
          specifications: {
            category_slug: 'tvs',
            custom_fields: {
              panel_tech: 'Neo QLED',
              resolution: '4K',
              screen_size_inch: 65,
            },
          },
        }),
        makePhoneRow(PHONE_B_ID, 'wave175-tv-b', 'LG OLED OLED55C4PSA', {
          brand: 'LG',
          model: 'OLED55C4PSA',
          category: 'tvs',
          category_slug: 'tvs',
          metadata: { category_slug: 'tvs' },
          specifications: {
            category_slug: 'tvs',
            custom_fields: {
              panel_tech: 'OLED',
              resolution: '4K',
              screen_size_inch: 55,
            },
          },
        }),
      ];

      await withStubbedVersusRoute(
        {
          serverRate: {
            getCachedCompareMasterProducts: async () => tvRows,
          },
          displayName: {
            parseApiDisplayLocale: () => {
              throw new Error('locale parser failure');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(
              `${BASE_URL}?pair=wave175-tv-a-vs-wave175-tv-b&locale=en`
            )
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const body = (await res.json()) as {
            ok: boolean;
            product_a: { display_name: string };
          };
          assert.equal(body.ok, true);
          assert.equal(
            body.product_a.display_name,
            'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
          );
        }
      );
    });

    it('fails closed with 500 no-store for null, array, throwing url getter, and revoked Proxy requests', async () => {
      await withStubbedVersusRoute({}, async (route) => {
        const badReqs: Array<{
          readonly label: string;
          readonly req: unknown;
        }> = [
          { label: 'null request', req: null },
          { label: 'array request', req: [] },
          {
            label: 'throwing url getter',
            req: {
              get url() {
                throw new Error('url getter threw');
              },
            },
          },
          {
            label: 'revoked Proxy request',
            req: makeRevokedProxy({ url: `${BASE_URL}?${PAIR_QUERY}` }),
          },
        ];

        for (const tc of badReqs) {
          const res = await route.GET(tc.req as NextRequest);
          assertErrorResponseInvariants(res, 500, tc.label);
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.equal(body.ok, false);
          assert.equal(
            body.error,
            'Failed to compute 1v1 Head-to-Head Rate versus verdict'
          );
        }
      });
    });
  });

  describe('4. Telemetry, freshness, and outer header fault isolation', () => {
    it('isolates throwing extractRequestUserAgent, extractRecordsFreshness, classifyHttpOutcome, and recordPublicApiCallMetric', async () => {
      await withStubbedVersusRoute(
        {
          agentTelemetry: {
            extractRequestUserAgent: () => {
              throw new Error('ua extractor threw');
            },
            extractRecordsFreshness: () => {
              throw new Error('freshness extractor threw');
            },
            classifyHttpOutcome: () => {
              throw new Error('outcome classifier threw');
            },
            recordPublicApiCallMetric: () => {
              throw new Error('metric sink threw');
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(
            res.headers.get(DATA_FRESHNESS_HEADER),
            DATA_FRESHNESS_UNKNOWN
          );
          const body = (await res.json()) as { ok: boolean };
          assert.equal(body.ok, true);
        }
      );
    });

    it('rejects unsafe freshness header values with control chars or lone surrogates and falls back to unknown', async () => {
      for (const unsafeFreshness of [
        '2026-12-27T10:00:00.000Z\r\nX-Injected: 1',
        '2026-12-27T10:00:00.000Z\uD800',
        '',
        '   ',
      ]) {
        await withStubbedVersusRoute(
          {
            agentTelemetry: {
              extractRecordsFreshness: () => unsafeFreshness,
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
            );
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

    it('does not fail GET if outer response.headers mutation throws', async () => {
      class ImmutableGetResponse extends NextResponse {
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

      await withStubbedVersusRoute(
        {
          nextServer: {
            NextResponse: Object.assign(ImmutableGetResponse, {
              json: (body: unknown, init?: ResponseInit) =>
                new ImmutableGetResponse(JSON.stringify(body), {
                  ...init,
                  headers: {
                    'content-type': 'application/json',
                    ...(init?.headers as Record<string, string> | undefined),
                  },
                }),
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?${PAIR_QUERY}`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
      );
    });
  });
});
