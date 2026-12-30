import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { encodeReviewCursor } from '@/lib/review-cursor';
import {
  BoundedSlidingWindowRateLimiter,
  MAX_JSON_BODY_BYTES,
  PUBLIC_API_CORS_HEADERS,
  PublicApiError,
  countPlausibleInStockOffers,
  extractClientRateLimitKey,
  inspectRateLimitResponse,
  isSafeCrowdIngestHttpUrl,
  jsonApiError,
  parseBoundedIntParam,
  parseBoundedNumberParam,
  parseBoundedStringParam,
  parseCatalogLocationSectorFilters,
  parseCompareSlugsParam,
  parseFiniteDecimalInput,
  parseProductsFilterBounds,
  parseReviewsQueryParams,
  parseVersusQueryParams,
  parseWatchlistSlugsParam,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  resolveCatalogLocationSectorItemIds,
  resolveInspectObservedPrices,
  resolveReviewVoteInput,
  sanitizePublicApiError,
  selectBestOfferFromListings,
  specFiltersOutsideCategory,
  trimEdgeControlAndWhitespace,
  withPlausibleMinPrice,
  withPublicOfferReviewRisk,
  withPublicReviewRisk,
} from '../api-handler';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

async function withPollutedObjectPrototype(
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(props)) {
      saved.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
      const desc = Object.assign(Object.create(null) as PropertyDescriptor, {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });
      Object.defineProperty(objectProto, key, desc);
    }
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        const cleanDesc = Object.assign(
          Object.create(null) as PropertyDescriptor,
          desc
        );
        Object.defineProperty(objectProto, key, cleanDesc);
      } else {
        delete objectProto[key];
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`Throwing getter accessed for ${key}`);
    },
  });
  return target;
}

function toNullProto<T extends object>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

test('withPublicReviewRisk and withPublicOfferReviewRisk block prototype pollution, throwing getters, and non-plain objects', async () => {
  await withPollutedObjectPrototype(
    {
      dosafe_risk_known: false,
      dosafe_risk_score: 99,
      review_risk_score: 88,
      review_risk_breakdown: { total_reviews: 42 },
      merchant: {
        review_risk_score: 77,
        review_risk_breakdown: { total_reviews: 10 },
      },
    },
    () => {
      const bareMerchant = withPublicReviewRisk({});
      assert.equal(bareMerchant.review_risk_score, null);
      assert.equal(bareMerchant.dosafe_risk_score, undefined);
      assert.equal(
        Object.prototype.hasOwnProperty.call(bareMerchant, 'dosafe_risk_known'),
        false
      );

      const safeOfferWithoutMerchant = withPublicOfferReviewRisk({
        id: 'o-1',
      } as { id: string; merchant?: null });
      assert.deepEqual(safeOfferWithoutMerchant, { id: 'o-1' });

      const nullProtoMerchant = withPublicReviewRisk(
        toNullProto({
          id: 'm-null-proto',
          review_risk_score: 25,
          review_risk_breakdown: toNullProto({ total_reviews: 12 }),
          dosafe_risk_known: true,
          dosafe_risk_score: 5,
        })
      );
      assert.equal(nullProtoMerchant.review_risk_score, 25);
      assert.equal(nullProtoMerchant.dosafe_risk_score, 5);
    }
  );

  // Non-plain objects return safe null risk payload without throwing
  for (const invalid of [
    null,
    undefined,
    'bad',
    123,
    [],
    new Date(),
    new Map(),
  ]) {
    const out = withPublicReviewRisk(
      invalid as unknown as Parameters<typeof withPublicReviewRisk>[0]
    );
    assert.equal(out.review_risk_score, null);
    assert.equal(out.dosafe_risk_score, null);
    assert.equal(
      withPublicOfferReviewRisk(
        invalid as unknown as Parameters<typeof withPublicOfferReviewRisk>[0]
      ),
      invalid
    );
  }

  // Throwing getters on merchant and offer fields do not crash
  const throwingMerchant = {
    id: 'm-throw',
    review_risk_score: 18,
    review_risk_breakdown: { total_reviews: 4 },
  };
  withThrowingGetter(throwingMerchant, 'dosafe_risk_known');
  withThrowingGetter(throwingMerchant, 'dosafe_risk_score');
  withThrowingGetter(throwingMerchant, 'extra_field');
  const sanitized = withPublicReviewRisk(throwingMerchant);
  assert.equal(sanitized.id, 'm-throw');
  assert.equal(sanitized.review_risk_score, 18);
  assert.equal(sanitized.dosafe_risk_score, undefined);

  const throwingOffer: { id: string; merchant?: null } = { id: 'o-throw' };
  withThrowingGetter(throwingOffer, 'merchant');
  assert.equal(withPublicOfferReviewRisk(throwingOffer), throwingOffer);
});

test('sanitizePublicApiError guards throwing getters and Object.prototype pollution', async () => {
  await withPollutedObjectPrototype(
    {
      message: 'Polluted prototype message',
      status: 200,
      code: 'POLLUTED',
    },
    () => {
      const protoOnlyErr = Object.create(
        PublicApiError.prototype
      ) as PublicApiError;
      assert.equal(
        sanitizePublicApiError(protoOnlyErr, 'Fallback message'),
        'Fallback message'
      );

      const validErr = new PublicApiError('Clean validation message');
      assert.equal(
        sanitizePublicApiError(validErr, 'Fallback message'),
        'Clean validation message'
      );
    }
  );

  const getterErr = new PublicApiError('Initial');
  withThrowingGetter(getterErr, 'message');
  withThrowingGetter(getterErr, 'status');
  withThrowingGetter(getterErr, 'code');
  assert.equal(
    sanitizePublicApiError(getterErr, 'Safe fallback'),
    'Safe fallback'
  );

  const validWithThrowingMeta = new PublicApiError('Allowed message');
  withThrowingGetter(validWithThrowingMeta, 'status');
  withThrowingGetter(validWithThrowingMeta, 'code');
  assert.equal(
    sanitizePublicApiError(validWithThrowingMeta, 'Safe fallback'),
    'Allowed message'
  );
});

