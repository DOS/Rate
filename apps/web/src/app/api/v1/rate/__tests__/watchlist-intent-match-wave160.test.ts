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
import * as realRouteModule from '../watchlist/intent-match/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const routeFilePath = path.resolve(
  testDir,
  '../watchlist/intent-match/route.ts'
);
const require = createRequire(import.meta.url);

const EXPECTED_EXPOSED_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';
const VALID_FRESHNESS = '2026-12-27T04:00:00.000Z';
const ALLOWED_ORIGIN = 'https://rate.vn';
const DISALLOWED_ORIGIN = 'https://attacker.example';

interface MockIntentMatchDeps {
  resolveShoppingIntentOriginHeaders: (
    request: Request | undefined,
    methods?: string
  ) => unknown;
  checkIntentMatchDeploymentQuota: (clientKey: string) => Promise<unknown>;
  validateIntentMatchRequest: (raw: unknown) => unknown;
  matchShoppingIntent: (input: unknown) => Promise<unknown>;
}

interface RouteHandlers {
  readonly OPTIONS: (request?: NextRequest) => Promise<Response>;
  readonly POST: (request: NextRequest) => Promise<Response>;
}

function defaultDeps(): MockIntentMatchDeps {
  return {
    resolveShoppingIntentOriginHeaders: (request, methods) =>
      realShoppingIntent.resolveShoppingIntentOriginHeaders(request, methods),
    checkIntentMatchDeploymentQuota: async () => ({
      allowed: true,
      limit: realShoppingIntent.INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: realShoppingIntent.INTENT_MATCH_CLIENT_LIMIT_PER_MIN - 1,
      resetSeconds: 60,
    }),
    validateIntentMatchRequest: (raw) =>
      realShoppingIntent.validateIntentMatchRequest(raw),
    matchShoppingIntent: async () => ({
      locale: 'en',
      criteria: {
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
      },
      summaryText: 'Laptops under 25M',
      summaryChips: [],
      matches: [],
      totalCandidates: 0,
      freshness: VALID_FRESHNESS,
    }),
  };
}

let activeDeps: MockIntentMatchDeps = defaultDeps();

function loadMockedRouteModule(): RouteHandlers {
  const mod = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  const resolvedRoute = require.resolve(routeFilePath);
  delete require.cache[resolvedRoute];

  const proxyShoppingIntent = {
    ...realShoppingIntent,
    resolveShoppingIntentOriginHeaders(
      request: Request | undefined,
      methods?: string
    ) {
      return activeDeps.resolveShoppingIntentOriginHeaders(request, methods);
    },
    checkIntentMatchDeploymentQuota(clientKey: string) {
      return activeDeps.checkIntentMatchDeploymentQuota(clientKey);
    },
    validateIntentMatchRequest(raw: unknown) {
      return activeDeps.validateIntentMatchRequest(raw);
    },
    matchShoppingIntent(input: unknown) {
      return activeDeps.matchShoppingIntent(input);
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
    criteria: { categorySlug: 'laptops', maxPriceVnd: 25_000_000 },
    locale: 'en',
    limit: 5,
  })
): NextRequest {
  return new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ALLOWED_ORIGIN,
      'x-forwarded-for': '203.0.113.160',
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

describe('Wave 160 static invariants for watchlist intent-match route (DOS/Rate#5532)', () => {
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
    assert.match(src, /ensureFreshnessHeader\(/);
    assert.match(src, /\bisPlainRecord\(/);
    assert.match(src, /\bObject\.hasOwn\(/);
  });
});

describe('Wave 160 HTTP 200 freshness, CORS expose, Cache-Control, and Vary enforcement (DOS/Rate#5532)', () => {
  it('wraps HTTP 200 in ensureFreshnessHeader and preserves Access-Control-Expose-Headers, Cache-Control: no-store, and Vary: Origin', async () => {
    const res = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res.status, 200);
    assertStandardHardenedHeaders(res, 'POST 200', VALID_FRESHNESS);
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      ALLOWED_ORIGIN
    );
    const body = (await res.json()) as {
      ok: boolean;
      data: { freshness: string };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.freshness, VALID_FRESHNESS);
  });

  it('enforces Cache-Control: no-store, Vary: Origin, Access-Control-Expose-Headers, and no wildcard ACAO on 200 and OPTIONS 204 even if cors helper omits or overrides them', async () => {
    activeDeps.resolveShoppingIntentOriginHeaders = () => ({
      headers: {
        'cache-control': 'public, max-age=3600',
        vary: 'Accept-Encoding',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'X-Content-Type-Options': 'sniff',
      },
      origin: null,
      originAllowed: true,
    });

    const postRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(postRes.status, 200);
    assertStandardHardenedHeaders(
      postRes,
      'POST 200 with overridden cors headers',
      VALID_FRESHNESS
    );
    assert.equal(postRes.headers.get('access-control-allow-origin'), null);

    const optRes = await mockedRoute.OPTIONS(
      new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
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
    assert.equal(optRes.headers.get('access-control-allow-origin'), null);
  });

  it('never leaks wildcard Access-Control-Allow-Origin: * on POST error paths without Origin', async () => {
    const noOriginReq = new NextRequest(
      'https://rate.vn/api/v1/rate/watchlist/intent-match',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.161',
        },
        body: '{invalid-json',
      }
    );
    const badJsonRes = await mockedRoute.POST(noOriginReq);
    assert.equal(badJsonRes.status, 400);
    assertStandardHardenedHeaders(badJsonRes, 'POST 400 without Origin');
    assert.equal(badJsonRes.headers.get('access-control-allow-origin'), null);

    activeDeps.resolveShoppingIntentOriginHeaders = () => {
      throw new Error('cors helper failure');
    };
    const errRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(errRes.status, 500);
    assertStandardHardenedHeaders(errRes, 'POST 500 cors throw');
    assert.equal(errRes.headers.get('access-control-allow-origin'), null);
  });
});

