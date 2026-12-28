import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { RateDataUnavailableError } from '@/lib/rate-api';
import * as extensionIngestRoute from '../extension/ingest/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/extension/ingest';
const PARAMS_64 = Array.from({ length: 64 }, (_, i) => `k${i}=1`).join('&');
const PARAMS_65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join('&');

let ipSeq = 10;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = Math.floor(ipSeq / 200) % 250;
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${188 + (octet3 % 50)}.${octet4}`;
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

function makeValidPayload(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    platform: 'shopee',
    externalItemId: 'item-188',
    externalShopId: 'shop-188',
    url: 'https://shopee.vn/apple-iphone-16-128gb-i.188.188',
    title: 'Apple iPhone 16 128GB',
    selectedVariant: 'Black 128GB',
    price: 21_990_000,
    originalPrice: 22_990_000,
    ratingStar: 4.9,
    ratingCount: 120,
    userConsentOptIn: true,
    ...overrides,
  };
}

function makeStubIngestResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    accepted: true,
    quarantinedForWorker: true,
    jobState: 'queued',
    jobId: '33333333-3333-4333-8333-333333333188',
    reason: 'Signal quarantined for verification worker.',
    ...overrides,
  };
}

function makePostRequest(
  body: string,
  options: {
    readonly url?: string;
    readonly ip?: string;
    readonly extraHeaders?: Record<string, string>;
  } = {}
): NextRequest {
  return new NextRequest(options.url ?? BASE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': options.ip ?? nextIp(),
      ...options.extraHeaders,
    },
    body,
  });
}

function assertIngestNoStoreInvariants(
  res: Response,
  expectedStatus: number,
  label: string
): void {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store (non-private)`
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
    res.headers.get('access-control-allow-methods'),
    'POST, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: POST, OPTIONS`
  );
  assert.equal(
    res.headers.get('ratelimit-limit'),
    '15',
    `${label}: expected RateLimit-Limit: 15`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '15;w=60',
    `${label}: expected RateLimit-Policy: 15;w=60`
  );
  const remaining = Number(res.headers.get('ratelimit-remaining'));
  assert.ok(
    Number.isInteger(remaining) && remaining >= 0 && remaining <= 15,
    `${label}: invalid RateLimit-Remaining (${res.headers.get('ratelimit-remaining')})`
  );
  const reset = Number(res.headers.get('ratelimit-reset'));
  assert.ok(
    Number.isInteger(reset) && reset >= 1 && reset <= 60,
    `${label}: invalid RateLimit-Reset (${res.headers.get('ratelimit-reset')})`
  );
}