test('jsonApiError, payloadTooLargeResponse, and rateLimitExceededResponse sanitize headers and retryAfterSeconds', async () => {
  await withPollutedObjectPrototype(
    {
      'Cache-Control': 'public, max-age=86400',
      'X-Polluted': 'should-not-leak',
    },
    async () => {
      const badHeaders = Object.create(Object.prototype) as Record<
        string,
        string
      >;
      badHeaders['X-Valid'] = 'ok';
      Object.defineProperty(badHeaders, 'X-NonString', {
        value: 12345,
        enumerable: true,
      });
      Object.defineProperty(badHeaders, 'constructor', {
        value: 'bad',
        enumerable: true,
      });
      Object.defineProperty(badHeaders, 'prototype', {
        value: 'bad',
        enumerable: true,
      });
      withThrowingGetter(badHeaders, 'X-Throwing');

      const errRes = jsonApiError(
        400,
        'Fallback error',
        new PublicApiError('Validation failed'),
        badHeaders
      );
      assert.equal(errRes.status, 400);
      assert.equal(errRes.headers.get('cache-control'), 'no-store');
      assert.equal(errRes.headers.get('x-valid'), 'ok');
      assert.equal(errRes.headers.get('x-nonstring'), null);
      assert.equal(errRes.headers.get('x-polluted'), null);
      assert.equal(errRes.headers.get('x-throwing'), null);
      assert.deepEqual(await errRes.json(), {
        ok: false,
        error: 'Validation failed',
      });

      const res413 = payloadTooLargeResponse(badHeaders);
      assert.equal(res413.status, 413);
      assert.equal(res413.headers.get('cache-control'), 'no-store');
      assert.equal(res413.headers.get('x-valid'), 'ok');

      // Invalid retryAfterSeconds values fall back to 60; overly large values clamp to 86400
      for (const badRetry of [0, -10, Number.NaN, Infinity, 1.5]) {
        const res429 = rateLimitExceededResponse(
          'Rate limited',
          PUBLIC_API_CORS_HEADERS,
          badRetry
        );
        assert.equal(res429.status, 429);
        assert.equal(res429.headers.get('retry-after'), '60');
        assert.equal(res429.headers.get('cache-control'), 'no-store');
      }

      const clamped429 = rateLimitExceededResponse(
        'Rate limited',
        PUBLIC_API_CORS_HEADERS,
        999_999
      );
      assert.equal(clamped429.headers.get('retry-after'), '86400');
      assert.equal(clamped429.headers.get('ratelimit-policy'), null);
      assert.equal(
        clamped429.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
      );

      // Opt-in windowSeconds emits accurate RateLimit-Policy even when resetSeconds shrinks mid-window
      const midWindow429 = rateLimitExceededResponse(
        'Rate limited',
        PUBLIC_API_CORS_HEADERS,
        86_400,
        { limit: 10, resetSeconds: 17, windowSeconds: 86_400 }
      );
      assert.equal(midWindow429.headers.get('ratelimit-limit'), '10');
      assert.equal(midWindow429.headers.get('ratelimit-remaining'), '0');
      assert.equal(midWindow429.headers.get('ratelimit-reset'), '17');
      assert.equal(midWindow429.headers.get('retry-after'), '17');
      assert.equal(midWindow429.headers.get('ratelimit-policy'), '10;w=86400');
      assert.equal(
        midWindow429.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );

      // Fractional and oversized windowSeconds are truncated and clamped to 86400
      const fractionalWindow429 = rateLimitExceededResponse(
        'Rate limited',
        PUBLIC_API_CORS_HEADERS,
        60,
        { limit: 15.9, resetSeconds: 20, windowSeconds: 120.9 }
      );
      assert.equal(fractionalWindow429.headers.get('ratelimit-limit'), '15');
      assert.equal(
        fractionalWindow429.headers.get('ratelimit-policy'),
        '15;w=120'
      );

      const oversizedWindow429 = rateLimitExceededResponse(
        'Rate limited',
        PUBLIC_API_CORS_HEADERS,
        60,
        { limit: 30, resetSeconds: 60, windowSeconds: 999_999 }
      );
      assert.equal(
        oversizedWindow429.headers.get('ratelimit-policy'),
        '30;w=86400'
      );

      // Omitted or invalid windowSeconds preserves existing behavior (no RateLimit-Policy leaked)
      for (const badWindow of [
        undefined,
        0,
        0.9,
        -60,
        Number.NaN,
        Infinity,
        -Infinity,
      ]) {
        const res429 = rateLimitExceededResponse(
          'Rate limited',
          PUBLIC_API_CORS_HEADERS,
          60,
          { limit: 25, resetSeconds: 45, windowSeconds: badWindow }
        );
        assert.equal(res429.headers.get('ratelimit-policy'), null);
        assert.equal(
          res429.headers.get('access-control-expose-headers'),
          'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
        );
      }

      // Inherited Object.prototype.windowSeconds must not leak RateLimit-Policy
      await withPollutedObjectPrototype({ windowSeconds: 300 }, () => {
        const res429 = rateLimitExceededResponse(
          'Rate limited',
          PUBLIC_API_CORS_HEADERS,
          60,
          { limit: 25, resetSeconds: 45 }
        );
        assert.equal(res429.headers.get('ratelimit-policy'), null);
        assert.equal(
          res429.headers.get('access-control-expose-headers'),
          'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
        );
      });

      // Opt-in omitRateLimitHeaders omits RateLimit-* and exposes only emitted headers
      const omittedNoFreshness = rateLimitExceededResponse(
        'Too many requests; try again later.',
        {
          'Cache-Control': 'no-store',
          'RateLimit-Limit': '999',
          'RateLimit-Remaining': '5',
          'RateLimit-Reset': '12',
          'RateLimit-Policy': '999;w=60',
          'Access-Control-Expose-Headers': 'RateLimit-Limit',
        },
        3600,
        { omitRateLimitHeaders: true }
      );
      assert.equal(omittedNoFreshness.status, 429);
      assert.equal(omittedNoFreshness.headers.get('retry-after'), '3600');
      assert.equal(omittedNoFreshness.headers.get('cache-control'), 'no-store');
      assert.equal(omittedNoFreshness.headers.get('ratelimit-limit'), null);
      assert.equal(omittedNoFreshness.headers.get('ratelimit-remaining'), null);
      assert.equal(omittedNoFreshness.headers.get('ratelimit-reset'), null);
      assert.equal(omittedNoFreshness.headers.get('ratelimit-policy'), null);
      assert.equal(
        omittedNoFreshness.headers.get('access-control-expose-headers'),
        'Retry-After'
      );

      const omittedWithFreshness = rateLimitExceededResponse(
        'Too many requests; try again later.',
        {
          'X-Rate-Data-Freshness': 'fresh',
        },
        60,
        { omitRateLimitHeaders: true, limit: 123 }
      );
      assert.equal(omittedWithFreshness.status, 429);
      assert.equal(omittedWithFreshness.headers.get('retry-after'), '60');
      assert.equal(
        omittedWithFreshness.headers.get('cache-control'),
        'no-store'
      );
      assert.equal(omittedWithFreshness.headers.get('ratelimit-limit'), null);
      assert.equal(
        omittedWithFreshness.headers.get('ratelimit-remaining'),
        null
      );
      assert.equal(omittedWithFreshness.headers.get('ratelimit-reset'), null);
      assert.equal(omittedWithFreshness.headers.get('ratelimit-policy'), null);
      assert.equal(
        omittedWithFreshness.headers.get('access-control-expose-headers'),
        'Retry-After, X-Rate-Data-Freshness'
      );

      // Inherited Object.prototype.omitRateLimitHeaders must not strip RateLimit-*
      await withPollutedObjectPrototype(
        { omitRateLimitHeaders: true, resetSeconds: 77 },
        () => {
          const res429 = rateLimitExceededResponse(
            'Rate limited',
            PUBLIC_API_CORS_HEADERS,
            60,
            { limit: 25 }
          );
          assert.equal(res429.headers.get('ratelimit-limit'), '25');
          assert.equal(res429.headers.get('ratelimit-remaining'), '0');
          assert.equal(res429.headers.get('ratelimit-reset'), '60');
          assert.equal(res429.headers.get('retry-after'), '60');
          assert.equal(
            res429.headers.get('access-control-expose-headers'),
            'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
          );
        }
      );

      // inspectRateLimitResponse always emits and CORS-exposes RateLimit-Policy with w=60
      const defaultInspect429 = inspectRateLimitResponse(
        PUBLIC_API_CORS_HEADERS
      );
      assert.equal(defaultInspect429.status, 429);
      assert.equal(defaultInspect429.headers.get('cache-control'), 'no-store');
      assert.equal(defaultInspect429.headers.get('ratelimit-limit'), '30');
      assert.equal(defaultInspect429.headers.get('ratelimit-remaining'), '0');
      assert.equal(defaultInspect429.headers.get('ratelimit-reset'), '60');
      assert.equal(defaultInspect429.headers.get('retry-after'), '60');
      assert.equal(
        defaultInspect429.headers.get('ratelimit-policy'),
        '30;w=60'
      );
      assert.equal(
        defaultInspect429.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );

      const midWindowInspect429 = inspectRateLimitResponse(
        PUBLIC_API_CORS_HEADERS,
        { limit: 30, resetSeconds: 17 }
      );
      assert.equal(midWindowInspect429.status, 429);
      assert.equal(midWindowInspect429.headers.get('ratelimit-limit'), '30');
      assert.equal(midWindowInspect429.headers.get('ratelimit-remaining'), '0');
      assert.equal(midWindowInspect429.headers.get('ratelimit-reset'), '17');
      assert.equal(midWindowInspect429.headers.get('retry-after'), '17');
      assert.equal(
        midWindowInspect429.headers.get('ratelimit-policy'),
        '30;w=60'
      );
      assert.equal(
        midWindowInspect429.headers.get('access-control-expose-headers'),
        'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
      );
    }
  );
});

