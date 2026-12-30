import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { NextRequest } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import * as realApiHandler from '@/server/rate/api-handler';
import { PublicApiError } from '@/server/rate/api-handler';
import * as realShoppingIntent from '@/server/rate/shopping-intent';
import * as realRouteModule from '../watchlist/intent-check/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const routeFilePath = path.resolve(
  testDir,
  '../watchlist/intent-check/route.ts'
);
const require = createRequire(import.meta.url);

const EXPECTED_EXPOSED_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';
const VALID_FRESHNESS = '2026-12-27T04:00:00.000Z';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://attacker.example';

interface MockIntentCheckDeps {
  resolveShoppingIntentOriginHeaders: (
    request: Request | undefined,
    methods?: string
  ) => unknown;
  checkIngress: (clientKey: string) => unknown;
  readBoundedJsonBody: (
    request: NextRequest,
    maxBytes: number
  ) => Promise<unknown>;
  validateIntentCheckRequest: (raw: unknown) => unknown;
  checkIntentMatchDeploymentQuota: (
    clientKey: string,
    opts?: { readonly cost?: number }
  ) => Promise<unknown>;
  checkShoppingIntents: (input: unknown) => Promise<unknown>;
  buildRateLimitHeaders: typeof realApiHandler.buildRateLimitHeaders;
}

interface RouteHandlers {
  readonly MAX_INTENT_CHECK_BODY_BYTES: number;
  readonly INTENT_CHECK_INGRESS_LIMIT_PER_MIN: number;
  readonly OPTIONS: (request?: NextRequest) => Promise<Response>;
  readonly POST: (request: NextRequest) => Promise<Response>;
}

const sampleCriteria = {
  categorySlug: 'laptops',
  minPriceVnd: null,
  maxPriceVnd: 25_000_000,
  minRamGb: 32,
  minStorageGb: null,
  brands: [],
  trustedMerchantsOnly: true,
  genuineDealsOnly: false,
  minStars5: null,
  keywords: [],
};

function defaultDeps(): MockIntentCheckDeps {
  return {
    resolveShoppingIntentOriginHeaders: (request, methods) =>
      realShoppingIntent.resolveShoppingIntentOriginHeaders(request, methods),
    checkIngress: () => ({
      allowed: true,
      limit: realRouteModule.INTENT_CHECK_INGRESS_LIMIT_PER_MIN,
      remaining: realRouteModule.INTENT_CHECK_INGRESS_LIMIT_PER_MIN - 1,
      resetSeconds: 60,
    }),
    readBoundedJsonBody: (request, maxBytes) =>
      realApiHandler.readBoundedJsonBody(request, maxBytes),
    validateIntentCheckRequest: (raw) =>
      realShoppingIntent.validateIntentCheckRequest(raw),
    checkIntentMatchDeploymentQuota: async (_clientKey, opts) => {
      const cost = opts?.cost ?? 1;
      return {
        allowed: true,
        limit: realShoppingIntent.INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
        remaining: Math.max(
          0,
          realShoppingIntent.INTENT_MATCH_CLIENT_LIMIT_PER_MIN - cost
        ),
        resetSeconds: 60,
      };
    },
    checkShoppingIntents: async () => ({
      locale: 'en',
      count: 1,
      checkedAt: VALID_FRESHNESS,
      results: [],
      freshness: VALID_FRESHNESS,
    }),
    buildRateLimitHeaders: (result) =>
      realApiHandler.buildRateLimitHeaders(result),
  };
}

let activeDeps: MockIntentCheckDeps = defaultDeps();

function loadMockedRouteModule(): RouteHandlers {
  const mod = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  const resolvedRoute = require.resolve(routeFilePath);
  delete require.cache[resolvedRoute];

  class MockIngressRateLimiter
    extends realApiHandler.BoundedSlidingWindowRateLimiter
  {
    public override check(clientKey: string) {
      return activeDeps.checkIngress(clientKey) as ReturnType<
        realApiHandler.BoundedSlidingWindowRateLimiter['check']
      >;
    }
  }

  const proxyApiHandler = {
    ...realApiHandler,
    BoundedSlidingWindowRateLimiter: MockIngressRateLimiter,
    readBoundedJsonBody(request: NextRequest, maxBytes: number) {
      return activeDeps.readBoundedJsonBody(request, maxBytes);
    },
    buildRateLimitHeaders(
      result: Parameters<typeof realApiHandler.buildRateLimitHeaders>[0]
    ) {
      return activeDeps.buildRateLimitHeaders(result);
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
    validateIntentCheckRequest(raw: unknown) {
      return activeDeps.validateIntentCheckRequest(raw);
    },
    checkIntentMatchDeploymentQuota(
      clientKey: string,
      opts?: { readonly cost?: number }
    ) {
      return activeDeps.checkIntentMatchDeploymentQuota(clientKey, opts);
    },
    checkShoppingIntents(input: unknown) {
      return activeDeps.checkShoppingIntents(input);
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
    intents: [{ id: 'intent-1', criteria: sampleCriteria }],
    locale: 'en',
    limit: 5,
  })
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ALLOWED_ORIGIN,
      'x-forwarded-for': '203.0.113.161',
      ...extraHeaders,
    },
    body,
  });
}

