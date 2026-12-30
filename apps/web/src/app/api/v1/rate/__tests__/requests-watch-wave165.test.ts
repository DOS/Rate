import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import {
  REVIEW_REQUEST_WATCH_RATE_LIMIT,
  REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
} from '@/server/rate/review-requests';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as requestWatchRoute from '../requests/[id]/watch/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const watchRouteSourcePath = path.resolve(
  testDir,
  '../requests/[id]/watch/route.ts'
);

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa5596';
const REQUEST_ID = '44444444-4444-4444-8444-444444445596';
const OTHER_REQUEST_ID = '55555555-5555-4555-8555-555555555596';
const EXPECTED_EXPOSED_WATCH_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';

function makeAuthOk(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    userId: USER_ID,
    email: 'watcher@example.com',
    user: {
      id: USER_ID,
      email: 'watcher@example.com',
      app_metadata: {},
      user_metadata: { display_name: 'Watcher' },
      aud: 'authenticated',
      is_anonymous: false,
      created_at: '2026-01-01T00:00:00.000Z',
    },
    rateClient: {},
    ...overrides,
  };
}

function makeAllowedLimit(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    allowed: true,
    limit: REVIEW_REQUEST_WATCH_RATE_LIMIT,
    remaining: REVIEW_REQUEST_WATCH_RATE_LIMIT - 1,
    resetSeconds: REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
    retryAfterSeconds: REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
    ...overrides,
  };
}

function makeSuccessWatchResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ok: true,
    requestId: REQUEST_ID,
    watching: true,
    watcherCount: 2,
    ...overrides,
  };
}

function makeContext(id: string = REQUEST_ID): {
  params: Promise<{ id: string }>;
} {
  return { params: Promise.resolve({ id }) };
}

function makePostRequest(
  body: string | null = JSON.stringify({ watch: true }),
  headers: Record<string, string> = {
    'content-type': 'application/json',
  }
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
    {
      method: 'POST',
      headers,
      ...(body !== null ? { body } : {}),
    }
  );
}