test('BoundedSlidingWindowRateLimiter ignores Object.prototype pollution and non-plain options', async () => {
  await withPollutedObjectPrototype(
    {
      windowMs: 1_000,
      maxRequests: 1,
      maxBuckets: 1,
    },
    () => {
      const limiter = new BoundedSlidingWindowRateLimiter(
        {} as { windowMs: number; maxRequests: number; maxBuckets: number }
      );
      // Default maxRequests is 30 and maxBuckets is 2000, not polluted 1
      for (let i = 0; i < 10; i += 1) {
        assert.equal(limiter.allow('client-a', 1_000_000), true);
      }
      assert.equal(limiter.allow('client-b', 1_000_000), true);
      assert.equal(limiter.size, 2);

      // Non-plain options fall back to defaults without throwing
      const dateLimiter = new BoundedSlidingWindowRateLimiter(
        new Date() as unknown as { windowMs: number; maxRequests: number }
      );
      assert.equal(dateLimiter.allow('client-c', 1_000_000), true);
      assert.equal(dateLimiter.allow('client-c', 1_000_000), true);

      // Throwing getters on options safely fall back to defaults
      const throwingOpts = {} as {
        windowMs: number;
        maxRequests: number;
        maxBuckets: number;
      };
      withThrowingGetter(throwingOpts, 'windowMs');
      withThrowingGetter(throwingOpts, 'maxRequests');
      withThrowingGetter(throwingOpts, 'maxBuckets');
      const safeLimiter = new BoundedSlidingWindowRateLimiter(throwingOpts);
      assert.equal(safeLimiter.allow('client-d', 1_000_000), true);
      assert.equal(safeLimiter.allow('client-d', 1_000_000), true);
    }
  );
});

test('extractClientRateLimitKey supports Headers and mocks while blocking Object.prototype.get and throwing getters', async () => {
  // Real class-based Headers works
  assert.equal(
    extractClientRateLimitKey(
      new Headers({ 'x-forwarded-for': '203.0.113.10, 10.0.0.1' })
    ),
    '203.0.113.10'
  );
  // DOS/Rate#2986: Next.js ReflectAdapter-style Proxy(Headers) keeps native binding
  const proxiedHeaders = new Proxy(
    new Headers({ 'x-forwarded-for': '203.0.113.10, 10.0.0.1' }),
    {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }
  );
  assert.equal(extractClientRateLimitKey(proxiedHeaders), '203.0.113.10');
  // Plain { get } mock works
  assert.equal(
    extractClientRateLimitKey({
      get: (name: string) => (name === 'x-real-ip' ? '198.51.100.4' : null),
    }),
    '198.51.100.4'
  );

  // Object.prototype.get cannot inject an IP into a bare object
  await withPollutedObjectPrototype(
    {
      get: () => '203.0.113.99',
    },
    () => {
      assert.equal(
        extractClientRateLimitKey({} as Pick<Headers, 'get'>),
        'anon'
      );
    }
  );

  // Throwing get() or accessor getter on headers safely yields 'anon'
  assert.equal(
    extractClientRateLimitKey({
      get() {
        throw new Error('Header read failed');
      },
    }),
    'anon'
  );
  const accessorHeaders = withThrowingGetter({}, 'get') as Pick<Headers, 'get'>;
  assert.equal(extractClientRateLimitKey(accessorHeaders), 'anon');
  assert.equal(extractClientRateLimitKey(null), 'anon');
  assert.equal(extractClientRateLimitKey(undefined), 'anon');
});

