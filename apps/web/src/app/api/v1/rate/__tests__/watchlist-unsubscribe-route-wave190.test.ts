import assert from 'node:assert/strict';
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { signAlertUnsubscribeToken } from '@/lib/alert-unsubscribe-token';
import { unsubscribePostRateLimiter } from '@/lib/alert-unsubscribe-webhook';
import { RateDataUnavailableError } from '@/lib/rate-api';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import * as unsubscribeRoute from '../watchlist/unsubscribe/route';

const BASE_URL = 'https://rate.vn/api/v1/rate/watchlist/unsubscribe';
const TEST_SECRET = ['0123456789abcdef', 'fedcba9876543210'].join('');
const STUB_RESEND_KEY = ['resend', 'wave190', 'fixture', 'key'].join('-');
const STUB_RESEND_AUDIENCE = 'aud_wave190_test';
const WEBHOOK_URL = 'https://hooks.example.com/rate-watchlist-unsub-w190';

let ipSeq = 1;
function nextIp(): string {
  ipSeq += 1;
  const octet3 = 190 + (Math.floor(ipSeq / 200) % 50);
  const octet4 = (ipSeq % 200) + 10;
  return `198.51.${octet3}.${octet4}`;
}

function makeLiveToken(): string {
  const nowSec = Math.floor(Date.now() / 1000);
  return signAlertUnsubscribeToken(
    {
      aid: '11111111-2222-4333-8444-555555555555',
      email: 'wave190-buyer@example.com',
      mid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      iat: nowSec - 60,
      exp: nowSec + 3600,
    },
    TEST_SECRET
  );
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeSizedUrl(
  baseUrl: string,
  targetLength: number,
  extraQuery = ''
): string {
  const prefix = extraQuery
    ? `${baseUrl}?${extraQuery}&pad=`
    : `${baseUrl}?pad=`;
  const padLen = targetLength - prefix.length;
  assert.ok(padLen >= 0, 'targetLength too small for prefix');
  const url = `${prefix}${'a'.repeat(padLen)}`;
  assert.equal(url.length, targetLength);
  return url;
}

function makeOneClickPost(
  token: string,
  options: {
    readonly url?: string;
    readonly ip?: string;
    readonly extraHeaders?: Record<string, string>;
    readonly body?: string;
  } = {}
): NextRequest {
  const targetUrl =
    options.url ?? `${BASE_URL}?token=${encodeURIComponent(token)}`;
  return new NextRequest(targetUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': options.ip ?? nextIp(),
      ...options.extraHeaders,
    },
    body: options.body ?? 'List-Unsubscribe=One-Click',
  });
}

function makeSameOriginJsonPost(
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
      origin: 'https://rate.vn',
      host: 'rate.vn',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-for': options.ip ?? nextIp(),
      ...options.extraHeaders,
    },
    body,
  });
}

function assertNoStoreAndNosniff(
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
}

function assertPostRateLimitHeaders(
  res: Response,
  expectedStatus: number,
  label: string,
  expectedRemaining?: number
): void {
  assertNoStoreAndNosniff(res, expectedStatus, label);
  assert.equal(
    res.headers.get('ratelimit-limit'),
    '20',
    `${label}: expected RateLimit-Limit: 20`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    '20;w=60',
    `${label}: expected RateLimit-Policy: 20;w=60`
  );
  const remaining = Number(res.headers.get('ratelimit-remaining'));
  assert.ok(
    Number.isInteger(remaining) && remaining >= 0 && remaining <= 20,
    `${label}: invalid RateLimit-Remaining (${res.headers.get('ratelimit-remaining')})`
  );
  if (expectedRemaining !== undefined) {
    assert.equal(
      remaining,
      expectedRemaining,
      `${label}: unexpected RateLimit-Remaining`
    );
  }
  const reset = Number(res.headers.get('ratelimit-reset'));
  assert.ok(
    Number.isInteger(reset) && reset >= 1 && reset <= 60,
    `${label}: invalid RateLimit-Reset (${res.headers.get('ratelimit-reset')})`
  );
}

interface UnsubscribeRouteStubs {
  tokenLib?: Record<string, unknown>;
  webhookLib?: Record<string, unknown>;
  isrGuards?: Record<string, unknown>;
  nextServer?: Record<string, unknown>;
}