function assertWatchSecurityHeaders(response: Response, label: string): void {
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    response.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_WATCH_HEADERS,
    `${label}: expected Access-Control-Expose-Headers to expose RateLimit-* and Retry-After`
  );
  assert.equal(
    response.headers.get('cache-control'),
    'private, no-store',
    `${label}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    response.headers.get('vary'),
    'Origin',
    `${label}: expected Vary: Origin`
  );
  assert.equal(
    response.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
}

async function assertSanitized500(
  response: Response,
  label: string,
  forbiddenTokens: readonly string[] = []
): Promise<void> {
  assert.equal(response.status, 500, `${label}: expected HTTP 500`);
  assertWatchSecurityHeaders(response, label);
  const raw = await response.text();
  for (const token of forbiddenTokens) {
    assert.equal(
      raw.includes(token),
      false,
      `${label}: response leaked "${token}"`
    );
  }
  assert.deepEqual(JSON.parse(raw), {
    ok: false,
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
  });
}

interface RouteModuleStubs {
  reviewRequests?: Record<string, unknown>;
  apiHandler?: Record<string, unknown>;
  logger?: Record<string, unknown>;
  fetchResponse?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof requestWatchRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../requests/[id]/watch/route');
  const realReviewRequests = require('@/server/rate/review-requests') as Record<
    string,
    unknown
  >;
  const realApiHandler = require('@/server/rate/api-handler') as Record<
    string,
    unknown
  >;
  const realLogger = require('@/lib/logger') as Record<string, unknown>;
  const realFetchResponse = require('@/lib/fetch-response') as Record<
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
  ) {
    if (req === '@/server/rate/review-requests' && stubs.reviewRequests) {
      return { ...realReviewRequests, ...stubs.reviewRequests };
    }
    if (req === '@/server/rate/api-handler' && stubs.apiHandler) {
      return { ...realApiHandler, ...stubs.apiHandler };
    }
    if (req === '@/lib/logger' && stubs.logger) {
      return { ...realLogger, ...stubs.logger };
    }
    if (req === '@/lib/fetch-response' && stubs.fetchResponse) {
      return { ...realFetchResponse, ...stubs.fetchResponse };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolatedRoute =
      require('../requests/[id]/watch/route') as typeof requestWatchRoute;
    await fn(isolatedRoute);
  } finally {
    modInternals._load = origLoad;
    delete require.cache[routePath];
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    }
  }
}

beforeEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

afterEach(() => {
  resetReviewRequestsTestOverrides();
  resetReviewRequestsRateLimitersForTests();
});

describe('Wave 165: /api/v1/rate/requests/[id]/watch hardening (DOS/Rate#5596)', () => {
  it('exports ONLY OPTIONS and POST handlers and preserves static hygiene', () => {
    assert.deepEqual(Object.keys(requestWatchRoute).sort(), [
      'OPTIONS',
      'POST',
    ]);
    const src = fs.readFileSync(watchRouteSourcePath, 'utf8');
    assert.equal(src.includes('\u2014'), false, 'must not contain em-dash');
    assert.equal(src.includes('\u2013'), false, 'must not contain en-dash');
    assert.equal(src.includes('/10'), false, 'must not contain /10');
    assert.equal(
      /\breader\.cancel\s*\(/.test(src),
      false,
      'must not contain raw reader.cancel('
    );
  });

  describe('1. Security headers, OPTIONS try/catch, and header sanitization', () => {
    it('OPTIONS stays synchronous, 0-arg/1-arg compatible, and emits security headers', () => {
      const zeroArgRes = requestWatchRoute.OPTIONS();
      assert.ok(zeroArgRes instanceof Response);
      assert.equal(zeroArgRes.status, 204);
      assertWatchSecurityHeaders(zeroArgRes, 'OPTIONS 0-arg');
      assert.equal(
        zeroArgRes.headers.get('access-control-allow-methods'),
        'POST, OPTIONS'
      );
      assert.equal(
        zeroArgRes.headers.get('ratelimit-limit'),
        String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
      );
      assert.equal(
        zeroArgRes.headers.get('ratelimit-policy'),
        `${REVIEW_REQUEST_WATCH_RATE_LIMIT};w=${REVIEW_REQUEST_WATCH_WINDOW_SECONDS}`
      );

      const hostileReq = new Proxy(
        {},
        {
          get() {
            throw new Error('hostile options request getter');
          },
        }
      ) as unknown as Request;
      const oneArgRes = requestWatchRoute.OPTIONS(hostileReq);
      assert.equal(oneArgRes.status, 204);
      assertWatchSecurityHeaders(oneArgRes, 'OPTIONS hostile 1-arg');
    });

    it('OPTIONS catches unexpected throws and returns sanitized 500 even if logger/serializer throw', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            buildPublicPolicyRateLimitHeaders: () => {
              throw new Error('secret-watch-options-boom-5596');
            },
          },
          logger: {
            createLogger: () => ({
              warn() {},
              error() {
                throw new Error('logger boom');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('serialize boom');
            },
          },
        },
        async (route) => {
          const res = route.OPTIONS();
          await assertSanitized500(res, 'OPTIONS caught throw', [
            'secret-watch-options-boom-5596',
            'logger boom',
            'serialize boom',
          ]);
          assert.equal(
            res.headers.get('ratelimit-limit'),
            String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
          );
        }
      );
    });

    it('sanitizes tampered PUBLIC_API_CORS_HEADERS and buildPublicPolicyRateLimitHeaders', async () => {
      await withStubbedRouteDeps(
        {
          apiHandler: {
            PUBLIC_API_CORS_HEADERS: {
              'Access-Control-Allow-Origin': 'https://evil.example',
              'Cache-Control': 'public, max-age=99999',
              'Set-Cookie': 'session=hijacked',
              'X-Bad-Crlf': 'ok\r\nX-Injected: 1',
              'X-Safe-Extra': 'allowed-value',
            },
            buildPublicPolicyRateLimitHeaders: () => ({
              'Cache-Control': 'public',
              'Set-Cookie': 'pwn=1',
              'RateLimit-Limit': 'not-a-number',
              'RateLimit-Policy': 'evil\r\nheader',
            }),
          },
        },
        async (route) => {
          const res = route.OPTIONS();
          assert.equal(res.status, 204);
          assertWatchSecurityHeaders(res, 'OPTIONS tampered base headers');
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('x-bad-crlf'), null);
          assert.equal(res.headers.get('x-injected'), null);
          assert.equal(res.headers.get('x-safe-extra'), 'allowed-value');
          assert.equal(
            res.headers.get('ratelimit-limit'),
            String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
          );
          assert.equal(
            res.headers.get('ratelimit-policy'),
            `${REVIEW_REQUEST_WATCH_RATE_LIMIT};w=${REVIEW_REQUEST_WATCH_WINDOW_SECONDS}`
          );
        }
      );
    });
  });

  describe('2. Stream chunk bounds, strict own-property { done, value }, and strict Content-Length', () => {
    it('stops infinite Uint8Array(0) chunk loops at max chunk bound with 400 and cancels reader', async () => {
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () => makeSuccessWatchResult(),
          },
        },
        async (route) => {
          let readCalls = 0;
          const events: string[] = [];
          const infiniteEmptyStreamReq = {
            headers: new Headers({ 'content-type': 'application/json' }),
            bodyUsed: false,
            body: {
              getReader() {
                return {
                  async read() {
                    readCalls += 1;
                    if (readCalls > 1_000) {
                      throw new Error('unbounded zero-byte chunk loop');
                    }
                    return { done: false, value: new Uint8Array(0) };
                  },
                  cancel() {
                    events.push('cancel');
                    return Promise.resolve();
                  },
                  releaseLock() {
                    events.push('releaseLock');
                  },
                };
              },
            },
          } as unknown as NextRequest;

          const res = await route.POST(infiniteEmptyStreamReq, makeContext());
          assert.equal(res.status, 400);
          assertWatchSecurityHeaders(res, 'infinite 0-byte chunks 400');
          assert.equal(
            res.headers.get('ratelimit-limit'),
            String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
          );
          assert.equal(
            readCalls,
            257,
            'should stop immediately after 256 allowed chunks'
          );
          assert.deepEqual(events, ['cancel', 'releaseLock']);
          const json = (await res.json()) as { ok: boolean; error: string };
          assert.equal(json.ok, false);
          assert.equal(json.error, 'Invalid request body.');
        }
      );
    });

    it('accepts multi-chunk valid JSON with interleaved empty Uint8Array(0) chunks', async () => {
      let receivedOptions: unknown = null;
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async (
              _caller: unknown,
              _reqId: string,
              opts: unknown
            ) => {
              receivedOptions = opts;
              return makeSuccessWatchResult({
                watching: false,
                watcherCount: 0,
              });
            },
          },
        },
        async (route) => {
          const encoder = new TextEncoder();
          const frames = [
            new Uint8Array(0),
            encoder.encode('{"wa'),
            new Uint8Array(0),
            encoder.encode('tch":false}'),
          ];
          let idx = 0;
          const chunkedReq = {
            headers: new Headers({ 'content-type': 'application/json' }),
            bodyUsed: false,
            body: {
              getReader() {
                return {
                  async read() {
                    if (idx < frames.length) {
                      const value = frames[idx]!;
                      idx += 1;
                      return { done: false, value };
                    }
                    return { done: true, value: undefined };
                  },
                  cancel() {
                    return Promise.resolve();
                  },
                  releaseLock() {},
                };
              },
            },
          } as unknown as NextRequest;

          const res = await route.POST(chunkedReq, makeContext());
          assert.equal(res.status, 200);
          assertWatchSecurityHeaders(res, 'multi-chunk valid JSON 200');
          assert.deepEqual(receivedOptions, { desiredWatch: false });
          const json = (await res.json()) as {
            ok: boolean;
            request_id: string;
            watching: boolean;
            watcher_count: number;
          };
          assert.deepEqual(json, {
            ok: true,
            request_id: REQUEST_ID,
            watching: false,
            watcher_count: 0,
          });
        }
      );
    });

    it('reads stream { done, value } via strict own-property checks and rejects prototype/getter/spoofed-Uint8Array tricks', async () => {
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () => makeSuccessWatchResult(),
          },
        },
        async (route) => {
          const inheritedDone = Object.create({ done: true, value: undefined });
          const throwingDone = Object.defineProperty({}, 'done', {
            enumerable: true,
            get() {
              throw new Error('done getter boom');
            },
          });
          const writeOnlyDone = Object.defineProperty({}, 'done', {
            enumerable: true,
            set() {},
          });
          const throwingValue = Object.defineProperty(
            { done: false },
            'value',
            {
              enumerable: true,
              get() {
                throw new Error('value getter boom');
              },
            }
          );
          const writeOnlyValue = Object.defineProperty(
            { done: false },
            'value',
            {
              enumerable: true,
              set() {},
            }
          );
          const fakeUint8 = Object.create(Uint8Array.prototype);
          const invalidUtf8 = new Uint8Array([0xff, 0xfe]);

          const hostileSteps: Array<{ label: string; step: unknown }> = [
            { label: 'inherited done on prototype', step: inheritedDone },
            { label: 'missing done', step: { value: new Uint8Array([1]) } },
            {
              label: 'non-boolean done',
              step: { done: 1, value: new Uint8Array([1]) },
            },
            { label: 'throwing done getter', step: throwingDone },
            { label: 'write-only done setter', step: writeOnlyDone },
            { label: 'missing value when done=false', step: { done: false } },
            { label: 'throwing value getter', step: throwingValue },
            { label: 'write-only value setter', step: writeOnlyValue },
            {
              label: 'spoofed Object.create(Uint8Array.prototype)',
              step: { done: false, value: fakeUint8 },
            },
            {
              label: 'step with own __proto__ key',
              step: JSON.parse('{"__proto__":{},"done":true}'),
            },
          ];

          for (const { label, step } of hostileSteps) {
            const events: string[] = [];
            const req = {
              headers: new Headers(),
              bodyUsed: false,
              body: {
                getReader() {
                  return {
                    async read() {
                      return step;
                    },
                    cancel() {
                      events.push('cancel');
                      return Promise.resolve();
                    },
                    releaseLock() {
                      events.push('releaseLock');
                    },
                  };
                },
              },
            } as unknown as NextRequest;

            const res = await route.POST(req, makeContext());
            assert.equal(res.status, 400, `${label}: expected HTTP 400`);
            assertWatchSecurityHeaders(res, label);
            assert.deepEqual(
              events,
              ['cancel', 'releaseLock'],
              `${label}: must cancel and releaseLock`
            );
          }

          // Prototype pollution of Object.prototype.done / value must never satisfy own-property read
          const protoDescDone = Object.getOwnPropertyDescriptor(
            Object.prototype,
            'done'
          );
          const protoDescValue = Object.getOwnPropertyDescriptor(
            Object.prototype,
            'value'
          );
          Object.defineProperty(Object.prototype, 'done', {
            value: true,
            configurable: true,
            writable: true,
          });
          Object.defineProperty(Object.prototype, 'value', {
            value: new TextEncoder().encode('{"watch":true}'),
            configurable: true,
            writable: true,
          });
          try {
            const events: string[] = [];
            const emptyStepReq = {
              headers: new Headers(),
              bodyUsed: false,
              body: {
                getReader() {
                  return {
                    async read() {
                      return {};
                    },
                    cancel() {
                      events.push('cancel');
                      return Promise.resolve();
                    },
                    releaseLock() {
                      events.push('releaseLock');
                    },
                  };
                },
              },
            } as unknown as NextRequest;
            const res = await route.POST(emptyStepReq, makeContext());
            assert.equal(res.status, 400);
            assert.deepEqual(events, ['cancel', 'releaseLock']);
          } finally {
            if (protoDescDone) {
              Object.defineProperty(Object.prototype, 'done', protoDescDone);
            } else {
              delete (Object.prototype as Record<string, unknown>).done;
            }
            if (protoDescValue) {
              Object.defineProperty(Object.prototype, 'value', protoDescValue);
            } else {
              delete (Object.prototype as Record<string, unknown>).value;
            }
          }

          // Invalid UTF-8 bytes fail closed with 400
          let readIndex = 0;
          const badUtf8Req = {
            headers: new Headers(),
            bodyUsed: false,
            body: {
              getReader() {
                return {
                  async read() {
                    if (readIndex === 0) {
                      readIndex += 1;
                      return { done: false, value: invalidUtf8 };
                    }
                    return { done: true, value: undefined };
                  },
                  cancel() {
                    return Promise.resolve();
                  },
                  releaseLock() {},
                };
              },
            },
          } as unknown as NextRequest;
          const badUtf8Res = await route.POST(badUtf8Req, makeContext());
          assert.equal(badUtf8Res.status, 400);
          assertWatchSecurityHeaders(badUtf8Res, 'invalid UTF-8 bytes 400');
        }
      );
    });

    it('validates rawContentLength strictly as /^\\d+$/ and enforces 400 vs 413', async () => {
      let cancelUnreadCalls = 0;
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () => makeSuccessWatchResult(),
          },
          fetchResponse: {
            cancelUnreadResponseBody: () => {
              cancelUnreadCalls += 1;
            },
          },
        },
        async (route) => {
          const invalidLengths: unknown[] = [
            '-1',
            '+10',
            '1e2',
            '1e5',
            '0x10',
            '10.5',
            '10, 10',
            '100abc',
            ' 100',
            '100 ',
            '   ',
            'NaN',
            'Infinity',
            '10\r\n',
            '0'.repeat(40),
            123,
            {},
          ];

          for (const badLen of invalidLengths) {
            const beforeCancel = cancelUnreadCalls;
            const req = {
              headers: {
                get(name: string) {
                  return name.toLowerCase() === 'content-length'
                    ? badLen
                    : null;
                },
              },
              bodyUsed: false,
              body: null,
              async text() {
                return '';
              },
            } as unknown as NextRequest;
            const res = await route.POST(req, makeContext());
            assert.equal(
              res.status,
              400,
              `Content-Length=${JSON.stringify(badLen)} must return 400`
            );
            assertWatchSecurityHeaders(
              res,
              `Content-Length=${JSON.stringify(badLen)}`
            );
            assert.equal(
              cancelUnreadCalls,
              beforeCancel + 1,
              `Content-Length=${JSON.stringify(badLen)} must cancel unread body`
            );
          }

          for (const largeLen of ['2049', '999999999999999999999999']) {
            const beforeCancel = cancelUnreadCalls;
            const req = {
              headers: {
                get(name: string) {
                  return name.toLowerCase() === 'content-length'
                    ? largeLen
                    : null;
                },
              },
              bodyUsed: false,
              body: null,
              async text() {
                return '';
              },
            } as unknown as NextRequest;
            const res = await route.POST(req, makeContext());
            assert.equal(
              res.status,
              413,
              `Content-Length=${largeLen} must return 413`
            );
            assertWatchSecurityHeaders(res, `Content-Length=${largeLen}`);
            assert.equal(cancelUnreadCalls, beforeCancel + 1);
          }

          // Strict digit Content-Length <= 2048 succeeds
          const okReq = makePostRequest(JSON.stringify({ watch: true }), {
            'content-type': 'application/json',
            'content-length': '14',
          });
          const okRes = await route.POST(okReq, makeContext());
          assert.equal(okRes.status, 200);
          assertWatchSecurityHeaders(okRes, 'valid Content-Length 14');
        }
      );
    });
  });

  describe('3. Timer .unref?.() guards on BODY_READ_TIMEOUT_MS timers', () => {
    it('calls .unref?.() on both stream-read and request.text() fallback timers and survives throwing .unref()', async () => {
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () => makeSuccessWatchResult(),
          },
        },
        async (route) => {
          const origSetTimeout = globalThis.setTimeout;
          const origClearTimeout = globalThis.clearTimeout;
          let unrefCalls = 0;
          let clearCalls = 0;
          let throwOnUnref = false;

          globalThis.setTimeout = ((
            fn: (...args: unknown[]) => void,
            ms?: number,
            ...args: unknown[]
          ) => {
            const realHandle = origSetTimeout(fn, ms, ...args);
            const wrapped = {
              unref() {
                unrefCalls += 1;
                if (throwOnUnref) {
                  throw new Error('unref boom');
                }
                realHandle.unref?.();
                return wrapped;
              },
              _real: realHandle,
            };
            return wrapped as unknown as ReturnType<typeof setTimeout>;
          }) as typeof setTimeout;

          globalThis.clearTimeout = ((
            handle?: ReturnType<typeof setTimeout>
          ) => {
            clearCalls += 1;
            const real = (handle as unknown as { _real?: NodeJS.Timeout })
              ?._real;
            origClearTimeout(real ?? (handle as NodeJS.Timeout));
          }) as typeof clearTimeout;

          try {
            // 1. Stream body read path
            const streamRes = await route.POST(
              makePostRequest(JSON.stringify({ watch: true })),
              makeContext()
            );
            assert.equal(streamRes.status, 200);
            assert.equal(unrefCalls, 1, 'stream timer must call .unref?.()');
            assert.equal(clearCalls, 1, 'stream timer must be cleared');

            // 2. request.text() fallback path
            const textReq = {
              headers: new Headers({ 'content-type': 'application/json' }),
              bodyUsed: false,
              body: null,
              async text() {
                return JSON.stringify({ watch: false });
              },
            } as unknown as NextRequest;
            const textRes = await route.POST(textReq, makeContext());
            assert.equal(textRes.status, 200);
            assert.equal(
              unrefCalls,
              2,
              'fallback text() timer must call .unref?.()'
            );
            assert.equal(
              clearCalls,
              2,
              'fallback text() timer must be cleared'
            );

            // 3. Throwing .unref() must not break request handling
            throwOnUnref = true;
            const resilientRes = await route.POST(
              makePostRequest(JSON.stringify({ watch: true })),
              makeContext()
            );
            assert.equal(resilientRes.status, 200);
            assert.equal(unrefCalls, 3);
            assert.equal(clearCalls, 3);
          } finally {
            globalThis.setTimeout = origSetTimeout;
            globalThis.clearTimeout = origClearTimeout;
          }
        }
      );
    });
  });

  describe('4. ensurePrivateNoStore guards (non-Response / throwing headers / invalid status)', () => {
    it('clones immutable headers and fails closed to 500 on non-Response or unreadable headers', async () => {
      // 1. Immutable headers.set throwing -> cloned NextResponse with security headers
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => {
              const res = NextResponse.json(
                { ok: false, error: 'Unauthorized' },
                { status: 401, headers: { 'X-Auth-Reason': 'expired' } }
              );
              const originalHeaders = res.headers;
              Object.defineProperty(res, 'headers', {
                configurable: true,
                get() {
                  return new Proxy(originalHeaders, {
                    get(target, prop) {
                      if (prop === 'set') {
                        return () => {
                          throw new TypeError('Headers are immutable');
                        };
                      }
                      const val = Reflect.get(target, prop, target);
                      return typeof val === 'function' ? val.bind(target) : val;
                    },
                  });
                },
              });
              return { ok: false, response: res };
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 401);
          assertWatchSecurityHeaders(res, 'cloned immutable 401 response');
          assert.equal(res.headers.get('x-auth-reason'), 'expired');
        }
      );

      // 2. Throwing response.headers getter -> sanitized 500
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => {
              const res = NextResponse.json(
                { ok: false, error: 'Unauthorized' },
                { status: 401 }
              );
              Object.defineProperty(res, 'headers', {
                configurable: true,
                get() {
                  throw new Error('secret-headers-getter-boom');
                },
              });
              return { ok: false, response: res };
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          await assertSanitized500(res, 'throwing headers getter 500', [
            'secret-headers-getter-boom',
          ]);
        }
      );

      // 3. Non-Response from rateLimitExceededResponse / payloadTooLargeResponse / jsonApiError -> sanitized 500
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () =>
              makeAllowedLimit({ allowed: false, remaining: 0 }),
          },
          apiHandler: {
            rateLimitExceededResponse: () => ({ status: 429 }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          await assertSanitized500(res, 'non-Response 429 helper');
        }
      );

      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
          },
          apiHandler: {
            payloadTooLargeResponse: () => null,
            jsonApiError: () => 'not-a-response',
          },
        },
        async (route) => {
          const tooLargeRes = await route.POST(
            makePostRequest('x'.repeat(2_049)),
            makeContext()
          );
          await assertSanitized500(tooLargeRes, 'non-Response 413 helper');

          const badJsonRes = await route.POST(
            makePostRequest('{broken'),
            makeContext()
          );
          await assertSanitized500(badJsonRes, 'non-Response 400 helper');
        }
      );
    });
  });

  describe('5. Auth, rate-limit, and toggleReviewRequestWatch result envelope validation', () => {
    it('fails closed with sanitized 500 on malformed auth envelopes', async () => {
      const badAuths: Array<{ label: string; value: unknown }> = [
        { label: 'null', value: null },
        { label: 'array', value: [] },
        { label: 'missing ok', value: { userId: USER_ID } },
        { label: 'non-boolean ok', value: { ok: 'yes', userId: USER_ID } },
        {
          label: 'own __proto__',
          value: JSON.parse(`{"__proto__":{},"ok":true,"userId":"${USER_ID}"}`),
        },
        {
          label: 'rejected non-Response',
          value: { ok: false, response: { status: 401 } },
        },
        {
          label: 'rejected 200 status Response',
          value: {
            ok: false,
            response: NextResponse.json({ ok: true }, { status: 200 }),
          },
        },
        { label: 'empty userId', value: makeAuthOk({ userId: '   ' }) },
        {
          label: 'control char userId',
          value: makeAuthOk({ userId: `${USER_ID}\n` }),
        },
        {
          label: 'lone surrogate userId',
          value: makeAuthOk({ userId: `${USER_ID}\uD800` }),
        },
        {
          label: 'overlong userId',
          value: makeAuthOk({ userId: 'a'.repeat(129) }),
        },
        { label: 'non-string email', value: makeAuthOk({ email: 42 }) },
        {
          label: 'control char email',
          value: makeAuthOk({ email: 'a@b.com\r\n' }),
        },
        {
          label: 'missing user',
          value: { ok: true, userId: USER_ID, email: null },
        },
        { label: 'null user', value: makeAuthOk({ user: null }) },
        { label: 'array user', value: makeAuthOk({ user: [] }) },
        {
          label: 'throwing ok getter',
          value: Object.defineProperty({}, 'ok', {
            enumerable: true,
            get() {
              throw new Error('auth ok getter boom');
            },
          }),
        },
      ];

      for (const { label, value } of badAuths) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => value,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            await assertSanitized500(res, `malformed auth (${label})`, [
              'auth ok getter boom',
            ]);
          }
        );
      }
    });

    it('validates limit envelope, clamps retryAfterSeconds, and sanitizes buildRateLimitHeaders(limit)', async () => {
      // Malformed limit envelopes -> 500
      for (const badLimit of [
        null,
        [],
        {},
        { allowed: 'true' },
        Object.defineProperty({ allowed: true }, 'remaining', {
          enumerable: true,
          get() {
            throw new Error('limit remaining getter boom');
          },
        }),
      ]) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestWatchRateLimit: () => badLimit,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            await assertSanitized500(res, 'malformed limit envelope', [
              'limit remaining getter boom',
            ]);
          }
        );
      }

      // Clamping retryAfterSeconds on 429: fractional, huge, negative/NaN, and resetAt fallback
      const retryCases: Array<{
        label: string;
        limitObj: Record<string, unknown>;
        expectedRetryAfter: string;
      }> = [
        {
          label: 'fractional 0.2 -> 1',
          limitObj: {
            allowed: false,
            limit: 30,
            remaining: 0,
            resetSeconds: 0.2,
            retryAfterSeconds: 0.2,
          },
          expectedRetryAfter: '1',
        },
        {
          label: 'huge 999999 -> 86400',
          limitObj: {
            allowed: false,
            limit: 30,
            remaining: 0,
            resetSeconds: 999_999,
            retryAfterSeconds: 999_999,
          },
          expectedRetryAfter: '86400',
        },
        {
          label: 'negative/NaN falls back to 60s window',
          limitObj: {
            allowed: false,
            limit: 30,
            remaining: 0,
            resetSeconds: Number.NaN,
            retryAfterSeconds: -5,
          },
          expectedRetryAfter: String(REVIEW_REQUEST_WATCH_WINDOW_SECONDS),
        },
        {
          label: 'resetAt epoch ms fallback',
          limitObj: {
            allowed: false,
            limit: 30,
            remaining: 0,
            resetAt: Date.now() + 25_000,
          },
          expectedRetryAfter: '25',
        },
      ];

      for (const { label, limitObj, expectedRetryAfter } of retryCases) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestWatchRateLimit: () => limitObj,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(res.status, 429, `${label}: expected HTTP 429`);
            assertWatchSecurityHeaders(res, label);
            assert.equal(
              res.headers.get('retry-after'),
              expectedRetryAfter,
              `${label}: Retry-After mismatch`
            );
            assert.equal(
              res.headers.get('ratelimit-limit'),
              '30',
              `${label}: RateLimit-Limit mismatch`
            );
            assert.equal(
              res.headers.get('ratelimit-policy'),
              '30;w=60',
              `${label}: 429 must emit canonical RateLimit-Policy`
            );
          }
        );
      }

      // Sanitizing hostile buildRateLimitHeaders(limit)
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () =>
              makeAllowedLimit({ limit: 30, remaining: 22, resetSeconds: 45 }),
            toggleReviewRequestWatch: async () => makeSuccessWatchResult(),
          },
          apiHandler: {
            buildRateLimitHeaders: () => ({
              'Cache-Control': 'public, max-age=3600',
              'Set-Cookie': 'evil=1',
              'Access-Control-Allow-Origin': 'https://attacker.test',
              'X-Crlf': 'bad\r\nInjected: yes',
              'RateLimit-Limit': 'bogus',
              'RateLimit-Remaining': '-99',
              'RateLimit-Reset': '9999999',
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 200);
          assertWatchSecurityHeaders(res, 'sanitized buildRateLimitHeaders');
          assert.equal(res.headers.get('set-cookie'), null);
          assert.equal(res.headers.get('x-crlf'), null);
          assert.equal(res.headers.get('injected'), null);
          assert.equal(res.headers.get('ratelimit-limit'), '30');
          assert.equal(res.headers.get('ratelimit-remaining'), '22');
          assert.equal(res.headers.get('ratelimit-reset'), '45');
        }
      );
    });

    it('clamps error result.status to 400..599, sanitizes error fields, and validates success fields', async () => {
      // Valid error status preserved, dirty error message sanitized
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () => ({
              ok: false,
              status: 404,
              code: 'NOT_FOUND',
              error: `Missing\u0000\r\n request \uD800${'x'.repeat(300)}`,
            }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 404);
          assertWatchSecurityHeaders(res, 'valid 404 service error');
          const json = (await res.json()) as {
            ok: boolean;
            code: string;
            error: string;
          };
          assert.equal(json.ok, false);
          assert.equal(json.code, 'NOT_FOUND');
          assert.ok(json.error.length > 0 && json.error.length <= 240);
          assert.equal(/\p{Cc}/u.test(json.error), false);
        }
      );

      // Out-of-range error statuses clamped/normalized to 500 (within 400..599)
      for (const badStatus of [
        200,
        204,
        302,
        399,
        600,
        999,
        0,
        -1,
        -0,
        404.5,
        Number.NaN,
        '503',
        undefined,
      ]) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
              toggleReviewRequestWatch: async () => ({
                ok: false,
                status: badStatus,
                code: 'BAD CODE!!',
                error: '',
              }),
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            assert.equal(
              res.status,
              500,
              `error status=${String(badStatus)} must clamp to 500`
            );
            assertWatchSecurityHeaders(
              res,
              `clamped status ${String(badStatus)}`
            );
            const json = (await res.json()) as {
              ok: boolean;
              code: string;
              error: string;
            };
            assert.equal(json.ok, false);
            assert.equal(json.code, 'INTERNAL_ERROR');
            assert.equal(
              json.error,
              'Unable to update watch status right now.'
            );
          }
        );
      }

      // Valid success with watcherCount: null
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () =>
              makeSuccessWatchResult({ watcherCount: null }),
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          assert.equal(res.status, 200);
          assertWatchSecurityHeaders(res, 'watcherCount null 200');
          assert.deepEqual(await res.json(), {
            ok: true,
            request_id: REQUEST_ID,
            watching: true,
            watcher_count: null,
          });
        }
      );

      // Invalid/malformed success results -> sanitized 500
      const malformedResults: Array<{ label: string; value: unknown }> = [
        { label: 'null', value: null },
        { label: 'array', value: [] },
        {
          label: 'own toJSON',
          value: makeSuccessWatchResult({ toJSON: () => ({ hacked: true }) }),
        },
        { label: 'missing ok', value: { requestId: REQUEST_ID } },
        {
          label: 'invalid UUID requestId',
          value: makeSuccessWatchResult({ requestId: 'not-a-uuid' }),
        },
        {
          label: 'mismatched UUID requestId',
          value: makeSuccessWatchResult({ requestId: OTHER_REQUEST_ID }),
        },
        {
          label: 'non-boolean watching',
          value: makeSuccessWatchResult({ watching: 'true' }),
        },
        {
          label: 'negative watcherCount',
          value: makeSuccessWatchResult({ watcherCount: -1 }),
        },
        {
          label: 'negative zero watcherCount',
          value: makeSuccessWatchResult({ watcherCount: -0 }),
        },
        {
          label: 'float watcherCount',
          value: makeSuccessWatchResult({ watcherCount: 1.5 }),
        },
        {
          label: 'NaN watcherCount',
          value: makeSuccessWatchResult({ watcherCount: Number.NaN }),
        },
        {
          label: 'Infinity watcherCount',
          value: makeSuccessWatchResult({
            watcherCount: Number.POSITIVE_INFINITY,
          }),
        },
        {
          label: 'string watcherCount',
          value: makeSuccessWatchResult({ watcherCount: '3' }),
        },
        {
          label: 'missing watcherCount',
          value: { ok: true, requestId: REQUEST_ID, watching: true },
        },
      ];

      for (const { label, value } of malformedResults) {
        await withStubbedRouteDeps(
          {
            reviewRequests: {
              authenticateReviewRequestUser: async () => makeAuthOk(),
              checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
              toggleReviewRequestWatch: async () => value,
            },
          },
          async (route) => {
            const res = await route.POST(makePostRequest(), makeContext());
            await assertSanitized500(res, `malformed result (${label})`);
          }
        );
      }
    });
  });

  describe('6. Unsafe JSON keys, throwing log.error, and Option A transport error parity', () => {
    it('rejects __proto__, constructor, prototype (top-level, nested, case-variants, deep nesting) with 400', async () => {
      let toggleCalled = false;
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => makeAuthOk(),
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
            toggleReviewRequestWatch: async () => {
              toggleCalled = true;
              return makeSuccessWatchResult();
            },
          },
        },
        async (route) => {
          const unsafeBodies = [
            '{"__proto__":{"polluted":true},"watch":true}',
            '{"constructor":{"prototype":{"polluted":true}},"watch":true}',
            '{"prototype":{"polluted":true},"watch":true}',
            '{"__PROTO__":{"polluted":true}}',
            '{"Constructor":{}}',
            '{"nested":{"__proto__":{"x":1}},"watch":true}',
            '{"arr":[{"constructor":{}}],"watch":true}',
            '{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":{"i":{}}}}}}}}}}',
          ];

          for (const rawJson of unsafeBodies) {
            const res = await route.POST(
              makePostRequest(rawJson),
              makeContext()
            );
            assert.equal(
              res.status,
              400,
              `must reject unsafe JSON: ${rawJson}`
            );
            assertWatchSecurityHeaders(res, `unsafe JSON ${rawJson}`);
            assert.equal(
              res.headers.get('ratelimit-limit'),
              String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
            );
            const json = (await res.json()) as { ok: boolean; error: string };
            assert.equal(json.ok, false);
            assert.equal(json.error, 'Invalid JSON body.');
          }
          assert.equal(
            toggleCalled,
            false,
            'toggleReviewRequestWatch must never be called on unsafe JSON body'
          );

          // Non-boolean watch returns specific 400 error message with security headers
          const nonBoolRes = await route.POST(
            makePostRequest(JSON.stringify({ watch: 'yes' })),
            makeContext()
          );
          assert.equal(nonBoolRes.status, 400);
          assertWatchSecurityHeaders(nonBoolRes, 'non-boolean watch 400');
          assert.deepEqual(await nonBoolRes.json(), {
            ok: false,
            error: 'watch must be a boolean when provided.',
          });
        }
      );
    });

    it('returns sanitized 500 with full security headers even when log.error and serializeError throw in POST catch', async () => {
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () => {
              throw new Error('secret-post-auth-crash-5596');
            },
          },
          logger: {
            createLogger: () => ({
              warn() {},
              error() {
                throw new Error('log.error exploded');
              },
              info() {},
              debug() {},
            }),
            serializeError: () => {
              throw new Error('serializeError exploded');
            },
          },
        },
        async (route) => {
          const res = await route.POST(makePostRequest(), makeContext());
          await assertSanitized500(res, 'POST catch with throwing logger', [
            'secret-post-auth-crash-5596',
            'log.error exploded',
            'serializeError exploded',
          ]);
          assert.equal(
            res.headers.get('ratelimit-limit'),
            String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
          );
        }
      );
    });

    it('preserves Option A / #4083 transport error parity (mid-read stream & text() throws -> sanitized 500)', async () => {
      await withStubbedRouteDeps(
        {
          reviewRequests: {
            authenticateReviewRequestUser: async () =>
              makeAuthOk() as unknown as AuthenticatedRateRequest,
            checkReviewRequestWatchRateLimit: () => makeAllowedLimit(),
          },
        },
        async (route) => {
          const events: string[] = [];
          const streamThrowReq = {
            headers: new Headers({ 'content-type': 'application/json' }),
            bodyUsed: false,
            body: {
              getReader() {
                return {
                  async read() {
                    throw new Error('ECONNRESET secret-mid-read-5596');
                  },
                  cancel() {
                    events.push('cancel');
                    return Promise.resolve();
                  },
                  releaseLock() {
                    events.push('releaseLock');
                  },
                };
              },
            },
          } as unknown as NextRequest;

          const streamRes = await route.POST(streamThrowReq, makeContext());
          await assertSanitized500(streamRes, 'mid-read transport throw', [
            'secret-mid-read-5596',
          ]);
          assert.equal(
            streamRes.headers.get('ratelimit-limit'),
            String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
          );
          assert.deepEqual(events, ['cancel', 'releaseLock']);

          const textThrowReq = {
            headers: new Headers(),
            bodyUsed: false,
            body: null,
            async text() {
              throw new Error('ECONNRESET secret-text-read-5596');
            },
          } as unknown as NextRequest;

          const textRes = await route.POST(textThrowReq, makeContext());
          await assertSanitized500(textRes, 'fallback text() transport throw', [
            'secret-text-read-5596',
          ]);
          assert.equal(
            textRes.headers.get('ratelimit-limit'),
            String(REVIEW_REQUEST_WATCH_RATE_LIMIT)
          );
        }
      );
    });
  });
});
