import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import type {
  RewardsHubSummary,
  RewardsSchemaReader,
} from '@/server/rate/rewards-hub';
import * as rewardsSummaryRoute from '../rewards/summary/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/rewards/summary';
const VALID_USER_UUID = '11111111-2222-4333-8444-555555555885';
const PARAMS_64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join('&');
const PARAMS_65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&');

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${187 + (octet3 % 50)}.${octet4}`;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeSizedUrl(baseUrl: string, targetLength: number): string {
  const prefix = `${baseUrl}?pad=`;
  const url = `${prefix}${'a'.repeat(targetLength - prefix.length)}`;
  assert.equal(url.length, targetLength);
  return url;
}

function makeStubSummary(authenticated = false): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: true,
    degraded: false,
    epochDegraded: false,
    questsDegraded: false,
    authenticated,
    epoch: {
      epochNumber: 51,
      epochKey: '2026-W51',
      poolRate: 50_000,
      distributedRate: 12_000,
      status: 'open',
      startsAt: '2026-12-07T00:00:00Z',
      endsAt: '2026-12-14T00:00:00Z',
    },
    account: null,
    quests: [],
    ledger: [],
    rankPerks: [],
    spendUtilities: [],
  } as unknown as RewardsHubSummary;
}

function makeDummyReader(): RewardsSchemaReader {
  return {
    from() {
      const builder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => Promise.resolve({ data: [], error: null }),
      };
      return builder;
    },
  };
}

function assertPrivateGetInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('vary'),
    'Cookie, Authorization',
    `${label}: expected Vary: Cookie, Authorization`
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
  const remaining = Number(res.headers.get('ratelimit-remaining'));
  assert.ok(
    Number.isInteger(remaining) && remaining >= 0 && remaining <= 60,
    `${label}: invalid RateLimit-Remaining (${res.headers.get('ratelimit-remaining')})`
  );
  const reset = Number(res.headers.get('ratelimit-reset'));
  assert.ok(
    Number.isInteger(reset) && reset >= 1 && reset <= 60,
    `${label}: invalid RateLimit-Reset (${res.headers.get('ratelimit-reset')})`
  );
}

interface RewardsRouteStubs {
  supabaseJs?: Record<string, unknown>;
  rewardsHub?: Record<string, unknown>;
  requestAuth?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedRewardsSummaryRoute(
  stubs: RewardsRouteStubs,
  fn: (route: typeof rewardsSummaryRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../rewards/summary/route');
  const realSupabaseJs = require('@supabase/supabase-js') as Record<
    string,
    unknown
  >;
  const realRewardsHub = require('@/server/rate/rewards-hub') as Record<
    string,
    unknown
  >;
  const realRequestAuth = require('@/server/rate/request-auth') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realNextServer = require('next/server') as Record<string, unknown>;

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
    if (req === '@supabase/supabase-js' && stubs.supabaseJs) {
      return { ...realSupabaseJs, ...stubs.supabaseJs };
    }
    if (req === '@/server/rate/rewards-hub' && stubs.rewardsHub) {
      return { ...realRewardsHub, ...stubs.rewardsHub };
    }
    if (req === '@/server/rate/request-auth' && stubs.requestAuth) {
      return { ...realRequestAuth, ...stubs.requestAuth };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === 'next/server' && stubs.nextServer) {
      return { ...realNextServer, ...stubs.nextServer };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof rewardsSummaryRoute;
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

async function withEnvOverrides(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) {
    saved.set(key, process.env[key]);
    const val = overrides[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  try {
    await fn();
  } finally {
    for (const [key, val] of saved.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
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

describe('Wave 187: /api/v1/rate/rewards/summary CORS, rate limit, URL bounds, nosniff, and fallback hardening (DOS/Rate#5885)', () => {
  it('preserves strict Next.js App Router export surface (GET and OPTIONS only)', () => {
    assert.deepEqual(Object.keys(rewardsSummaryRoute).sort(), [
      'GET',
      'OPTIONS',
    ]);
  });

  it('contains zero Unicode en-dash or em-dash characters in route and test files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const routeSrc = readFileSync(
      join(here, '..', 'rewards', 'summary', 'route.ts'),
      'utf8'
    );
    const testSrc = readFileSync(
      join(here, 'rewards-summary-route-wave187.test.ts'),
      'utf8'
    );
    assert.equal(/[\u2013\u2014]/.test(routeSrc), false);
    assert.equal(/[\u2013\u2014]/.test(testSrc), false);
  });

  describe('1. OPTIONS 204 CORS preflight with null-prototype headers/init', () => {
    it('returns 204 with CORS, Cache-Control: no-store, nosniff, Vary: Origin, and 60;w=60 policy', async () => {
      const capturedInits: Array<{
        readonly init: ResponseInit | undefined;
        readonly headersProto: unknown;
        readonly initProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init);
          capturedInits.push({
            init,
            initProto: init ? Object.getPrototypeOf(init) : undefined,
            headersProto:
              init?.headers && typeof init.headers === 'object'
                ? Object.getPrototypeOf(init.headers)
                : undefined,
          });
        }
      }

      await withStubbedRewardsSummaryRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('access-control-allow-origin'), '*');
          assert.equal(
            res.headers.get('access-control-allow-methods'),
            'GET, OPTIONS'
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('vary'), 'Origin');
          assert.equal(res.headers.get('ratelimit-limit'), '60');
          assert.equal(res.headers.get('ratelimit-remaining'), '60');
          assert.equal(res.headers.get('ratelimit-reset'), '60');
          assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
          assert.equal(capturedInits.length, 1);
          assert.equal(capturedInits[0]?.initProto, null);
          assert.equal(capturedInits[0]?.headersProto, null);
        }
      );
    });

    it('overrides conflicting lowercase headers and survives immutable Response.headers', async () => {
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

      await withStubbedRewardsSummaryRoute(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'x-content-type-options': 'sniff',
              'cache-control': 'public, max-age=3600',
              vary: '*',
              'ratelimit-limit': '999',
              'ratelimit-policy': '999;w=10',
            },
          },
          nextServer: { NextResponse: ImmutableOptionsResponse },
        },
        async (route) => {
          const res = await route.OPTIONS();
          assert.equal(res.status, 204);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(res.headers.get('cache-control'), 'no-store');
          assert.equal(res.headers.get('vary'), 'Origin');
          assert.equal(res.headers.get('ratelimit-limit'), '60');
          assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        }
      );
    });
  });

  describe('2. Fail-fast request and URL validation (400 INVALID_QUERY) before rate limit and auth', () => {
    it('rejects non-object, revoked-Proxy, malformed, oversized, >64-param, control-char, and lone-surrogate requests without hitting rate limit, auth, or DB', async () => {
      let authCalls = 0;
      let summaryCalls = 0;
      const capturedJsonCalls: Array<{
        readonly bodyProto: unknown;
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedJsonCalls.push({
            bodyProto:
              body && typeof body === 'object'
                ? Object.getPrototypeOf(body)
                : undefined,
            initProto: init ? Object.getPrototypeOf(init) : undefined,
            headersProto:
              init?.headers && typeof init.headers === 'object'
                ? Object.getPrototypeOf(init.headers)
                : undefined,
          });
          return super.json(body, init);
        }
      }

      await withEnvOverrides(
        {
          NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
        },
        async () => {
          await withStubbedRewardsSummaryRoute(
            {
              supabaseJs: {
                createClient: () => {
                  authCalls += 1;
                  return {
                    auth: {
                      getUser: async () => {
                        authCalls += 1;
                        return {
                          data: { user: { id: VALID_USER_UUID } },
                          error: null,
                        };
                      },
                    },
                    schema: () => makeDummyReader(),
                  };
                },
              },
              rewardsHub: {
                getRewardsHubSummary: async () => {
                  summaryCalls += 1;
                  return makeStubSummary(false);
                },
              },
              nextServer: { NextResponse: CapturingNextResponse },
            },
            async (route) => {
              const clientIp = nextIp();
              const headersWithAuth = new Headers({
                'x-forwarded-for': clientIp,
                Authorization: 'Bearer valid.looking.token',
              });

              const invalidRequests: Array<[string, unknown]> = [
                ['null request', null],
                ['undefined request', undefined],
                ['string request', BASE_URL],
                ['number request', 42],
                ['array request', [BASE_URL]],
                [
                  'revoked Proxy request',
                  makeRevokedProxy(
                    new NextRequest(BASE_URL, { headers: headersWithAuth })
                  ),
                ],
                [
                  'throwing request.nextUrl getter',
                  {
                    get nextUrl() {
                      throw new Error('hostile nextUrl');
                    },
                    url: BASE_URL,
                    headers: headersWithAuth,
                  },
                ],
                [
                  'revoked Proxy nextUrl',
                  {
                    nextUrl: makeRevokedProxy({
                      href: BASE_URL,
                      searchParams: new URLSearchParams(),
                    }),
                    url: BASE_URL,
                    headers: headersWithAuth,
                  },
                ],
                [
                  'non-object nextUrl',
                  { nextUrl: 'bad', url: BASE_URL, headers: headersWithAuth },
                ],
                [
                  'non-string nextUrl.href',
                  {
                    nextUrl: {
                      href: 12345,
                      searchParams: new URLSearchParams(),
                    },
                    url: BASE_URL,
                    headers: headersWithAuth,
                  },
                ],
                ['missing url and nextUrl', { headers: headersWithAuth }],
                [
                  'throwing request.url without nextUrl',
                  {
                    get url() {
                      throw new Error('hostile url getter');
                    },
                    headers: headersWithAuth,
                  },
                ],
                ['empty url', { url: '', headers: headersWithAuth }],
                ['whitespace url', { url: '   ', headers: headersWithAuth }],
                [
                  'bare string url',
                  { url: 'not-a-valid-url', headers: headersWithAuth },
                ],
                [
                  'protocol-relative //',
                  {
                    url: '//evil.example/api/v1/rate/rewards/summary',
                    headers: headersWithAuth,
                  },
                ],
                [
                  'trimmed protocol-relative //',
                  {
                    url: '  //evil.example/api/v1/rate/rewards/summary',
                    headers: headersWithAuth,
                  },
                ],
                [
                  'backslash protocol-relative /\\',
                  {
                    url: '/\\evil.example/api/v1/rate/rewards/summary',
                    headers: headersWithAuth,
                  },
                ],
                [
                  'leading backslash \\',
                  {
                    url: '\\evil.example/api/v1/rate/rewards/summary',
                    headers: headersWithAuth,
                  },
                ],
                [
                  'javascript scheme',
                  { url: 'javascript:alert(1)', headers: headersWithAuth },
                ],
                [
                  'ftp scheme',
                  {
                    url: 'ftp://rate.vn/api/v1/rate/rewards/summary',
                    headers: headersWithAuth,
                  },
                ],
                [
                  'file scheme',
                  { url: 'file:///etc/passwd', headers: headersWithAuth },
                ],
                [
                  'oversized URL (8193 chars)',
                  {
                    url: makeSizedUrl(BASE_URL, 8_193),
                    headers: headersWithAuth,
                  },
                ],
                [
                  'too many query params (65)',
                  {
                    url: `${BASE_URL}?${PARAMS_65}`,
                    headers: headersWithAuth,
                  },
                ],
                [
                  'CRLF control char in URL',
                  {
                    url: `${BASE_URL}?a=1\r\nX-Inject: 1`,
                    headers: headersWithAuth,
                  },
                ],
                [
                  'NUL control char in URL',
                  { url: `${BASE_URL}?a=1\u0000`, headers: headersWithAuth },
                ],
                [
                  'lone high surrogate in URL',
                  { url: `${BASE_URL}?a=1\uD800`, headers: headersWithAuth },
                ],
                [
                  'lone low surrogate in URL',
                  { url: `${BASE_URL}?a=1\uDC00`, headers: headersWithAuth },
                ],
                [
                  'non-string request.url',
                  { url: 99999, headers: headersWithAuth },
                ],
                [
                  'oversized nextUrl.href paired with empty searchParams',
                  {
                    nextUrl: {
                      href: makeSizedUrl(BASE_URL, 8_193),
                      searchParams: new URLSearchParams(),
                    },
                    headers: headersWithAuth,
                  },
                ],
                [
                  '65-param nextUrl.href paired with empty searchParams',
                  {
                    nextUrl: {
                      href: `${BASE_URL}?${PARAMS_65}`,
                      searchParams: new URLSearchParams(),
                    },
                    headers: headersWithAuth,
                  },
                ],
                [
                  'control char in nextUrl.searchParams',
                  {
                    nextUrl: {
                      searchParams: new URLSearchParams([['a', 'ok\u0007']]),
                    },
                    url: BASE_URL,
                    headers: headersWithAuth,
                  },
                ],
                [
                  'lone surrogate in nextUrl.searchParams',
                  {
                    nextUrl: {
                      searchParams: {
                        entries: () => [['a', 'x\uD800']],
                      },
                    },
                    url: BASE_URL,
                    headers: headersWithAuth,
                  },
                ],
              ];

              for (const [label, req] of invalidRequests) {
                capturedJsonCalls.length = 0;
                const res = await route.GET(req as unknown as NextRequest);
                assertPrivateGetInvariants(res, 400, label);
                assert.equal(
                  res.headers.get('ratelimit-remaining'),
                  '60',
                  `${label}: 400 must report full policy remaining`
                );
                assert.deepEqual(await res.json(), {
                  ok: false,
                  code: 'INVALID_QUERY',
                  error: 'Invalid request query',
                });
                assert.equal(capturedJsonCalls.length, 1);
                assert.equal(capturedJsonCalls[0]?.bodyProto, null);
                assert.equal(capturedJsonCalls[0]?.initProto, null);
                assert.equal(capturedJsonCalls[0]?.headersProto, null);
              }

              // Repeat invalid URL requests past the 60-req limit to prove
              // rate limit is NOT charged on fail-fast 400 rejections.
              for (let i = 0; i < 65; i += 1) {
                const badRes = await route.GET({
                  url: 'javascript:alert(1)',
                  headers: headersWithAuth,
                } as unknown as NextRequest);
                assert.equal(badRes.status, 400);
              }

              assert.equal(authCalls, 0);
              assert.equal(summaryCalls, 0);

              // First valid request from the same client IP still gets full bucket (59 remaining).
              const validRes = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': clientIp },
                })
              );
              assertPrivateGetInvariants(validRes, 200, 'post-invalid valid');
              assert.equal(validRes.headers.get('ratelimit-remaining'), '59');
              assert.equal(summaryCalls, 1);
            }
          );
        }
      );
    });

    it('accepts exact 8192-char URL, 64 query params, http:// URL, and relative /api URL', async () => {
      await withStubbedRewardsSummaryRoute(
        {
          rewardsHub: {
            getRewardsHubSummary: async () => makeStubSummary(false),
          },
        },
        async (route) => {
          const validRequests: Array<[string, NextRequest | Request]> = [
            [
              'exact 8192-char URL',
              new NextRequest(makeSizedUrl(BASE_URL, 8_192), {
                headers: { 'x-forwarded-for': nextIp() },
              }),
            ],
            [
              'exact 64 query params',
              new NextRequest(`${BASE_URL}?${PARAMS_64}`, {
                headers: { 'x-forwarded-for': nextIp() },
              }),
            ],
            [
              'http scheme',
              new NextRequest(
                'http://localhost:3000/api/v1/rate/rewards/summary',
                {
                  headers: { 'x-forwarded-for': nextIp() },
                }
              ),
            ],
            [
              'relative URL path',
              {
                url: '/api/v1/rate/rewards/summary?ref=tab',
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
              } as unknown as Request,
            ],
            [
              'valid nextUrl.searchParams with throwing request.url getter',
              {
                nextUrl: {
                  searchParams: new URLSearchParams('ref=tab'),
                },
                get url() {
                  throw new Error('throwing request.url');
                },
                headers: new Headers({ 'x-forwarded-for': nextIp() }),
              } as unknown as Request,
            ],
          ];

          for (const [label, req] of validRequests) {
            const res = await route.GET(req);
            assertPrivateGetInvariants(res, 200, label);
          }
        }
      );
    });
  });

  describe('3. BoundedSlidingWindowRateLimiter (60 req/min) before resolveOptionalAuth', () => {
    it('blocks the 61st request with 429 RATE_LIMIT_EXCEEDED without calling auth.getUser or DB', async () => {
      let createClientCalls = 0;
      let getUserCalls = 0;
      let summaryCalls = 0;
      const captured429: Array<{
        readonly bodyProto: unknown;
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          if (init?.status === 429) {
            captured429.push({
              bodyProto:
                body && typeof body === 'object'
                  ? Object.getPrototypeOf(body)
                  : undefined,
              initProto: Object.getPrototypeOf(init),
              headersProto:
                init.headers && typeof init.headers === 'object'
                  ? Object.getPrototypeOf(init.headers)
                  : undefined,
            });
          }
          return super.json(body, init);
        }
      }

      await withEnvOverrides(
        {
          NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
        },
        async () => {
          await withStubbedRewardsSummaryRoute(
            {
              supabaseJs: {
                createClient: () => {
                  createClientCalls += 1;
                  return {
                    auth: {
                      getUser: async () => {
                        getUserCalls += 1;
                        return { data: { user: null }, error: null };
                      },
                    },
                    schema: () => makeDummyReader(),
                  };
                },
              },
              rewardsHub: {
                getRewardsHubSummary: async () => {
                  summaryCalls += 1;
                  return makeStubSummary(false);
                },
              },
              nextServer: { NextResponse: CapturingNextResponse },
            },
            async (route) => {
              const floodIp = nextIp();
              for (let i = 0; i < 60; i += 1) {
                const res = await route.GET(
                  new NextRequest(BASE_URL, {
                    headers: {
                      'x-forwarded-for': floodIp,
                      Authorization: `Bearer bogus.token.${i}`,
                    },
                  })
                );
                assertPrivateGetInvariants(res, 200, `req #${i + 1}`);
                assert.equal(
                  res.headers.get('ratelimit-remaining'),
                  String(59 - i)
                );
              }
              assert.equal(createClientCalls, 60);
              assert.equal(getUserCalls, 60);
              assert.equal(summaryCalls, 60);

              // 61st request with Bearer flood must return 429 BEFORE auth.getUser.
              const limitedBearer = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: {
                    'x-forwarded-for': floodIp,
                    Authorization: 'Bearer bogus.token.overflow',
                  },
                })
              );
              assertPrivateGetInvariants(limitedBearer, 429, '429 bearer');
              assert.equal(
                limitedBearer.headers.get('ratelimit-remaining'),
                '0'
              );
              const retryAfter = limitedBearer.headers.get('retry-after');
              assert.equal(
                retryAfter,
                limitedBearer.headers.get('ratelimit-reset')
              );
              const expose =
                limitedBearer.headers.get('access-control-expose-headers') ??
                '';
              assert.ok(expose.includes('Retry-After'));
              assert.ok(expose.includes('RateLimit-Limit'));
              assert.ok(expose.includes('RateLimit-Remaining'));
              assert.ok(expose.includes('RateLimit-Reset'));
              assert.ok(expose.includes('RateLimit-Policy'));
              assert.deepEqual(await limitedBearer.json(), {
                ok: false,
                code: 'RATE_LIMIT_EXCEEDED',
                error: 'Rate limit exceeded. Maximum 60 requests per minute.',
              });

              // 62nd request with auth cookie flood also returns 429 BEFORE auth.getUser.
              const encodedSession = `base64-${Buffer.from(
                JSON.stringify({ access_token: 'cookie.jwt.token' })
              ).toString('base64url')}`;
              const limitedCookie = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: {
                    'x-forwarded-for': floodIp,
                    cookie: `sb-demo-auth-token=${encodedSession}`,
                  },
                })
              );
              assertPrivateGetInvariants(limitedCookie, 429, '429 cookie');
              assert.equal(createClientCalls, 60);
              assert.equal(getUserCalls, 60);
              assert.equal(summaryCalls, 60);
              assert.equal(captured429.length, 2);
              assert.equal(captured429[0]?.bodyProto, null);
              assert.equal(captured429[0]?.initProto, null);
              assert.equal(captured429[0]?.headersProto, null);

              // Different client IP is unaffected.
              const otherIpRes = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: { 'x-forwarded-for': nextIp() },
                })
              );
              assertPrivateGetInvariants(otherIpRes, 200, 'distinct IP');
              assert.equal(otherIpRes.headers.get('ratelimit-remaining'), '59');
            }
          );
        }
      );
    });
  });

  describe('4. Bounded Authorization/Cookie headers, accessToken, and supabaseUrl validation', () => {
    it('rejects oversized or malformed Authorization and Cookie headers without calling auth.getUser', async () => {
      let createClientCalls = 0;
      const capturedUserIds: Array<string | null | undefined> = [];

      await withEnvOverrides(
        {
          NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
        },
        async () => {
          await withStubbedRewardsSummaryRoute(
            {
              supabaseJs: {
                createClient: () => {
                  createClientCalls += 1;
                  return {
                    auth: {
                      getUser: async () => ({
                        data: { user: { id: VALID_USER_UUID } },
                        error: null,
                      }),
                    },
                    schema: () => makeDummyReader(),
                  };
                },
              },
              rewardsHub: {
                getRewardsHubSummary: async (opts?: {
                  userId?: string | null;
                }) => {
                  capturedUserIds.push(opts?.userId);
                  return makeStubSummary(Boolean(opts?.userId));
                },
              },
            },
            async (route) => {
              const badHeaderCases: Array<[string, Record<string, string>]> = [
                [
                  'oversized Authorization (> 8192)',
                  { authorization: `Bearer ${'a'.repeat(8_200)}` },
                ],
                [
                  'oversized Bearer token (> 4096)',
                  { authorization: `Bearer ${'a'.repeat(4_097)}` },
                ],
                [
                  'Authorization with control char',
                  { authorization: 'Bearer abc\u0007def' },
                ],
                [
                  'Authorization with lone surrogate',
                  { authorization: 'Bearer abc\uD800def' },
                ],
                [
                  'oversized Cookie header (> 65536)',
                  { cookie: `sb-demo-auth-token=${'x'.repeat(65_600)}` },
                ],
                [
                  'Cookie header with control char',
                  { cookie: 'sb-demo-auth-token=abc\u0000def' },
                ],
                [
                  'Cookie header with lone surrogate',
                  { cookie: 'sb-demo-auth-token=abc\uDC00def' },
                ],
                [
                  'Cookie session access_token with control char',
                  {
                    cookie: `sb-demo-auth-token=base64-${Buffer.from(
                      JSON.stringify({ access_token: 'tok\u0007en' })
                    ).toString('base64url')}`,
                  },
                ],
                [
                  'Cookie session access_token with lone surrogate',
                  {
                    cookie: `sb-demo-auth-token=base64-${Buffer.from(
                      JSON.stringify({ access_token: 'tok\uD800en' })
                    ).toString('base64url')}`,
                  },
                ],
              ];

              for (const [label, hdrs] of badHeaderCases) {
                const ip = nextIp();
                const fakeHeaders = {
                  get(name: string) {
                    const lower = name.toLowerCase();
                    if (lower === 'x-forwarded-for') return ip;
                    return hdrs[lower] ?? null;
                  },
                };
                const res = await route.GET({
                  url: BASE_URL,
                  headers: fakeHeaders,
                } as unknown as NextRequest);
                assertPrivateGetInvariants(res, 200, label);
                const body = (await res.json()) as { authenticated: boolean };
                assert.equal(body.authenticated, false, label);
              }

              assert.equal(createClientCalls, 0);
              assert.ok(capturedUserIds.every((id) => id === null));
            }
          );
        }
      );
    });

    it('rejects control chars / lone surrogates returned by stubbed readBearerToken or readCookieAccessToken', async () => {
      let createClientCalls = 0;

      for (const badToken of [
        'tok\r\nen',
        'tok\u0000en',
        'tok\uD800en',
        'tok\uDC00en',
        'tok en',
        'a'.repeat(4_097),
      ]) {
        await withEnvOverrides(
          {
            NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
          },
          async () => {
            await withStubbedRewardsSummaryRoute(
              {
                requestAuth: {
                  readBearerToken: () => badToken,
                  readCookieAccessToken: async () => badToken,
                },
                supabaseJs: {
                  createClient: () => {
                    createClientCalls += 1;
                    return {
                      auth: {
                        getUser: async () => ({
                          data: { user: { id: VALID_USER_UUID } },
                          error: null,
                        }),
                      },
                      schema: () => makeDummyReader(),
                    };
                  },
                },
                rewardsHub: {
                  getRewardsHubSummary: async (opts?: {
                    userId?: string | null;
                  }) => makeStubSummary(Boolean(opts?.userId)),
                },
              },
              async (route) => {
                const bearerRes = await route.GET(
                  new NextRequest(BASE_URL, {
                    headers: {
                      'x-forwarded-for': nextIp(),
                      Authorization: 'Bearer looks-clean-on-wire',
                    },
                  })
                );
                assertPrivateGetInvariants(bearerRes, 200, 'stubbed bearer');
                assert.equal(
                  ((await bearerRes.json()) as { authenticated: boolean })
                    .authenticated,
                  false
                );

                const cookieRes = await route.GET(
                  new NextRequest(BASE_URL, {
                    headers: {
                      'x-forwarded-for': nextIp(),
                      cookie: 'sb-demo-auth-token=opaque',
                    },
                  })
                );
                assertPrivateGetInvariants(cookieRes, 200, 'stubbed cookie');
                assert.equal(
                  ((await cookieRes.json()) as { authenticated: boolean })
                    .authenticated,
                  false
                );
              }
            );
          }
        );
      }

      assert.equal(createClientCalls, 0);
    });

    it('rejects non-http/https, credentialed, control-char, or lone-surrogate supabaseUrl before auth.getUser', async () => {
      let createClientCalls = 0;

      const badSupabaseUrls = [
        'ftp://example.supabase.co',
        'javascript:alert(1)',
        'file:///etc/passwd',
        'data:text/plain,abc',
        'https://user:pass@example.supabase.co',
        'https://example.supabase.co\r\nX-Inject: 1',
        `https://example.supabase.co/${'a'.repeat(2_050)}`,
        'not-a-url',
      ];

      await withStubbedRewardsSummaryRoute(
        {
          supabaseJs: {
            createClient: () => {
              createClientCalls += 1;
              return {
                auth: {
                  getUser: async () => ({
                    data: { user: { id: VALID_USER_UUID } },
                    error: null,
                  }),
                },
                schema: () => makeDummyReader(),
              };
            },
          },
          rewardsHub: {
            getRewardsHubSummary: async (opts?: { userId?: string | null }) =>
              makeStubSummary(Boolean(opts?.userId)),
          },
        },
        async (route) => {
          for (const badUrl of badSupabaseUrls) {
            await withEnvOverrides(
              {
                NEXT_PUBLIC_SUPABASE_URL: badUrl,
                SUPABASE_URL: undefined,
                NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
              },
              async () => {
                const res = await route.GET(
                  new NextRequest(BASE_URL, {
                    headers: {
                      'x-forwarded-for': nextIp(),
                      Authorization: 'Bearer valid.jwt.token',
                    },
                  })
                );
                assertPrivateGetInvariants(res, 200, `bad url ${badUrl}`);
                const body = (await res.json()) as { authenticated: boolean };
                assert.equal(body.authenticated, false);
              }
            );
          }

          // Also verify raw JS process.env containing a UTF-16 lone surrogate is rejected
          // (POSIX process.env setter normalizes lone surrogates to U+FFFD on write).
          const origEnvDesc = Object.getOwnPropertyDescriptor(process, 'env');
          Object.defineProperty(process, 'env', {
            value: {
              NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co/\uD800',
              NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
            },
            configurable: true,
            writable: true,
          });
          try {
            const loneSurrogateEnvRes = await route.GET(
              new NextRequest(BASE_URL, {
                headers: {
                  'x-forwarded-for': nextIp(),
                  Authorization: 'Bearer valid.jwt.token',
                },
              })
            );
            assertPrivateGetInvariants(
              loneSurrogateEnvRes,
              200,
              'lone surrogate supabaseUrl'
            );
            assert.equal(
              ((await loneSurrogateEnvRes.json()) as { authenticated: boolean })
                .authenticated,
              false
            );
          } finally {
            if (origEnvDesc) {
              Object.defineProperty(process, 'env', origEnvDesc);
            }
          }

          assert.equal(createClientCalls, 0);

          // Valid https supabaseUrl + valid auth cookie succeeds.
          await withEnvOverrides(
            {
              NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
              NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
            },
            async () => {
              const encodedSession = `base64-${Buffer.from(
                JSON.stringify({ access_token: 'valid.cookie.jwt' })
              ).toString('base64url')}`;
              const res = await route.GET(
                new NextRequest(BASE_URL, {
                  headers: {
                    'x-forwarded-for': nextIp(),
                    cookie: `sb-demo-auth-token=${encodedSession}`,
                  },
                })
              );
              assertPrivateGetInvariants(res, 200, 'valid cookie auth');
              const body = (await res.json()) as { authenticated: boolean };
              assert.equal(body.authenticated, true);
              assert.equal(createClientCalls, 1);
            }
          );
        }
      );
    });

    it('reads Authorization header once (no TOCTOU) and tolerates revoked/throwing request.headers', async () => {
      let authReads = 0;
      let createClientCalls = 0;

      await withEnvOverrides(
        {
          NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-test-key',
        },
        async () => {
          await withStubbedRewardsSummaryRoute(
            {
              supabaseJs: {
                createClient: () => {
                  createClientCalls += 1;
                  return {
                    auth: {
                      getUser: async () => ({
                        data: { user: { id: VALID_USER_UUID } },
                        error: null,
                      }),
                    },
                    schema: () => makeDummyReader(),
                  };
                },
              },
              rewardsHub: {
                getRewardsHubSummary: async (opts?: {
                  userId?: string | null;
                }) => makeStubSummary(Boolean(opts?.userId)),
              },
            },
            async (route) => {
              const ip = nextIp();
              const statefulHeaders = {
                get(name: string) {
                  const lower = name.toLowerCase();
                  if (lower === 'x-forwarded-for') return ip;
                  if (lower === 'authorization') {
                    authReads += 1;
                    return authReads === 1
                      ? 'Bearer first.clean.token'
                      : `Bearer ${'x'.repeat(9_000)}`;
                  }
                  return null;
                },
              };
              const res = await route.GET({
                url: BASE_URL,
                headers: statefulHeaders,
              } as unknown as NextRequest);
              assertPrivateGetInvariants(res, 200, 'single-read auth');
              assert.equal(authReads, 1);
              assert.equal(createClientCalls, 1);

              // Revoked Proxy headers and throwing headers getter fail closed to unauthenticated 200.
              const revokedHeadersRes = await route.GET({
                url: BASE_URL,
                headers: makeRevokedProxy(new Headers()),
              } as unknown as NextRequest);
              assertPrivateGetInvariants(
                revokedHeadersRes,
                200,
                'revoked headers'
              );
              const throwingHeadersRes = await route.GET({
                url: BASE_URL,
                get headers() {
                  throw new Error('headers getter exploded');
                },
              } as unknown as NextRequest);
              assertPrivateGetInvariants(
                throwingHeadersRes,
                200,
                'throwing headers'
              );
            }
          );
        }
      );
    });
  });

  describe('5. First-throw fail-open 200 fallback and secondary-throw guarded 503 SERVICE_UNAVAILABLE', () => {
    it('preserves first-throw fail-open 200 and returns guarded 503 SERVICE_UNAVAILABLE if fallback also throws', async () => {
      let mode: 'fail-once' | 'fail-both' = 'fail-once';
      let calls = 0;
      const captured200: Array<{
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];
      const captured503: Array<{
        readonly bodyProto: unknown;
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          if (init?.status === 200) {
            captured200.push({
              initProto: Object.getPrototypeOf(init),
              headersProto:
                init.headers && typeof init.headers === 'object'
                  ? Object.getPrototypeOf(init.headers)
                  : undefined,
            });
          }
          if (init?.status === 503) {
            captured503.push({
              bodyProto:
                body && typeof body === 'object'
                  ? Object.getPrototypeOf(body)
                  : undefined,
              initProto: Object.getPrototypeOf(init),
              headersProto:
                init.headers && typeof init.headers === 'object'
                  ? Object.getPrototypeOf(init.headers)
                  : undefined,
            });
          }
          return super.json(body, init);
        }
      }

      await withStubbedRewardsSummaryRoute(
        {
          rewardsHub: {
            getRewardsHubSummary: async (opts?: {
              userId?: string | null;
              rateClient?: RewardsSchemaReader | null;
              publicClient?: RewardsSchemaReader | null;
            }) => {
              calls += 1;
              if (mode === 'fail-once' && calls === 1) {
                throw new Error('primary query exploded');
              }
              if (mode === 'fail-both') {
                throw new Error(`double failure #${calls}`);
              }
              assert.equal(opts?.userId, null);
              assert.equal(opts?.rateClient, null);
              if (calls === 2) {
                assert.equal(opts?.publicClient, null);
              }
              return makeStubSummary(false);
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          // 1. Primary throws, fallback succeeds -> 200 with private, no-store + nosniff + Vary + RateLimit
          const fallbackRes = await route.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertPrivateGetInvariants(fallbackRes, 200, 'first-throw fallback');
          assert.equal(calls, 2);
          const fallbackBody = (await fallbackRes.json()) as { ok: boolean };
          assert.equal(fallbackBody.ok, true);
          assert.equal(captured200.length, 1);
          assert.equal(captured200[0]?.initProto, null);
          assert.equal(captured200[0]?.headersProto, null);

          // 1b. Primary 200 also uses null-prototype init and headers
          const primaryRes = await route.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': nextIp() },
            })
          );
          assertPrivateGetInvariants(primaryRes, 200, 'primary 200');
          assert.equal(captured200.length, 2);
          assert.equal(captured200[1]?.initProto, null);
          assert.equal(captured200[1]?.headersProto, null);

          // 2. Both primary and fallback throw -> guarded 503 SERVICE_UNAVAILABLE
          mode = 'fail-both';
          calls = 0;
          const outageIp = nextIp();
          const outageRes = await route.GET(
            new NextRequest(BASE_URL, {
              headers: { 'x-forwarded-for': outageIp },
            })
          );
          assertPrivateGetInvariants(outageRes, 503, 'double-throw 503');
          assert.equal(calls, 2);
          assert.equal(outageRes.headers.get('ratelimit-remaining'), '59');
          assert.deepEqual(await outageRes.json(), {
            ok: false,
            code: 'SERVICE_UNAVAILABLE',
            error: 'Rewards summary is temporarily unavailable',
          });
          assert.equal(captured503.length, 1);
          assert.equal(captured503[0]?.bodyProto, null);
          assert.equal(captured503[0]?.initProto, null);
          assert.equal(captured503[0]?.headersProto, null);
        }
      );
    });
  });

  describe('6. Object.prototype pollution immunity across OPTIONS, 200, 400, 429, and 503', () => {
    it('ignores polluted Object.prototype properties on all response paths', async () => {
      let shouldDoubleThrow = false;
      await withEnvOverrides(
        {
          NEXT_PUBLIC_SUPABASE_URL: undefined,
          SUPABASE_URL: undefined,
          NEXT_PUBLIC_SUPABASE_ANON_KEY: undefined,
          SUPABASE_ANON_KEY: undefined,
        },
        async () => {
          await withStubbedRewardsSummaryRoute(
            {
              rewardsHub: {
                getRewardsHubSummary: async () => {
                  if (shouldDoubleThrow) {
                    throw new Error('simulated outage');
                  }
                  return makeStubSummary(false);
                },
              },
            },
            async (route) => {
              await withPollutedObjectProto(
                {
                  status: {
                    value: 418,
                    configurable: true,
                    writable: true,
                  },
                  headers: {
                    value: { 'Cache-Control': 'public, max-age=99999' },
                    configurable: true,
                    writable: true,
                  },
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
                  ok: {
                    value: true,
                    configurable: true,
                    writable: true,
                  },
                  code: {
                    value: 'POLLUTED_CODE',
                    configurable: true,
                    writable: true,
                  },
                  error: {
                    value: 'polluted error',
                    configurable: true,
                    writable: true,
                  },
                  NEXT_PUBLIC_SUPABASE_URL: {
                    value: 'https://evil.supabase.co',
                    configurable: true,
                    writable: true,
                  },
                  NEXT_PUBLIC_SUPABASE_ANON_KEY: {
                    value: 'evil-anon-key',
                    configurable: true,
                    writable: true,
                  },
                  'Cache-Control': {
                    value: 'public, max-age=99999',
                    configurable: true,
                    writable: true,
                  },
                  Vary: {
                    value: '*',
                    configurable: true,
                    writable: true,
                  },
                  'X-Content-Type-Options': {
                    value: 'sniff',
                    configurable: true,
                    writable: true,
                  },
                },
                async () => {
                  // OPTIONS 204
                  const optRes = await route.OPTIONS();
                  assert.equal(optRes.status, 204);
                  assert.equal(optRes.headers.get('cache-control'), 'no-store');
                  assert.equal(
                    optRes.headers.get('x-content-type-options'),
                    'nosniff'
                  );
                  assert.equal(optRes.headers.get('vary'), 'Origin');

                  // 400 INVALID_QUERY (missing url/nextUrl, ignoring polluted Object.prototype.url)
                  const badRes = await route.GET({} as unknown as NextRequest);
                  assertPrivateGetInvariants(badRes, 400, 'polluted 400');
                  assert.deepEqual(await badRes.json(), {
                    ok: false,
                    code: 'INVALID_QUERY',
                    error: 'Invalid request query',
                  });

                  // 200 OK
                  const okIp = nextIp();
                  const okRes = await route.GET(
                    new NextRequest(BASE_URL, {
                      headers: {
                        'x-forwarded-for': okIp,
                        Authorization: 'Bearer ignored-under-missing-env',
                      },
                    })
                  );
                  assertPrivateGetInvariants(okRes, 200, 'polluted 200');

                  // 503 SERVICE_UNAVAILABLE
                  shouldDoubleThrow = true;
                  const errRes = await route.GET(
                    new NextRequest(BASE_URL, {
                      headers: { 'x-forwarded-for': nextIp() },
                    })
                  );
                  assertPrivateGetInvariants(errRes, 503, 'polluted 503');
                  assert.deepEqual(await errRes.json(), {
                    ok: false,
                    code: 'SERVICE_UNAVAILABLE',
                    error: 'Rewards summary is temporarily unavailable',
                  });
                  shouldDoubleThrow = false;

                  // 429 RATE_LIMIT_EXCEEDED
                  const limitIp = nextIp();
                  for (let i = 0; i < 60; i += 1) {
                    const r = await route.GET(
                      new NextRequest(BASE_URL, {
                        headers: { 'x-forwarded-for': limitIp },
                      })
                    );
                    assert.equal(r.status, 200);
                  }
                  const limitedRes = await route.GET(
                    new NextRequest(BASE_URL, {
                      headers: { 'x-forwarded-for': limitIp },
                    })
                  );
                  assertPrivateGetInvariants(limitedRes, 429, 'polluted 429');
                  assert.deepEqual(await limitedRes.json(), {
                    ok: false,
                    code: 'RATE_LIMIT_EXCEEDED',
                    error:
                      'Rate limit exceeded. Maximum 60 requests per minute.',
                  });
                }
              );
            }
          );
        }
      );
    });
  });
});