describe('Wave 160 OPTIONS fail-closed behavior (DOS/Rate#5532)', () => {
  it('returns 500 INTERNAL_ERROR with FALLBACK_NO_STORE_HEADERS and ensureFreshnessHeader instead of 204 when OPTIONS throws', async () => {
    for (const thrown of [
      new Error('origin resolver boom'),
      'string throw',
      null,
    ]) {
      activeDeps.resolveShoppingIntentOriginHeaders = () => {
        throw thrown;
      };
      const res = await mockedRoute.OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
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

  it('fails closed with 500 INTERNAL_ERROR when OPTIONS receives malformed cors envelope', async () => {
    const malformedEnvelopes: unknown[] = [
      null,
      undefined,
      [],
      'bad',
      { headers: null, origin: null, originAllowed: true },
      { headers: {}, origin: 123, originAllowed: true },
      { headers: {}, origin: null, originAllowed: 'yes' },
    ];
    for (const env of malformedEnvelopes) {
      activeDeps.resolveShoppingIntentOriginHeaders = () => env;
      const res = await mockedRoute.OPTIONS(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist/intent-match', {
          method: 'OPTIONS',
        })
      );
      assert.equal(res.status, 500);
      assertStandardHardenedHeaders(res, 'OPTIONS malformed cors 500');
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'INTERNAL_ERROR');
    }
  });
});

