import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest, NextResponse } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as comboCartRoute from '../combo-cart/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/combo-cart';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=300';
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const EM_EN_DASH_RE = /[\u2013\u2014]/;

function makeComboSuccessResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    degraded: false,
    data: {
      items: [
        {
          requestedSlug: 'alpha-phone',
          resolvedSlug: 'alpha-phone-128gb',
          itemSlug: 'alpha-phone',
          productHref: '/smartphones/alpha-phone',
          found: true,
        },
        {
          requestedSlug: 'beta-buds',
          resolvedSlug: 'beta-buds-pro',
          itemSlug: 'beta-buds',
          productHref: '/earbuds/beta-buds',
          found: true,
        },
      ],
      missingSlugs: [],
      uncoveredSlugs: [],
      singleStoreBest: null,
      multiStoreOptimal: null,
      savingsVsSingleStoreVnd: 0,
      merchantBadges: [],
    },
    ...overrides,
  };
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
    res.headers.get('ratelimit-limit'),
    '60',
    `${label}: expected RateLimit-Limit: 60`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '60;w=60',
    `${label}: expected RateLimit-Policy: 60;w=60`
  );
  assert.ok(
    res.headers.get('ratelimit-remaining') !== null,
    `${label}: expected RateLimit-Remaining header`
  );
  assert.ok(
    res.headers.get('ratelimit-reset') !== null,
    `${label}: expected RateLimit-Reset header`
  );
}