function assertStandardHardenedHeaders(
  res: Response,
  label: string,
  expectedFreshness = DATA_FRESHNESS_UNKNOWN
): void {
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
    res.headers.get(DATA_FRESHNESS_HEADER),
    expectedFreshness,
    `${label}: expected ${DATA_FRESHNESS_HEADER}=${expectedFreshness}`
  );
  assert.equal(
    res.headers.get('access-control-expose-headers'),
    EXPECTED_EXPOSED_HEADERS,
    `${label}: expected full Access-Control-Expose-Headers`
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

describe('Wave 161 static invariants for watchlist intent-check route (DOS/Rate#5544)', () => {
  it('preserves exact exports and satisfies source-level hygiene guards', () => {
    const expectedExports = [
      'INTENT_CHECK_INGRESS_LIMIT_PER_MIN',
      'MAX_INTENT_CHECK_BODY_BYTES',
      'OPTIONS',
      'POST',
    ];
    assert.deepEqual(Object.keys(realRouteModule).sort(), expectedExports);
    assert.deepEqual(Object.keys(mockedRoute).sort(), expectedExports);
    assert.equal(realRouteModule.MAX_INTENT_CHECK_BODY_BYTES, 32_768);
    assert.equal(realRouteModule.INTENT_CHECK_INGRESS_LIMIT_PER_MIN, 60);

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
    assert.match(src, /ensureFreshnessHeader\(/);
    assert.match(src, /\bisPlainRecord\(/);
    assert.match(src, /\bObject\.hasOwn\(/);
  });
});

describe('Wave 161 CORS header sanitization and OPTIONS fail-closed behavior (DOS/Rate#5544)', () => {
  it('returns 500 INTERNAL_ERROR with hardened headers instead of 204 when OPTIONS throws', async () => {
    for (const thrown of [
      new Error('origin resolver boom'),
      'string throw',
      null,
    ]) {
      activeDeps.resolveShoppingIntentOriginHeaders = () => {
        throw thrown;
      };
      const res = await mockedRoute.OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
          method: 'OPTIONS',
          headers: { Origin: DISALLOWED_ORIGIN },
        })
      );
      assert.equal(res.status, 500, 'throwing OPTIONS must fail closed 500');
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

  it('fails closed with 500 INTERNAL_ERROR when OPTIONS or POST receives malformed CORS envelopes', async () => {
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

    const throwingHeadersCors = {
      get headers() {
        throw new Error('headers getter boom');
      },
      origin: null,
      originAllowed: true,
    };

    const malformedEnvelopes: unknown[] = [
      null,
      undefined,
      [],
      'bad',
      { headers: null, origin: null, originAllowed: true },
      { headers: [], origin: null, originAllowed: true },
      { headers: {}, origin: 123, originAllowed: true },
      { headers: {}, origin: null, originAllowed: 'yes' },
      ownProtoCors,
      throwingHeadersCors,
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
        for (const env of [...malformedEnvelopes, {}]) {
          activeDeps.resolveShoppingIntentOriginHeaders = () => env;

          const optRes = await mockedRoute.OPTIONS(
            new NextRequest(
              'https://rate.vn/api/v1/rate/watchlist/intent-check',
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
        }
      }
    );
  });

  it('rejects wildcard ACAO, enforces Cache-Control: no-store and Vary: Origin, and strips control/CRLF/forbidden custom headers', async () => {
    activeDeps.resolveShoppingIntentOriginHeaders = () => ({
      headers: {
        'cache-control': 'public, max-age=3600',
        vary: 'Accept-Encoding',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Expose-Headers': 'X-Evil-Expose',
        'X-Rate-Data-Freshness': '2026-12-27\r\nX-Injected: yes',
        'X-Custom-Crlf': 'val\r\nX-Injected: evil',
        'X-Custom-Control': 'val\u0000null',
        'X-Custom-Surrogate': 'val\uD800bad',
        'X-Custom-NonAscii': 'val-việt',
        'X-Custom-Oversize': 'x'.repeat(600),
        'X-Custom-Valid': 'safe-token',
        'x-custom-valid': 'duplicate-case-ignored',
        'X-Content-Type-Options': 'sniff',
        'Set-Cookie': 'session=hijacked',
        'Invalid Header Name': 'nope',
      },
      origin: null,
      originAllowed: true,
    });

    const postRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(postRes.status, 200);
    assertStandardHardenedHeaders(
      postRes,
      'POST 200 sanitized cors headers',
      VALID_FRESHNESS
    );
    assert.equal(postRes.headers.get('access-control-allow-origin'), null);
    assert.equal(postRes.headers.get('x-custom-crlf'), null);
    assert.equal(postRes.headers.get('x-custom-control'), null);
    assert.equal(postRes.headers.get('x-custom-surrogate'), null);
    assert.equal(postRes.headers.get('x-custom-nonascii'), null);
    assert.equal(postRes.headers.get('x-custom-oversize'), null);
    assert.equal(postRes.headers.get('set-cookie'), null);
    assert.equal(postRes.headers.get('x-injected'), null);
    assert.equal(postRes.headers.get('x-custom-valid'), 'safe-token');

    const optRes = await mockedRoute.OPTIONS(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'OPTIONS',
      })
    );
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('cache-control'), 'no-store');
    assert.equal(optRes.headers.get('vary'), 'Origin');
    assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(optRes.headers.get('ratelimit-limit'), '20');
    assert.equal(optRes.headers.get('ratelimit-remaining'), '20');
    assert.equal(optRes.headers.get('ratelimit-reset'), '60');
    assert.equal(optRes.headers.get('ratelimit-policy'), '20;w=60');
    assert.equal(
      optRes.headers.get('access-control-expose-headers'),
      EXPECTED_EXPOSED_HEADERS
    );
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);
    assert.equal(optRes.headers.get('x-custom-crlf'), null);
    assert.equal(optRes.headers.get('set-cookie'), null);
  });

  it('rejects wildcard origin even if CORS helper marks originAllowed=true and strips ACAO on 403', async () => {
    activeDeps.resolveShoppingIntentOriginHeaders = () => ({
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        Vary: 'Origin',
      },
      origin: '*',
      originAllowed: true,
    });

    const optRes = await mockedRoute.OPTIONS(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-check', {
        method: 'OPTIONS',
        headers: { Origin: '*' },
      })
    );
    assert.equal(optRes.status, 403);
    assertStandardHardenedHeaders(optRes, 'OPTIONS 403 wildcard origin');
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);
    const optBody = (await optRes.json()) as { ok: boolean; code: string };
    assert.equal(optBody.code, 'ORIGIN_NOT_ALLOWED');

    const postRes = await mockedRoute.POST(
      makeValidPostRequest({ Origin: '*' })
    );
    assert.equal(postRes.status, 403);
    assertStandardHardenedHeaders(postRes, 'POST 403 wildcard origin');
    assert.equal(postRes.headers.get('access-control-allow-origin'), null);
    const postBody = (await postRes.json()) as { ok: boolean; code: string };
    assert.equal(postBody.code, 'ORIGIN_NOT_ALLOWED');
  });
});