test('readBoundedJsonBody guards Request/NextRequest, mock readers, maxBytes, prototype pollution, and throwing getters', async () => {
  const realReq = new NextRequest('https://rate.vn/api/test', {
    method: 'POST',
    body: JSON.stringify({ hello: 'world' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.deepEqual(await readBoundedJsonBody(realReq), {
    tooLarge: false,
    value: { hello: 'world' },
  });

  // Mock with text() fallback when body is null
  const textMock = {
    headers: new Headers(),
    body: null,
    async text() {
      return JSON.stringify({ ok: true });
    },
  } as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(textMock), {
    tooLarge: false,
    value: { ok: true },
  });

  // Invalid maxBytes falls back to MAX_JSON_BODY_BYTES
  const smallReq = new Request('https://rate.vn/api/test', {
    method: 'POST',
    body: JSON.stringify({ a: 'x'.repeat(100) }),
  });
  assert.deepEqual(await readBoundedJsonBody(smallReq, 0), {
    tooLarge: false,
    value: { a: 'x'.repeat(100) },
  });
  assert.deepEqual(
    await readBoundedJsonBody(
      new Request('https://rate.vn/api/test', {
        method: 'POST',
        body: JSON.stringify({ a: 'x'.repeat(MAX_JSON_BODY_BYTES) }),
      }),
      Number.NaN
    ),
    { tooLarge: true }
  );

  // Polluted Object.prototype cannot spoof headers, body, text, get, or getReader
  await withPollutedObjectPrototype(
    {
      headers: new Headers({ 'content-length': '9999999' }),
      body: {
        getReader() {
          return {
            async read() {
              return { done: true, value: undefined };
            },
          };
        },
      },
      async text() {
        return '{"polluted":true}';
      },
      get() {
        return '9999999';
      },
      getReader() {
        return {
          async read() {
            return { done: true, value: undefined };
          },
        };
      },
    },
    async () => {
      assert.deepEqual(await readBoundedJsonBody({} as Request), {
        tooLarge: false,
        value: null,
      });
    }
  );

  // Throwing getters / readers return { tooLarge: false, value: null }
  const throwingBodyReq = {
    headers: new Headers(),
    body: {
      getReader() {
        throw new Error('Reader crashed');
      },
    },
  } as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(throwingBodyReq), {
    tooLarge: false,
    value: null,
  });

  const throwingGetterReq = {} as Request;
  withThrowingGetter(throwingGetterReq, 'headers');
  withThrowingGetter(throwingGetterReq, 'text');
  assert.deepEqual(await readBoundedJsonBody(throwingGetterReq), {
    tooLarge: false,
    value: null,
  });
  assert.deepEqual(await readBoundedJsonBody(null as unknown as Request), {
    tooLarge: false,
    value: null,
  });

  // Own body getter failures propagate to route 500 catch handlers
  const throwingBodyGetterReq = {
    headers: new Headers({ 'content-type': 'application/json' }),
    get body() {
      throw new Error('synthetic body read failure');
    },
  } as unknown as Request;
  await assert.rejects(() => readBoundedJsonBody(throwingBodyGetterReq), {
    message: 'synthetic body read failure',
  });

  // Proxy throwing in getOwnPropertyDescriptor or getPrototypeOf resolves cleanly to { tooLarge: false, value: null }
  const throwingDescProxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor(_target, prop) {
        if (prop === 'body') {
          throw new Error('proxy getOwnPropertyDescriptor trap');
        }
        return undefined;
      },
    }
  ) as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(throwingDescProxy), {
    tooLarge: false,
    value: null,
  });

  const throwingProtoProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('proxy getPrototypeOf trap');
      },
    }
  ) as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(throwingProtoProxy), {
    tooLarge: false,
    value: null,
  });

  // Polluted Object.prototype throwing body getter is ignored
  const objectProto = Object.prototype as Record<string, unknown>;
  const savedBodyDesc = Object.getOwnPropertyDescriptor(objectProto, 'body');
  try {
    Object.defineProperty(
      objectProto,
      'body',
      Object.assign(Object.create(null) as PropertyDescriptor, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error('polluted Object.prototype.body getter');
        },
      })
    );
    assert.deepEqual(await readBoundedJsonBody({} as Request), {
      tooLarge: false,
      value: null,
    });
  } finally {
    if (savedBodyDesc) {
      Object.defineProperty(
        objectProto,
        'body',
        Object.assign(Object.create(null) as PropertyDescriptor, savedBodyDesc)
      );
    } else {
      delete objectProto.body;
    }
  }

  // reader.cancel() throwing synchronously or rejecting asynchronously on overflow resolves to { tooLarge: true }
  const syncThrowCancelReq = {
    headers: new Headers(),
    body: {
      getReader() {
        return {
          async read() {
            return { done: false, value: new Uint8Array(32) };
          },
          cancel() {
            throw new Error('sync cancel failure');
          },
        };
      },
    },
  } as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(syncThrowCancelReq, 8), {
    tooLarge: true,
  });

  const asyncRejectCancelReq = {
    headers: new Headers(),
    body: {
      getReader() {
        return {
          async read() {
            return { done: false, value: new Uint8Array(32) };
          },
          async cancel() {
            throw new Error('async cancel failure');
          },
        };
      },
    },
  } as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(asyncRejectCancelReq, 8), {
    tooLarge: true,
  });

  // Non-Uint8Array chunk invokes cancelReader safely and returns { tooLarge: false, value: null }
  let nonUint8CancelCalled = 0;
  const badChunkReq = {
    headers: new Headers(),
    body: {
      getReader() {
        return {
          async read() {
            return { done: false, value: 'not-a-uint8array' };
          },
          cancel() {
            nonUint8CancelCalled += 1;
            throw new Error('cancel error after invalid chunk');
          },
        };
      },
    },
  } as unknown as Request;
  assert.deepEqual(await readBoundedJsonBody(badChunkReq, 64), {
    tooLarge: false,
    value: null,
  });
  assert.equal(nonUint8CancelCalled, 1);

  // reader.read() rejections intentionally propagate out (DOS/Rate#1811)
  const rejectingReadReq = {
    headers: new Headers(),
    body: {
      getReader() {
        return {
          async read() {
            throw new Error('stream read aborted');
          },
        };
      },
    },
  } as unknown as Request;
  await assert.rejects(() => readBoundedJsonBody(rejectingReadReq), {
    message: 'stream read aborted',
  });
});