interface ComboCartRouteStubs {
  comboCart?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedComboCartRoute(
  stubs: ComboCartRouteStubs,
  fn: (route: typeof comboCartRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../combo-cart/route');
  const realComboCart = require('@/server/rate/combo-cart') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultComboCart = {
    executeComboCartOptimization: async () => makeComboSuccessResult(),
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
    if (req === '@/server/rate/combo-cart') {
      return { ...realComboCart, ...defaultComboCart, ...stubs.comboCart };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/isr-guards' && stubs.isrGuards) {
      return { ...realIsrGuards, ...stubs.isrGuards };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof comboCartRoute;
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

describe('Wave 177: /api/v1/rate/combo-cart 503 outages, URL bounds, and nosniff hardening (DOS/Rate#5757)', () => {
  it('preserves strict Next.js App Router export surface and static hygiene', () => {
    assert.deepEqual(Object.keys(comboCartRoute).sort(), ['GET', 'OPTIONS']);
    const routeSrc = readFileSync(
      path.resolve(__dirname, '../combo-cart/route.ts'),
      'utf8'
    );
    assert.equal(EM_EN_DASH_RE.test(routeSrc), false);
    const optionsStart = routeSrc.indexOf('export async function OPTIONS(');
    const getStart = routeSrc.indexOf('export async function GET(');
    assert.ok(optionsStart !== -1 && getStart > optionsStart);
    const optionsBody = routeSrc.slice(optionsStart, getStart);
    assert.equal(optionsBody.includes('PUBLIC_API_CORS_HEADERS'), true);
    assert.equal(
      optionsBody.includes('buildPublicPolicyRateLimitHeaders'),
      true
    );
    assert.equal(optionsBody.includes('NO_STORE_CORS_HEADERS'), false);
    assert.equal(optionsBody.includes('ERROR_HEADERS'), false);
    assert.equal(
      routeSrc.includes('buildPublicPolicyRateLimitHeaders(60, 60)'),
      false
    );
    assert.equal(
      routeSrc.includes(
        'buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60)'
      ),
      false
    );
  });

  describe('1. X-Content-Type-Options: nosniff and Cache-Control across OPTIONS, 200 healthy, and 200 degraded', () => {
    it('emits nosniff on OPTIONS 204 without Cache-Control, even if headers.set throws or CORS overrides casing', async () => {
      const res = await comboCartRoute.OPTIONS();
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);
      assert.equal(res.headers.get('ratelimit-limit'), '60');
      assert.equal(res.headers.get('ratelimit-remaining'), '60');
      assert.equal(res.headers.get('ratelimit-reset'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');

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

      await withStubbedComboCartRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const immutableRes = await route.OPTIONS();
          assert.equal(immutableRes.status, 204);
          assert.equal(
            immutableRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(immutableRes.headers.get('cache-control'), null);
          assert.equal(immutableRes.headers.get('ratelimit-limit'), '60');
          assert.equal(immutableRes.headers.get('ratelimit-policy'), '60;w=60');
        }
      );

      await withStubbedComboCartRoute(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
              'x-content-type-options': 'sniff',
            },
          },
        },
        async (route) => {
          const overriddenRes = await route.OPTIONS();
          assert.equal(overriddenRes.status, 204);
          assert.equal(
            overriddenRes.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(overriddenRes.headers.get('cache-control'), null);
          assert.equal(overriddenRes.headers.get('ratelimit-limit'), '60');
          assert.equal(
            overriddenRes.headers.get('ratelimit-policy'),
            '60;w=60'
          );
        }
      );
    });

    it('emits public Cache-Control + nosniff on healthy 200, no-store + nosniff on degraded 200, and resists Object.prototype.degraded', async () => {
      await withStubbedComboCartRoute({}, async (route) => {
        await withPollutedObjectProto(
          {
            degraded: { value: true, configurable: true, writable: true },
          },
          async () => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
                headers: { 'x-forwarded-for': '198.51.100.177' },
              })
            );
            assert.equal(res.status, 200);
            assert.equal(
              res.headers.get('cache-control'),
              PUBLIC_CACHE_CONTROL
            );
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            assert.equal(res.headers.get('access-control-allow-origin'), '*');
            assert.equal(res.headers.get('ratelimit-limit'), '60');
            // Policy-only on CDN-cached 200 OK: Remaining stays pinned to limit.
            assert.equal(res.headers.get('ratelimit-remaining'), '60');
            assert.equal(res.headers.get('ratelimit-reset'), '60');
            assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
            const body = (await res.json()) as { ok: boolean; data: unknown };
            assert.equal(body.ok, true);
            assert.ok(body.data && typeof body.data === 'object');
          }
        );
      });

      await withStubbedComboCartRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () =>
              makeComboSuccessResult({ degraded: true }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
              headers: { 'x-forwarded-for': '198.51.100.178' },
            })
          );
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(res.headers.get('ratelimit-limit'), '60');
          assert.equal(res.headers.get('ratelimit-remaining'), '60');
          assert.equal(res.headers.get('ratelimit-reset'), '60');
          assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        }
      );
    });
  });

  describe('2. Upstream RateDataUnavailableError outage handling (HTTP 503) and 500 contracts', () => {
    it('maps RateDataUnavailableError and cross-realm outage errors to 503 SERVICE_UNAVAILABLE with no-store, nosniff, and rate-limit headers', async () => {
      const outageCases: Array<[string, () => Promise<never>]> = [
        [
          'RateDataUnavailableError instance',
          async () => {
            throw new RateDataUnavailableError('combo_cart', {
              message: 'PGRST002 schema cache unavailable',
            });
          },
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          async () => {
            throw {
              name: 'RateDataUnavailableError',
              message: 'relation "rate.products" unavailable',
            };
          },
        ],
      ];

      for (const [label, executor] of outageCases) {
        await withStubbedComboCartRoute(
          { comboCart: { executeComboCartOptimization: executor } },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
                headers: { 'x-forwarded-for': '198.51.100.180' },
              })
            );
            assertErrorResponseInvariants(res, 503, label);
            const body = (await res.json()) as {
              ok: boolean;
              error: string;
              code: string;
            };
            assert.deepEqual(body, {
              ok: false,
              error: 'Combo cart optimization is temporarily unavailable',
              code: 'SERVICE_UNAVAILABLE',
            });
            assert.equal(/PGRST|relation|schema/i.test(body.error), false);
          }
        );
      }
    });

    it('keeps generic errors, throwing outage guards, polluted Object.prototype.name, revoked Proxies, and throwing request getters at 500 with no-store and nosniff', async () => {
      const origError = console.error;
      console.error = () => undefined;
      try {
        await withStubbedComboCartRoute(
          {
            comboCart: {
              executeComboCartOptimization: async () => {
                throw new Error('PGRST999 internal syntax error');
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
                },
              },
              async () => {
                const res = await route.GET(
                  new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
                    headers: { 'x-forwarded-for': '198.51.100.181' },
                  })
                );
                assertErrorResponseInvariants(res, 500, 'generic error');
                assert.deepEqual(await res.json(), {
                  ok: false,
                  error: 'Failed to optimize combo cart',
                  code: 'INTERNAL_ERROR',
                });
              }
            );
          }
        );

        await withStubbedComboCartRoute(
          {
            comboCart: {
              executeComboCartOptimization: async () => {
                throw new RateDataUnavailableError('db', { message: 'outage' });
              },
            },
            isrGuards: {
              isRateDataUnavailableError: () => {
                throw new Error('guard exploded');
              },
            },
          },
          async (route) => {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
                headers: { 'x-forwarded-for': '198.51.100.182' },
              })
            );
            assertErrorResponseInvariants(res, 500, 'throwing outage guard');
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to optimize combo cart',
              code: 'INTERNAL_ERROR',
            });
          }
        );

        await withStubbedComboCartRoute({}, async (route) => {
          const revokedReq = makeRevokedProxy(
            new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`)
          );
          const revokedRes = await route.GET(revokedReq);
          assertErrorResponseInvariants(revokedRes, 500, 'revoked Proxy');
          assert.equal(
            ((await revokedRes.json()) as { code?: string }).code,
            'INTERNAL_ERROR'
          );

          const throwingNextUrlReq = {
            headers: new Headers({ 'x-forwarded-for': '198.51.100.183' }),
            get nextUrl() {
              throw new Error('synthetic nextUrl getter failure');
            },
          } as unknown as NextRequest;
          const throwingNextUrlRes = await route.GET(throwingNextUrlReq);
          assertErrorResponseInvariants(
            throwingNextUrlRes,
            500,
            'throwing nextUrl getter'
          );

          const throwingUrlReq = {
            headers: new Headers({ 'x-forwarded-for': '198.51.100.184' }),
            get url() {
              throw new Error('synthetic url getter failure');
            },
          } as unknown as NextRequest;
          const throwingUrlRes = await route.GET(throwingUrlReq);
          assertErrorResponseInvariants(
            throwingUrlRes,
            500,
            'throwing url getter'
          );

          const nullReqRes = await route.GET(null as unknown as NextRequest);
          assertErrorResponseInvariants(nullReqRes, 500, 'null request');
        });
      } finally {
        console.error = origError;
      }
    });
  });

  describe('3. Bounded URL and query extraction (400 INVALID_QUERY), relative URLs, and fallbacks', () => {
    it('supports relative /api/... URLs, nextUrl.searchParams, and fallback to request.url when nextUrl.searchParams throws', async () => {
      await withStubbedComboCartRoute({}, async (route) => {
        const relativeReq = {
          url: '/api/v1/rate/combo-cart?items=alpha-phone,beta-buds&locale=en',
          headers: new Headers({ 'x-forwarded-for': '198.51.100.190' }),
        } as unknown as NextRequest;
        const relativeRes = await route.GET(relativeReq);
        assert.equal(relativeRes.status, 200);
        assert.equal(
          relativeRes.headers.get('cache-control'),
          PUBLIC_CACHE_CONTROL
        );
        assert.equal(
          relativeRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        const nextUrlOnlyReq = {
          nextUrl: {
            searchParams: new URLSearchParams('items=alpha-phone,beta-buds'),
          },
          headers: new Headers({ 'x-forwarded-for': '198.51.100.191' }),
        } as unknown as NextRequest;
        const nextUrlOnlyRes = await route.GET(nextUrlOnlyReq);
        assert.equal(nextUrlOnlyRes.status, 200);
        assert.equal(
          nextUrlOnlyRes.headers.get('x-content-type-options'),
          'nosniff'
        );

        const fallbackReq = {
          nextUrl: {
            get searchParams() {
              throw new Error('broken nextUrl.searchParams');
            },
          },
          url: '/api/v1/rate/combo-cart?items=alpha-phone,beta-buds',
          headers: new Headers({ 'x-forwarded-for': '198.51.100.192' }),
        } as unknown as NextRequest;
        const fallbackRes = await route.GET(fallbackReq);
        assert.equal(fallbackRes.status, 200);
        assert.equal(
          fallbackRes.headers.get('x-content-type-options'),
          'nosniff'
        );
      });
    });

    it('accepts exact 64 query params and 8192-char URL, and rejects 65 params or 8193-char URL with 400 INVALID_QUERY', async () => {
      let executeCalls = 0;
      await withStubbedComboCartRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () => {
              executeCalls += 1;
              return makeComboSuccessResult();
            },
          },
        },
        async (route) => {
          const extra63 = Array.from({ length: 63 }, (_, i) => `k${i}=1`).join(
            '&'
          );
          const res64 = await route.GET(
            new NextRequest(
              `${BASE_URL}?items=alpha-phone,beta-buds&${extra63}`,
              { headers: { 'x-forwarded-for': '198.51.100.193' } }
            )
          );
          assert.equal(res64.status, 200);
          assert.equal(res64.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(executeCalls, 1);

          const extra64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join(
            '&'
          );
          const res65 = await route.GET(
            new NextRequest(
              `${BASE_URL}?items=alpha-phone,beta-buds&${extra64}`,
              { headers: { 'x-forwarded-for': '198.51.100.194' } }
            )
          );
          assertErrorResponseInvariants(res65, 400, '65 query params');
          assert.deepEqual(await res65.json(), {
            ok: false,
            error: 'Invalid combo-cart query',
            code: 'INVALID_QUERY',
          });
          assert.equal(executeCalls, 1);

          const prefix = `${BASE_URL}?items=alpha-phone,beta-buds&pad=`;
          const exact8192 = `${prefix}${'a'.repeat(8_192 - prefix.length)}`;
          assert.equal(exact8192.length, 8_192);
          const res8192 = await route.GET(
            new NextRequest(exact8192, {
              headers: { 'x-forwarded-for': '198.51.100.195' },
            })
          );
          assert.equal(res8192.status, 200);
          assert.equal(
            res8192.headers.get('x-content-type-options'),
            'nosniff'
          );
          assert.equal(executeCalls, 2);

          const over8193 = `${prefix}${'a'.repeat(8_193 - prefix.length)}`;
          assert.equal(over8193.length, 8_193);
          const res8193 = await route.GET(
            new NextRequest(over8193, {
              headers: { 'x-forwarded-for': '198.51.100.196' },
            })
          );
          assertErrorResponseInvariants(res8193, 400, '8193-char URL');
          assert.deepEqual(await res8193.json(), {
            ok: false,
            error: 'Invalid combo-cart query',
            code: 'INVALID_QUERY',
          });
          assert.equal(executeCalls, 2);

          // Synthetic nextUrl.searchParams exceeding totalChars bound without href
          const oversizedSpReq = {
            nextUrl: {
              searchParams: new URLSearchParams([
                ['items', 'alpha-phone,beta-buds'],
                ['pad', 'z'.repeat(8_200)],
              ]),
            },
            headers: new Headers({ 'x-forwarded-for': '198.51.100.197' }),
          } as unknown as NextRequest;
          const oversizedSpRes = await route.GET(oversizedSpReq);
          assertErrorResponseInvariants(
            oversizedSpRes,
            400,
            'oversized nextUrl.searchParams'
          );
          assert.equal(executeCalls, 2);
        }
      );
    });

    it('rejects malformed, non-HTTP(S), protocol-relative, control-char, and lone-surrogate URLs with 400 INVALID_QUERY', async () => {
      let executeCalls = 0;
      await withStubbedComboCartRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () => {
              executeCalls += 1;
              return makeComboSuccessResult();
            },
          },
        },
        async (route) => {
          const invalidUrlCases: Array<[string, unknown]> = [
            ['empty string', ''],
            ['whitespace only', '   '],
            ['non-string url', 12345],
            ['malformed string', 'not-a-valid-url'],
            ['ftp protocol', 'ftp://rate.vn/api/v1/rate/combo-cart?items=a,b'],
            ['javascript protocol', 'javascript:alert(1)'],
            ['file protocol', 'file:///etc/passwd'],
            ['data protocol', 'data:text/plain,items=a,b'],
            ['schemeless http:', 'http:evil.example/combo-cart?items=a,b'],
            [
              'protocol-relative //',
              '//evil.example/api/v1/rate/combo-cart?items=a,b',
            ],
            [
              'trimmed protocol-relative //',
              '  //evil.example/api/v1/rate/combo-cart?items=a,b',
            ],
            [
              'protocol-relative /\\',
              '/\\evil.example/api/v1/rate/combo-cart?items=a,b',
            ],
            [
              'leading backslash \\',
              '\\evil.example/api/v1/rate/combo-cart?items=a,b',
            ],
            ['NUL control char', `${BASE_URL}?items=a,b\u0000`],
            ['CR control char', `${BASE_URL}?items=a,b\r`],
            ['LF control char', `${BASE_URL}?items=a,b\n`],
            ['TAB control char', `${BASE_URL}?items=a,b\t`],
            ['lone high surrogate', `${BASE_URL}?items=a,b\uD800`],
            ['lone low surrogate', `${BASE_URL}?items=a,b\uDC00`],
          ];

          for (let i = 0; i < invalidUrlCases.length; i += 1) {
            const [label, rawUrl] = invalidUrlCases[i]!;
            const req = {
              url: rawUrl,
              headers: new Headers({
                'x-forwarded-for': `198.51.101.${10 + i}`,
              }),
            } as unknown as NextRequest;
            const res = await route.GET(req);
            assertErrorResponseInvariants(res, 400, `request.url (${label})`);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Invalid combo-cart query',
              code: 'INVALID_QUERY',
            });
          }

          // Synthetic nextUrl.href with lone surrogate & synthetic nextUrl.searchParams with lone surrogate
          const badHrefReq = {
            nextUrl: {
              href: `${BASE_URL}?items=alpha-phone,beta-buds\uD800`,
              searchParams: new URLSearchParams('items=alpha-phone,beta-buds'),
            },
            headers: new Headers({ 'x-forwarded-for': '198.51.101.80' }),
          } as unknown as NextRequest;
          const badHrefRes = await route.GET(badHrefReq);
          assertErrorResponseInvariants(
            badHrefRes,
            400,
            'nextUrl.href lone surrogate'
          );

          const badSpReq = {
            nextUrl: {
              searchParams: {
                entries: () =>
                  [
                    ['items', 'alpha-phone,beta-buds'],
                    ['tag', 'bad\uD800val'],
                  ][Symbol.iterator](),
              },
            },
            headers: new Headers({ 'x-forwarded-for': '198.51.101.81' }),
          } as unknown as NextRequest;
          const badSpRes = await route.GET(badSpReq);
          assertErrorResponseInvariants(
            badSpRes,
            400,
            'nextUrl.searchParams lone surrogate'
          );

          assert.equal(executeCalls, 0);
        }
      );
    });
  });

  describe('4. Rate-limit 429, non-ok optimizer 400, prototype pollution, and payload sanitization', () => {
    it('emits 429 RATE_LIMIT_EXCEEDED with no-store, nosniff, Retry-After, and RateLimit headers after 60 requests', async () => {
      const origNow = Date.now;
      const pinnedNow = origNow();
      Date.now = () => pinnedNow;
      try {
        await withStubbedComboCartRoute({}, async (route) => {
          let res429: Response | null = null;
          for (let i = 0; i < 61; i += 1) {
            const res = await route.GET(
              new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
                headers: { 'x-forwarded-for': '203.0.113.177' },
              })
            );
            if (res.status === 429) {
              res429 = res;
              break;
            }
            assert.equal(res.status, 200);
          }
          assert.ok(res429, 'expected 429 on 61st request in same 60s window');
          assertErrorResponseInvariants(res429, 429, '429 rate limit');
          assert.equal(res429.headers.get('ratelimit-remaining'), '0');
          assert.equal(res429.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(res429.headers.get('retry-after'), '60');
          assert.equal(
            res429.headers.get('access-control-expose-headers'),
            'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
          );
          const body = (await res429.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
        });
      } finally {
        Date.now = origNow;
      }
    });

    it('emits 400 with no-store, nosniff, and rate-limit headers when executeComboCartOptimization returns ok: false', async () => {
      await withStubbedComboCartRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () => ({
              ok: false,
              error: 'No valid items\uD800',
              code: 'UNRESOLVED_ITEMS\uDC00',
            }),
          },
        },
        async (route) => {
          const res = await route.GET(
            new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
              headers: { 'x-forwarded-for': '198.51.102.10' },
            })
          );
          assertErrorResponseInvariants(res, 400, 'non-ok optimizer result');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'No valid items',
            code: 'UNRESOLVED_ITEMS',
          });
        }
      );
    });

    it('sanitizes lone surrogates, -0, non-finite numbers, sparse holes, cyclic objects, and ignores polluted Object.prototype request props', async () => {
      const holeWatch = createHoleWatch();
      const rawSparseItems: unknown[] = [];
      rawSparseItems[1] = {
        name: 'Alpha\uD800',
        price: -0,
        broken: Number.NaN,
      };
      rawSparseItems.length = 10_000_000;
      const sparseItems = holeWatch.track(rawSparseItems);

      const cyclic: Record<string, unknown> = { label: 'Cycle\uDC00' };
      cyclic.self = cyclic;

      await withStubbedComboCartRoute(
        {
          comboCart: {
            executeComboCartOptimization: async () => ({
              ok: true,
              degraded: false,
              data: {
                items: sparseItems,
                cyclic,
                constructor: 'polluted',
                PROTOTYPE: 'polluted',
              },
            }),
          },
        },
        async (route) => {
          await withPollutedObjectProto(
            {
              nextUrl: {
                value: { href: 'javascript:alert(1)' },
                configurable: true,
                writable: true,
              },
              url: {
                value: 'javascript:alert(1)',
                configurable: true,
                writable: true,
              },
              headers: {
                value: {
                  get: () => {
                    throw new Error('polluted headers');
                  },
                },
                configurable: true,
                writable: true,
              },
            },
            async () => {
              const plainRes = await route.GET({
                url: `${BASE_URL}?items=alpha-phone,beta-buds`,
              } as unknown as NextRequest);
              assert.equal(plainRes.status, 200);
              assert.equal(
                plainRes.headers.get('x-content-type-options'),
                'nosniff'
              );

              const res = await route.GET(
                new NextRequest(`${BASE_URL}?items=alpha-phone,beta-buds`, {
                  headers: { 'x-forwarded-for': '198.51.102.20' },
                })
              );
              assert.equal(res.status, 200);
              assert.equal(
                res.headers.get('x-content-type-options'),
                'nosniff'
              );
              holeWatch.assertNoHoleScan();
              const text = await res.text();
              assert.equal(HAS_LONE_SURROGATE_RE.test(text), false);
              assert.equal(text.includes('-0'), false);
              const parsed = JSON.parse(text) as {
                ok: boolean;
                data: {
                  items: Array<{
                    name: string;
                    price: number;
                    broken: null;
                  }>;
                  cyclic: { label: string; self?: unknown };
                  constructor?: unknown;
                  PROTOTYPE?: unknown;
                };
              };
              assert.equal(parsed.ok, true);
              assert.deepEqual(parsed.data.items, [
                { name: 'Alpha', price: 0, broken: null },
              ]);
              assert.deepEqual(parsed.data.cyclic, { label: 'Cycle' });
              assert.equal(Object.hasOwn(parsed.data, 'constructor'), false);
              assert.equal(Object.hasOwn(parsed.data, 'PROTOTYPE'), false);
            }
          );
        }
      );
    });
  });
});
