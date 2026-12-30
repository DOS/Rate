import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import * as realApiHandler from '@/server/rate/api-handler';
import { PublicApiError } from '@/server/rate/api-handler';
import * as realShoppingIntent from '@/server/rate/shopping-intent';
import * as realRouteModule from '../watchlist/intent-parse/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const routeFilePath = path.resolve(
  testDir,
  '../watchlist/intent-parse/route.ts'
);
const require = createRequire(import.meta.url);

const EXPECTED_EXPOSED_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://attacker.example';

interface MockIntentParseDeps {
  resolveShoppingIntentOriginHeaders: (
    request: Request | undefined,
    methods?: string
  ) => unknown;
  checkRateLimit: (clientKey: string) => unknown;
  buildRateLimitHeaders: (result: {
    readonly limit: number;
    readonly remaining: number;
    readonly resetSeconds: number;
  }) => unknown;
  buildPublicPolicyRateLimitHeaders: (
    limit: number,
    windowSeconds?: number
  ) => unknown;
  rateLimitExceededResponse: (
    message: string,
    headers: Record<string, string>,
    retryAfterSeconds?: number,
    rateLimit?: {
      readonly limit?: number;
      readonly resetSeconds?: number;
    }
  ) => unknown;
  payloadTooLargeResponse: (headers: Record<string, string>) => unknown;
  jsonApiError: (
    status: number,
    fallbackMessage: string,
    err?: unknown,
    extraHeaders?: Record<string, string>,
    code?: string
  ) => unknown;
  readBoundedJsonBody: (
    request: NextRequest,
    maxBytes: number
  ) => Promise<unknown>;
  validateIntentParseRequest: (raw: unknown) => unknown;
  parseShoppingIntent: (query: unknown, locale?: unknown) => unknown;
}

interface RouteHandlers {
  readonly OPTIONS: (request?: NextRequest) => Promise<Response>;
  readonly POST: (request: NextRequest) => Promise<Response>;
}

const sampleParsedPayload = {
  query: 'Laptop under 25M, 32GB RAM',
  locale: 'en' as const,
  criteria: {
    categorySlug: 'laptops',
    minPriceVnd: null,
    maxPriceVnd: 25_000_000,
    minRamGb: 32,
    minStorageGb: null,
    brands: ['asus'],
    trustedMerchantsOnly: true,
    genuineDealsOnly: false,
    minStars5: 4.5,
    keywords: ['laptop'],
  },
  summaryChips: [
    { key: 'category:laptops', kind: 'category', label: 'Laptops' },
    { key: 'budget:max:25000000', kind: 'budget', label: '<= 25M' },
  ],
};

function defaultDeps(): MockIntentParseDeps {
  return {
    resolveShoppingIntentOriginHeaders: (request, methods) =>
      realShoppingIntent.resolveShoppingIntentOriginHeaders(request, methods),
    checkRateLimit: () => ({
      allowed: true,
      limit: 60,
      remaining: 59,
      resetSeconds: 60,
    }),
    buildRateLimitHeaders: (result) =>
      realApiHandler.buildRateLimitHeaders(result),
    buildPublicPolicyRateLimitHeaders: (limit, windowSeconds) =>
      realApiHandler.buildPublicPolicyRateLimitHeaders(limit, windowSeconds),
    rateLimitExceededResponse: (message, headers, retryAfterSeconds, rl) =>
      realApiHandler.rateLimitExceededResponse(
        message,
        headers,
        retryAfterSeconds,
        rl
      ),
    payloadTooLargeResponse: (headers) =>
      realApiHandler.payloadTooLargeResponse(headers),
    jsonApiError: (status, fallbackMessage, err, extraHeaders, code) =>
      realApiHandler.jsonApiError(
        status,
        fallbackMessage,
        err,
        extraHeaders,
        code
      ),
    readBoundedJsonBody: (request, maxBytes) =>
      realApiHandler.readBoundedJsonBody(request, maxBytes),
    validateIntentParseRequest: (raw) =>
      realShoppingIntent.validateIntentParseRequest(raw),
    parseShoppingIntent: (query, locale) =>
      realShoppingIntent.parseShoppingIntent(query, locale),
  };
}

let activeDeps: MockIntentParseDeps = defaultDeps();

