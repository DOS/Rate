import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import type { MerchantSummary } from '@/lib/rate-domain';
import * as merchantsDirectoryRoute from '../merchants/directory/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/merchants/directory';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeMerchant(
  index: number,
  overrides: Record<string, unknown> = {}
): MerchantSummary {
  return {
    id: `11111111-1111-4111-8111-${String(5756000 + index).padStart(12, '0')}`,
    name: `Wave177 Store ${index}`,
    slug: `wave177-store-${index}`,
    platform: index % 2 === 0 ? 'shopee' : 'lazada',
    shop_url: `https://shopee.vn/wave177-store-${index}`,
    is_official: index % 2 === 0,
    trust_score: 92 - index,
    dosafe_risk_score: 6 + index,
    dosafe_risk_known: true,
    review_risk_score: 8 + index,
    review_risk_breakdown: { total_reviews: 40 },
    seeding_risk_score: 5,
    review_count: 40 + index,
    rating_star: 4.8,
    follower_count: 10_000 + index * 100,
    product_count: 25 + index,
    ...overrides,
  } as unknown as MerchantSummary;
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
}

interface RouteModuleStubs {
  serverRate?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
}

async function withStubbedMerchantsDirectoryRoute(
  stubs: RouteModuleStubs,
  fn: (route: typeof merchantsDirectoryRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../merchants/directory/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;

  const defaultMerchants = [makeMerchant(0), makeMerchant(1), makeMerchant(2)];
  const defaultServerRate: Record<string, unknown> = {
    getCachedMerchantsList: async () => defaultMerchants,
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
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof merchantsDirectoryRoute;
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

describe('Wave 177: /api/v1/rate/merchants/directory 503 outages, URL bounds, and nosniff headers (DOS/Rate#5756)', () => {
  describe('1. Export surface, OPTIONS 204, and 200 header/payload invariants', () => {
    it('exports strictly GET and OPTIONS with zero extra helper exports', () => {
      const exportedKeys = Object.keys(merchantsDirectoryRoute)
        .filter((k) => k !== 'default')
        .sort();
      assert.deepEqual(exportedKeys, ['GET', 'OPTIONS']);
      assert.equal(typeof merchantsDirectoryRoute.GET, 'function');
      assert.equal(typeof merchantsDirectoryRoute.OPTIONS, 'function');
    });

    it('emits X-Content-Type-Options: nosniff and CORS on OPTIONS 204 without Cache-Control', async () => {
      const res = await merchantsDirectoryRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
    });

    it('returns 200 with public cache headers, nosniff, CORS, filtering, and sanitized items', async () => {
      await withStubbedMerchantsDirectoryRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => [
              makeMerchant(0, {
                name: 'Wave177 Official\uD800 Shop',
                ['__proto__\uD800']: 'injected',
              }),
              makeMerchant(1),
              makeMerchant(2, {
                review_risk_score: 12,
                review_risk_breakdown: { total_reviews: 0 },
              }),
            ],
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?platform=shopee&offset=0&limit=10`)
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          assert.equal(rawText.includes('"__proto__"'), false);

          const body = JSON.parse(rawText) as {
            ok: boolean;
            data: {
              items: Array<Record<string, unknown>>;
              matched: number;
              offset: number;
            };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.matched, 2);
          assert.equal(body.data.offset, 0);
          assert.equal(body.data.items.length, 2);
          assert.equal(body.data.items[0]?.name, 'Wave177 Official Shop');
          assert.equal(
            Object.hasOwn(body.data.items[0]!, 'dosafe_risk_known'),
            false
          );
          const unanalyzed = body.data.items.find(
            (item) => item.slug === 'wave177-store-2'
          );
          assert.ok(unanalyzed);
          assert.equal(unanalyzed.review_risk_score, null);
        }
      );
    });
  });

  describe('2. RateDataUnavailableError -> 503 SERVICE_UNAVAILABLE and safe 500 fallback', () => {
    it('returns 503 SERVICE_UNAVAILABLE with no-store, CORS, and nosniff for RateDataUnavailableError and cross-realm outage objects', async () => {
      const outageCases: Array<{ label: string; err: unknown }> = [
        {
          label: 'RateDataUnavailableError instance',
          err: new RateDataUnavailableError('merchants', {
            message:
              'PGRST002: schema cache unavailable on relation rate.merchants',
          }),
        },
        {
          label: 'cross-realm duck-typed outage error',
          err: {
            name: 'RateDataUnavailableError',
            message: 'PGRST002 upstream timeout',
          },
        },
      ];

      for (const testCase of outageCases) {
        await withStubbedMerchantsDirectoryRoute(
          {
            serverRate: {
              getCachedMerchantsList: async () => {
                throw testCase.err;
              },
            },
          },
          async (route) => {
            const res = await route.GET(new NextRequest(BASE_URL));
            assertErrorResponseInvariants(res, 503, testCase.label);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Merchant directory is temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(/PGRST|relation|schema/i.test(body.error), false);
          }
        );
      }
    });

    it('falls back to 500 no-store and nosniff on unexpected errors, throwing isRateDataUnavailableError guard, and polluted Object.prototype.name', async () => {
      await withStubbedMerchantsDirectoryRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => {
              throw new Error('PGRST999 internal SQL trace');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(res, 500, 'generic error 500');
          const body = (await res.json()) as { ok: boolean; error: string };
          assert.deepEqual(body, {
            ok: false,
            error: 'Failed to fetch merchant directory',
          });
          assert.equal(body.error.includes('PGRST999'), false);
        }
      );

      await withStubbedMerchantsDirectoryRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => {
              throw new RateDataUnavailableError('merchants', {
                message: 'upstream outage',
              });
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('outage guard exploded');
            },
          },
        },
        async (route) => {
          const res = await route.GET(new NextRequest(BASE_URL));
          assertErrorResponseInvariants(
            res,
            500,
            'throwing isRateDataUnavailableError guard'
          );
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to fetch merchant directory',
          });
        }
      );

      await withStubbedMerchantsDirectoryRoute(
        {
          serverRate: {
            getCachedMerchantsList: async () => {
              throw { message: 'ordinary failure object' };
            },
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              name: {
                value: 'RateDataUnavailableError',
                writable: true,
                enumerable: true,
                configurable: true,
              },
            },
            async () => {
              const res = await route.GET(new NextRequest(BASE_URL));
              assertErrorResponseInvariants(
                res,
                500,
                'polluted Object.prototype.name stays 500'
              );
            }
          );
        }
      );
    });
  });

  describe('3. Bounded, prototype-safe URL/query extraction and 400 INVALID_QUERY rejections', () => {
    it('supports nextUrl.searchParams, relative /api/... URLs, and fallback to request.url when nextUrl.searchParams is absent or unreadable', async () => {
      await withStubbedMerchantsDirectoryRoute({}, async (route) => {
        const relRes = await route.GET({
          url: '/api/v1/rate/merchants/directory?platform=shopee&limit=1',
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(relRes.status, 200);
        assert.equal(relRes.headers.get('x-content-type-options'), 'nosniff');
        const relBody = (await relRes.json()) as {
          ok: boolean;
          data: { items: unknown[]; matched: number };
        };
        assert.equal(relBody.ok, true);
        assert.equal(relBody.data.matched, 2);
        assert.equal(relBody.data.items.length, 1);

        const nextUrlOnlyRes = await route.GET({
          nextUrl: {
            searchParams: new URLSearchParams('platform=lazada&limit=5'),
          },
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(nextUrlOnlyRes.status, 200);
        assert.equal(
          nextUrlOnlyRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const nextUrlBody = (await nextUrlOnlyRes.json()) as {
          ok: boolean;
          data: { items: unknown[]; matched: number };
        };
        assert.equal(nextUrlBody.data.matched, 1);

        const throwingSearchParamsFallbackRes = await route.GET({
          nextUrl: {
            get searchParams() {
              throw new Error('searchParams unreadable');
            },
          },
          url: '/api/v1/rate/merchants/directory?platform=lazada',
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(throwingSearchParamsFallbackRes.status, 200);
        assert.equal(
          throwingSearchParamsFallbackRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        const fallbackBody = (await throwingSearchParamsFallbackRes.json()) as {
          ok: boolean;
          data: { matched: number };
        };
        assert.equal(fallbackBody.data.matched, 1);

        const absentSearchParamsFallbackRes = await route.GET({
          nextUrl: {},
          url: '/api/v1/rate/merchants/directory?limit=1',
          headers: new Headers(),
        } as unknown as NextRequest);
        assert.equal(absentSearchParamsFallbackRes.status, 200);
        const absentBody = (await absentSearchParamsFallbackRes.json()) as {
          ok: boolean;
          data: { items: unknown[] };
        };
        assert.equal(absentBody.data.items.length, 1);
      });
    });

    it('accepts exact boundary URLs (8192 chars and 64 query params) with 200 and nosniff', async () => {
      await withStubbedMerchantsDirectoryRoute({}, async (route) => {
        const prefix = `${BASE_URL}?q=`;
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

    it('rejects oversized (>8192), >64-param, protocol-relative, non-HTTP(S), control-char, lone-surrogate, and unparseable URLs with 400 INVALID_QUERY', async () => {
      await withStubbedMerchantsDirectoryRoute({}, async (route) => {
        const badUrls: Array<[string, string]> = [
          ['empty string', ''],
          ['whitespace only', '   '],
          ['unparseable bare string', 'not-a-valid-url'],
          ['unparseable IPv6', 'http://[::1'],
          [
            'protocol-relative //',
            '//evil.example/api/v1/rate/merchants/directory',
          ],
          [
            'leading space protocol-relative //',
            ' //evil.example/api/v1/rate/merchants/directory',
          ],
          [
            'backslash protocol-relative /\\',
            '/\\evil.example/api/v1/rate/merchants/directory',
          ],
          [
            'leading backslash \\',
            '\\evil.example/api/v1/rate/merchants/directory',
          ],
          ['javascript scheme', 'javascript:alert(1)'],
          ['ftp scheme', 'ftp://rate.vn/api/v1/rate/merchants/directory'],
          ['file scheme', 'file:///etc/passwd'],
          ['CRLF control chars', `${BASE_URL}?q=shop\r\nX-Injected: 1`],
          ['NUL control char', `${BASE_URL}?q=shop\x00`],
          ['TAB control char', `${BASE_URL}?q=shop\t1`],
          ['lone high surrogate', `${BASE_URL}?q=shop\uD800`],
          ['lone low surrogate', `${BASE_URL}?q=shop\uDC00`],
        ];

        for (const [label, badUrl] of badUrls) {
          const res = await route.GET({
            url: badUrl,
            headers: new Headers(),
          } as unknown as NextRequest);
          assertErrorResponseInvariants(res, 400, label);
          assert.deepEqual(await res.json(), {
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

        for (const [label, badHref] of [
          ['javascript nextUrl.href', 'javascript:alert(1)'],
          ['protocol-relative nextUrl.href', '//evil.example/api'],
          ['lone-surrogate nextUrl.href', `${BASE_URL}?q=\uD800`],
          ['control-char nextUrl.href', `${BASE_URL}?q=\x00`],
          ['oversized nextUrl.href', `${BASE_URL}?q=${'a'.repeat(8_200)}`],
        ] as const) {
          const res = await route.GET({
            nextUrl: {
              href: badHref,
              searchParams: new URLSearchParams('limit=5'),
            },
            headers: new Headers(),
          } as unknown as NextRequest);
          assertErrorResponseInvariants(res, 400, label);
          assert.equal(
            ((await res.json()) as { code: string }).code,
            'INVALID_QUERY'
          );
        }

        const prefix = `${BASE_URL}?q=`;
        const oversizedUrl = prefix + 'a'.repeat(8_193 - prefix.length);
        assert.equal(oversizedUrl.length, 8_193);

        const oversizedRawRes = await route.GET({
          url: oversizedUrl,
          headers: new Headers(),
        } as unknown as NextRequest);
        assertErrorResponseInvariants(
          oversizedRawRes,
          400,
          '8193-char request.url'
        );
        assert.equal(
          ((await oversizedRawRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const oversizedNextRes = await route.GET(new NextRequest(oversizedUrl));
        assertErrorResponseInvariants(
          oversizedNextRes,
          400,
          '8193-char NextRequest'
        );
        assert.equal(
          ((await oversizedNextRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );

        const oversizedParamsOnlyRes = await route.GET({
          nextUrl: {
            searchParams: new URLSearchParams(`q=${'a'.repeat(8_192)}`),
          },
          headers: new Headers(),
        } as unknown as NextRequest);
        assertErrorResponseInvariants(
          oversizedParamsOnlyRes,
          400,
          'oversized nextUrl.searchParams total chars'
        );
        assert.equal(
          ((await oversizedParamsOnlyRes.json()) as { code: string }).code,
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

        const tooManyRelRes = await route.GET({
          url: `/api/v1/rate/merchants/directory?${params65}`,
          headers: new Headers(),
        } as unknown as NextRequest);
        assertErrorResponseInvariants(
          tooManyRelRes,
          400,
          '65 query params relative url'
        );
        assert.equal(
          ((await tooManyRelRes.json()) as { code: string }).code,
          'INVALID_QUERY'
        );
      });
    });

    it('preserves 500 + no-store + nosniff for null, primitive, array, revoked Proxy, and throwing top-level nextUrl/url getters', async () => {
      await withStubbedMerchantsDirectoryRoute({}, async (route) => {
        const revokedReq = makeRevokedProxy(new NextRequest(BASE_URL));
        const throwingNextUrlReq = new NextRequest(BASE_URL);
        Object.defineProperty(throwingNextUrlReq, 'nextUrl', {
          get() {
            throw new Error('nextUrl getter threw');
          },
        });
        const throwingUrlReq = {
          get url() {
            throw new Error('url getter threw');
          },
        };

        for (const badReq of [
          null,
          undefined,
          'not-an-object',
          [],
          revokedReq,
          throwingNextUrlReq,
          throwingUrlReq,
        ]) {
          const res = await route.GET(badReq as unknown as NextRequest);
          assertErrorResponseInvariants(
            res,
            500,
            'invalid/revoked/throwing request'
          );
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to fetch merchant directory',
          });
        }
      });
    });

    it('stays immune to Object.prototype pollution on request/URL fields', async () => {
      await withStubbedMerchantsDirectoryRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            nextUrl: {
              value: {
                href: 'http://polluted.invalid/' + 'x'.repeat(9_000),
                searchParams: new URLSearchParams('platform=lazada&limit=1'),
              },
              configurable: true,
              writable: true,
            },
            url: {
              value: '//evil.example/polluted',
              configurable: true,
              writable: true,
            },
            href: {
              value: '//evil.example/polluted-href',
              configurable: true,
              writable: true,
            },
            searchParams: {
              value: new URLSearchParams('platform=lazada&limit=1'),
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
          },
          async () => {
            const emptyRes = await route.GET({
              headers: new Headers(),
            } as unknown as NextRequest);
            assert.equal(emptyRes.status, 200);
            assert.equal(
              emptyRes.headers.get('x-content-type-options'),
              'nosniff'
            );
            const emptyBody = (await emptyRes.json()) as {
              ok: boolean;
              data: { matched: number; items: unknown[] };
            };
            assert.equal(emptyBody.ok, true);
            assert.equal(emptyBody.data.matched, 3);
            assert.equal(emptyBody.data.items.length, 3);

            const ownUrlRes = await route.GET({
              nextUrl: {},
              url: '/api/v1/rate/merchants/directory?platform=lazada&limit=1',
              headers: new Headers(),
            } as unknown as NextRequest);
            assert.equal(ownUrlRes.status, 200);
            const ownUrlBody = (await ownUrlRes.json()) as {
              ok: boolean;
              data: { matched: number; items: unknown[] };
            };
            assert.equal(ownUrlBody.data.matched, 1);
            assert.equal(ownUrlBody.data.items.length, 1);
          }
        );
      });
    });
  });
});