describe('Wave 161 ingressCheck envelope validation and Retry-After clamping (DOS/Rate#5544)', () => {
  it('fails closed with 503 and Retry-After: 5 on malformed ingressCheck envelopes before body read or quota', async () => {
    let bodyReads = 0;
    let quotaCalls = 0;
    activeDeps.readBoundedJsonBody = async () => {
      bodyReads += 1;
      return { tooLarge: false, value: {} };
    };
    activeDeps.checkIntentMatchDeploymentQuota = async () => {
      quotaCalls += 1;
      return { allowed: true, limit: 20, remaining: 19, resetSeconds: 60 };
    };

    const ownProtoIngress: Record<string, unknown> = {
      allowed: true,
      limit: 60,
      remaining: 59,
      resetSeconds: 60,
    };
    Object.defineProperty(ownProtoIngress, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const malformedIngress: unknown[] = [
      null,
      undefined,
      [],
      'yes',
      42,
      new Date(),
      {},
      { allowed: 'true', limit: 60, remaining: 59, resetSeconds: 60 },
      {
        get allowed() {
          throw new Error('ingress allowed getter boom');
        },
      },
      {
        allowed: false,
        get resetSeconds() {
          throw new Error('ingress reset getter boom');
        },
      },
      ownProtoIngress,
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
        for (const envelope of malformedIngress) {
          activeDeps.checkIngress = () => envelope;
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(
            res.status,
            503,
            'malformed ingressCheck envelope must fail closed with 503'
          );
          assertStandardHardenedHeaders(res, 'POST 503 malformed ingress');
          assert.equal(res.headers.get('retry-after'), '5');
        }
      }
    );

    assert.equal(bodyReads, 0);
    assert.equal(quotaCalls, 0);
  });

  it('clamps Retry-After on ingress 429 responses to [1, 3600] (default 5)', async () => {
    const cases: Array<{ readonly raw: unknown; readonly expected: string }> = [
      { raw: NaN, expected: '5' },
      { raw: Infinity, expected: '5' },
      { raw: -5, expected: '5' },
      { raw: 0, expected: '5' },
      { raw: '15\r\nX-Injected: evil', expected: '5' },
      { raw: 0.2, expected: '1' },
      { raw: 27.4, expected: '28' },
      { raw: 99_999, expected: '3600' },
    ];

    for (const tc of cases) {
      activeDeps.checkIngress = () => ({
        allowed: false,
        limit: 60,
        remaining: 0,
        resetSeconds: tc.raw,
      });
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 429);
      assertStandardHardenedHeaders(res, `POST ingress 429 ${String(tc.raw)}`);
      assert.equal(res.headers.get('ratelimit-policy'), '60;w=60');
      assert.ok(
        (res.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .map((h) => h.trim())
          .includes('RateLimit-Policy')
      );
      assert.equal(res.headers.get('retry-after'), tc.expected);
      assert.equal(res.headers.get('x-injected'), null);
    }
  });
});