describe('Wave 160 prototype-safe safeIsRateDataUnavailableError (DOS/Rate#5532)', () => {
  it('does not walk Object.prototype.name or accept non-Error plain objects as RateDataUnavailableError', async () => {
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
          activeDeps.matchShoppingIntent = async () => {
            throw thrown;
          };
          const res = await mockedRoute.POST(makeValidPostRequest());
          assert.equal(
            res.status,
            500,
            'non-RateDataUnavailableError throw must return 500 even under Object.prototype.name pollution'
          );
          assertStandardHardenedHeaders(res, 'POST 500 non-unavailable error');
          assert.equal(res.headers.get('retry-after'), null);
        }

        // Genuine RateDataUnavailableError -> 503 with Retry-After: 5
        activeDeps.matchShoppingIntent = async () => {
          throw new RateDataUnavailableError('catalog', {
            message: 'db timeout',
          });
        };
        const genuine503 = await mockedRoute.POST(makeValidPostRequest());
        assert.equal(genuine503.status, 503);
        assertStandardHardenedHeaders(genuine503, 'POST 503 genuine');
        assert.equal(genuine503.headers.get('retry-after'), '5');

        // Cross-realm Error with own name='RateDataUnavailableError' -> 503
        const crossRealmErr = vm.runInNewContext(
          '(() => { const e = new Error("outage"); e.name = "RateDataUnavailableError"; return e; })()'
        ) as unknown;
        activeDeps.matchShoppingIntent = async () => {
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
    let polluted = false;
    activeDeps.matchShoppingIntent = async () => {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = 'RateDataUnavailableError';
      desc.writable = true;
      desc.enumerable = true;
      desc.configurable = true;
      Object.defineProperty(Object.prototype, 'value', desc);
      polluted = true;
      throw getterErr;
    };
    try {
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(polluted, true);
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

  it('preserves PublicApiError 400 mapping with hardened headers', async () => {
    activeDeps.matchShoppingIntent = async () => {
      throw new PublicApiError('Unsupported criteria combination');
    };
    const res = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res.status, 400);
    assertStandardHardenedHeaders(res, 'POST 400 PublicApiError');
    const body = (await res.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.equal(body.error, 'Unsupported criteria combination');
  });
});

describe('Wave 160 rateLimitCheck envelope validation and Retry-After clamping (DOS/Rate#5532)', () => {
  it('fails closed with 503 and Retry-After: 5 on malformed rateLimitCheck envelopes without calling matchShoppingIntent', async () => {
    let matchCalls = 0;
    activeDeps.matchShoppingIntent = async () => {
      matchCalls += 1;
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

    const throwingAllowed = {
      get allowed() {
        throw new Error('allowed getter boom');
      },
    };

    const throwingReset = {
      allowed: false,
      quotaStoreUnavailable: true,
      get resetSeconds() {
        throw new Error('resetSeconds getter boom');
      },
    };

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
      { allowed: null, limit: 20, remaining: 19, resetSeconds: 60 },
      {
        allowed: false,
        quotaStoreUnavailable: 'yes',
        limit: 20,
        remaining: 0,
        resetSeconds: 10,
      },
      writeOnlyAllowed,
      ownProtoEnvelope,
      throwingAllowed,
      throwingReset,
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
          assert.equal(
            res.status,
            503,
            'malformed rateLimitCheck envelope must fail closed with 503'
          );
          assertStandardHardenedHeaders(res, 'POST 503 malformed limiter');
          assert.equal(res.headers.get('retry-after'), '5');
        }
      }
    );

    assert.equal(
      matchCalls,
      0,
      'matchShoppingIntent must never run when rateLimitCheck envelope is malformed'
    );
  });

  it('clamps Retry-After to finite positive integer [1, 3600] (default 5) on 503 quota store outage and 429 rate limit responses', async () => {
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
      assertStandardHardenedHeaders(res503, `POST 503 Retry-After ${tc.raw}`);
      assert.equal(
        res503.headers.get('retry-after'),
        tc.expected,
        `503 Retry-After for raw=${String(tc.raw)}`
      );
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
      assertStandardHardenedHeaders(res429, `POST 429 Retry-After ${tc.raw}`);
      assert.equal(res429.headers.get('ratelimit-policy'), '20;w=60');
      assert.ok(
        (res429.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .map((h) => h.trim())
          .includes('RateLimit-Policy')
      );
      assert.equal(
        res429.headers.get('retry-after'),
        tc.expected,
        `429 Retry-After for raw=${String(tc.raw)}`
      );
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

describe('Wave 160 matchShoppingIntent result validation and freshness header sanitization (DOS/Rate#5532)', () => {
  it('fails closed with 500 when matchShoppingIntent returns a non-plain or unsafe result', async () => {
    class CustomMatchResult {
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
      new CustomMatchResult(),
      ownProtoResult,
      throwingProtoProxy,
    ];

    for (const invalidResult of invalidResults) {
      activeDeps.matchShoppingIntent = async () => invalidResult;
      const res = await mockedRoute.POST(makeValidPostRequest());
      assert.equal(
        res.status,
        500,
        'non-plain matchShoppingIntent result must fail closed with 500'
      );
      assertStandardHardenedHeaders(res, 'POST 500 non-plain result');
    }
  });

  it('rejects CRLF, control characters, lone surrogates, >64 chars, non-ASCII, and inherited prototype freshness, falling back to unknown', async () => {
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
      activeDeps.matchShoppingIntent = async () => ({
        locale: 'en',
        matches: [],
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

    // Boundary length 64 printable ASCII is accepted
    const maxLenValid = 'a'.repeat(64);
    activeDeps.matchShoppingIntent = async () => ({
      locale: 'en',
      matches: [],
      freshness: maxLenValid,
    });
    const maxLenRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(maxLenRes.status, 200);
    assertStandardHardenedHeaders(maxLenRes, 'POST 200 64-char', maxLenValid);

    // Must not read inherited Object.prototype.freshness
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
        activeDeps.matchShoppingIntent = async () => ({
          locale: 'en',
          matches: [],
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

    // Write-only freshness accessor falls back to unknown
    const writeOnlyFreshnessResult: Record<string, unknown> = {
      locale: 'en',
      matches: [],
    };
    Object.defineProperty(writeOnlyFreshnessResult, 'freshness', {
      set() {
        // write-only
      },
      enumerable: true,
      configurable: true,
    });
    activeDeps.matchShoppingIntent = async () => writeOnlyFreshnessResult;
    const writeOnlyRes = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(writeOnlyRes.status, 200);
    assertStandardHardenedHeaders(
      writeOnlyRes,
      'POST 200 write-only freshness',
      DATA_FRESHNESS_UNKNOWN
    );
  });
});

describe('Wave 160 quota-before-body-validation order invariant (DOS/Rate#5532)', () => {
  it('checks quota before body parsing and validation on invalid JSON and oversized payloads', async () => {
    let quotaCalls = 0;
    activeDeps.checkIntentMatchDeploymentQuota = async () => {
      quotaCalls += 1;
      return {
        allowed: true,
        limit: 20,
        remaining: 19,
        resetSeconds: 60,
      };
    };

    const badJsonRes = await mockedRoute.POST(
      makeValidPostRequest({}, '{malformed-json')
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal(quotaCalls, 1);

    const oversizeRes = await mockedRoute.POST(
      makeValidPostRequest({}, JSON.stringify({ pad: 'x'.repeat(20_000) }))
    );
    assert.equal(oversizeRes.status, 413);
    assert.equal(quotaCalls, 2);

    // When quota is exhausted, malformed JSON still returns 429 (quota runs first)
    activeDeps.checkIntentMatchDeploymentQuota = async () => {
      quotaCalls += 1;
      return {
        allowed: false,
        limit: 20,
        remaining: 0,
        resetSeconds: 45,
      };
    };
    const deniedBadJsonRes = await mockedRoute.POST(
      makeValidPostRequest({}, '{malformed-json')
    );
    assert.equal(deniedBadJsonRes.status, 429);
    assert.equal(quotaCalls, 3);
    assertStandardHardenedHeaders(deniedBadJsonRes, 'POST 429 before body');
    assert.equal(deniedBadJsonRes.headers.get('ratelimit-policy'), '20;w=60');
    assert.ok(
      (deniedBadJsonRes.headers.get('access-control-expose-headers') ?? '')
        .split(',')
        .map((h) => h.trim())
        .includes('RateLimit-Policy')
    );
    assert.equal(deniedBadJsonRes.headers.get('retry-after'), '45');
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
        'Shopping intent matching is temporarily at deployment capacity. Please retry shortly.'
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
      makeValidPostRequest({}, JSON.stringify({ pad: 'x'.repeat(20_000) }))
    );
    assert.equal(res413.status, 413);
    assertStandardHardenedHeaders(res413, 'POST 413 policy');
    assert.equal(res413.headers.get('ratelimit-policy'), '20;w=60');

    // 500 handler failure
    activeDeps.matchShoppingIntent = async () => {
      throw new Error('boom');
    };
    const res500 = await mockedRoute.POST(makeValidPostRequest());
    assert.equal(res500.status, 500);
    assertStandardHardenedHeaders(res500, 'POST 500 policy');
    assert.equal(res500.headers.get('ratelimit-policy'), '20;w=60');

    // 503 data unavailable
    activeDeps.matchShoppingIntent = async () => {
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
  function loadRouteWithApiHandlerMock(
    buildRateLimitHeadersImpl: typeof realApiHandler.buildRateLimitHeaders
  ): RouteHandlers {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    const resolvedRoute = require.resolve(routeFilePath);
    delete require.cache[resolvedRoute];

    const proxyShoppingIntent = {
      ...realShoppingIntent,
      resolveShoppingIntentOriginHeaders(
        request: Request | undefined,
        methods?: string
      ) {
        return activeDeps.resolveShoppingIntentOriginHeaders(request, methods);
      },
      checkIntentMatchDeploymentQuota(clientKey: string) {
        return activeDeps.checkIntentMatchDeploymentQuota(clientKey);
      },
      validateIntentMatchRequest(raw: unknown) {
        return activeDeps.validateIntentMatchRequest(raw);
      },
      matchShoppingIntent(input: unknown) {
        return activeDeps.matchShoppingIntent(input);
      },
    };

    const proxyApiHandler = {
      ...realApiHandler,
      buildRateLimitHeaders: buildRateLimitHeadersImpl,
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
        expectedError: 'Failed to match shopping intent against catalog',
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
      const isolatedRoute = loadRouteWithApiHandlerMock((result) => {
        rlCalls += 1;
        if (rlCalls === 2) {
          throw tc.makeOuterError();
        }
        return realApiHandler.buildRateLimitHeaders(result);
      });
      activeDeps.matchShoppingIntent = async () => {
        throw new Error('trigger inner catch');
      };

      const res = await isolatedRoute.POST(makeValidPostRequest());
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