test('resolveReviewVoteInput enforces plain records and ignores Object.prototype pollution', async () => {
  await withPollutedObjectPrototype(
    {
      voteType: 'up',
      vote: 'down',
      helpful: true,
      reportReason: 'fake',
      reason: 'offensive',
    },
    () => {
      assert.equal(resolveReviewVoteInput({}), null);
      assert.deepEqual(resolveReviewVoteInput({ voteType: 'report' }), {
        voteType: 'report',
        reportReason: 'spam',
      });
      assert.deepEqual(
        resolveReviewVoteInput(
          toNullProto({ voteType: 'report', reportReason: 'fake' })
        ),
        { voteType: 'report', reportReason: 'fake' }
      );
    }
  );

  for (const invalid of [null, undefined, 'up', 1, [], new Date(), new Map()]) {
    assert.equal(resolveReviewVoteInput(invalid), null);
  }

  const throwingVote = {};
  withThrowingGetter(throwingVote, 'voteType');
  withThrowingGetter(throwingVote, 'vote');
  withThrowingGetter(throwingVote, 'helpful');
  assert.equal(resolveReviewVoteInput(throwingVote), null);
});

test('resolveInspectObservedPrices, withPlausibleMinPrice, and selectBestOfferFromListings block prototype pollution and non-plain objects', async () => {
  await withPollutedObjectPrototype(
    {
      queryPrice: 5_000_000,
      queryOriginalPrice: 8_000_000,
      matchedOfferPriceCurrent: 6_000_000,
      matchedOfferPriceOriginal: 9_000_000,
      masterMinPrice: 7_000_000,
      min_price: 999_000,
      price_current: 4_500_000,
      price_original: 6_000_000,
      availability: 'out_of_stock',
      is_official: true,
      is_verified: true,
      platform: 'lazada',
      name: 'Polluted Store',
      merchant: {
        name: 'Polluted Merchant',
        platform: 'lazada',
        is_official: true,
      },
    },
    () => {
      assert.deepEqual(resolveInspectObservedPrices({}), {
        observedPrice: 0,
        observedOriginalPrice: 0,
      });

      const masterResult = withPlausibleMinPrice({} as { min_price?: number }, [
        { price_current: 10_000_000 },
      ]);
      assert.equal(masterResult.min_price, 10_000_000);

      // Bare offer without merchant must NOT inherit polluted merchant or availability
      const selected = selectBestOfferFromListings([
        {
          id: 'offer-1',
          title: 'Phone',
          price_current: 10_000_000,
        },
      ]);
      assert.equal(selected.bestOffer?.price, 10_000_000);
      assert.equal(selected.bestOffer?.platform, 'shopee');
      assert.equal(selected.bestOffer?.merchant_name, 'Official Store');
      assert.equal(selected.bestOffer?.is_official_mall, false);
      assert.equal(countPlausibleInStockOffers([{} as never]), 0);
    }
  );

  // Non-plain inputs
  assert.deepEqual(
    resolveInspectObservedPrices(
      new Date() as unknown as Record<string, never>
    ),
    { observedPrice: 0, observedOriginalPrice: 0 }
  );
  assert.deepEqual(
    withPlausibleMinPrice(new Map() as unknown as { min_price?: unknown }, []),
    { min_price: 0 }
  );
  assert.deepEqual(
    selectBestOfferFromListings([
      new Date() as unknown as { price_current: number },
      new Map() as unknown as { price_current: number },
    ]),
    { bestOffer: null, offerPlatforms: [] }
  );
});

test('query param parsers support URLSearchParams and { get } while blocking Object.prototype.get and throwing getters', async () => {
  // Real URLSearchParams instances work
  assert.deepEqual(
    parseVersusQueryParams(
      new URLSearchParams({ pair: 'iphone-16-vs-galaxy-s25' })
    ),
    ['iphone-16', 'galaxy-s25']
  );

  const cursor = encodeReviewCursor({
    created_at: '2026-11-01T00:00:00Z',
    id: '44444444-4444-4444-8444-000000000001',
  })!;
  const reviewsParsed = parseReviewsQueryParams(
    new URLSearchParams({
      slug: 'apple-iphone-16',
      limit: '25',
      star: '5',
      hideFake: 'true',
      cursor,
    })
  );
  assert.equal(reviewsParsed?.slug, 'apple-iphone-16');
  assert.equal(reviewsParsed?.limit, 25);
  assert.equal(reviewsParsed?.star, 5);
  assert.equal(reviewsParsed?.hideFake, true);

  const boundsParsed = parseProductsFilterBounds(
    new URLSearchParams({
      category: 'smartphones',
      brands: 'Apple,Samsung',
      minPrice: '5000000',
      maxPrice: '30000000',
    })
  );
  assert.deepEqual(boundsParsed, {
    categorySlug: 'smartphones',
    brands: ['Apple', 'Samsung'],
    minPrice: 5_000_000,
    maxPrice: 30_000_000,
  });

  // Plain { get } mock works
  assert.deepEqual(
    parseVersusQueryParams({
      get: (k: string) =>
        k === 'slugA' ? 'pixel-9' : k === 'slugB' ? 'iphone-16' : null,
    }),
    ['pixel-9', 'iphone-16']
  );

  // Polluted Object.prototype.get is ignored
  await withPollutedObjectPrototype(
    {
      get: (key: string) => {
        if (key === 'pair') return 'iphone-16-vs-galaxy-s25';
        if (key === 'slug') return 'apple-iphone-16';
        if (key === 'category') return 'laptops';
        return null;
      },
      province: 'ha-noi',
      district: 'ba-dinh',
      sector: 'electronics',
      bankType: 'state_owned',
    },
    () => {
      assert.equal(
        parseVersusQueryParams({} as Pick<URLSearchParams, 'get'>),
        null
      );
      assert.equal(
        parseReviewsQueryParams({} as Pick<URLSearchParams, 'get'>),
        null
      );
      assert.equal(
        parseProductsFilterBounds({} as Pick<URLSearchParams, 'get'>),
        null
      );
      assert.deepEqual(parseCatalogLocationSectorFilters('all', {}), {
        ok: true,
        filters: {
          provinceCode: null,
          districtCode: null,
          sectorSlug: null,
          bankType: null,
        },
      });
    }
  );

  // Throwing getters / methods on searchParams and options do not crash
  const throwingParams = {
    get() {
      throw new Error('searchParams.get failed');
    },
  };
  assert.equal(parseVersusQueryParams(throwingParams), null);
  assert.equal(parseReviewsQueryParams(throwingParams), null);
  assert.deepEqual(parseProductsFilterBounds(throwingParams), {
    categorySlug: 'smartphones',
    brands: undefined,
    minPrice: undefined,
    maxPrice: undefined,
  });

  const throwingOptions = {};
  withThrowingGetter(throwingOptions, 'province');
  withThrowingGetter(throwingOptions, 'sector');
  assert.deepEqual(parseCatalogLocationSectorFilters('all', throwingOptions), {
    ok: true,
    filters: {
      provinceCode: null,
      districtCode: null,
      sectorSlug: null,
      bankType: null,
    },
  });
  assert.deepEqual(
    parseCatalogLocationSectorFilters(
      'all',
      new Date() as unknown as Record<string, never>
    ),
    {
      ok: true,
      filters: {
        provinceCode: null,
        districtCode: null,
        sectorSlug: null,
        bankType: null,
      },
    }
  );
});