describe('Wave 161 bodyRead and validated envelope guards (DOS/Rate#5544)', () => {
  it('fails closed with 500 on malformed or throwing bodyRead envelopes without consuming quota', async () => {
    let quotaCalls = 0;
    activeDeps.checkIntentMatchDeploymentQuota = async () => {
      quotaCalls += 1;
      return { allowed: true, limit: 20, remaining: 19, resetSeconds: 60 };
    };

    const ownProtoBody: Record<string, unknown> = {
      tooLarge: false,
      value: { intents: [{ id: 'i-1', criteria: sampleCriteria }] },
    };
    Object.defineProperty(ownProtoBody, '__proto__', {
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
      ownProtoBody,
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

        // Polluted Object.prototype.tooLarge must not trigger false 413 when bodyRead omits tooLarge
        activeDeps.readBoundedJsonBody = async () => ({ value: null });
        const badJsonRes = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(badJsonRes.status, 400);
        assertStandardHardenedHeaders(badJsonRes, 'POST 400 null bodyRead');
      }
    );

    assert.equal(quotaCalls, 0);
  });

  it('fails closed with 500 on malformed validated envelopes (including intents count outside 1..5, sparse arrays, throwing getters, and own __proto__) without consuming quota', async () => {
    let quotaCalls = 0;
    let checkCalls = 0;
    activeDeps.checkIntentMatchDeploymentQuota = async () => {
      quotaCalls += 1;
      return { allowed: true, limit: 20, remaining: 19, resetSeconds: 60 };
    };
    activeDeps.checkShoppingIntents = async () => {
      checkCalls += 1;
      return { freshness: VALID_FRESHNESS };
    };

    const sparseIntents = new Array(2);
    sparseIntents[1] = { id: 'i-2', criteria: sampleCriteria };

    const throwingElemArray: unknown[] = [
      { id: 'i-1', criteria: sampleCriteria },
    ];
    Object.defineProperty(throwingElemArray, '0', {
      get() {
        throw new Error('intent element getter boom');
      },
      enumerable: true,
      configurable: true,
    });

    const ownProtoValidated: Record<string, unknown> = {
      intents: [{ id: 'i-1', criteria: sampleCriteria }],
      locale: 'en',
      limit: 5,
    };
    Object.defineProperty(ownProtoValidated, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const ownProtoIntentItem: Record<string, unknown> = {
      id: 'i-1',
      criteria: sampleCriteria,
    };
    Object.defineProperty(ownProtoIntentItem, '__proto__', {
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
      new Date(),
      {},
      { intents: null, locale: 'en', limit: 5 },
      { intents: 'not-array', locale: 'en', limit: 5 },
      { intents: [], locale: 'en', limit: 5 },
      {
        intents: Array.from({ length: 6 }, (_, i) => ({
          id: `i-${i + 1}`,
          criteria: sampleCriteria,
        })),
        locale: 'en',
        limit: 5,
      },
      { intents: sparseIntents, locale: 'en', limit: 5 },
      { intents: throwingElemArray, locale: 'en', limit: 5 },
      { intents: [null], locale: 'en', limit: 5 },
      { intents: [{ id: 'i-1', criteria: null }], locale: 'en', limit: 5 },
      {
        intents: [{ id: 123, criteria: sampleCriteria }],
        locale: 'en',
        limit: 5,
      },
      { intents: [ownProtoIntentItem], locale: 'en', limit: 5 },
      {
        get intents() {
          throw new Error('intents getter boom');
        },
        locale: 'en',
        limit: 5,
      },
      {
        intents: [{ id: 'i-1', criteria: sampleCriteria }],
        locale: 123,
        limit: 5,
      },
      {
        intents: [{ id: 'i-1', criteria: sampleCriteria }],
        locale: 'en',
        limit: 0,
      },
      ownProtoValidated,
    ];

    await withPollutedObjectPrototype(
      {
        intents: {
          value: [{ id: 'polluted', criteria: sampleCriteria }],
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        for (const envelope of malformedValidated) {
          activeDeps.validateIntentCheckRequest = () => envelope;
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(
            res.status,
            500,
            'malformed validated envelope must fail closed with 500'
          );
          assertStandardHardenedHeaders(res, 'POST 500 malformed validated');
        }
      }
    );

    assert.equal(quotaCalls, 0);
    assert.equal(checkCalls, 0);
  });

  it('snapshots validated intents once so a mutating getter cannot desync quota cost from executed batch size', async () => {
    let getterReads = 0;
    let chargedCost = -1;
    let executedBatchLen = -1;

    activeDeps.validateIntentCheckRequest = () => ({
      get intents() {
        getterReads += 1;
        if (getterReads === 1) {
          return [
            { id: 'i-1', criteria: sampleCriteria },
            { id: 'i-2', criteria: sampleCriteria },
          ];
        }
        return Array.from({ length: 5 }, (_, idx) => ({
          id: `expanded-${idx + 1}`,
          criteria: sampleCriteria,
        }));
      },
      locale: 'en',
      limit: 5,
    });
    activeDeps.checkIntentMatchDeploymentQuota = async (_key, opts) => {
      chargedCost = opts?.cost ?? -1;
      return { allowed: true, limit: 20, remaining: 18, resetSeconds: 60 };
    };
    activeDeps.checkShoppingIntents = async (input) => {
      executedBatchLen = (input as { intents: unknown[] }).intents.length;
      return {
        locale: 'en',
        count: executedBatchLen,
        checkedAt: VALID_FRESHNESS,
        results: [],
        freshness: VALID_FRESHNESS,
      };
    };

    const res = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res.status, 200);
    assert.equal(getterReads, 1, 'validated.intents must be read exactly once');
    assert.equal(chargedCost, 2);
    assert.equal(executedBatchLen, 2);
  });
});

describe('Wave 161 rateLimitCheck envelope validation and Retry-After clamping (DOS/Rate#5544)', () => {
  it('fails closed with 503 and Retry-After: 5 on malformed rateLimitCheck envelopes without calling checkShoppingIntents', async () => {
    let checkCalls = 0;
    activeDeps.checkShoppingIntents = async () => {
      checkCalls += 1;
      return { freshness: VALID_FRESHNESS };
    };

    const writeOnlyAllowed: Record<string, unknown> = {};
    Object.defineProperty(writeOnlyAllowed, 'allowed', {
      set() {
        // write-only
      },
      enumerable: true,
      configurable: true,
    });

    const ownProtoEnvelope: Record<string, unknown> = {
      allowed: true,
      limit: 20,
      remaining: 19,
      resetSeconds: 60,
    };
    Object.defineProperty(ownProtoEnvelope, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const malformedEnvelopes: unknown[] = [
      null,
      undefined,
      [],
      'allowed',
      42,
      new Date(),
      new Map(),
      {},
      { allowed: 'true', limit: 20, remaining: 19, resetSeconds: 60 },
      { allowed: 1, limit: 20, remaining: 19, resetSeconds: 60 },
      {
        allowed: false,
        quotaStoreUnavailable: 'yes',
        limit: 20,
        remaining: 0,
        resetSeconds: 10,
      },
      writeOnlyAllowed,
      ownProtoEnvelope,
      {
        get allowed() {
          throw new Error('allowed getter boom');
        },
      },
      {
        allowed: false,
        quotaStoreUnavailable: true,
        get resetSeconds() {
          throw new Error('resetSeconds getter boom');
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
        for (const envelope of malformedEnvelopes) {
          activeDeps.checkIntentMatchDeploymentQuota = async () => envelope;
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(res.status, 503);
          assertStandardHardenedHeaders(res, 'POST 503 malformed quota');
          assert.equal(res.headers.get('retry-after'), '5');
        }
      }
    );

    assert.equal(checkCalls, 0);
  });

  it('clamps Retry-After to finite positive integer [1, 3600] (default 5) on 503 quota outage and 429 quota exceeded responses', async () => {
    const cases: Array<{ readonly raw: unknown; readonly expected: string }> = [
      { raw: NaN, expected: '5' },
      { raw: Infinity, expected: '5' },
      { raw: -Infinity, expected: '5' },
      { raw: -10, expected: '5' },
      { raw: -0, expected: '5' },
      { raw: 0, expected: '5' },
      { raw: undefined, expected: '5' },
      { raw: null, expected: '5' },
      { raw: '10\r\nX-Injected: evil', expected: '5' },
      { raw: 0.25, expected: '1' },
      { raw: 1, expected: '1' },
      { raw: 42.3, expected: '43' },
      { raw: 3600, expected: '3600' },
      { raw: 999_999, expected: '3600' },
    ];

    for (const tc of cases) {
      activeDeps.checkIntentMatchDeploymentQuota = async () => ({
        allowed: false,
        quotaStoreUnavailable: true,
        limit: 20,
        remaining: 0,
        resetSeconds: tc.raw,
      });
      const res503 = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res503.status, 503);
      assertStandardHardenedHeaders(
        res503,
        `POST 503 Retry-After ${String(tc.raw)}`
      );
      assert.equal(res503.headers.get('retry-after'), tc.expected);
      assert.equal(res503.headers.get('x-injected'), null);

      activeDeps.checkIntentMatchDeploymentQuota = async () => ({
        allowed: false,
        quotaStoreUnavailable: false,
        limit: 20,
        remaining: 0,
        resetSeconds: tc.raw,
      });
      const res429 = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res429.status, 429);
      assertStandardHardenedHeaders(
        res429,
        `POST 429 Retry-After ${String(tc.raw)}`
      );
      assert.equal(res429.headers.get('ratelimit-policy'), '20;w=60');
      assert.ok(
        (res429.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .map((h) => h.trim())
          .includes('RateLimit-Policy')
      );
      assert.equal(res429.headers.get('retry-after'), tc.expected);
      assert.equal(res429.headers.get('x-injected'), null);
    }
  });

  it('ignores polluted Object.prototype.quotaStoreUnavailable on normal 429 responses', async () => {
    await withPollutedObjectPrototype(
      {
        quotaStoreUnavailable: {
          value: true,
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        activeDeps.checkIntentMatchDeploymentQuota = async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 30,
        });
        const res = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(res.status, 429);
        assertStandardHardenedHeaders(
          res,
          'POST 429 under quotaStoreUnavailable pollution'
        );
        assert.equal(res.headers.get('ratelimit-policy'), '20;w=60');
        assert.ok(
          (res.headers.get('access-control-expose-headers') ?? '')
            .split(',')
            .map((h) => h.trim())
            .includes('RateLimit-Policy')
        );
        assert.equal(res.headers.get('retry-after'), '30');
      }
    );
  });
});

describe('Wave 161 checkShoppingIntents result, freshness sanitization, and prototype-safe error detection (DOS/Rate#5544)', () => {
  it('fails closed with 500 when checkShoppingIntents returns non-plain or unsafe result', async () => {
    class CustomCheckResult {
      freshness = VALID_FRESHNESS;
    }

    const ownProtoResult: Record<string, unknown> = {
      freshness: VALID_FRESHNESS,
    };
    Object.defineProperty(ownProtoResult, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const throwingProtoProxy = new Proxy(
      { freshness: VALID_FRESHNESS },
      {
        getPrototypeOf() {
          throw new Error('hostile getPrototypeOf');
        },
      }
    );

    const invalidResults: unknown[] = [
      null,
      undefined,
      [],
      'not-an-object',
      123,
      true,
      new Date(),
      new Map(),
      new CustomCheckResult(),
      ownProtoResult,
      throwingProtoProxy,
    ];

    for (const invalidResult of invalidResults) {
      activeDeps.checkShoppingIntents = async () => invalidResult;
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 500);
      assertStandardHardenedHeaders(res, 'POST 500 non-plain result');
    }
  });

  it('sanitizes result.freshness against CRLF, control chars, lone surrogates, >64 chars, non-ASCII, inherited prototype, and write-only accessors', async () => {
    const invalidFreshnessValues: unknown[] = [
      '2026-12-27T00:00:00Z\r\nX-Injected: evil',
      '\r\n2026-12-27T00:00:00Z',
      '2026-12-27\nSet-Cookie: a=b',
      '2026-12-27\0null',
      '2026-12-27\t00:00',
      '2026-12-27\x1f00:00',
      '2026-12-27\x7f00:00',
      '2026-12-27\u008500:00',
      '2026-\uD800-01',
      '2026-\uDC00-01',
      'a'.repeat(65),
      '2026-12-27-🔥',
      '2026-12-27-việt',
      '',
      '   ',
      12345,
      null,
      { iso: VALID_FRESHNESS },
    ];

    for (const rawFreshness of invalidFreshnessValues) {
      activeDeps.checkShoppingIntents = async () => ({
        locale: 'en',
        count: 0,
        results: [],
        freshness: rawFreshness,
      });
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 200);
      assertStandardHardenedHeaders(
        res,
        `POST 200 invalid freshness ${String(rawFreshness)}`,
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(res.headers.get('x-injected'), null);
      assert.equal(res.headers.get('set-cookie'), null);
    }

    const maxLenValid = 'a'.repeat(64);
    activeDeps.checkShoppingIntents = async () => ({
      locale: 'en',
      count: 0,
      results: [],
      freshness: maxLenValid,
    });
    const maxLenRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(maxLenRes.status, 200);
    assertStandardHardenedHeaders(maxLenRes, 'POST 200 64-char', maxLenValid);

    await withPollutedObjectPrototype(
      {
        freshness: {
          value: '2099-01-01T00:00:00.000Z',
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        activeDeps.checkShoppingIntents = async () => ({
          locale: 'en',
          count: 0,
          results: [],
        });
        const res = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(res.status, 200);
        assertStandardHardenedHeaders(
          res,
          'POST 200 inherited freshness ignored',
          DATA_FRESHNESS_UNKNOWN
        );
      }
    );

    const writeOnlyFreshnessResult: Record<string, unknown> = {
      locale: 'en',
      count: 0,
      results: [],
    };
    Object.defineProperty(writeOnlyFreshnessResult, 'freshness', {
      set() {
        // write-only
      },
      enumerable: true,
      configurable: true,
    });
    activeDeps.checkShoppingIntents = async () => writeOnlyFreshnessResult;
    const writeOnlyRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(writeOnlyRes.status, 200);
    assertStandardHardenedHeaders(
      writeOnlyRes,
      'POST 200 write-only freshness',
      DATA_FRESHNESS_UNKNOWN
    );
  });

  it('does not walk Object.prototype.name or accept plain objects as RateDataUnavailableError, while preserving genuine and cross-realm 503', async () => {
    await withPollutedObjectPrototype(
      {
        name: {
          value: 'RateDataUnavailableError',
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        const nonUnavailableThrows: unknown[] = [
          {},
          { message: 'plain error object' },
          new Error('generic runtime error'),
          Object.create({ name: 'RateDataUnavailableError' }),
          { name: 'RateDataUnavailableError' },
          {
            get name() {
              throw new Error('throwing name getter');
            },
          },
          new Proxy(new Error('proxy error'), {
            getOwnPropertyDescriptor() {
              throw new Error('proxy descriptor trap');
            },
          }),
        ];

        for (const thrown of nonUnavailableThrows) {
          activeDeps.checkShoppingIntents = async () => {
            throw thrown;
          };
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(res.status, 500);
          assertStandardHardenedHeaders(res, 'POST 500 non-unavailable error');
          assert.equal(res.headers.get('retry-after'), null);
        }

        activeDeps.checkShoppingIntents = async () => {
          throw new RateDataUnavailableError('catalog', {
            message: 'db timeout',
          });
        };
        const genuine503 = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(genuine503.status, 503);
        assertStandardHardenedHeaders(genuine503, 'POST 503 genuine');
        assert.equal(genuine503.headers.get('retry-after'), '5');

        const crossRealmErr = vm.runInNewContext(
          '(() => { const e = new Error("outage"); e.name = "RateDataUnavailableError"; return e; })()'
        ) as unknown;
        activeDeps.checkShoppingIntents = async () => {
          throw crossRealmErr;
        };
        const crossRealm503 = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(crossRealm503.status, 503);
        assertStandardHardenedHeaders(crossRealm503, 'POST 503 cross-realm');
        assert.equal(crossRealm503.headers.get('retry-after'), '5');
      }
    );
  });

  it('ignores polluted Object.prototype.value on getter-only Error name descriptor', async () => {
    const getterErr = new Error('getter-only');
    Object.defineProperty(getterErr, 'name', {
      get() {
        return 'Error';
      },
      enumerable: true,
      configurable: true,
    });
    const prevDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'value');
    activeDeps.checkShoppingIntents = async () => {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = 'RateDataUnavailableError';
      desc.writable = true;
      desc.enumerable = true;
      desc.configurable = true;
      Object.defineProperty(Object.prototype, 'value', desc);
      throw getterErr;
    };
    try {
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 500);
      assertStandardHardenedHeaders(res, 'POST 500 getter-only error');
    } finally {
      if (prevDesc) {
        Object.defineProperty(Object.prototype, 'value', prevDesc);
      } else {
        delete (Object.prototype as Record<string, unknown>).value;
      }
    }
  });

  it('preserves 400 zero-quota-cost PublicApiError and 413 oversized payload contracts', async () => {
    let quotaCalls = 0;
    activeDeps.checkIntentMatchDeploymentQuota = async () => {
      quotaCalls += 1;
      return { allowed: true, limit: 20, remaining: 19, resetSeconds: 60 };
    };

    activeDeps.validateIntentCheckRequest = () => {
      throw new PublicApiError('Invalid intents payload');
    };
    const badRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(badRes.status, 400);
    assertStandardHardenedHeaders(badRes, 'POST 400 PublicApiError');
    const badBody = (await badRes.json()) as { ok: boolean; error: string };
    assert.equal(badBody.ok, false);
    assert.equal(badBody.error, 'Invalid intents payload');

    activeDeps.validateIntentCheckRequest = (raw) =>
      realShoppingIntent.validateIntentCheckRequest(raw);
    const tooLargeRes = await mockedRoute.POST(
      makeValidPostRequest(
        {},
        JSON.stringify({ pad: 'a'.repeat(32_768 + 512) })
      )
    );
    assert.equal(tooLargeRes.status, 413);
    assertStandardHardenedHeaders(tooLargeRes, 'POST 413 oversized');
    assert.equal(quotaCalls, 0, '400 and 413 must consume 0 shared quota');
  });
});

describe('Wave 227 deployment-scope 429 parity and client RateLimit-Policy headers (DOS/Rate#6528)', () => {
  it('omits client RateLimit-* headers, preserves stripped Access-Control-Expose-Headers, and returns neutral copy on deployment-scope 429s', async () => {
    const cases: Array<{ readonly raw: unknown; readonly expected: string }> = [
      { raw: NaN, expected: '5' },
      { raw: 0.25, expected: '1' },
      { raw: 31, expected: '31' },
      { raw: 42.3, expected: '43' },
      { raw: 999_999, expected: '3600' },
    ];

    for (const tc of cases) {
      activeDeps.checkIntentMatchDeploymentQuota = async () => ({
        allowed: false,
        limit: 20,
        remaining: 0,
        resetSeconds: tc.raw,
        scope: 'deployment',
      });
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('vary'), 'Origin');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(res.headers.get('retry-after'), tc.expected);
      assert.equal(res.headers.get('ratelimit-limit'), null);
      assert.equal(res.headers.get('ratelimit-remaining'), null);
      assert.equal(res.headers.get('ratelimit-reset'), null);
      assert.equal(res.headers.get('ratelimit-policy'), null);
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        'Retry-After, X-Rate-Data-Freshness'
      );
      const body = (await res.json()) as {
        ok: boolean;
        error: string;
        code: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
      assert.equal(
        body.error,
        'Shopping intent checking is temporarily at deployment capacity. Please retry shortly.'
      );
    }
  });

  it('ignores polluted Object.prototype.scope and fails closed with 503 on throwing scope getter', async () => {
    await withPollutedObjectPrototype(
      {
        scope: {
          value: 'deployment',
          writable: true,
          enumerable: true,
          configurable: true,
        },
      },
      async () => {
        activeDeps.checkIntentMatchDeploymentQuota = async () => ({
          allowed: false,
          limit: 20,
          remaining: 0,
          resetSeconds: 29,
        });
        const res = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(res.status, 429);
        assertStandardHardenedHeaders(res, 'POST 429 scope pollution');
        assert.equal(res.headers.get('ratelimit-limit'), '20');
        assert.equal(res.headers.get('ratelimit-remaining'), '0');
        assert.equal(res.headers.get('ratelimit-reset'), '29');
        assert.equal(res.headers.get('ratelimit-policy'), '20;w=60');
        assert.equal(res.headers.get('retry-after'), '29');
        const body = (await res.json()) as { error: string };
        assert.match(body.error, /Maximum 20/);
      }
    );

    activeDeps.checkIntentMatchDeploymentQuota = async () => ({
      allowed: false,
      limit: 20,
      remaining: 0,
      resetSeconds: 20,
      get scope() {
        throw new Error('scope getter boom');
      },
    });
    const throwingScopeRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(throwingScopeRes.status, 503);
    assertStandardHardenedHeaders(throwingScopeRes, 'POST 503 throwing scope');
    assert.equal(throwingScopeRes.headers.get('retry-after'), '5');
  });

  it('emits RateLimit-Policy: 20;w=60 on client-scoped 200, 400, 413, 500, and 503 responses', async () => {
    // 200
    const res200 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res200.status, 200);
    assertStandardHardenedHeaders(res200, 'POST 200 policy', VALID_FRESHNESS);
    assert.equal(res200.headers.get('ratelimit-policy'), '20;w=60');

    // 400 invalid JSON
    const res400 = await mockedRoute.POST(
      makeValidPostRequest({}, '{invalid-json')
    );
    assert.equal(res400.status, 400);
    assertStandardHardenedHeaders(res400, 'POST 400 policy');
    assert.equal(res400.headers.get('ratelimit-policy'), '20;w=60');

    // 413 oversized payload
    const res413 = await mockedRoute.POST(
      makeValidPostRequest(
        {},
        JSON.stringify({ pad: 'a'.repeat(32_768 + 512) })
      )
    );
    assert.equal(res413.status, 413);
    assertStandardHardenedHeaders(res413, 'POST 413 policy');
    assert.equal(res413.headers.get('ratelimit-policy'), '20;w=60');

    // 500 handler failure
    activeDeps.checkShoppingIntents = async () => {
      throw new Error('boom');
    };
    const res500 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res500.status, 500);
    assertStandardHardenedHeaders(res500, 'POST 500 policy');
    assert.equal(res500.headers.get('ratelimit-policy'), '20;w=60');

    // 503 data unavailable
    activeDeps.checkShoppingIntents = async () => {
      throw new RateDataUnavailableError('catalog', { message: 'timeout' });
    };
    const res503Data = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res503Data.status, 503);
    assertStandardHardenedHeaders(res503Data, 'POST 503 data policy');
    assert.equal(res503Data.headers.get('ratelimit-policy'), '20;w=60');

    // 503 quota store unavailable
    activeDeps.checkIntentMatchDeploymentQuota = async () => ({
      allowed: false,
      quotaStoreUnavailable: true,
      limit: 20,
      remaining: 0,
      resetSeconds: 12,
    });
    const res503Quota = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res503Quota.status, 503);
    assertStandardHardenedHeaders(res503Quota, 'POST 503 quota policy');
    assert.equal(res503Quota.headers.get('ratelimit-policy'), '20;w=60');
  });
});