interface ExtensionIngestRouteStubs {
  serverRate?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedExtensionIngestRoute(
  stubs: ExtensionIngestRouteStubs,
  fn: (route: typeof extensionIngestRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../extension/ingest/route');
  const realServerRate = require('@/server/rate') as Record<string, unknown>;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
  const realNextServer = require('next/server') as Record<string, unknown>;

  const defaultServerRate = {
    ingestExtensionCrowdSignal: async () => makeStubIngestResult(),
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
      return { ...realServerRate, ...defaultServerRate, ...stubs.serverRate };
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
    const isolated = require(routePath) as typeof extensionIngestRoute;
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

describe('Wave 188: /api/v1/rate/extension/ingest URL bounds, rate-limit headers, 503, nosniff, and null-proto hardening (DOS/Rate#5902)', () => {
  it('preserves strict Next.js App Router export surface (OPTIONS and POST only)', () => {
    assert.deepEqual(Object.keys(extensionIngestRoute).sort(), [
      'OPTIONS',
      'POST',
    ]);
  });

  it('contains zero Unicode en-dash or em-dash characters in route and test files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const routeSrc = readFileSync(
      join(here, '..', 'extension', 'ingest', 'route.ts'),
      'utf8'
    );
    const testSrc = readFileSync(
      join(here, 'extension-ingest-route-wave188.test.ts'),
      'utf8'
    );
    assert.equal(/[\u2013\u2014]/.test(routeSrc), false);
    assert.equal(/[\u2013\u2014]/.test(testSrc), false);
  });

  describe('1. OPTIONS 204 CORS preflight with nosniff, no-store, policy, and null-proto init/headers', () => {
    it('returns 204 with CORS, Cache-Control: no-store, nosniff, RateLimit-Policy: 15;w=60, and null-proto headers/init', async () => {
      const capturedInits: Array<{
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init);
          capturedInits.push({
            initProto: init ? Object.getPrototypeOf(init) : undefined,
            headersProto:
              init?.headers && typeof init.headers === 'object'
                ? Object.getPrototypeOf(init.headers)
                : undefined,
          });
        }
      }

      await withStubbedExtensionIngestRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assertIngestNoStoreInvariants(res, 204, 'OPTIONS 204');
          assert.equal(res.headers.get('ratelimit-remaining'), '15');
          assert.equal(res.headers.get('ratelimit-reset'), '60');
          assert.equal(
            res.headers.get('access-control-expose-headers'),
            'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy'
          );
          assert.equal(capturedInits.length, 1);
          assert.equal(capturedInits[0]?.initProto, null);
          assert.equal(capturedInits[0]?.headersProto, null);
        }
      );
    });

    it('survives immutable Response.headers on OPTIONS 204', async () => {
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

      await withStubbedExtensionIngestRoute(
        { nextServer: { NextResponse: ImmutableOptionsResponse } },
        async (route) => {
          const res = await route.OPTIONS();
          assertIngestNoStoreInvariants(res, 204, 'OPTIONS immutable headers');
        }
      );
    });
  });

  describe('2. Fail-fast request URL validation (400 INVALID_QUERY) before charging ingestRateLimiter', () => {
    it('rejects malformed, oversized, >64-param, protocol-relative, backslash, non-http(s), control-char, and lone-surrogate URLs without charging limiter', async () => {
      let ingestCalls = 0;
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

      await withStubbedExtensionIngestRoute(
        {
          serverRate: {
            ingestExtensionCrowdSignal: async () => {
              ingestCalls += 1;
              return makeStubIngestResult();
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const clientIp = nextIp();
          const headers = new Headers({
            'content-type': 'application/json',
            'x-forwarded-for': clientIp,
          });
          const bodyText = JSON.stringify(makeValidPayload());
          const mkFakeReq = (extra: Record<string, unknown>) => ({
            headers,
            text: async () => bodyText,
            ...extra,
          });

          const invalidRequests: Array<[string, unknown]> = [
            ['null request', null],
            ['undefined request', undefined],
            ['string request', BASE_URL],
            ['number request', 42],
            ['array request', [BASE_URL]],
            ['missing url and nextUrl', mkFakeReq({})],
            [
              'non-object nextUrl',
              mkFakeReq({ nextUrl: 'bad', url: BASE_URL }),
            ],
            [
              'revoked Proxy nextUrl',
              mkFakeReq({
                nextUrl: makeRevokedProxy({
                  href: BASE_URL,
                  searchParams: new URLSearchParams(),
                }),
                url: BASE_URL,
              }),
            ],
            [
              'non-string nextUrl.href',
              mkFakeReq({
                nextUrl: { href: 12345, searchParams: new URLSearchParams() },
                url: BASE_URL,
              }),
            ],
            ['empty url', mkFakeReq({ url: '' })],
            ['whitespace url', mkFakeReq({ url: '   ' })],
            ['bare string url', mkFakeReq({ url: 'not-a-url' })],
            ['non-string url', mkFakeReq({ url: 12345 })],
            [
              'protocol-relative //',
              mkFakeReq({ url: '//evil.example/api/v1/rate/extension/ingest' }),
            ],
            [
              'trimmed protocol-relative //',
              mkFakeReq({
                url: '  //evil.example/api/v1/rate/extension/ingest',
              }),
            ],
            [
              'backslash protocol-relative /\\',
              mkFakeReq({
                url: '/\\evil.example/api/v1/rate/extension/ingest',
              }),
            ],
            [
              'leading backslash \\',
              mkFakeReq({
                url: '\\evil.example/api/v1/rate/extension/ingest',
              }),
            ],
            ['javascript scheme', mkFakeReq({ url: 'javascript:alert(1)' })],
            [
              'ftp scheme',
              mkFakeReq({ url: 'ftp://rate.vn/api/v1/rate/extension/ingest' }),
            ],
            ['file scheme', mkFakeReq({ url: 'file:///etc/passwd' })],
            [
              'oversized URL (8193 chars)',
              mkFakeReq({ url: makeSizedUrl(BASE_URL, 8_193) }),
            ],
            [
              'too many query params (65)',
              mkFakeReq({ url: `${BASE_URL}?${PARAMS_65}` }),
            ],
            [
              'CRLF control char in URL',
              mkFakeReq({ url: `${BASE_URL}?a=1\r\nX-Inject: 1` }),
            ],
            [
              'NUL control char in URL',
              mkFakeReq({ url: `${BASE_URL}?a=1\u0000` }),
            ],
            [
              'lone high surrogate in URL',
              mkFakeReq({ url: `${BASE_URL}?a=1\uD800` }),
            ],
            [
              'lone low surrogate in URL',
              mkFakeReq({ url: `${BASE_URL}?a=1\uDC00` }),
            ],
            [
              'oversized nextUrl.href paired with empty searchParams',
              mkFakeReq({
                nextUrl: {
                  href: makeSizedUrl(BASE_URL, 8_193),
                  searchParams: new URLSearchParams(),
                },
              }),
            ],
            [
              '65-param nextUrl.href paired with empty searchParams',
              mkFakeReq({
                nextUrl: {
                  href: `${BASE_URL}?${PARAMS_65}`,
                  searchParams: new URLSearchParams(),
                },
              }),
            ],
            [
              'control char in nextUrl.searchParams',
              mkFakeReq({
                nextUrl: {
                  searchParams: new URLSearchParams([['a', 'ok\u0007']]),
                },
                url: BASE_URL,
              }),
            ],
            [
              'lone surrogate in nextUrl.searchParams',
              mkFakeReq({
                nextUrl: {
                  searchParams: { entries: () => [['a', 'x\uD800']] },
                },
                url: BASE_URL,
              }),
            ],
          ];

          for (const [label, req] of invalidRequests) {
            capturedJsonCalls.length = 0;
            const res = await route.POST(req as unknown as NextRequest);
            assertIngestNoStoreInvariants(res, 400, label);
            assert.equal(
              res.headers.get('ratelimit-remaining'),
              '15',
              `${label}: fail-fast 400 must report full policy remaining`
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

          // Repeat invalid URL requests past the 15-req limit to prove
          // ingestRateLimiter is NOT charged on fail-fast 400 rejections.
          for (let i = 0; i < 20; i += 1) {
            const badRes = await route.POST(
              mkFakeReq({
                url: 'javascript:alert(1)',
              }) as unknown as NextRequest
            );
            assert.equal(badRes.status, 400);
          }

          assert.equal(ingestCalls, 0);

          // First valid request from the same client IP still gets full bucket (14 remaining).
          const validRes = await route.POST(
            makePostRequest(bodyText, { ip: clientIp })
          );
          assertIngestNoStoreInvariants(validRes, 200, 'post-invalid valid');
          assert.equal(validRes.headers.get('ratelimit-remaining'), '14');
          assert.equal(ingestCalls, 1);
        }
      );
    });

    it('accepts exact 8192-char URL, 64 query params, http:// URL, and relative /api URL', async () => {
      await withStubbedExtensionIngestRoute({}, async (route) => {
        const bodyText = JSON.stringify(makeValidPayload());
        const validRequests: Array<[string, NextRequest | Request]> = [
          [
            'exact 8192-char URL',
            makePostRequest(bodyText, { url: makeSizedUrl(BASE_URL, 8_192) }),
          ],
          [
            'exact 64 query params',
            makePostRequest(bodyText, { url: `${BASE_URL}?${PARAMS_64}` }),
          ],
          [
            'http scheme',
            makePostRequest(bodyText, {
              url: 'http://localhost:3000/api/v1/rate/extension/ingest',
            }),
          ],
          [
            'relative URL path',
            {
              url: '/api/v1/rate/extension/ingest?src=ext',
              headers: new Headers({
                'content-type': 'application/json',
                'x-forwarded-for': nextIp(),
              }),
              text: async () => bodyText,
            } as unknown as Request,
          ],
        ];

        for (const [label, req] of validRequests) {
          const res = await route.POST(req as NextRequest);
          assertIngestNoStoreInvariants(res, 200, label);
          assert.equal(res.headers.get('ratelimit-remaining'), '14');
        }
      });
    });

    it('returns guarded 500 with nosniff and no-store on revoked Proxy request and throwing request getters', async () => {
      await withStubbedExtensionIngestRoute({}, async (route) => {
        const revokedReq = makeRevokedProxy(
          makePostRequest(JSON.stringify(makeValidPayload()))
        );
        const revokedRes = await route.POST(revokedReq);
        assertIngestNoStoreInvariants(revokedRes, 500, 'revoked Proxy request');
        assert.deepEqual(await revokedRes.json(), {
          ok: false,
          error: 'Failed to process extension crowd signal.',
        });

        const throwingHeadersReq = {
          url: BASE_URL,
          get headers() {
            throw new Error('hostile headers getter');
          },
        } as unknown as NextRequest;
        const throwingHeadersRes = await route.POST(throwingHeadersReq);
        assertIngestNoStoreInvariants(
          throwingHeadersRes,
          500,
          'throwing headers getter'
        );

        const throwingNextUrlReq = {
          headers: new Headers({ 'x-forwarded-for': nextIp() }),
          get nextUrl() {
            throw new Error('hostile nextUrl getter');
          },
        } as unknown as NextRequest;
        const throwingNextUrlRes = await route.POST(throwingNextUrlReq);
        assertIngestNoStoreInvariants(
          throwingNextUrlRes,
          500,
          'throwing nextUrl getter'
        );
      });
    });
  });

  describe('3. BoundedSlidingWindowRateLimiter .check() (15 req/min), 429 headers, and post-check RateLimit-*', () => {
    it('emits accurate post-check RateLimit-* and blocks the 16th request with 429 RATE_LIMIT_EXCEEDED without calling ingestExtensionCrowdSignal', async () => {
      let ingestCalls = 0;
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

      await withStubbedExtensionIngestRoute(
        {
          serverRate: {
            ingestExtensionCrowdSignal: async () => {
              ingestCalls += 1;
              return makeStubIngestResult();
            },
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const origNow = Date.now;
          let fakeNow = 1_700_000_000_000;
          Date.now = () => fakeNow;
          try {
            const floodIp = nextIp();
            const bodyText = JSON.stringify(makeValidPayload());
            for (let i = 0; i < 15; i += 1) {
              const res = await route.POST(
                makePostRequest(bodyText, { ip: floodIp })
              );
              assertIngestNoStoreInvariants(res, 200, `req ${i + 1}`);
              assert.equal(
                res.headers.get('ratelimit-remaining'),
                String(14 - i)
              );
              assert.equal(res.headers.get('ratelimit-reset'), '60');
            }
            assert.equal(ingestCalls, 15);

            // Advance 18 seconds into the 60s window so Retry-After / Reset = 42s.
            fakeNow += 18_000;

            const blockedRes = await route.POST(
              makePostRequest(bodyText, { ip: floodIp })
            );
            assertIngestNoStoreInvariants(blockedRes, 429, 'rate limit 429');
            assert.equal(blockedRes.headers.get('ratelimit-limit'), '15');
            assert.equal(blockedRes.headers.get('ratelimit-remaining'), '0');
            assert.equal(blockedRes.headers.get('ratelimit-reset'), '42');
            assert.equal(blockedRes.headers.get('ratelimit-policy'), '15;w=60');
            assert.equal(blockedRes.headers.get('retry-after'), '42');
            assert.equal(
              blockedRes.headers.get('access-control-expose-headers'),
              'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy'
            );
            assert.deepEqual(await blockedRes.json(), {
              ok: false,
              code: 'RATE_LIMIT_EXCEEDED',
              error:
                'Rate limit exceeded. Too many crowd signals from this address; try again in a minute.',
            });
            assert.equal(ingestCalls, 15);
            assert.equal(captured429.length, 1);
            assert.equal(captured429[0]?.bodyProto, null);
            assert.equal(captured429[0]?.initProto, null);
            assert.equal(captured429[0]?.headersProto, null);
          } finally {
            Date.now = origNow;
          }
        }
      );
    });

    it('preserves 413 PAYLOAD_TOO_LARGE, 400 payload error, and 200 rejected_invalid_url contracts with null-proto envelopes and post-check RateLimit-*', async () => {
      const capturedCalls: Array<{
        readonly status: number | undefined;
        readonly bodyProto: unknown;
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedCalls.push({
            status: init?.status,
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

      await withStubbedExtensionIngestRoute(
        { nextServer: { NextResponse: CapturingNextResponse } },
        async (route) => {
          const clientIp = nextIp();

          // 413 PAYLOAD_TOO_LARGE
          const res413 = await route.POST(
            makePostRequest(JSON.stringify({ title: 'x'.repeat(40_000) }), {
              ip: clientIp,
            })
          );
          assertIngestNoStoreInvariants(res413, 413, '413 payload too large');
          assert.equal(res413.headers.get('ratelimit-remaining'), '14');
          assert.deepEqual(await res413.json(), {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: 'Request body too large',
          });

          // 400 Invalid crowd signal payload
          const res400 = await route.POST(
            makePostRequest('{invalid-json', { ip: clientIp })
          );
          assertIngestNoStoreInvariants(res400, 400, '400 invalid JSON');
          assert.equal(res400.headers.get('ratelimit-remaining'), '13');
          const body400 = (await res400.json()) as {
            ok: boolean;
            error: string;
            details: unknown;
          };
          assert.equal(body400.ok, false);
          assert.equal(body400.error, 'Invalid crowd signal payload.');
          assert.ok(body400.details && typeof body400.details === 'object');

          // 200 rejected_invalid_url (unsupported host without platform/externalItemId)
          const res200Rejected = await route.POST(
            makePostRequest(
              JSON.stringify({
                url: 'https://example.com/unknown-product',
                title: 'Example Product Title',
                price: 500_000,
                userConsentOptIn: true,
              }),
              { ip: clientIp }
            )
          );
          assertIngestNoStoreInvariants(
            res200Rejected,
            200,
            '200 rejected_invalid_url'
          );
          assert.equal(res200Rejected.headers.get('ratelimit-remaining'), '12');
          const body200Rejected = (await res200Rejected.json()) as {
            ok: boolean;
            data: {
              accepted: boolean;
              quarantinedForWorker: boolean;
              jobState: string;
              jobId: string | null;
            };
          };
          assert.equal(body200Rejected.ok, true);
          assert.equal(body200Rejected.data.accepted, false);
          assert.equal(body200Rejected.data.quarantinedForWorker, false);
          assert.equal(body200Rejected.data.jobState, 'rejected_invalid_url');
          assert.equal(body200Rejected.data.jobId, null);

          assert.equal(capturedCalls.length, 3);
          for (const entry of capturedCalls) {
            assert.equal(entry.bodyProto, null);
            assert.equal(entry.initProto, null);
            assert.equal(entry.headersProto, null);
          }
        }
      );
    });
  });

  describe('4. Transient outage classification (503 SERVICE_UNAVAILABLE) vs fail-closed 500', () => {
    it('classifies RateDataUnavailableError, PostgREST, Postgres, network, timeout, gateway 502/503/504, and cause-chain outages as 503 SERVICE_UNAVAILABLE', async () => {
      const cyclicTransient: Record<string, unknown> = {
        code: 'PGRST002',
        message: 'schema cache unavailable',
      };
      cyclicTransient.cause = cyclicTransient;

      const outageErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('extension_ingest', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError object',
          {
            name: 'RateDataUnavailableError',
            message: 'relation "rate.crawl_jobs" unavailable',
          },
        ],
        [
          'null-proto cross-realm RateDataUnavailableError object',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'statement timeout',
          }),
        ],
        [
          'PostgREST PGRST002 code',
          { code: 'PGRST002', message: 'Could not query schema cache' },
        ],
        [
          'Postgres 57014 statement timeout',
          { code: '57014', message: 'canceling statement due to timeout' },
        ],
        [
          'Postgres 53300 too many connections',
          { code: '53300', message: 'too many clients already' },
        ],
        [
          'Undici connect timeout code',
          Object.assign(new Error('connect timeout'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        ],
        [
          'AbortError name',
          Object.assign(new Error('operation aborted'), { name: 'AbortError' }),
        ],
        [
          'TimeoutError name',
          Object.assign(new Error('deadline exceeded'), {
            name: 'TimeoutError',
          }),
        ],
        ['TypeError fetch failed', new TypeError('fetch failed')],
        [
          'unconfigured Supabase message',
          new Error('Supabase URL is not configured'),
        ],
        [
          'nested cause ECONNRESET',
          new Error('upstream RPC failed', {
            cause: Object.assign(new Error('socket hang up'), {
              code: 'ECONNRESET',
            }),
          }),
        ],
        [
          'HTTP 502 gateway status',
          { status: 502, message: 'Bad Gateway from upstream' },
        ],
        [
          'HTTP 503 string status',
          { status: '503', message: 'Service Unavailable' },
        ],
        [
          'HTTP 504 gateway status',
          { status: 504, message: 'Gateway Timeout' },
        ],
        [
          'network status 0 with readable message',
          { status: 0, message: 'network connection lost' },
        ],
        ['cyclic transient cause chain', cyclicTransient],
      ];

      for (const [label, err] of outageErrors) {
        const captured: Array<{
          readonly bodyProto: unknown;
          readonly initProto: unknown;
          readonly headersProto: unknown;
        }> = [];
        class CapturingNextResponse extends NextResponse {
          static override json<JsonBody>(
            body: JsonBody,
            init?: ResponseInit
          ): NextResponse<JsonBody> {
            captured.push({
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

        await withStubbedExtensionIngestRoute(
          {
            serverRate: {
              ingestExtensionCrowdSignal: async () => {
                throw err;
              },
            },
            nextServer: { NextResponse: CapturingNextResponse },
          },
          async (route) => {
            const res = await route.POST(
              makePostRequest(JSON.stringify(makeValidPayload()))
            );
            assertIngestNoStoreInvariants(res, 503, label);
            assert.equal(res.headers.get('ratelimit-remaining'), '14');
            const body = (await res.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.deepEqual(body, {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Extension ingest is temporarily unavailable.',
            });
            assert.equal(
              /PGRST|relation|schema|timeout|ECONNRESET|fetch/i.test(
                body.error
              ),
              false
            );
            assert.equal(captured.length, 1);
            assert.equal(captured[0]?.bodyProto, null);
            assert.equal(captured[0]?.initProto, null);
            assert.equal(captured[0]?.headersProto, null);
          }
        );
      }
    });

    it('fails closed to 500 for non-transient codes, contradictory 4xx status, hostile/revoked errors, throwing guards, and pre-upstream errors', async () => {
      const ownProtoErr = Object.defineProperty(
        { code: 'PGRST002', message: 'fetch failed' },
        '__proto__',
        { value: { evil: true }, enumerable: true, configurable: true }
      );
      const throwingGetterErr = Object.defineProperty({}, 'code', {
        enumerable: true,
        get() {
          throw new Error('hostile code getter');
        },
      });
      const hostileCauseErr = new Error('fetch failed', {
        cause: makeRevokedProxy({ code: 'ECONNRESET' }),
      });
      const arrayCauseErr = new Error('fetch failed', {
        cause: ['ECONNRESET'],
      });
      const fnCauseErr = new Error('fetch failed', {
        cause: () => 'bad',
      });
      const cyclicNonTransient: Record<string, unknown> = {
        message: 'normal failure',
      };
      cyclicNonTransient.cause = cyclicNonTransient;

      const nonOutageErrors: Array<[string, unknown]> = [
        ['generic Error', new Error('unexpected internal failure')],
        [
          'non-transient Postgres 23505 with fetch failed text',
          { code: '23505', message: 'duplicate key fetch failed' },
        ],
        [
          'non-transient Postgres 42501 with 503 status',
          { code: '42501', status: 503, message: 'permission denied' },
        ],
        [
          'contradictory 400 status with PGRST002',
          { status: 400, code: 'PGRST002', message: 'bad request' },
        ],
        [
          'contradictory 404 status with fetch failed',
          { status: 404, message: 'fetch failed' },
        ],
        [
          'oversized code with fetch failed message',
          { code: 'X'.repeat(65), message: 'fetch failed' },
        ],
        ['invalid status -0', { status: -0, message: 'fetch failed' }],
        ['invalid status 999', { status: 999, message: 'fetch failed' }],
        ['own __proto__ error', ownProtoErr],
        ['throwing getter error', throwingGetterErr],
        [
          'revoked Proxy error',
          makeRevokedProxy({ name: 'RateDataUnavailableError' }),
        ],
        ['hostile revoked Proxy cause', hostileCauseErr],
        ['array cause behind transient root', arrayCauseErr],
        ['function cause behind transient root', fnCauseErr],
        ['cyclic non-transient cause chain', cyclicNonTransient],
        ['primitive string throw', 'fetch failed'],
        ['primitive number throw', 503],
        ['array throw', ['PGRST002']],
      ];

      for (const [label, err] of nonOutageErrors) {
        await withStubbedExtensionIngestRoute(
          {
            serverRate: {
              ingestExtensionCrowdSignal: async () => {
                throw err;
              },
            },
          },
          async (route) => {
            const res = await route.POST(
              makePostRequest(JSON.stringify(makeValidPayload()))
            );
            assertIngestNoStoreInvariants(res, 500, label);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to process extension crowd signal.',
            });
          }
        );
      }

      // Throwing isRateDataUnavailableError guard fails closed to 500
      await withStubbedExtensionIngestRoute(
        {
          serverRate: {
            ingestExtensionCrowdSignal: async () => {
              throw new RateDataUnavailableError('db', { message: 'down' });
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard exploded');
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(JSON.stringify(makeValidPayload()))
          );
          assertIngestNoStoreInvariants(res, 500, 'throwing outage guard');
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to process extension crowd signal.',
          });
        }
      );

      // Pre-upstream error (readBoundedJsonBody throwing fetch failed) stays 500, NOT 503
      await withStubbedExtensionIngestRoute(
        {
          apiHandler: {
            readBoundedJsonBody: async () => {
              throw new TypeError('fetch failed');
            },
          },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(JSON.stringify(makeValidPayload()))
          );
          assertIngestNoStoreInvariants(
            res,
            500,
            'pre-upstream readBoundedJsonBody failure'
          );
          assert.deepEqual(await res.json(), {
            ok: false,
            error: 'Failed to process extension crowd signal.',
          });
        }
      );
    });
  });

  describe('5. Plain-record return shape guard for ingestExtensionCrowdSignal', () => {
    it('rejects non-plain, malformed, missing-field, throwing-getter, own-__proto__, and revoked Proxy results with 500', async () => {
      class CustomResult {
        accepted = true;
        quarantinedForWorker = true;
        jobState = 'queued';
        jobId = null;
        reason = 'ok';
      }

      const ownProtoResult = Object.defineProperty(
        makeStubIngestResult(),
        '__proto__',
        { value: { evil: true }, enumerable: true, configurable: true }
      );
      const throwingFieldResult = {
        ...makeStubIngestResult(),
        get jobState() {
          throw new Error('hostile jobState getter');
        },
      };

      const badResults: Array<[string, unknown]> = [
        ['null', null],
        ['undefined', undefined],
        ['string primitive', 'queued'],
        ['number primitive', 200],
        ['boolean primitive', true],
        ['array', [makeStubIngestResult()]],
        ['Date instance', new Date()],
        ['Map instance', new Map()],
        ['Error instance', new Error('not a result')],
        ['class instance', new CustomResult()],
        ['revoked Proxy', makeRevokedProxy(makeStubIngestResult())],
        ['own __proto__ record', ownProtoResult],
        ['throwing getter field', throwingFieldResult],
        ['empty object', {}],
        ['non-boolean accepted', makeStubIngestResult({ accepted: 'yes' })],
        [
          'non-boolean quarantinedForWorker',
          makeStubIngestResult({ quarantinedForWorker: 1 }),
        ],
        ['blank jobState', makeStubIngestResult({ jobState: '   ' })],
        ['numeric jobId', makeStubIngestResult({ jobId: 123 })],
        ['non-string reason', makeStubIngestResult({ reason: null })],
      ];

      for (const [label, badResult] of badResults) {
        await withStubbedExtensionIngestRoute(
          {
            serverRate: {
              ingestExtensionCrowdSignal: async () => badResult,
            },
          },
          async (route) => {
            const res = await route.POST(
              makePostRequest(JSON.stringify(makeValidPayload()))
            );
            assertIngestNoStoreInvariants(res, 500, label);
            assert.deepEqual(await res.json(), {
              ok: false,
              error: 'Failed to process extension crowd signal.',
            });
          }
        );
      }
    });

    it('accepts valid plain and null-prototype results, strips lone surrogates, and returns null-prototype body and data without leaking extra keys', async () => {
      const capturedBodies: unknown[] = [];
      class CapturingNextResponse extends NextResponse {
        static override json<JsonBody>(
          body: JsonBody,
          init?: ResponseInit
        ): NextResponse<JsonBody> {
          capturedBodies.push(body);
          return super.json(body, init);
        }
      }

      const nullProtoResult = Object.assign(
        Object.create(null) as Record<string, unknown>,
        {
          accepted: true,
          quarantinedForWorker: true,
          jobState: 'queued\uD800',
          jobId: 'job-188\uDC00',
          reason: 'Quarantined\uD800',
          internalSecret: 'must-not-leak',
        }
      );

      await withStubbedExtensionIngestRoute(
        {
          serverRate: {
            ingestExtensionCrowdSignal: async () => nullProtoResult,
          },
          nextServer: { NextResponse: CapturingNextResponse },
        },
        async (route) => {
          const res = await route.POST(
            makePostRequest(JSON.stringify(makeValidPayload()))
          );
          assertIngestNoStoreInvariants(res, 200, 'null-proto result 200');
          assert.equal(capturedBodies.length, 1);
          const captured = capturedBodies[0] as Record<string, unknown>;
          assert.equal(Object.getPrototypeOf(captured), null);
          assert.equal(Object.getPrototypeOf(captured.data), null);

          const rawText = await res.text();
          assert.equal(HAS_LONE_SURROGATE_RE.test(rawText), false);
          assert.deepEqual(JSON.parse(rawText), {
            ok: true,
            data: {
              accepted: true,
              quarantinedForWorker: true,
              jobState: 'queued',
              jobId: 'job-188',
              reason: 'Quarantined',
            },
          });
        }
      );
    });
  });

  describe('6. Object.prototype pollution, UNSAFE_OBJECT_KEYS, cyclic JSON guard, and sparse array protection', () => {
    it('isolates URL validation, body parsing, error classification, and result validation under Object.prototype pollution', async () => {
      const pollutionEntries: Record<string, PropertyDescriptor> = {
        nextUrl: {
          value: { href: BASE_URL, searchParams: new URLSearchParams() },
          writable: true,
          enumerable: true,
          configurable: true,
        },
        url: {
          value: BASE_URL,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        tooLarge: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        name: {
          value: 'RateDataUnavailableError',
          writable: true,
          enumerable: true,
          configurable: true,
        },
        code: {
          value: 'PGRST002',
          writable: true,
          enumerable: true,
          configurable: true,
        },
        status: {
          value: 503,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        accepted: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        quarantinedForWorker: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        jobState: {
          value: 'queued',
          writable: true,
          enumerable: true,
          configurable: true,
        },
        jobId: {
          value: null,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        reason: {
          value: 'spoofed',
          writable: true,
          enumerable: true,
          configurable: true,
        },
        'x-polluted-header': {
          value: 'evil',
          writable: true,
          enumerable: true,
          configurable: true,
        },
      };

      // 1. Missing url on plain request must still reject with 400 INVALID_QUERY
      await withStubbedExtensionIngestRoute({}, async (route) => {
        await withPollutedObjectProto(pollutionEntries, async () => {
          const missingUrlRes = await route.POST({
            headers: new Headers({ 'x-forwarded-for': nextIp() }),
            text: async () => JSON.stringify(makeValidPayload()),
          } as unknown as NextRequest);
          assertIngestNoStoreInvariants(
            missingUrlRes,
            400,
            'polluted missing url'
          );
          assert.equal(missingUrlRes.headers.get('x-polluted-header'), null);
          assert.deepEqual(await missingUrlRes.json(), {
            ok: false,
            code: 'INVALID_QUERY',
            error: 'Invalid request query',
          });
        });
      });

      // 2. Empty {} returned from ingestExtensionCrowdSignal must fail closed to 500
      await withStubbedExtensionIngestRoute(
        {
          serverRate: {
            ingestExtensionCrowdSignal: async () => ({}),
          },
        },
        async (route) => {
          const req = makePostRequest(JSON.stringify(makeValidPayload()));
          await withPollutedObjectProto(pollutionEntries, async () => {
            const res = await route.POST(req);
            assertIngestNoStoreInvariants(res, 500, 'polluted empty result');
            assert.equal(res.headers.get('x-polluted-header'), null);
          });
        }
      );

      // 3. Empty {} thrown by ingestExtensionCrowdSignal must stay 500 (not spoofed 503)
      await withStubbedExtensionIngestRoute(
        {
          serverRate: {
            ingestExtensionCrowdSignal: async () => {
              throw {};
            },
          },
        },
        async (route) => {
          const req = makePostRequest(JSON.stringify(makeValidPayload()));
          await withPollutedObjectProto(pollutionEntries, async () => {
            const res = await route.POST(req);
            assertIngestNoStoreInvariants(res, 500, 'polluted empty throw');
          });
        }
      );
    });

    it('handles cyclic objects, cyclic arrays, shared DAG nodes, case-insensitive UNSAFE_OBJECT_KEYS, and sparse arrays in sanitizeJsonValue', async () => {
      const holeWatch = createHoleWatch();
      const sparseExtra = new Array<string>(10_000_000);
      sparseExtra[0] = 'ok\uD800';
      const trackedSparse = holeWatch.track(sparseExtra);

      const cyclicObj: Record<string, unknown> = {
        ...makeValidPayload(),
        Constructor: { polluted: true },
        PROTOTYPE: { polluted: true },
      };
      Object.defineProperty(cyclicObj, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });
      cyclicObj.self = cyclicObj;

      const cyclicArr: unknown[] = ['a'];
      cyclicArr.push(cyclicArr);
      cyclicObj.cyclicArr = cyclicArr;

      const sharedNode = { tag: 'shared\uD800' };
      cyclicObj.sharedA = sharedNode;
      cyclicObj.sharedB = sharedNode;
      cyclicObj.sparse = trackedSparse;

      let receivedInput: Record<string, unknown> | null = null;
      await withStubbedExtensionIngestRoute(
        {
          apiHandler: {
            readBoundedJsonBody: async () => ({
              tooLarge: false,
              value: cyclicObj,
            }),
          },
          serverRate: {
            ingestExtensionCrowdSignal: async (
              input: Record<string, unknown>
            ) => {
              receivedInput = input;
              return makeStubIngestResult();
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest('{}', { ip: nextIp() }));
          assertIngestNoStoreInvariants(res, 200, 'cyclic + sparse payload');
          holeWatch.assertNoHoleScan();
          assert.ok(receivedInput);
          assert.equal(Object.getPrototypeOf(receivedInput), null);
          assert.equal(
            Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'),
            false
          );
        }
      );
    });
  });
});