test('resolveCatalogLocationSectorItemIds supports class-based providers/SupabaseClient and blocks prototype pollution', async () => {
  const supabaseClient = createClient(
    'https://stub.supabase.test',
    'anon-test-key'
  );
  assert.equal(supabaseClient instanceof SupabaseClient, true);

  const ITEM_UUID_1 = '11111111-1111-4111-8111-000000000001';
  const ITEM_UUID_2 = '11111111-1111-4111-8111-000000000002';
  const ITEM_UUID_3 = '11111111-1111-4111-8111-000000000003';

  class ClassBasedLocationDeps {
    public readonly client: SupabaseClient;

    constructor(client: SupabaseClient) {
      this.client = client;
    }

    async getPlaceItemIdsByLocation(
      categorySlug: string,
      provinceCode: string,
      districtCode?: string | null
    ): Promise<string[]> {
      assert.equal(this.client instanceof SupabaseClient, true);
      assert.equal(categorySlug, 'cafes');
      assert.equal(provinceCode, 'ho-chi-minh');
      assert.equal(districtCode, 'quan-1');
      return [ITEM_UUID_1, ITEM_UUID_2];
    }

    async getChainItemIdsBySector(sectorSlug: string): Promise<string[]> {
      assert.equal(sectorSlug, 'fnb');
      return [ITEM_UUID_2, ITEM_UUID_3];
    }

    async getBankItemIdsByType(bankType: string): Promise<string[]> {
      assert.equal(bankType, 'digital_bank');
      return [ITEM_UUID_2];
    }
  }

  const classDeps = new ClassBasedLocationDeps(supabaseClient);
  const intersected = await resolveCatalogLocationSectorItemIds(
    'cafes',
    {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-1',
      sectorSlug: 'fnb',
      bankType: 'digital_bank',
    },
    classDeps
  );
  assert.deepEqual(intersected, [ITEM_UUID_2]);

  // Polluted Object.prototype filters and provider methods are ignored
  await withPollutedObjectPrototype(
    {
      provinceCode: 'ha-noi',
      sectorSlug: 'electronics',
      bankType: 'state_owned',
      getPlaceItemIdsByLocation: async () => ['polluted-id'],
      getChainItemIdsBySector: async () => ['polluted-id'],
      getBankItemIdsByType: async () => ['polluted-id'],
    },
    async () => {
      assert.equal(
        await resolveCatalogLocationSectorItemIds('cafes', {
          provinceCode: null,
          districtCode: null,
          sectorSlug: null,
        }),
        undefined
      );
      assert.equal(
        await resolveCatalogLocationSectorItemIds(
          'cafes',
          new Date() as unknown as {
            provinceCode: null;
            districtCode: null;
            sectorSlug: null;
          }
        ),
        undefined
      );
    }
  );
});

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

test('api-handler survives revoked Proxies across payload builders, body readers, and parsers', async () => {
  const revokedObj = makeRevokedProxy<Record<string, unknown>>({});
  const revokedArr = makeRevokedProxy<unknown[]>([]);

  assert.deepEqual(withPublicReviewRisk(revokedObj), {
    review_risk_score: null,
    dosafe_risk_score: null,
  });
  assert.equal(
    withPublicOfferReviewRisk(revokedObj as { merchant?: null }),
    revokedObj
  );
  assert.equal(
    sanitizePublicApiError(revokedObj, 'Safe fallback'),
    'Safe fallback'
  );

  const errRes = jsonApiError(
    400,
    'Bad input',
    revokedObj,
    revokedObj as unknown as Record<string, string>
  );
  assert.equal(errRes.status, 400);
  assert.equal(errRes.headers.get('cache-control'), 'no-store');

  assert.deepEqual(
    await readBoundedJsonBody(revokedObj as unknown as Request),
    {
      tooLarge: false,
      value: null,
    }
  );
  assert.deepEqual(
    await readBoundedJsonBody(revokedArr as unknown as Request),
    {
      tooLarge: false,
      value: null,
    }
  );

  assert.deepEqual(
    specFiltersOutsideCategory(
      'earbuds',
      revokedObj as unknown as Parameters<typeof specFiltersOutsideCategory>[1]
    ),
    []
  );
  assert.deepEqual(
    specFiltersOutsideCategory('earbuds', {
      ramGb: revokedArr as unknown as number[],
      storageGb: revokedArr as unknown as number[],
    }),
    []
  );

  const minMaster = withPlausibleMinPrice(
    revokedObj as unknown as { min_price?: unknown },
    revokedArr as unknown as { price_current: number }[]
  );
  assert.equal(minMaster.min_price, 0);

  assert.equal(
    countPlausibleInStockOffers(
      revokedArr as unknown as Parameters<typeof countPlausibleInStockOffers>[0]
    ),
    0
  );
  assert.deepEqual(
    selectBestOfferFromListings(
      revokedArr as unknown as Parameters<typeof selectBestOfferFromListings>[0]
    ),
    { bestOffer: null, offerPlatforms: [] }
  );
  assert.equal(resolveReviewVoteInput(revokedObj), null);
  assert.deepEqual(
    resolveInspectObservedPrices(
      revokedObj as unknown as Parameters<
        typeof resolveInspectObservedPrices
      >[0]
    ),
    { observedPrice: 0, observedOriginalPrice: 0 }
  );
  assert.equal(
    parseReviewsQueryParams(revokedObj as unknown as URLSearchParams),
    null
  );
  assert.equal(
    parseProductsFilterBounds(revokedObj as unknown as URLSearchParams),
    null
  );
  assert.equal(
    parseVersusQueryParams(revokedObj as unknown as URLSearchParams),
    null
  );
  assert.equal(
    extractClientRateLimitKey(revokedObj as unknown as Headers),
    'anon'
  );
  assert.deepEqual(
    parseCatalogLocationSectorFilters(
      'cafes',
      revokedObj as unknown as Parameters<
        typeof parseCatalogLocationSectorFilters
      >[1]
    ),
    {
      ok: true,
      filters: {
        provinceCode: null,
        districtCode: null,
        sectorSlug: null,
        bankType: null,
      },
    }
  );
  assert.equal(
    await resolveCatalogLocationSectorItemIds(
      'cafes',
      revokedObj as unknown as Parameters<
        typeof resolveCatalogLocationSectorItemIds
      >[1]
    ),
    undefined
  );
});