function loadMockedRouteModule(): RouteHandlers {
  const mod = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  const resolvedRoute = require.resolve(routeFilePath);
  delete require.cache[resolvedRoute];

  class MockIntentParseRateLimiter
    extends realApiHandler.BoundedSlidingWindowRateLimiter
  {
    public override check(clientKey: string) {
      return activeDeps.checkRateLimit(clientKey) as ReturnType<
        realApiHandler.BoundedSlidingWindowRateLimiter['check']
      >;
    }
  }

  const proxyApiHandler = {
    ...realApiHandler,
    BoundedSlidingWindowRateLimiter: MockIntentParseRateLimiter,
    buildRateLimitHeaders(result: {
      readonly limit: number;
      readonly remaining: number;
      readonly resetSeconds: number;
    }) {
      return activeDeps.buildRateLimitHeaders(result);
    },
    buildPublicPolicyRateLimitHeaders(limit: number, windowSeconds?: number) {
      return activeDeps.buildPublicPolicyRateLimitHeaders(limit, windowSeconds);
    },
    rateLimitExceededResponse(
      message: string,
      headers: Record<string, string>,
      retryAfterSeconds?: number,
      rateLimit?: {
        readonly limit?: number;
        readonly resetSeconds?: number;
      }
    ) {
      return activeDeps.rateLimitExceededResponse(
        message,
        headers,
        retryAfterSeconds,
        rateLimit
      );
    },
    payloadTooLargeResponse(headers: Record<string, string>) {
      return activeDeps.payloadTooLargeResponse(headers);
    },
    jsonApiError(
      status: number,
      fallbackMessage: string,
      err?: unknown,
      extraHeaders?: Record<string, string>,
      code?: string
    ) {
      return activeDeps.jsonApiError(
        status,
        fallbackMessage,
        err,
        extraHeaders,
        code
      );
    },
    readBoundedJsonBody(request: NextRequest, maxBytes: number) {
      return activeDeps.readBoundedJsonBody(request, maxBytes);
    },
  };

  const proxyShoppingIntent = {
    ...realShoppingIntent,
    resolveShoppingIntentOriginHeaders(
      request: Request | undefined,
      methods?: string
    ) {
      return activeDeps.resolveShoppingIntentOriginHeaders(request, methods);
    },
    validateIntentParseRequest(raw: unknown) {
      return activeDeps.validateIntentParseRequest(raw);
    },
    parseShoppingIntent(query: unknown, locale?: unknown) {
      return activeDeps.parseShoppingIntent(query, locale);
    },
  };

  mod._load = function patchedLoad(
    request: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (
      request === '@/server/rate/shopping-intent' ||
      request.endsWith('/server/rate/shopping-intent') ||
      request.endsWith('/server/rate/shopping-intent.ts')
    ) {
      return proxyShoppingIntent;
    }
    if (
      request === '@/server/rate/api-handler' ||
      request.endsWith('/server/rate/api-handler') ||
      request.endsWith('/server/rate/api-handler.ts')
    ) {
      return proxyApiHandler;
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    return require(resolvedRoute) as RouteHandlers;
  } finally {
    mod._load = origLoad;
    delete require.cache[resolvedRoute];
  }
}

const mockedRoute = loadMockedRouteModule();

function makeValidPostRequest(
  extraHeaders: Record<string, string> = {},
  body: string = JSON.stringify({
    query: 'Laptop under 25M, 32GB RAM',
    locale: 'en',
  })
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-parse', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ALLOWED_ORIGIN,
      'x-forwarded-for': '203.0.113.163',
      ...extraHeaders,
    },
    body,
  });
}