async function withStubbedUnsubscribeRoute(
  stubs: UnsubscribeRouteStubs,
  fn: (route: typeof unsubscribeRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../watchlist/unsubscribe/route');
  const realTokenLib = require('@/lib/alert-unsubscribe-token') as Record<
    string,
    unknown
  >;
  const realWebhookLib = require('@/lib/alert-unsubscribe-webhook') as Record<
    string,
    unknown
  >;
  const realIsrGuards = require('@/lib/isr-guards') as Record<string, unknown>;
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
    if (req === '@/lib/alert-unsubscribe-token' && stubs.tokenLib) {
      return { ...realTokenLib, ...stubs.tokenLib };
    }
    if (req === '@/lib/alert-unsubscribe-webhook' && stubs.webhookLib) {
      return { ...realWebhookLib, ...stubs.webhookLib };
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
    const isolated = require(routePath) as typeof unsubscribeRoute;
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

function toNullProtoDescriptor(desc: PropertyDescriptor): PropertyDescriptor {
  const out = Object.create(null) as PropertyDescriptor;
  if ('value' in desc) out.value = desc.value;
  if ('writable' in desc) out.writable = desc.writable;
  if ('get' in desc) out.get = desc.get;
  if ('set' in desc) out.set = desc.set;
  if ('enumerable' in desc) out.enumerable = desc.enumerable;
  if ('configurable' in desc) out.configurable = desc.configurable;
  return out;
}

async function withPollutedObjectProto(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<void>
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(entries);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const prepared = new Map<string, PropertyDescriptor>();
  for (const key of keys) {
    const prev = Object.getOwnPropertyDescriptor(proto, key);
    saved.set(key, prev ? toNullProtoDescriptor(prev) : undefined);
    prepared.set(key, toNullProtoDescriptor(entries[key]!));
  }
  for (const key of keys) {
    Object.defineProperty(proto, key, prepared.get(key)!);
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

describe('Wave 190: /api/v1/rate/watchlist/unsubscribe URL bounds, check() rate-limit, nosniff, and 503 classification (DOS/Rate#5935)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'RATE_ALERT_UNSUBSCRIBE_SECRET',
    'RESEND_API_KEY',
    'RESEND_AUDIENCE_ID',
    'RATE_UNSUBSCRIBE_WEBHOOK_URL',
    'APP_PUBLIC_URL',
    'VERCEL',
    'VERCEL_URL',
    'VERCEL_BRANCH_URL',
  ] as const;

  let origFetch: typeof globalThis.fetch;
  let origDnsLookup: typeof dns.promises.lookup;
  let origConsoleError: typeof console.error;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    origFetch = globalThis.fetch;
    origDnsLookup = dns.promises.lookup;
    origConsoleError = console.error;
    console.error = () => {};

    process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = TEST_SECRET;
    process.env.APP_PUBLIC_URL = 'https://rate.vn';
    process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_AUDIENCE_ID;
    delete process.env.VERCEL;
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_BRANCH_URL;

    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    dns.promises.lookup = (async () => [
      { address: '93.184.216.34', family: 4 },
    ]) as unknown as typeof dns.promises.lookup;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
      })) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dns.promises.lookup = origDnsLookup;
    console.error = origConsoleError;
    unsubscribePostRateLimiter.pruneExpired(Date.now() + 120_000);
    for (const key of ENV_KEYS) {
      const prev = savedEnv[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  it('enforces static invariants: strict App Router exports, zero en/em-dashes, .check(), nosniff, and policy headers', () => {
    assert.deepEqual(Object.keys(unsubscribeRoute).sort(), [
      'GET',
      'OPTIONS',
      'POST',
    ]);

    const here = dirname(fileURLToPath(import.meta.url));
    const routeSrc = readFileSync(
      join(here, '..', 'watchlist', 'unsubscribe', 'route.ts'),
      'utf8'
    );
    const testSrc = readFileSync(
      join(here, 'watchlist-unsubscribe-route-wave190.test.ts'),
      'utf8'
    );

    assert.equal(/[\u2013\u2014]/.test(routeSrc), false);
    assert.equal(/[\u2013\u2014]/.test(testSrc), false);
    assert.match(routeSrc, /'X-Content-Type-Options':\s*'nosniff'/);
    assert.match(routeSrc, /buildPublicPolicyRateLimitHeaders\(/);
    assert.match(routeSrc, /buildRateLimitHeaders\(/);
    assert.match(routeSrc, /unsubscribePostRateLimiter\.check\(/);
    assert.equal(
      routeSrc.includes('unsubscribePostRateLimiter.allow('),
      false,
      'POST must use .check() instead of .allow()'
    );
    assert.match(routeSrc, /isRateDataUnavailableError\(/);
  });

  describe('1. OPTIONS 204 and GET 303 nosniff + baseline policy + null-proto invariants', () => {
    it('OPTIONS emits 204 with Allow, no-store, nosniff, baseline policy headers, and null-proto init/headers', async () => {
      const captured: Array<{
        readonly initProto: unknown;
        readonly headersProto: unknown;
      }> = [];

      class CapturingNextResponse extends NextResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init);
          captured.push({
            initProto: init ? Object.getPrototypeOf(init) : undefined,
            headersProto:
              init?.headers && typeof init.headers === 'object'
                ? Object.getPrototypeOf(init.headers)
                : undefined,
          });
        }
      }

      await withPollutedObjectProto(
        {
          status: { value: 200, configurable: true, writable: true },
          'Cache-Control': {
            value: 'public, max-age=3600',
            configurable: true,
            writable: true,
          },
          'X-Content-Type-Options': {
            value: 'sniff',
            configurable: true,
            writable: true,
          },
          'RateLimit-Policy': {
            value: '999;w=1',
            configurable: true,
            writable: true,
          },
        },
        async () => {
          await withStubbedUnsubscribeRoute(
            { nextServer: { NextResponse: CapturingNextResponse } },
            async (route) => {
              const res = await route.OPTIONS();
              assertPostRateLimitHeaders(res, 204, 'OPTIONS 204', 20);
              assert.equal(res.headers.get('allow'), 'GET, POST, OPTIONS');
              assert.equal(res.headers.get('ratelimit-reset'), '60');
              assert.equal(captured.length, 1);
              assert.equal(captured[0]?.initProto, null);
              assert.equal(captured[0]?.headersProto, null);
            }
          );
        }
      );
    });

    it('GET 303 redirect emits nosniff + no-store, reads request.url once, and never calls fetch', async () => {
      const token = makeLiveToken();
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      }) as typeof fetch;

      let urlReadCount = 0;
      const toctouReq = {
        get url() {
          urlReadCount += 1;
          return urlReadCount === 1
            ? `${BASE_URL}?token=${encodeURIComponent(token)}&locale=vi`
            : 'https://evil.example/hijack';
        },
        headers: new Headers(),
      } as unknown as NextRequest;

      const res = await unsubscribeRoute.GET(toctouReq);
      assertNoStoreAndNosniff(res, 303, 'GET 303 redirect');
      assert.equal(
        res.headers.get('location'),
        `https://rate.vn/vi/watchlist?unsubscribe=${encodeURIComponent(token)}`
      );
      assert.equal(urlReadCount, 1, 'request.url must be read exactly once');
      assert.equal(fetchCalls, 0, 'GET must remain RFC 8058 scanner-safe');
    });
  });

  describe('2. Fail-fast request URL and query bounds validation in GET and POST', () => {
    it('rejects non-string, throwing, write-only, revoked-Proxy, oversized, >64-param, control-char, and lone-surrogate URLs in GET with 400 MALFORMED_TOKEN', async () => {
      delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      }) as typeof fetch;

      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const invalidRequests: Array<[string, unknown]> = [
        ['null request', null],
        ['undefined request', undefined],
        ['array request', []],
        ['missing url property', { headers: new Headers() }],
        ['non-string number url', { url: 123, headers: new Headers() }],
        ['non-string null url', { url: null, headers: new Headers() }],
        [
          'coercible object url',
          {
            url: { toString: () => `${BASE_URL}?token=abc` },
            headers: new Headers(),
          },
        ],
        [
          'throwing url getter',
          {
            get url() {
              throw new Error('url getter exploded');
            },
            headers: new Headers(),
          },
        ],
        [
          'write-only url setter',
          Object.defineProperty({ headers: new Headers() }, 'url', {
            enumerable: true,
            set() {},
          }),
        ],
        ['revoked Proxy request', makeRevokedProxy({ url: BASE_URL })],
        ['empty url', { url: '', headers: new Headers() }],
        ['whitespace-only url', { url: '   ', headers: new Headers() }],
        [
          'protocol-relative url',
          { url: '//evil.example/unsub', headers: new Headers() },
        ],
        [
          'backslash-prefixed url',
          { url: '/\\evil.example/unsub', headers: new Headers() },
        ],
        [
          'non-http scheme',
          { url: 'ftp://rate.vn/unsub', headers: new Headers() },
        ],
        [
          'javascript scheme',
          { url: 'javascript:alert(1)', headers: new Headers() },
        ],
        [
          'oversized url (8193 chars)',
          new NextRequest(makeSizedUrl(BASE_URL, 8_193)),
        ],
        ['65 query params', new NextRequest(`${BASE_URL}?${params65}`)],
        [
          'raw NUL control char in url',
          { url: `${BASE_URL}?token=abc\u0000def`, headers: new Headers() },
        ],
        [
          'raw LF control char in url',
          { url: `${BASE_URL}?token=abc\ndef`, headers: new Headers() },
        ],
        [
          'raw DEL control char in url',
          { url: `${BASE_URL}?token=abc\u007fdef`, headers: new Headers() },
        ],
        [
          'percent-encoded NUL in query value',
          new NextRequest(`${BASE_URL}?token=abc%00def`),
        ],
        [
          'percent-encoded LF in query key',
          new NextRequest(`${BASE_URL}?bad%0akey=1`),
        ],
        [
          'raw leading lone surrogate in url',
          { url: `${BASE_URL}?token=\ud800abc`, headers: new Headers() },
        ],
        [
          'raw trailing lone surrogate in url',
          { url: `${BASE_URL}?token=abc\udfff`, headers: new Headers() },
        ],
      ];

      for (const [label, req] of invalidRequests) {
        const res = await unsubscribeRoute.GET(req as NextRequest);
        assertNoStoreAndNosniff(res, 400, `GET invalid url (${label})`);
        const body = (await res.json()) as {
          ok: boolean;
          code: string;
          error: string;
        };
        assert.deepEqual(body, {
          ok: false,
          code: 'MALFORMED_TOKEN',
          error: 'Malformed request URL',
        });
      }

      // Polluted Object.prototype.url must never satisfy missing request.url
      await withPollutedObjectProto(
        {
          url: {
            value: `${BASE_URL}?token=abc`,
            configurable: true,
            writable: true,
          },
        },
        async () => {
          const res = await unsubscribeRoute.GET({
            headers: new Headers(),
          } as unknown as NextRequest);
          assertNoStoreAndNosniff(
            res,
            400,
            'GET polluted Object.prototype.url'
          );
          assert.equal(
            ((await res.json()) as { code?: string }).code,
            'MALFORMED_TOKEN'
          );
        }
      );

      assert.equal(fetchCalls, 0);
    });

    it('accepts exact boundary URL length (8,192) and 64 query params in both GET and POST', async () => {
      const token = makeLiveToken();
      const url8192 = makeSizedUrl(
        BASE_URL,
        8_192,
        `token=${encodeURIComponent(token)}`
      );
      const params63 = Array.from({ length: 63 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      const url64Params = `${BASE_URL}?token=${encodeURIComponent(token)}&${params63}`;

      const get8192 = await unsubscribeRoute.GET(new NextRequest(url8192));
      assertNoStoreAndNosniff(get8192, 303, 'GET 8192 boundary');

      const get64 = await unsubscribeRoute.GET(new NextRequest(url64Params));
      assertNoStoreAndNosniff(get64, 303, 'GET 64-param boundary');

      const post8192 = await unsubscribeRoute.POST(
        makeOneClickPost(token, { url: url8192 })
      );
      assertPostRateLimitHeaders(post8192, 200, 'POST 8192 boundary', 19);

      const post64 = await unsubscribeRoute.POST(
        makeOneClickPost(token, { url: url64Params })
      );
      assertPostRateLimitHeaders(post64, 200, 'POST 64-param boundary', 19);
    });

    it('rejects malformed/oversized/>64-param/control-char/lone-surrogate URLs in POST fail-fast before rate-limiting or body reading', async () => {
      const token = makeLiveToken();
      const sharedIp = nextIp();
      const params65 = Array.from({ length: 65 }, (_, i) => `k${i}=1`).join(
        '&'
      );
      let bodyReadAttempted = false;

      const makeGuardedReq = (rawUrl: unknown) =>
        ({
          url: rawUrl,
          method: 'POST',
          headers: new Headers({
            'content-type': 'application/json',
            origin: 'https://rate.vn',
            host: 'rate.vn',
            'sec-fetch-site': 'same-origin',
            'x-forwarded-for': sharedIp,
          }),
          get body() {
            bodyReadAttempted = true;
            throw new Error('body must not be read on invalid URL');
          },
        }) as unknown as NextRequest;

      const invalidCases: Array<[string, NextRequest]> = [
        ['non-string url', makeGuardedReq(42)],
        [
          'throwing url getter',
          {
            get url() {
              throw new Error('POST url getter threw');
            },
            headers: new Headers({ 'x-forwarded-for': sharedIp }),
            get body() {
              bodyReadAttempted = true;
              return null;
            },
          } as unknown as NextRequest,
        ],
        ['8193-char url', makeGuardedReq(makeSizedUrl(BASE_URL, 8_193))],
        ['65 query params', makeGuardedReq(`${BASE_URL}?${params65}`)],
        ['raw control char', makeGuardedReq(`${BASE_URL}?token=a\u0007b`)],
        [
          'percent-encoded control char',
          makeGuardedReq(`${BASE_URL}?token=a%00b`),
        ],
        ['lone surrogate', makeGuardedReq(`${BASE_URL}?token=a\ud800b`)],
      ];

      // Repeat >20 invalid URLs from the same IP to prove they never charge the limiter
      for (let round = 0; round < 3; round += 1) {
        for (const [label, req] of invalidCases) {
          const res = await unsubscribeRoute.POST(req);
          assertPostRateLimitHeaders(
            res,
            400,
            `POST invalid url (${label}, round ${round})`,
            20
          );
          assert.deepEqual(await res.json(), {
            ok: false,
            code: 'MALFORMED_TOKEN',
            error: 'Malformed request URL',
          });
        }
      }

      assert.equal(
        bodyReadAttempted,
        false,
        'POST must reject invalid URLs before touching request.body'
      );

      // First valid request from the same IP still sees remaining=19 (full quota untouched)
      const validRes = await unsubscribeRoute.POST(
        makeSameOriginJsonPost(JSON.stringify({ token }), { ip: sharedIp })
      );
      assertPostRateLimitHeaders(
        validRes,
        200,
        'POST first valid request after rejected URLs',
        19
      );
    });
  });

  describe('3. POST .check() live RateLimit-* / RateLimit-Policy headers across post-limiter statuses and 429', () => {
    it('emits live decrementing RateLimit-* and RateLimit-Policy headers across 200, 400, 403, 413, 502, and 503', async () => {
      const token = makeLiveToken();
      const ip = nextIp();

      // 1st request -> 200 (remaining 19)
      const res200 = await unsubscribeRoute.POST(
        makeOneClickPost(token, { ip })
      );
      assertPostRateLimitHeaders(res200, 200, 'POST 200', 19);

      // 2nd request -> 400 INVALID_TOKEN (remaining 18)
      const res400Token = await unsubscribeRoute.POST(
        makeSameOriginJsonPost(JSON.stringify({ token: 'bad-token' }), { ip })
      );
      assertPostRateLimitHeaders(res400Token, 400, 'POST 400 bad token', 18);

      // 3rd request -> 400 UNSUPPORTED_CONTENT_TYPE (remaining 17)
      const res400Ct = await unsubscribeRoute.POST(
        new NextRequest(BASE_URL, {
          method: 'POST',
          headers: {
            'content-type': 'text/plain',
            'x-forwarded-for': ip,
          },
          body: 'hello',
        })
      );
      assertPostRateLimitHeaders(res400Ct, 400, 'POST 400 content-type', 17);

      // 4th request -> 403 CROSS_SITE (remaining 16)
      const res403 = await unsubscribeRoute.POST(
        makeSameOriginJsonPost(JSON.stringify({ token }), {
          ip,
          extraHeaders: { origin: 'https://evil.example' },
        })
      );
      assertPostRateLimitHeaders(res403, 403, 'POST 403 cross-site', 16);

      // 5th request -> 413 PAYLOAD_TOO_LARGE on JSON (remaining 15)
      const res413Json = await unsubscribeRoute.POST(
        makeSameOriginJsonPost(JSON.stringify({ token: 'a'.repeat(5_000) }), {
          ip,
        })
      );
      assertPostRateLimitHeaders(res413Json, 413, 'POST 413 JSON', 15);
      assert.equal(
        ((await res413Json.json()) as { code?: string }).code,
        'PAYLOAD_TOO_LARGE'
      );

      // 6th request -> 413 PAYLOAD_TOO_LARGE on form (remaining 14)
      const res413Form = await unsubscribeRoute.POST(
        makeOneClickPost(token, {
          ip,
          body: `List-Unsubscribe=One-Click&pad=${'x'.repeat(5_000)}`,
        })
      );
      assertPostRateLimitHeaders(res413Form, 413, 'POST 413 form', 14);

      // 7th request -> 502 PERSIST_FAILED on upstream non-2xx (remaining 13)
      globalThis.fetch = (async () =>
        new Response(null, { status: 500 })) as typeof fetch;
      const res502Fetch = await unsubscribeRoute.POST(
        makeOneClickPost(token, { ip })
      );
      assertPostRateLimitHeaders(res502Fetch, 502, 'POST 502 fetch', 13);

      // 8th request -> 502 PERSIST_FAILED on DNS error (remaining 12)
      dns.promises.lookup = (async () => {
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      }) as unknown as typeof dns.promises.lookup;
      const res502Dns = await unsubscribeRoute.POST(
        makeOneClickPost(token, { ip })
      );
      assertPostRateLimitHeaders(res502Dns, 502, 'POST 502 DNS', 12);

      // 9th request -> 503 UNSUBSCRIBE_BACKEND_UNCONFIGURED on private IP rebind (remaining 11)
      dns.promises.lookup = (async () => [
        { address: '169.254.169.254', family: 4 },
      ]) as unknown as typeof dns.promises.lookup;
      const res503PrivateIp = await unsubscribeRoute.POST(
        makeOneClickPost(token, { ip })
      );
      assertPostRateLimitHeaders(
        res503PrivateIp,
        503,
        'POST 503 private IP',
        11
      );

      // 10th request -> 503 UNSUBSCRIBE_BACKEND_UNCONFIGURED on missing persistence (remaining 10)
      delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
      const res503NoPersist = await unsubscribeRoute.POST(
        makeOneClickPost(token, { ip })
      );
      assertPostRateLimitHeaders(
        res503NoPersist,
        503,
        'POST 503 no persistence',
        10
      );

      // 11th request -> 503 UNSUBSCRIBE_BACKEND_UNCONFIGURED on missing secret (remaining 9)
      delete process.env.RATE_ALERT_UNSUBSCRIBE_SECRET;
      const res503NoSecret = await unsubscribeRoute.POST(
        makeOneClickPost(token, { ip })
      );
      assertPostRateLimitHeaders(res503NoSecret, 503, 'POST 503 no secret', 9);
    });

    it('emits dynamic resetSeconds, Retry-After, RateLimit-*, RateLimit-Policy, and nosniff on 429', async () => {
      const token = makeLiveToken();
      const ip = nextIp();
      const origNow = Date.now;
      let fakeNow = origNow();
      Date.now = () => fakeNow;

      try {
        // Exhaust 20 requests at t = 0
        for (let i = 0; i < 20; i += 1) {
          const res = await unsubscribeRoute.POST(
            makeOneClickPost(token, { ip })
          );
          assertPostRateLimitHeaders(
            res,
            200,
            `POST allowed #${i + 1}`,
            19 - i
          );
          assert.equal(res.headers.get('ratelimit-reset'), '60');
        }

        // Advance 25 seconds mid-window -> remaining window is 35s
        fakeNow += 25_000;
        const limitedRes = await unsubscribeRoute.POST(
          makeOneClickPost(token, { ip })
        );
        assertPostRateLimitHeaders(limitedRes, 429, 'POST 429 mid-window', 0);
        assert.equal(limitedRes.headers.get('ratelimit-reset'), '35');
        assert.equal(limitedRes.headers.get('retry-after'), '35');
        const expose =
          limitedRes.headers.get('access-control-expose-headers') ?? '';
        assert.ok(expose.includes('Retry-After'));
        assert.ok(expose.includes('RateLimit-Limit'));
        assert.ok(expose.includes('RateLimit-Remaining'));
        assert.ok(expose.includes('RateLimit-Reset'));
        assert.ok(expose.includes('RateLimit-Policy'));
        assert.deepEqual(await limitedRes.json(), {
          ok: false,
          code: 'RATE_LIMIT_EXCEEDED',
          error:
            'Rate limit exceeded. Maximum 20 unsubscribe requests per minute.',
        });

        // Verify OpenAPI 429 header spec matches runtime headers (DOS/Rate#6501)
        const spec = buildRateOpenApiSpec('https://rate.vn');
        const openapi429 =
          spec.paths['/api/v1/rate/watchlist/unsubscribe']?.post?.responses[
            '429'
          ];
        assert.ok(openapi429);
        assert.equal(
          openapi429.headers?.['Cache-Control']?.schema?.example,
          limitedRes.headers.get('cache-control')
        );
        assert.equal(
          openapi429.headers?.['RateLimit-Policy']?.schema?.example,
          limitedRes.headers.get('ratelimit-policy')
        );
        assert.equal(
          String(openapi429.headers?.['RateLimit-Limit']?.schema?.example),
          limitedRes.headers.get('ratelimit-limit')
        );
        assert.equal(
          String(openapi429.headers?.['RateLimit-Remaining']?.schema?.example),
          limitedRes.headers.get('ratelimit-remaining')
        );
        assert.equal(openapi429.headers?.['Retry-After']?.schema?.example, 60);
        assert.equal(
          openapi429.headers?.['RateLimit-Reset']?.schema?.example,
          60
        );
      } finally {
        Date.now = origNow;
      }
    });
  });

  describe('4. Transient network/upstream error classification (503) vs fail-closed 500 in GET and POST outer catch', () => {
    it('classifies transient network/upstream errors in GET and POST outer catch as 503 SERVICE_UNAVAILABLE', async () => {
      const token = makeLiveToken();
      const cyclicTransient: Record<string, unknown> = {
        code: 'ECONNRESET',
        message: 'socket hang up',
      };
      cyclicTransient.cause = cyclicTransient;

      const depth3Cause = new Error('layer 0', {
        cause: new Error('layer 1', {
          cause: new Error('layer 2', {
            cause: Object.assign(new Error('layer 3'), {
              code: 'ETIMEDOUT',
            }),
          }),
        }),
      });

      const transientErrors: Array<[string, unknown]> = [
        [
          'RateDataUnavailableError instance',
          new RateDataUnavailableError('unsubscribe', {
            message: 'PGRST002 schema cache unavailable',
          }),
        ],
        [
          'cross-realm plain RateDataUnavailableError',
          { name: 'RateDataUnavailableError', message: 'upstream unavailable' },
        ],
        [
          'null-proto RateDataUnavailableError',
          Object.assign(Object.create(null) as Record<string, unknown>, {
            name: 'RateDataUnavailableError',
            message: 'upstream unavailable',
          }),
        ],
        [
          'AbortError Error',
          Object.assign(new Error('aborted'), { name: 'AbortError' }),
        ],
        ['AbortError DOMException', new DOMException('aborted', 'AbortError')],
        [
          'TimeoutError Error',
          Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
        ],
        [
          'TimeoutError DOMException',
          new DOMException('timed out', 'TimeoutError'),
        ],
        [
          'ECONNRESET code',
          Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
        ],
        [
          'ETIMEDOUT code',
          Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
        ],
        [
          'ENOTFOUND code',
          Object.assign(new Error('dns failed'), { code: 'ENOTFOUND' }),
        ],
        [
          'ECONNREFUSED code',
          Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
        ],
        [
          'UND_ERR_CONNECT_TIMEOUT code',
          Object.assign(new Error('connect timeout'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        ],
        [
          'UND_ERR_SOCKET code',
          Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }),
        ],
        [
          'UND_ERR_CLOSED code',
          Object.assign(new Error('pool closed'), { code: 'UND_ERR_CLOSED' }),
        ],
        [
          'PGRST000 connection failed',
          { code: 'PGRST000', status: 503, message: 'DB connection failed' },
        ],
        [
          'PGRST001 internal pool error',
          { code: 'PGRST001', status: 503, message: 'pool error' },
        ],
        [
          'PGRST002 schema cache unavailable',
          { code: 'PGRST002', status: 503, message: 'schema cache' },
        ],
        [
          'PGRST003 connection-pool timeout with HTTP 504',
          { code: 'PGRST003', status: 504, message: 'pool timeout' },
        ],
        ['gateway 502 status', { status: 502, message: 'Bad Gateway' }],
        [
          'gateway 503 string status',
          { status: '503', message: 'Unavailable' },
        ],
        ['gateway 504 statusCode', { statusCode: 504, message: 'Timeout' }],
        [
          'nested cause gateway 503',
          new Error('wrapper', { cause: { status: 503 } }),
        ],
        ['TypeError fetch failed', new TypeError('fetch failed')],
        ['depth-3 cause chain ETIMEDOUT', depth3Cause],
        ['cyclic transient cause chain', cyclicTransient],
      ];

      for (const [label, err] of transientErrors) {
        await withStubbedUnsubscribeRoute(
          {
            tokenLib: {
              verifyAlertUnsubscribeToken: () => {
                throw err;
              },
            },
          },
          async (route) => {
            const getRes = await route.GET(
              new NextRequest(`${BASE_URL}?token=${encodeURIComponent(token)}`)
            );
            assertNoStoreAndNosniff(getRes, 503, `GET 503 (${label})`);
            assert.deepEqual(await getRes.json(), {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Unsubscribe service is temporarily unavailable',
            });

            const postRes = await route.POST(makeOneClickPost(token));
            assertPostRateLimitHeaders(postRes, 503, `POST 503 (${label})`, 19);
            assert.deepEqual(await postRes.json(), {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: 'Unsubscribe service is temporarily unavailable',
            });
          }
        );
      }
    });

    it('fails closed to 500 INTERNAL_ERROR for non-transient, depth>4 cause, contradictory 4xx, hostile/revoked errors, and polluted Object.prototype', async () => {
      const token = makeLiveToken();

      const depth4CauseBeyondLimit = new Error('layer 0', {
        cause: new Error('layer 1', {
          cause: new Error('layer 2', {
            cause: new Error('layer 3', {
              cause: Object.assign(new Error('layer 4'), {
                code: 'ECONNRESET',
              }),
            }),
          }),
        }),
      });
      const ownProtoErr = Object.defineProperty(
        { code: 'ECONNRESET', message: 'fetch failed' },
        '__proto__',
        { value: { evil: true }, enumerable: true, configurable: true }
      );
      const throwingCodeGetter = Object.defineProperty({}, 'code', {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      });
      const revokedCauseBehindTransient = new Error('fetch failed', {
        cause: makeRevokedProxy({ code: 'ECONNRESET' }),
      });
      const arrayCauseBehindTransient = new Error('fetch failed', {
        cause: ['ECONNRESET'],
      });
      const fnCauseBehindTransient = new Error('fetch failed', {
        cause: () => 'bad',
      });
      const cyclicNonTransient: Record<string, unknown> = {
        message: 'normal internal failure',
      };
      cyclicNonTransient.cause = cyclicNonTransient;

      const nonTransientErrors: Array<[string, unknown]> = [
        ['generic internal Error', new Error('unexpected internal failure')],
        ['depth-4 cause beyond 4-node bound', depth4CauseBeyondLimit],
        [
          'non-transient code with fetch failed message',
          { code: '23505', message: 'duplicate key fetch failed' },
        ],
        [
          'non-transient code with gateway 503 status',
          { code: '42501', status: 503, message: 'permission denied' },
        ],
        [
          'oversized error code with fetch failed',
          { code: 'X'.repeat(65), message: 'fetch failed' },
        ],
        [
          'contradictory 400 status with ECONNRESET',
          { status: 400, code: 'ECONNRESET', message: 'bad request' },
        ],
        [
          'contradictory 404 status with fetch failed',
          { status: 404, message: 'fetch failed' },
        ],
        ['invalid status -0', { status: -0, message: 'fetch failed' }],
        ['invalid status 999', { status: 999, message: 'fetch failed' }],
        ['invalid fractional status', { status: 503.5, message: 'bad' }],
        ['own __proto__ error', ownProtoErr],
        ['throwing getter error', throwingCodeGetter],
        [
          'revoked Proxy error',
          makeRevokedProxy({ name: 'RateDataUnavailableError' }),
        ],
        [
          'revoked Proxy cause behind transient root',
          revokedCauseBehindTransient,
        ],
        ['array cause behind transient root', arrayCauseBehindTransient],
        ['function cause behind transient root', fnCauseBehindTransient],
        ['cyclic non-transient cause chain', cyclicNonTransient],
        ['primitive string throw', 'fetch failed'],
        ['primitive number throw', 503],
        ['null throw', null],
        ['array throw', ['ECONNRESET']],
      ];

      for (const [label, err] of nonTransientErrors) {
        await withStubbedUnsubscribeRoute(
          {
            tokenLib: {
              verifyAlertUnsubscribeToken: () => {
                throw err;
              },
            },
          },
          async (route) => {
            const getRes = await route.GET(
              new NextRequest(`${BASE_URL}?token=${encodeURIComponent(token)}`)
            );
            assertNoStoreAndNosniff(getRes, 500, `GET 500 (${label})`);
            assert.deepEqual(await getRes.json(), {
              ok: false,
              code: 'INTERNAL_ERROR',
              error: 'Internal server error',
            });

            const postRes = await route.POST(makeOneClickPost(token));
            assertPostRateLimitHeaders(postRes, 500, `POST 500 (${label})`, 19);
            assert.deepEqual(await postRes.json(), {
              ok: false,
              code: 'INTERNAL_ERROR',
              error: 'Internal server error',
            });
          }
        );
      }

      // Throwing isRateDataUnavailableError guard fails closed to 500
      await withStubbedUnsubscribeRoute(
        {
          tokenLib: {
            verifyAlertUnsubscribeToken: () => {
              throw new RateDataUnavailableError('unsub', { message: 'down' });
            },
          },
          isrGuards: {
            isRateDataUnavailableError: () => {
              throw new Error('guard exploded');
            },
          },
        },
        async (route) => {
          const postRes = await route.POST(makeOneClickPost(token));
          assertPostRateLimitHeaders(postRes, 500, 'POST throwing guard', 19);
          assert.equal(
            ((await postRes.json()) as { code?: string }).code,
            'INTERNAL_ERROR'
          );
        }
      );

      // Polluted Object.prototype error properties must never promote internal errors to 503
      await withPollutedObjectProto(
        {
          code: { value: 'ECONNRESET', configurable: true, writable: true },
          name: { value: 'AbortError', configurable: true, writable: true },
          status: { value: 503, configurable: true, writable: true },
          cause: {
            value: { code: 'ETIMEDOUT' },
            configurable: true,
            writable: true,
          },
        },
        async () => {
          await withStubbedUnsubscribeRoute(
            {
              tokenLib: {
                verifyAlertUnsubscribeToken: () => {
                  throw new Error('plain internal error');
                },
              },
            },
            async (route) => {
              const getRes = await route.GET(
                new NextRequest(
                  `${BASE_URL}?token=${encodeURIComponent(token)}`
                )
              );
              assertNoStoreAndNosniff(
                getRes,
                500,
                'GET 500 under polluted Object.prototype'
              );
              const postRes = await route.POST(makeOneClickPost(token));
              assertPostRateLimitHeaders(
                postRes,
                500,
                'POST 500 under polluted Object.prototype',
                19
              );
            }
          );
        }
      );
    });

    it('emits baseline RateLimit-* policy headers and nosniff when POST throws before rate limiting', async () => {
      const throwingHeadersReq = {
        url: BASE_URL,
        method: 'POST',
        get headers() {
          throw new Error('headers getter threw');
        },
      } as unknown as NextRequest;

      const res = await unsubscribeRoute.POST(throwingHeadersReq);
      assertPostRateLimitHeaders(res, 500, 'POST pre-limiter 500', 20);
      assert.deepEqual(await res.json(), {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      });

      const transientHeadersReq = {
        url: BASE_URL,
        method: 'POST',
        get headers() {
          throw Object.assign(new Error('transient upstream failure'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          });
        },
      } as unknown as NextRequest;

      const res503 = await unsubscribeRoute.POST(transientHeadersReq);
      assertPostRateLimitHeaders(res503, 503, 'POST pre-limiter 503', 20);
      assert.deepEqual(await res503.json(), {
        ok: false,
        code: 'SERVICE_UNAVAILABLE',
        error: 'Unsubscribe service is temporarily unavailable',
      });

      const revokedRes = await unsubscribeRoute.POST(
        makeRevokedProxy({ url: BASE_URL }) as unknown as NextRequest
      );
      assertPostRateLimitHeaders(revokedRes, 500, 'POST revoked Proxy 500', 20);
      assert.deepEqual(await revokedRes.json(), {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      });
    });

    it('preserves Resend + webhook persistence and emits nosniff + live RateLimit-* headers on 200', async () => {
      const token = makeLiveToken();
      process.env.RESEND_API_KEY = STUB_RESEND_KEY;
      process.env.RESEND_AUDIENCE_ID = STUB_RESEND_AUDIENCE;
      process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL = WEBHOOK_URL;

      const seenUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        seenUrls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const res = await unsubscribeRoute.POST(makeOneClickPost(token));
      assertPostRateLimitHeaders(res, 200, 'POST Resend + webhook 200', 19);
      assert.deepEqual(await res.json(), { ok: true, unsubscribed: true });
      assert.equal(seenUrls.length, 2);
      assert.ok(seenUrls.some((u) => u.startsWith('https://api.resend.com/')));
      assert.ok(seenUrls.includes(WEBHOOK_URL));
    });
  });
});