test('api-handler uses dense own-index scanning on sparse arrays without hole scans', async () => {
  const holeWatch = createHoleWatch();

  const sparseOffers = new Array<Record<string, unknown>>(10_000_000);
  sparseOffers[0] = {
    id: 'offer-1',
    title: 'Sparse Phone',
    price_current: 15_000_000,
    price_original: 17_000_000,
    availability: 'in_stock',
    url: 'https://shopee.vn/sparse-phone',
    platform: 'shopee',
    merchant: { name: 'Official Shop', platform: 'shopee', is_official: true },
  };
  sparseOffers[9_999_999] = {
    id: 'offer-2',
    title: 'Sparse Phone 2',
    price_current: 16_000_000,
    availability: 'in_stock',
    url: 'https://tiki.vn/sparse-phone',
    platform: 'tiki',
    merchant: { name: 'Tiki Trading', platform: 'tiki', is_official: true },
  };
  const trackedOffers = holeWatch.track(sparseOffers);

  const minRes = withPlausibleMinPrice(
    { id: 'm-1', min_price: 1_000 },
    trackedOffers as unknown as { price_current: number }[]
  );
  assert.equal(minRes.min_price, 15_000_000);

  assert.equal(
    countPlausibleInStockOffers(
      trackedOffers as unknown as Parameters<
        typeof countPlausibleInStockOffers
      >[0]
    ),
    2
  );
  const best = selectBestOfferFromListings(
    trackedOffers as unknown as Parameters<
      typeof selectBestOfferFromListings
    >[0]
  );
  assert.equal(best.bestOffer?.id, 'offer-1');

  const sparseEmptyRam = holeWatch.track(new Array<number>(10_000_000));
  assert.deepEqual(
    specFiltersOutsideCategory('earbuds', { ramGb: sparseEmptyRam }),
    []
  );

  const sparseIds = new Array<string>(10_000_000);
  sparseIds[42] = '11111111-1111-4111-8111-111111111111';
  const trackedIds = holeWatch.track(sparseIds);
  const resolvedIds = await resolveCatalogLocationSectorItemIds(
    'cafes',
    {
      provinceCode: 'ho-chi-minh',
      districtCode: null,
      sectorSlug: null,
      bankType: null,
    },
    {
      getPlaceItemIdsByLocation: async () => trackedIds,
    }
  );
  assert.deepEqual(resolvedIds, ['11111111-1111-4111-8111-111111111111']);

  holeWatch.assertNoHoleScan();
});

test('api-handler sanitizes lone surrogates, normalizes -0/non-finite numbers, and resists setter pollution', async () => {
  // Lone surrogate sanitization
  const dirtyErr = new PublicApiError('Bad \uD800 input \uDC00 value');
  const cleanErr = sanitizePublicApiError(dirtyErr, 'Fallback \uD800');
  assert.equal(LONE_SURROGATE_RE.test(cleanErr), false);
  assert.equal(cleanErr, 'Bad input value');

  const cleanedStr = parseBoundedStringParam('hello\uD800world\uDC00', 64);
  assert.equal(cleanedStr, 'helloworld');
  assert.equal(
    trimEdgeControlAndWhitespace('  abc\uD800def\uDC00  '),
    'abcdef'
  );
  assert.equal(
    isSafeCrowdIngestHttpUrl('https://shopee.vn/item-\uD800'),
    false
  );

  const bestRes = selectBestOfferFromListings([
    {
      id: 'id-\uD800-1',
      title: 'Phone\uD800 Pro\uDC00',
      price_current: 10_000_000,
      availability: 'in_stock',
      url: 'https://shopee.vn/phone',
      platform: 'shopee\uD800',
      merchant: {
        name: 'Store\uDC00 Official',
        platform: 'shopee\uD800',
        is_official: true,
      },
    },
  ]);
  assert.equal(bestRes.bestOffer?.id, 'id--1');
  assert.equal(bestRes.bestOffer?.title, 'Phone Pro');
  assert.equal(bestRes.bestOffer?.merchant_name, 'Store Official');

  const rateLimited = rateLimitExceededResponse('Too many\uD800 requests', {
    'X-Safe': 'ok\uD800\r\nInjected: 1',
    'Bad\r\nHeader': 'drop',
  });
  assert.equal(rateLimited.status, 429);
  const body = (await rateLimited.json()) as { error: string };
  assert.equal(LONE_SURROGATE_RE.test(body.error), false);
  assert.equal(rateLimited.headers.get('x-safe'), 'okInjected: 1');

  // Finite-number and -0 normalization
  assert.equal(Object.is(parseFiniteDecimalInput(-0), 0), true);
  assert.equal(Object.is(parseFiniteDecimalInput('-0'), 0), true);
  assert.equal(Object.is(parseBoundedIntParam('-0', 10, -5, 5), 0), true);
  assert.equal(Object.is(parseBoundedNumberParam('-0', -5, 5), 0), true);
  assert.deepEqual(parseCompareSlugsParam('iphone-16,galaxy-s25', Number.NaN), [
    'iphone-16',
    'galaxy-s25',
  ]);
  assert.deepEqual(
    parseWatchlistSlugsParam('iphone-16,galaxy-s25', Number.POSITIVE_INFINITY),
    ['iphone-16', 'galaxy-s25']
  );

  const normalizedMerchant = withPublicReviewRisk({
    id: 'm-neg-zero',
    review_risk_score: -0,
    review_risk_breakdown: { total_reviews: 5 },
    dosafe_risk_score: -0,
    dosafe_risk_known: true,
  });
  assert.equal(Object.is(normalizedMerchant.review_risk_score, 0), true);
  assert.equal(Object.is(normalizedMerchant.dosafe_risk_score, 0), true);

  const nanDosafeMerchant = withPublicReviewRisk({
    id: 'm-nan-dosafe',
    review_risk_score: Number.NaN,
    review_risk_breakdown: { total_reviews: 5 },
    dosafe_risk_score: Number.POSITIVE_INFINITY,
    dosafe_risk_known: true,
  });
  assert.equal(nanDosafeMerchant.review_risk_score, null);
  assert.equal(nanDosafeMerchant.dosafe_risk_score, null);

  // Setter pollution immunity (setOwnProperty)
  const objectProto = Object.prototype as Record<string, unknown>;
  const savedReview = Object.getOwnPropertyDescriptor(
    objectProto,
    'review_risk_score'
  );
  const savedHeader = Object.getOwnPropertyDescriptor(objectProto, 'X-Custom');
  try {
    Object.defineProperty(objectProto, 'review_risk_score', {
      configurable: true,
      set() {
        throw new Error('Polluted setter invoked');
      },
    });
    Object.defineProperty(objectProto, 'X-Custom', {
      configurable: true,
      set() {
        throw new Error('Polluted header setter invoked');
      },
    });
    const safeMerchant = withPublicReviewRisk({
      id: 'm-setter',
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 3 },
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
    });
    assert.equal(safeMerchant.review_risk_score, 12);
    const res = jsonApiError(400, 'Bad', undefined, { 'X-Custom': 'ok' });
    assert.equal(res.headers.get('x-custom'), 'ok');
  } finally {
    if (savedReview) {
      Object.defineProperty(objectProto, 'review_risk_score', savedReview);
    } else {
      delete objectProto.review_risk_score;
    }
    if (savedHeader) {
      Object.defineProperty(objectProto, 'X-Custom', savedHeader);
    } else {
      delete objectProto['X-Custom'];
    }
  }

  // server-only marker preserved
  const src = readFileSync(
    new URL('../api-handler.ts', import.meta.url),
    'utf8'
  );
  assert.equal(src.startsWith("import 'server-only';"), true);
});