describe('Outer POST catch 500/503 RateLimit headers (DOS/Rate#6764)', () => {
  it('emits 20/min policy headers and never leaks 120;w=60 on outer catch 500 and 503', async () => {
    const cases: Array<{
      readonly label: string;
      readonly expectedStatus: number;
      readonly expectedError: string;
      readonly expectedCode: string;
      readonly expectedRetryAfter: string | null;
      readonly makeOuterError: () => unknown;
    }> = [
      {
        label: 'outer catch 500',
        expectedStatus: 500,
        expectedError: 'Failed to check shopping intents against catalog',
        expectedCode: 'INTERNAL_ERROR',
        expectedRetryAfter: null,
        makeOuterError: () => new Error('inner catch failure'),
      },
      {
        label: 'outer catch 503',
        expectedStatus: 503,
        expectedError: 'Catalog or live offer data temporarily unavailable',
        expectedCode: 'SERVICE_UNAVAILABLE',
        expectedRetryAfter: '5',
        makeOuterError: () =>
          new RateDataUnavailableError('catalog', { message: 'outage' }),
      },
    ];

    for (const tc of cases) {
      let rlCalls = 0;
      activeDeps.buildRateLimitHeaders = (result) => {
        rlCalls += 1;
        if (rlCalls === 2) {
          throw tc.makeOuterError();
        }
        return realApiHandler.buildRateLimitHeaders(result);
      };
      activeDeps.checkShoppingIntents = async () => {
        throw new Error('trigger inner catch');
      };

      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(
        rlCalls,
        2,
        `${tc.label}: must escape inner catch into outer POST catch`
      );
      assert.equal(res.status, tc.expectedStatus);
      assertStandardHardenedHeaders(res, tc.label);
      assert.equal(res.headers.get('ratelimit-limit'), '20');
      assert.equal(res.headers.get('ratelimit-remaining'), '20');
      assert.equal(res.headers.get('ratelimit-reset'), '60');
      assert.equal(res.headers.get('ratelimit-policy'), '20;w=60');
      assert.equal(res.headers.get('retry-after'), tc.expectedRetryAfter);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      assert.equal(res.headers.get('access-control-allow-methods'), null);
      const body = (await res.json()) as {
        ok: boolean;
        error: string;
        code?: string;
      };
      assert.deepEqual(body, {
        ok: false,
        error: tc.expectedError,
        code: tc.expectedCode,
      });
    }
  });
});
