import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

async function main() {
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const { PUBLIC_API_CORS_HEADERS, rateLimitExceededResponse } =
    await import('@/server/rate/api-handler');
  const { DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN } =
    await import('@/server/rate/agent-telemetry');
  const comboCartRoute = await import('@/app/api/v1/rate/combo-cart/route');

  const spec = buildRateOpenApiSpec('https://rate.vn');

  const expectedExposeHeaders =
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness';

  // Exhaust the per-IP 60/60 limiter in combo-cart/route.ts using an invalid
  // query (returns 400 immediately with zero DB calls) and an isolated test IP.
  const testIp = '203.0.113.77';
  for (let i = 0; i < 60; i += 1) {
    const req = new NextRequest('https://rate.vn/api/v1/rate/combo-cart', {
      headers: { 'x-forwarded-for': testIp },
    });
    const res = await comboCartRoute.GET(req);
    assert.equal(res.status, 400, `Request ${i + 1}/60 should return 400`);
  }

  const runtime429 = await comboCartRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/combo-cart', {
      headers: { 'x-forwarded-for': testIp },
    })
  );
  assert.equal(runtime429.status, 429, 'Request 61 should return 429');
  const runtime429Body = (await runtime429.json()) as {
    ok: boolean;
    error: string;
    code: string;
  };
  assert.equal(runtime429Body.ok, false);
  assert.equal(runtime429Body.code, 'RATE_LIMIT_EXCEEDED');

  // Verify the deterministic 60s snapshot matches the helper called by combo-cart/route.ts.
  const deterministic429 = rateLimitExceededResponse(
    'Rate limit exceeded. Maximum 60 combo-cart requests per minute.',
    {
      ...PUBLIC_API_CORS_HEADERS,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
    60,
    { limit: 60, resetSeconds: 60, windowSeconds: 60 }
  );
  assert.equal(deterministic429.status, 429);

  // Confirm live runtime 429 carries the exact same header keys and values
  // (allowing a 1s clock tick between request 1 and request 61).
  const expectedRuntimeKeys = [
    'access-control-allow-headers',
    'access-control-allow-methods',
    'access-control-allow-origin',
    'access-control-expose-headers',
    'cache-control',
    'content-type',
    'ratelimit-limit',
    'ratelimit-policy',
    'ratelimit-remaining',
    'ratelimit-reset',
    'retry-after',
    'x-content-type-options',
    DATA_FRESHNESS_HEADER.toLowerCase(),
  ].sort();
  assert.deepEqual(
    Array.from(runtime429.headers.keys()).sort(),
    expectedRuntimeKeys,
    'combo-cart runtime 429 must emit the exact expected header set'
  );
  assert.equal(runtime429.headers.get('cache-control'), 'no-store');
  assert.equal(runtime429.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    runtime429.headers.get(DATA_FRESHNESS_HEADER.toLowerCase()),
    DATA_FRESHNESS_UNKNOWN
  );
  assert.equal(
    runtime429.headers.get('access-control-expose-headers'),
    expectedExposeHeaders
  );
  assert.equal(runtime429.headers.get('ratelimit-limit'), '60');
  assert.equal(runtime429.headers.get('ratelimit-remaining'), '0');
  assert.equal(runtime429.headers.get('ratelimit-policy'), '60;w=60');
  const liveReset = Number(runtime429.headers.get('ratelimit-reset'));
  const liveRetryAfter = Number(runtime429.headers.get('retry-after'));
  assert.ok(
    Number.isInteger(liveReset) && liveReset >= 1 && liveReset <= 60,
    `Expected live RateLimit-Reset in [1, 60], got ${liveReset}`
  );
  assert.equal(
    liveRetryAfter,
    liveReset,
    'Live Retry-After must match live RateLimit-Reset'
  );

  // Verify OpenAPI /api/v1/rate/combo-cart 429 headers match runtime byte-for-byte.
  const comboCartGet = spec.paths['/api/v1/rate/combo-cart']?.get;
  assert.ok(comboCartGet, 'GET /api/v1/rate/combo-cart must exist');
  const resp429 = comboCartGet.responses['429'];
  assert.ok(resp429, 'GET /api/v1/rate/combo-cart 429 response must exist');
  const headers429 = resp429.headers ?? {};

  const expectedOpenApiHeaderNames = [
    'Access-Control-Expose-Headers',
    'Cache-Control',
    'RateLimit-Limit',
    'RateLimit-Policy',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'Retry-After',
    'X-Content-Type-Options',
    DATA_FRESHNESS_HEADER,
  ].sort();
  assert.deepEqual(
    Object.keys(headers429).sort(),
    expectedOpenApiHeaderNames,
    'OpenAPI /combo-cart 429 must declare the exact public error header set'
  );

  assert.equal(
    headers429['Cache-Control']?.schema?.example,
    deterministic429.headers.get('cache-control'),
    'GET /combo-cart 429 Cache-Control must match runtime'
  );
  assert.equal(
    headers429['X-Content-Type-Options']?.schema?.example,
    deterministic429.headers.get('x-content-type-options'),
    'GET /combo-cart 429 X-Content-Type-Options must match runtime'
  );
  assert.equal(
    headers429[DATA_FRESHNESS_HEADER]?.schema?.example,
    deterministic429.headers.get(DATA_FRESHNESS_HEADER.toLowerCase()),
    `GET /combo-cart 429 ${DATA_FRESHNESS_HEADER} must match runtime`
  );
  assert.equal(
    headers429['Access-Control-Expose-Headers']?.schema?.example,
    deterministic429.headers.get('access-control-expose-headers'),
    'GET /combo-cart 429 Access-Control-Expose-Headers must match runtime'
  );
  assert.equal(
    String(headers429['Retry-After']?.schema?.example),
    deterministic429.headers.get('retry-after'),
    'GET /combo-cart 429 Retry-After must match runtime'
  );
  assert.equal(
    String(headers429['RateLimit-Limit']?.schema?.example),
    deterministic429.headers.get('ratelimit-limit'),
    'GET /combo-cart 429 RateLimit-Limit must match runtime'
  );
  assert.equal(
    String(headers429['RateLimit-Remaining']?.schema?.example),
    deterministic429.headers.get('ratelimit-remaining'),
    'GET /combo-cart 429 RateLimit-Remaining must match runtime'
  );
  assert.equal(
    String(headers429['RateLimit-Reset']?.schema?.example),
    deterministic429.headers.get('ratelimit-reset'),
    'GET /combo-cart 429 RateLimit-Reset must match runtime'
  );
  assert.equal(
    headers429['RateLimit-Policy']?.schema?.example,
    deterministic429.headers.get('ratelimit-policy'),
    'GET /combo-cart 429 RateLimit-Policy must match runtime'
  );

  for (const [hName, hSpec] of Object.entries(headers429)) {
    if (typeof hSpec?.description === 'string') {
      assert.doesNotMatch(
        hSpec.description,
        /[\u2013\u2014]/,
        `GET /combo-cart 429 header ${hName} description must use ASCII hyphens only`
      );
    }
  }

  // Keep other /combo-cart responses unchanged.
  assert.deepEqual(
    Object.keys(comboCartGet.responses).sort(),
    ['200', '400', '429', '500', '503'],
    'GET /combo-cart response statuses must remain unchanged'
  );
  assert.equal(
    comboCartGet.responses['200']?.headers?.['RateLimit-Limit']?.schema
      ?.example,
    60
  );
  assert.equal(
    comboCartGet.responses['200']?.headers?.['RateLimit-Policy']?.schema
      ?.example,
    '60;w=60'
  );
  assert.equal(
    comboCartGet.responses['400']?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.equal(
    comboCartGet.responses['500']?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );
  assert.equal(
    comboCartGet.responses['503']?.headers?.['Cache-Control']?.schema?.example,
    'no-store'
  );

  // Opt-in flag leaves unopted publicRateLimitedResponse callers unchanged.
  const products429Headers =
    spec.paths['/api/v1/rate/products']?.get?.responses['429']?.headers ?? {};
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      products429Headers,
      DATA_FRESHNESS_HEADER
    ),
    false,
    'Unopted publicRateLimitedResponse callers must remain unchanged'
  );

  console.warn(
    '✅ OpenAPI /combo-cart 429 headers parity suite passed (#6777)'
  );
}

main();