test('api-handler copyOwnPlainProps folds unsafe keys, strips lone surrogates, and re-checks skipKeys', () => {
  const dirtyKeys = [
    '__PROTO__',
    'Constructor',
    'TOSTRING',
    'ValueOf',
    '__pro\uD800to__',
    '__PRO\uD800TO__',
    'con\uD800structor',
    '\uD800',
    '\uDC00',
    'dosafe_risk_\uD800known',
    'pricing_risk_\uD800score',
    'review_risk_\uD800score',
  ];

  const merchant: Record<string, unknown> = {
    id: 'm-dirty',
    review_risk_score: 15,
    review_risk_breakdown: { total_reviews: 4 },
    dosafe_risk_known: true,
    dosafe_risk_score: 8,
    safeKey: 'real',
  };
  for (const key of dirtyKeys) {
    Object.defineProperty(merchant, key, {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(merchant, 'safe\uD800Key', {
    value: 'shadow',
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(merchant, 'extra\uD800Field', {
    value: 'kept-clean',
    enumerable: true,
    writable: true,
    configurable: true,
  });

  const out = withPublicReviewRisk(merchant) as Record<string, unknown>;
  for (const key of dirtyKeys) {
    assert.equal(Object.hasOwn(out, key), false, `expected ${key} omitted`);
  }
  assert.equal(Object.hasOwn(out, '__proto__'), false);
  assert.equal(Object.hasOwn(out, 'constructor'), false);
  assert.equal(Object.hasOwn(out, 'toString'), false);
  assert.equal(Object.hasOwn(out, 'valueOf'), false);
  assert.equal(Object.hasOwn(out, 'dosafe_risk_known'), false);
  assert.equal(Object.hasOwn(out, 'pricing_risk_score'), false);
  assert.equal(Object.hasOwn(out, ''), false);
  assert.equal(out.review_risk_score, 15);
  assert.equal(out.dosafe_risk_score, 8);
  assert.equal(out.safeKey, 'real');
  assert.equal(Object.hasOwn(out, 'safe\uD800Key'), false);
  assert.equal(out.extraField, 'kept-clean');
  assert.equal(Object.hasOwn(out, 'extra\uD800Field'), false);

  const offer: Record<string, unknown> = {
    id: 'o-dirty',
    merchant: {
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 2 },
    },
  };
  for (const key of ['__PROTO__', 'Constructor', '__PRO\uD800TO__', '\uD800']) {
    Object.defineProperty(offer, key, {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const safeOffer = withPublicOfferReviewRisk(
    offer as unknown as Parameters<typeof withPublicOfferReviewRisk>[0]
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(safeOffer, '__PROTO__'), false);
  assert.equal(Object.hasOwn(safeOffer, 'Constructor'), false);
  assert.equal(Object.hasOwn(safeOffer, '__PRO\uD800TO__'), false);
  assert.equal(Object.hasOwn(safeOffer, '__PROTO__'.toLowerCase()), false);
  assert.equal(Object.hasOwn(safeOffer, ''), false);
  assert.equal(safeOffer.id, 'o-dirty');
});

test('jsonApiError omits code unless explicitly provided and sanitizes lone surrogates (DOS/Rate#6888)', async () => {
  const withoutCode = jsonApiError(500, 'Boom');
  const withoutCodeBody = (await withoutCode.json()) as Record<string, unknown>;
  assert.deepEqual(withoutCodeBody, { ok: false, error: 'Boom' });
  assert.equal(Object.hasOwn(withoutCodeBody, 'code'), false);

  const withEmptyCode = jsonApiError(400, 'Bad', undefined, undefined, '   ');
  const withEmptyCodeBody = (await withEmptyCode.json()) as Record<
    string,
    unknown
  >;
  assert.deepEqual(withEmptyCodeBody, { ok: false, error: 'Bad' });
  assert.equal(Object.hasOwn(withEmptyCodeBody, 'code'), false);

  const withNonStringCode = jsonApiError(
    400,
    'Bad',
    undefined,
    undefined,
    123 as unknown as string
  );
  const withNonStringCodeBody = (await withNonStringCode.json()) as Record<
    string,
    unknown
  >;
  assert.deepEqual(withNonStringCodeBody, { ok: false, error: 'Bad' });
  assert.equal(Object.hasOwn(withNonStringCodeBody, 'code'), false);

  const withCode = jsonApiError(
    503,
    'Unavailable',
    undefined,
    undefined,
    'SERVICE_UNAVAILABLE'
  );
  assert.deepEqual(await withCode.json(), {
    ok: false,
    error: 'Unavailable',
    code: 'SERVICE_UNAVAILABLE',
  });

  const withSurrogateCode = jsonApiError(
    500,
    'Boom',
    undefined,
    undefined,
    'INTERNAL\uD800_ERROR'
  );
  assert.deepEqual(await withSurrogateCode.json(), {
    ok: false,
    error: 'Boom',
    code: 'INTERNAL_ERROR',
  });
});