function assertStandardHardenedHeaders(res: Response, label: string): void {
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('vary'),
    'Origin',
    `${label}: expected Vary: Origin`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_HEADERS,
    `${label}: expected consistent Access-Control-Expose-Headers`
  );
  assert.notEqual(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: must never emit wildcard ACAO`
  );
  assert.equal(
    res.headers.get('set-cookie'),
    null,
    `${label}: must never emit Set-Cookie`
  );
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

async function withPollutedObjectPrototype<T>(
  entries: Record<string, PropertyDescriptor>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(entries);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const prepared = new Map<string, PropertyDescriptor>();
  for (const key of keys) {
    const prev = Object.getOwnPropertyDescriptor(Object.prototype, key);
    previous.set(key, prev ? toNullProtoDescriptor(prev) : undefined);
    prepared.set(key, toNullProtoDescriptor(entries[key]!));
  }
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, prepared.get(key)!);
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = previous.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

afterEach(() => {
  activeDeps = defaultDeps();
});

describe('Wave 163 static invariants for watchlist intent-parse route (DOS/Rate#5569)', () => {
  it('exports strictly OPTIONS and POST and satisfies source-level hygiene guards', () => {
    assert.deepEqual(Object.keys(realRouteModule).sort(), ['OPTIONS', 'POST']);
    assert.deepEqual(Object.keys(mockedRoute).sort(), ['OPTIONS', 'POST']);

    const src = fs.readFileSync(routeFilePath, 'utf8');
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      'route.ts must contain zero Unicode em/en dashes'
    );
    assert.doesNotMatch(
      src,
      /\bMath\.random\s*\(/,
      'route.ts must not use Math.random()'
    );
    assert.doesNotMatch(
      src,
      /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])|\bout of 10\b|thang 10/i,
      'route.ts must contain zero /10 strings'
    );
    assert.match(src, /\bisPlainRecord\(/);
    assert.match(src, /\bObject\.hasOwn\(/);
    assert.match(src, /\bensureIntentParseHeaders\(/);
  });
});

describe('Wave 163 OPTIONS fail-closed and CORS header sanitization (DOS/Rate#5569)', () => {
  it('fails closed with 500 INTERNAL_ERROR when OPTIONS throws instead of returning 204', async () => {
    for (const thrown of [
      new Error('origin resolver failed'),
      'string throw',
      null,
    ]) {
      activeDeps.resolveShoppingIntentOriginHeaders = () => {
        throw thrown;
      };
      const res = await mockedRoute.OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-parse', {
          method: 'OPTIONS',
          headers: { Origin: DISALLOWED_ORIGIN },
        })
      );
      assert.equal(res.status, 500);
      assertStandardHardenedHeaders(res, 'OPTIONS throw 500');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      const body = (await res.json()) as {
        ok: boolean;
        error: string;
        code: string;
      };
      assert.deepEqual(body, {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });
    }
  });

  it('fails closed with 500 on malformed or prototype-polluted CORS envelopes in OPTIONS and POST', async () => {
    const ownProtoCors: Record<string, unknown> = {
      headers: {},
      origin: null,
      originAllowed: true,
    };
    Object.defineProperty(ownProtoCors, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const ownConstructorHeaders: Record<string, unknown> = {};
    Object.defineProperty(ownConstructorHeaders, 'constructor', {
      value: 'polluted',
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const malformedEnvelopes: unknown[] = [
      null,
      undefined,
      [],
      'bad',
      { headers: null, origin: null, originAllowed: true },
      { headers: [], origin: null, originAllowed: true },
      { headers: ownConstructorHeaders, origin: null, originAllowed: true },
      { headers: {}, origin: 123, originAllowed: true },
      { headers: {}, origin: null, originAllowed: 'yes' },
      ownProtoCors,
      {
        get headers() {
          throw new Error('headers getter boom');
        },
        origin: null,
        originAllowed: true,
      },
      {
        headers: {},
        get origin() {
          throw new Error('origin getter boom');
        },
        originAllowed: true,
      },
      {
        headers: {},
        origin: null,
        get originAllowed() {
          throw new Error('originAllowed getter boom');
        },
      },
    ];

    await withPollutedObjectPrototype(
      {
        headers: {
          value: { 'Access-Control-Allow-Origin': '*' },
          writable: true,
          enumerable: true,
          configurable: true,
        },
        origin: {
          value: null,
          writable: true,
          enumerable: true,
          configurable: true,
        },
        originAllowed: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        for (const envelope of [...malformedEnvelopes, {}]) {
          activeDeps.resolveShoppingIntentOriginHeaders = () => envelope;

          const optRes = await mockedRoute.OPTIONS(
            new NextRequest(
              'https://rate.vn/api/v1/rate/watchlist/intent-parse',
              { method: 'OPTIONS' }
            )
          );
          assert.equal(optRes.status, 500);
          assertStandardHardenedHeaders(optRes, 'OPTIONS malformed cors 500');
          assert.equal(optRes.headers.get('access-control-allow-origin'), null);

          const postRes = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(postRes.status, 500);
          assertStandardHardenedHeaders(postRes, 'POST malformed cors 500');
          assert.equal(
            postRes.headers.get('access-control-allow-origin'),
            null
          );
          assert.equal(
            postRes.headers.get('access-control-allow-methods'),
            null
          );
        }
      }
    );
  });

  it('sanitizes cors.headers against CRLF, control chars, surrogates, non-ASCII, oversize, wildcard ACAO, and forbidden overrides', async () => {
    activeDeps.resolveShoppingIntentOriginHeaders = () => ({
      headers: {
        'cache-control': 'public, max-age=86400',
        vary: 'Accept-Encoding',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Expose-Headers': 'X-Evil-Expose',
        'Set-Cookie': 'sid=hijack',
        'RateLimit-Limit': '99999',
        'Retry-After': '1',
        'X-Content-Type-Options': 'sniff',
        'X-Custom-Crlf': 'val\r\nX-Injected: evil',
        'X-Custom-Control': 'val\u0000null',
        'X-Custom-Surrogate': 'val\uD800bad',
        'X-Custom-NonAscii': 'val-tiếng-việt',
        'X-Custom-Oversize': 'x'.repeat(600),
        'X-Custom-Valid': 'safe-value',
        'x-custom-valid': 'duplicate-case-dropped',
        'Invalid Header Name': 'nope',
      },
      origin: null,
      originAllowed: true,
    });

    const postRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(postRes.status, 200);
    assertStandardHardenedHeaders(postRes, 'POST 200 sanitized cors');
    assert.equal(postRes.headers.get('access-control-allow-origin'), null);
    assert.equal(postRes.headers.get('access-control-allow-credentials'), null);
    assert.equal(postRes.headers.get('ratelimit-limit'), '60');
    assert.equal(postRes.headers.get('retry-after'), null);
    assert.equal(postRes.headers.get('x-custom-crlf'), null);
    assert.equal(postRes.headers.get('x-custom-control'), null);
    assert.equal(postRes.headers.get('x-custom-surrogate'), null);
    assert.equal(postRes.headers.get('x-custom-nonascii'), null);
    assert.equal(postRes.headers.get('x-custom-oversize'), null);
    assert.equal(postRes.headers.get('x-injected'), null);
    assert.equal(postRes.headers.get('x-custom-valid'), 'safe-value');

    const optRes = await mockedRoute.OPTIONS(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-parse', {
        method: 'OPTIONS',
      })
    );
    assert.equal(optRes.status, 204);
    assertStandardHardenedHeaders(optRes, 'OPTIONS 204 sanitized cors');
    assert.equal(optRes.headers.get('ratelimit-limit'), '60');
    assert.equal(optRes.headers.get('ratelimit-remaining'), '60');
    assert.equal(optRes.headers.get('ratelimit-reset'), '60');
    assert.equal(optRes.headers.get('ratelimit-policy'), '60;w=60');
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);
    assert.equal(optRes.headers.get('access-control-allow-credentials'), null);
    assert.equal(optRes.headers.get('x-custom-valid'), 'safe-value');
  });

  it('rejects wildcard, malformed, and disallowed origins with 403 ORIGIN_NOT_ALLOWED and strips ACAO', async () => {
    let rlChecks = 0;
    activeDeps.checkRateLimit = () => {
      rlChecks += 1;
      return { allowed: true, limit: 60, remaining: 59, resetSeconds: 60 };
    };

    const rejectedOrigins: Array<{
      readonly label: string;
      readonly origin: string | null;
      readonly originAllowed: boolean;
      readonly acao: string;
    }> = [
      {
        label: 'wildcard origin marked allowed',
        origin: '*',
        originAllowed: true,
        acao: '*',
      },
      {
        label: 'partial wildcard origin marked allowed',
        origin: 'https://*.rate.vn',
        originAllowed: true,
        acao: 'https://*.rate.vn',
      },
      {
        label: 'CRLF origin marked allowed',
        origin: 'https://rate.vn\r\nX-Injected: 1',
        originAllowed: true,
        acao: 'https://rate.vn\r\nX-Injected: 1',
      },
      {
        label: 'empty origin marked allowed',
        origin: '   ',
        originAllowed: true,
        acao: 'https://rate.vn',
      },
      {
        label: 'null origin marked disallowed',
        origin: null,
        originAllowed: false,
        acao: 'https://rate.vn',
      },
      {
        label: 'untrusted origin disallowed',
        origin: DISALLOWED_ORIGIN,
        originAllowed: false,
        acao: DISALLOWED_ORIGIN,
      },
    ];

    for (const tc of rejectedOrigins) {
      activeDeps.resolveShoppingIntentOriginHeaders = () => ({
        headers: {
          'Access-Control-Allow-Origin': tc.acao,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Cache-Control': 'no-store',
          Vary: 'Origin',
        },
        origin: tc.origin,
        originAllowed: tc.originAllowed,
      });

      const optRes = await mockedRoute.OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-parse', {
          method: 'OPTIONS',
        })
      );
      assert.equal(optRes.status, 403, `OPTIONS ${tc.label}`);
      assertStandardHardenedHeaders(optRes, `OPTIONS 403 ${tc.label}`);
      assert.equal(optRes.headers.get('access-control-allow-origin'), null);
      const optBody = (await optRes.json()) as { ok: boolean; code: string };
      assert.equal(optBody.ok, false);
      assert.equal(optBody.code, 'ORIGIN_NOT_ALLOWED');

      const postRes = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(postRes.status, 403, `POST ${tc.label}`);
      assertStandardHardenedHeaders(postRes, `POST 403 ${tc.label}`);
      assert.equal(postRes.headers.get('access-control-allow-origin'), null);
      const postBody = (await postRes.json()) as { ok: boolean; code: string };
      assert.equal(postBody.ok, false);
      assert.equal(postBody.code, 'ORIGIN_NOT_ALLOWED');
    }

    assert.equal(rlChecks, 0, '403 must not consume rate limit quota');
  });

  it('drops mismatched ACAO header when cors.headers tries to echo a different origin than cors.origin', async () => {
    activeDeps.resolveShoppingIntentOriginHeaders = () => ({
      headers: {
        'Access-Control-Allow-Origin': 'https://evil.example',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      },
      origin: ALLOWED_ORIGIN,
      originAllowed: true,
    });

    const res = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res.status, 200);
    assertStandardHardenedHeaders(res, 'POST 200 mismatched ACAO');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });
});

describe('Wave 163 rateLimitCheck validation, Retry-After clamping, and consistent expose headers (DOS/Rate#5569)', () => {
  it('fails closed with 500 on malformed rateLimitCheck envelopes before reading body', async () => {
    let bodyReads = 0;
    activeDeps.readBoundedJsonBody = async () => {
      bodyReads += 1;
      return { tooLarge: false, value: { query: 'laptop' } };
    };

    const ownProtoRateLimit: Record<string, unknown> = {
      allowed: true,
      limit: 60,
      remaining: 59,
      resetSeconds: 60,
    };
    Object.defineProperty(ownProtoRateLimit, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const writeOnlyAllowed: Record<string, unknown> = {};
    Object.defineProperty(writeOnlyAllowed, 'allowed', {
      set() {
        // write-only
      },
      enumerable: true,
      configurable: true,
    });

    const malformedLimits: unknown[] = [
      null,
      undefined,
      [],
      'allowed',
      42,
      new Date(),
      {},
      { allowed: 'true', limit: 60, remaining: 59, resetSeconds: 60 },
      writeOnlyAllowed,
      ownProtoRateLimit,
      {
        get allowed() {
          throw new Error('allowed getter boom');
        },
      },
      {
        allowed: true,
        get limit() {
          throw new Error('limit getter boom');
        },
      },
      {
        allowed: true,
        get remaining() {
          throw new Error('remaining getter boom');
        },
      },
      {
        allowed: false,
        get resetSeconds() {
          throw new Error('resetSeconds getter boom');
        },
      },
      {
        allowed: false,
        get retryAfterSeconds() {
          throw new Error('retryAfterSeconds getter boom');
        },
      },
    ];

    await withPollutedObjectPrototype(
      {
        allowed: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        for (const envelope of malformedLimits) {
          activeDeps.checkRateLimit = () => envelope;
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(res.status, 500);
          assertStandardHardenedHeaders(res, 'POST 500 malformed rate limit');
          assert.equal(res.headers.get('ratelimit-limit'), '60');
          assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
        }
      }
    );

    assert.equal(bodyReads, 0);
  });

  it('passes clamped rateLimitCheck.retryAfterSeconds (never hardcoded 60) to rateLimitExceededResponse', async () => {
    const cases: Array<{
      readonly label: string;
      readonly envelope: Record<string, unknown>;
      readonly expectedRetryAfter: number;
      readonly expectedReset: string;
      readonly expectedLimit: string;
    }> = [
      {
        label: 'explicit retryAfterSeconds lower than resetSeconds',
        envelope: {
          allowed: false,
          limit: 60,
          remaining: 0,
          resetSeconds: 45,
          retryAfterSeconds: 15,
        },
        expectedRetryAfter: 15,
        expectedReset: '45',
        expectedLimit: '60',
      },
      {
        label: 'resetSeconds only (standard BoundedSlidingWindowRateLimiter)',
        envelope: {
          allowed: false,
          limit: 60,
          remaining: 0,
          resetSeconds: 27.4,
        },
        expectedRetryAfter: 28,
        expectedReset: '28',
        expectedLimit: '60',
      },
      {
        label: 'fractional retryAfterSeconds clamps up to 1',
        envelope: {
          allowed: false,
          limit: 60,
          remaining: 0,
          resetSeconds: 30,
          retryAfterSeconds: 0.2,
        },
        expectedRetryAfter: 1,
        expectedReset: '30',
        expectedLimit: '60',
      },
      {
        label: 'excessive retryAfterSeconds clamps to 3600',
        envelope: {
          allowed: false,
          limit: 60,
          remaining: 0,
          resetSeconds: 20,
          retryAfterSeconds: 999_999,
        },
        expectedRetryAfter: 3600,
        expectedReset: '20',
        expectedLimit: '60',
      },
      {
        label: 'NaN/Infinity/negative fields clamp to defaults and safe bounds',
        envelope: {
          allowed: false,
          limit: Number.NaN,
          remaining: -10,
          resetSeconds: Number.POSITIVE_INFINITY,
          retryAfterSeconds: -5,
        },
        expectedRetryAfter: 5,
        expectedReset: '5',
        expectedLimit: '60',
      },
      {
        label:
          'string CRLF retryAfterSeconds falls back to clamped resetSeconds',
        envelope: {
          allowed: false,
          limit: 120,
          remaining: 0,
          resetSeconds: 18,
          retryAfterSeconds: '12\r\nX-Injected: evil',
        },
        expectedRetryAfter: 18,
        expectedReset: '18',
        expectedLimit: '120',
      },
      {
        label: 'zero resetSeconds and zero retryAfterSeconds default to 5',
        envelope: {
          allowed: false,
          limit: 60,
          remaining: 0,
          resetSeconds: 0,
          retryAfterSeconds: -0,
        },
        expectedRetryAfter: 5,
        expectedReset: '5',
        expectedLimit: '60',
      },
    ];

    for (const tc of cases) {
      let capturedRetryArg: number | undefined;
      activeDeps.checkRateLimit = () => tc.envelope;
      activeDeps.rateLimitExceededResponse = (
        message,
        headers,
        retryAfterSeconds,
        rl
      ) => {
        capturedRetryArg = retryAfterSeconds;
        return realApiHandler.rateLimitExceededResponse(
          message,
          headers,
          retryAfterSeconds,
          rl
        );
      };

      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 429, tc.label);
      assert.equal(
        capturedRetryArg,
        tc.expectedRetryAfter,
        `${tc.label}: 3rd arg to rateLimitExceededResponse`
      );
      assert.equal(
        res.headers.get('retry-after'),
        String(tc.expectedRetryAfter),
        `${tc.label}: Retry-After header`
      );
      assert.equal(
        res.headers.get('ratelimit-reset'),
        tc.expectedReset,
        `${tc.label}: RateLimit-Reset header`
      );
      assert.equal(
        res.headers.get('ratelimit-limit'),
        tc.expectedLimit,
        `${tc.label}: RateLimit-Limit header`
      );
      assert.equal(
        res.headers.get('ratelimit-policy'),
        `${tc.expectedLimit};w=60`,
        `${tc.label}: RateLimit-Policy header`
      );
      assert.equal(res.headers.get('x-injected'), null);
      assertStandardHardenedHeaders(res, `POST 429 ${tc.label}`);
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        ALLOWED_ORIGIN
      );
    }
  });

  it('emits consistent Access-Control-Expose-Headers across 200, 400, 413, 429, and 500 responses', async () => {
    const res200 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res200.status, 200);
    assertStandardHardenedHeaders(res200, 'POST 200');
    assert.equal(res200.headers.get('ratelimit-policy'), '60;w=60');

    const res400 = await mockedRoute.POST(
      makeValidPostRequest({}, JSON.stringify({ query: '' }))
    );
    assert.equal(res400.status, 400);
    assertStandardHardenedHeaders(res400, 'POST 400');
    assert.equal(res400.headers.get('ratelimit-policy'), '60;w=60');

    const res413 = await mockedRoute.POST(
      makeValidPostRequest({}, JSON.stringify({ query: 'a'.repeat(10_000) }))
    );
    assert.equal(res413.status, 413);
    assertStandardHardenedHeaders(res413, 'POST 413');
    assert.equal(res413.headers.get('ratelimit-policy'), '60;w=60');

    activeDeps.checkRateLimit = () => ({
      allowed: false,
      limit: 60,
      remaining: 0,
      resetSeconds: 22,
    });
    const res429 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res429.status, 429);
    assertStandardHardenedHeaders(res429, 'POST 429');
    assert.equal(res429.headers.get('retry-after'), '22');

    activeDeps.checkRateLimit = () => ({
      allowed: true,
      limit: 60,
      remaining: 59,
      resetSeconds: 60,
    });
    activeDeps.parseShoppingIntent = () => {
      throw new Error('unexpected crash');
    };
    const res500 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res500.status, 500);
    assertStandardHardenedHeaders(res500, 'POST 500');
    assert.equal(res500.headers.get('ratelimit-policy'), '60;w=60');
  });
});

describe('Wave 163 bodyRead, payload prototype-pollution, validated, and parseShoppingIntent guards (DOS/Rate#5569)', () => {
  it('fails closed with 500 on malformed bodyRead envelopes and ignores polluted Object.prototype.tooLarge', async () => {
    let validateCalls = 0;
    activeDeps.validateIntentParseRequest = () => {
      validateCalls += 1;
      return { query: 'laptop', locale: 'en' };
    };

    const ownProtoBodyRead: Record<string, unknown> = {
      tooLarge: false,
      value: { query: 'laptop' },
    };
    Object.defineProperty(ownProtoBodyRead, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const malformedBodyReads: unknown[] = [
      null,
      undefined,
      [],
      'body',
      new Map(),
      ownProtoBodyRead,
      { tooLarge: 'yes', value: null },
      {
        get tooLarge() {
          throw new Error('tooLarge getter boom');
        },
        value: null,
      },
      {
        tooLarge: false,
        get value() {
          throw new Error('value getter boom');
        },
      },
    ];

    await withPollutedObjectPrototype(
      {
        tooLarge: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        for (const envelope of malformedBodyReads) {
          activeDeps.readBoundedJsonBody = async () => envelope;
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(res.status, 500);
          assertStandardHardenedHeaders(res, 'POST 500 malformed bodyRead');
        }

        // Polluted Object.prototype.tooLarge must not trigger false 413
        activeDeps.readBoundedJsonBody = async () => ({ value: null });
        const nullBodyRes = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(nullBodyRes.status, 400);
        assertStandardHardenedHeaders(nullBodyRes, 'POST 400 null value');
      }
    );

    assert.equal(validateCalls, 0);
  });

  it('rejects non-plain-object and prototype-polluting payloads with 400 before validateIntentParseRequest', async () => {
    let validateCalls = 0;
    activeDeps.validateIntentParseRequest = (raw) => {
      validateCalls += 1;
      return realShoppingIntent.validateIntentParseRequest(raw);
    };

    class CustomPayload {
      query = 'laptop under 25M';
    }

    const writeOnlyQuery: Record<string, unknown> = {};
    Object.defineProperty(writeOnlyQuery, 'query', {
      set() {
        // write-only
      },
      enumerable: true,
      configurable: true,
    });

    const deepObject = (() => {
      let cur: Record<string, unknown> = { leaf: true };
      for (let i = 0; i < 20; i += 1) {
        cur = { nested: cur };
      }
      cur.query = 'laptop under 25M';
      return cur;
    })();

    const hostilePayloads: unknown[] = [
      [],
      ['laptop'],
      'laptop under 25M',
      42,
      true,
      new Date(),
      new Map(),
      new CustomPayload(),
      JSON.parse('{"__proto__":{"polluted":true},"query":"laptop under 25M"}'),
      JSON.parse(
        '{"constructor":{"prototype":{"polluted":true}},"query":"laptop under 25M"}'
      ),
      JSON.parse('{"prototype":{"x":1},"query":"laptop under 25M"}'),
      JSON.parse(
        '{"query":"laptop under 25M","meta":{"__proto__":{"polluted":true}}}'
      ),
      {
        get query() {
          throw new Error('hostile query getter');
        },
      },
      writeOnlyQuery,
      deepObject,
      new Proxy(
        { query: 'laptop under 25M' },
        {
          ownKeys() {
            throw new Error('proxy ownKeys boom');
          },
        }
      ),
    ];

    for (const payload of hostilePayloads) {
      activeDeps.readBoundedJsonBody = async () => ({
        tooLarge: false,
        value: payload,
      });
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 400);
      assertStandardHardenedHeaders(res, 'POST 400 hostile payload');
    }

    // Raw HTTP JSON with __proto__ key also rejected before validateIntentParseRequest
    activeDeps.readBoundedJsonBody = (request, maxBytes) =>
      realApiHandler.readBoundedJsonBody(request, maxBytes);
    const rawProtoRes = await mockedRoute.POST(
      makeValidPostRequest(
        {},
        '{"__proto__":{"polluted":true},"query":"laptop under 25M","locale":"en"}'
      )
    );
    assert.equal(rawProtoRes.status, 400);
    assertStandardHardenedHeaders(rawProtoRes, 'POST 400 raw __proto__ JSON');

    assert.equal(
      validateCalls,
      0,
      'validateIntentParseRequest must not be called for non-plain or prototype-polluting payloads'
    );
  });

  it('fails closed with 500 on malformed validated envelopes before parseShoppingIntent and snapshots getters once', async () => {
    let parseCalls = 0;
    activeDeps.parseShoppingIntent = () => {
      parseCalls += 1;
      return sampleParsedPayload;
    };

    const ownProtoValidated: Record<string, unknown> = {
      query: 'laptop under 25M',
      locale: 'en',
    };
    Object.defineProperty(ownProtoValidated, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const malformedValidated: unknown[] = [
      null,
      undefined,
      [],
      'bad',
      {},
      { query: '', locale: 'en' },
      { query: '   ', locale: 'en' },
      { query: 'a'.repeat(301), locale: 'en' },
      { query: 'laptop\u0000null', locale: 'en' },
      { query: 'laptop\uD800bad', locale: 'en' },
      { query: 123, locale: 'en' },
      { query: 'laptop', locale: 'cs' },
      { query: 'laptop', locale: null },
      ownProtoValidated,
      {
        get query() {
          throw new Error('validated query getter boom');
        },
        locale: 'en',
      },
      {
        query: 'laptop',
        get locale() {
          throw new Error('validated locale getter boom');
        },
      },
    ];

    await withPollutedObjectPrototype(
      {
        query: {
          value: 'polluted query',
          writable: true,
          enumerable: true,
          configurable: true,
        },
        locale: {
          value: 'en',
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        for (const envelope of malformedValidated) {
          activeDeps.validateIntentParseRequest = () => envelope;
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(res.status, 500);
          assertStandardHardenedHeaders(res, 'POST 500 malformed validated');
        }
      }
    );

    assert.equal(parseCalls, 0);

    // Mutating getter on validated.query is evaluated exactly once
    let getterReads = 0;
    let seenQuery: unknown = null;
    activeDeps.validateIntentParseRequest = () => ({
      get query() {
        getterReads += 1;
        return getterReads === 1 ? 'Laptop under 25M' : 'mutated query';
      },
      locale: 'en',
    });
    activeDeps.parseShoppingIntent = (query, locale) => {
      seenQuery = query;
      return realShoppingIntent.parseShoppingIntent(query, locale);
    };

    const okRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(okRes.status, 200);
    assert.equal(getterReads, 1);
    assert.equal(seenQuery, 'Laptop under 25M');
  });

  it('fails closed with 500 on malformed parseShoppingIntent envelopes before serialization', async () => {
    class CustomParseResult {
      query = 'laptop';
      locale = 'en';
      criteria = sampleParsedPayload.criteria;
      summaryChips = sampleParsedPayload.summaryChips;
    }

    const ownProtoResult: Record<string, unknown> = {
      ...sampleParsedPayload,
    };
    Object.defineProperty(ownProtoResult, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const sparseBrands = new Array(2);
    sparseBrands[1] = 'asus';

    const sparseChips = new Array(2);
    sparseChips[1] = { key: 'k', kind: 'category', label: 'Laptops' };

    const invalidPayloads: unknown[] = [
      null,
      undefined,
      [],
      'bad',
      new CustomParseResult(),
      ownProtoResult,
      {},
      { ...sampleParsedPayload, query: 123 },
      { ...sampleParsedPayload, query: 'laptop\uD800' },
      { ...sampleParsedPayload, locale: 'cs' },
      { ...sampleParsedPayload, criteria: null },
      { ...sampleParsedPayload, criteria: [] },
      {
        ...sampleParsedPayload,
        criteria: { ...sampleParsedPayload.criteria, maxPriceVnd: Number.NaN },
      },
      {
        ...sampleParsedPayload,
        criteria: { ...sampleParsedPayload.criteria, minPriceVnd: -100 },
      },
      {
        ...sampleParsedPayload,
        criteria: { ...sampleParsedPayload.criteria, minStars5: 6 },
      },
      {
        ...sampleParsedPayload,
        criteria: {
          ...sampleParsedPayload.criteria,
          trustedMerchantsOnly: 'yes',
        },
      },
      {
        ...sampleParsedPayload,
        criteria: { ...sampleParsedPayload.criteria, brands: sparseBrands },
      },
      {
        ...sampleParsedPayload,
        criteria: { ...sampleParsedPayload.criteria, keywords: [123] },
      },
      { ...sampleParsedPayload, summaryChips: null },
      { ...sampleParsedPayload, summaryChips: sparseChips },
      {
        ...sampleParsedPayload,
        summaryChips: [{ key: 'k', kind: 'unknown_kind', label: 'Bad' }],
      },
      {
        ...sampleParsedPayload,
        summaryChips: [{ key: 'k', kind: 'category', label: 'Bad\r\n' }],
      },
      {
        ...sampleParsedPayload,
        get criteria() {
          throw new Error('criteria getter boom');
        },
      },
    ];

    for (const payload of invalidPayloads) {
      activeDeps.parseShoppingIntent = () => payload;
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 500);
      assertStandardHardenedHeaders(res, 'POST 500 malformed parsed payload');
    }

    // Valid normalized payload succeeds cleanly
    activeDeps.parseShoppingIntent = () => sampleParsedPayload;
    const okRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(okRes.status, 200);
    assertStandardHardenedHeaders(okRes, 'POST 200 valid parsed payload');
    const body = (await okRes.json()) as {
      ok: boolean;
      data: typeof sampleParsedPayload;
    };
    assert.equal(body.ok, true);
    assert.deepEqual(body.data, sampleParsedPayload);
  });
});

describe('Wave 163 shielding for PublicApiError, buildRateLimitHeaders, jsonApiError, and baseNoStoreHeaders (DOS/Rate#5569)', () => {
  it('shields PublicApiError formatting against throwing getters, DB leaks, non-strings, and spoofed plain objects', async () => {
    // 1. Genuine PublicApiError with safe message returns 400 with no wildcard ACAO even without Origin header
    activeDeps.validateIntentParseRequest = () => {
      throw new PublicApiError('Field "query" must be a non-empty string');
    };
    const noOriginReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-parse',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.164',
        },
        body: JSON.stringify({ query: 'laptop' }),
      }
    );
    const genuine400 = await mockedRoute.POST(noOriginReq);
    assert.equal(genuine400.status, 400);
    assertStandardHardenedHeaders(
      genuine400,
      'POST 400 genuine PublicApiError'
    );
    assert.equal(genuine400.headers.get('access-control-allow-origin'), null);
    const genuineBody = (await genuine400.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(genuineBody.ok, false);
    assert.equal(genuineBody.error, 'Field "query" must be a non-empty string');

    // 2. PublicApiError with throwing message getter falls back cleanly to fixed 400 message
    const throwingMsgErr = new PublicApiError('initial');
    Object.defineProperty(throwingMsgErr, 'message', {
      get() {
        throw new Error('message getter boom');
      },
      configurable: true,
    });
    activeDeps.validateIntentParseRequest = () => {
      throw throwingMsgErr;
    };
    const throwingMsgRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(throwingMsgRes.status, 400);
    assertStandardHardenedHeaders(throwingMsgRes, 'POST 400 throwing message');
    const throwingMsgBody = (await throwingMsgRes.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(
      throwingMsgBody.error,
      'Invalid shopping intent parse request'
    );

    // 3. PublicApiError with DB-internal message is scrubbed to fallback 400 message
    activeDeps.validateIntentParseRequest = () => {
      throw new PublicApiError('PGRST116 relation "rate.products" failed');
    };
    const dbLeakRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(dbLeakRes.status, 400);
    assertStandardHardenedHeaders(dbLeakRes, 'POST 400 DB leak scrubbed');
    const dbLeakBody = (await dbLeakRes.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(dbLeakBody.error, 'Invalid shopping intent parse request');

    // 4. Plain spoofed object and hostile instanceof Proxy return 500, never 400
    const hostileProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('hostile getPrototypeOf');
        },
      }
    );
    for (const nonPublicErr of [
      { name: 'PublicApiError', message: 'spoofed' },
      new Error('internal boom'),
      hostileProxy,
    ]) {
      activeDeps.validateIntentParseRequest = () => {
        throw nonPublicErr;
      };
      const res500 = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res500.status, 500);
      assertStandardHardenedHeaders(res500, 'POST 500 non-PublicApiError');
      const body500 = (await res500.json()) as { ok: boolean; error: string };
      assert.equal(body500.error, 'Failed to parse shopping intent');
    }
  });

  it('shields buildRateLimitHeaders and buildPublicPolicyRateLimitHeaders against throwing and malformed/poisoned header maps', async () => {
    // 1. Throwing buildRateLimitHeaders still succeeds on 200 with deterministic fallback RateLimit headers
    activeDeps.buildRateLimitHeaders = () => {
      throw new Error('rl header formatter boom');
    };
    const res200 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res200.status, 200);
    assertStandardHardenedHeaders(
      res200,
      'POST 200 throwing buildRateLimitHeaders'
    );
    assert.equal(res200.headers.get('ratelimit-limit'), '60');
    assert.equal(res200.headers.get('ratelimit-remaining'), '59');
    assert.equal(res200.headers.get('ratelimit-reset'), '60');
    assert.equal(res200.headers.get('ratelimit-policy'), '60;w=60');

    // 2. Poisoned / malformed map from buildRateLimitHeaders is scrubbed and falls back cleanly
    activeDeps.buildRateLimitHeaders = () => ({
      'RateLimit-Limit': '60\r\nX-Injected: evil',
      'RateLimit-Remaining': 'not-a-number',
      'RateLimit-Reset': '-5',
      'RateLimit-Policy': 'evil',
      'Cache-Control': 'public, max-age=9999',
      'Access-Control-Allow-Origin': '*',
      'Set-Cookie': 'session=evil',
    });
    const resPoisoned = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(resPoisoned.status, 200);
    assertStandardHardenedHeaders(
      resPoisoned,
      'POST 200 poisoned buildRateLimitHeaders'
    );
    assert.equal(resPoisoned.headers.get('ratelimit-limit'), '60');
    assert.equal(resPoisoned.headers.get('ratelimit-remaining'), '59');
    assert.equal(resPoisoned.headers.get('ratelimit-reset'), '60');
    assert.equal(resPoisoned.headers.get('ratelimit-policy'), '60;w=60');
    assert.equal(resPoisoned.headers.get('x-injected'), null);

    // 3. Throwing buildPublicPolicyRateLimitHeaders in catch path still returns clean 500
    activeDeps.resolveShoppingIntentOriginHeaders = () => {
      throw new Error('cors failure');
    };
    activeDeps.buildPublicPolicyRateLimitHeaders = () => {
      throw new Error('policy header failure');
    };
    const resCatch500 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(resCatch500.status, 500);
    assertStandardHardenedHeaders(
      resCatch500,
      'POST 500 throwing policy headers'
    );
    assert.deepEqual(await resCatch500.json(), {
      ok: false,
      error: 'Failed to parse shopping intent',
      code: 'INTERNAL_ERROR',
    });
    assert.equal(resCatch500.headers.get('ratelimit-limit'), '60');
    assert.equal(resCatch500.headers.get('ratelimit-policy'), '60;w=60');
  });

  it('degrades cleanly when jsonApiError throws or returns null and when request.headers throws', async () => {
    activeDeps.validateIntentParseRequest = () => {
      throw new PublicApiError('bad query');
    };
    activeDeps.jsonApiError = () => {
      throw new Error('jsonApiError formatter crashed');
    };
    const resFallback400 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(resFallback400.status, 400);
    assertStandardHardenedHeaders(
      resFallback400,
      'POST 400 jsonApiError throw'
    );
    const body400 = (await resFallback400.json()) as {
      ok: boolean;
      error: string;
      code?: string;
    };
    assert.deepEqual(body400, {
      ok: false,
      error: 'Invalid shopping intent parse request',
      code: 'INVALID_QUERY',
    });

    activeDeps.jsonApiError = () => null;
    const resNull400 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(resNull400.status, 400);
    assertStandardHardenedHeaders(resNull400, 'POST 400 jsonApiError null');
    assert.deepEqual(await resNull400.json(), {
      ok: false,
      error: 'Invalid shopping intent parse request',
      code: 'INVALID_QUERY',
    });

    // Throwing request.headers is handled safely without crashing
    activeDeps = defaultDeps();
    activeDeps.readBoundedJsonBody = async () => ({
      tooLarge: false,
      value: { query: 'Laptop under 25M', locale: 'en' },
    });
    const hostileRequest = {
      get headers() {
        throw new Error('revoked request headers');
      },
    } as unknown as NextRequest;
    const resHostileReq = await mockedRoute.POST(hostileRequest);
    assert.equal(resHostileReq.status, 200);
    assertStandardHardenedHeaders(
      resHostileReq,
      'POST 200 throwing request.headers'
    );
    assert.equal(
      resHostileReq.headers.get('access-control-allow-origin'),
      null
    );
  });
});
