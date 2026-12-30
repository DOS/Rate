/**
 * Unit and route-level tests verifying default `Cache-Control: no-store` on
 * `jsonApiError`, `rateLimitExceededResponse`, and `payloadTooLargeResponse`
 * while preserving caller-supplied `Cache-Control` headers (DOS/Rate#2650).
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

function assertSingleCacheControl(
  response: Response,
  expectedValue: string,
  label: string
) {
  const entries = [...response.headers.entries()].filter(
    ([key]) => key.toLowerCase() === 'cache-control'
  );
  assert.equal(
    entries.length,
    1,
    `${label}: expected exactly one Cache-Control header entry, got ${entries.length}`
  );
  assert.equal(
    response.headers.get('cache-control'),
    expectedValue,
    `${label}: expected Cache-Control "${expectedValue}"`
  );
}

function assertPublicCorsHeaders(response: Response, label: string) {
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'GET, OPTIONS',
    `${label}: expected Access-Control-Allow-Methods: GET, OPTIONS`
  );
  assert.equal(
    response.headers.get('access-control-allow-headers'),
    'Content-Type, Authorization, X-Rate-Extension-Version',
    `${label}: expected Access-Control-Allow-Headers`
  );
}

async function testErrorResponseHelpers() {
  const {
    PUBLIC_API_CORS_HEADERS,
    PublicApiError,
    jsonApiError,
    payloadTooLargeResponse,
    rateLimitExceededResponse,
  } = await import('@/server/rate/api-handler');

  // 1. jsonApiError defaults to Cache-Control: no-store
  const defaultJsonErr = jsonApiError(
    400,
    'Bad request',
    new PublicApiError('Invalid input')
  );
  assert.equal(defaultJsonErr.status, 400);
  assertSingleCacheControl(
    defaultJsonErr,
    'no-store',
    'jsonApiError default (no extraHeaders)'
  );
  assertPublicCorsHeaders(defaultJsonErr, 'jsonApiError default');
  assert.deepEqual(await defaultJsonErr.json(), {
    ok: false,
    error: 'Invalid input',
  });

  const corsOnlyJsonErr = jsonApiError(
    500,
    'Internal error',
    new Error('sensitive db detail'),
    PUBLIC_API_CORS_HEADERS
  );
  assert.equal(corsOnlyJsonErr.status, 500);
  assertSingleCacheControl(
    corsOnlyJsonErr,
    'no-store',
    'jsonApiError with PUBLIC_API_CORS_HEADERS only'
  );
  assertPublicCorsHeaders(corsOnlyJsonErr, 'jsonApiError with CORS');
  assert.deepEqual(await corsOnlyJsonErr.json(), {
    ok: false,
    error: 'Internal error',
  });

  // 2. jsonApiError preserves caller-supplied Cache-Control (mixed or lowercase)
  const privateMixedJsonErr = jsonApiError(400, 'Bad request', undefined, {
    ...PUBLIC_API_CORS_HEADERS,
    'Cache-Control': 'private, no-store',
  });
  assertSingleCacheControl(
    privateMixedJsonErr,
    'private, no-store',
    'jsonApiError with Cache-Control: private, no-store'
  );
  assertPublicCorsHeaders(privateMixedJsonErr, 'jsonApiError private mixed');

  const privateLowerJsonErr = jsonApiError(400, 'Bad request', undefined, {
    ...PUBLIC_API_CORS_HEADERS,
    'cache-control': 'private, no-store',
  });
  assertSingleCacheControl(
    privateLowerJsonErr,
    'private, no-store',
    'jsonApiError with lowercase cache-control: private, no-store'
  );
  assertPublicCorsHeaders(privateLowerJsonErr, 'jsonApiError private lower');

  // 3. rateLimitExceededResponse defaults to Cache-Control: no-store
  const default429 = rateLimitExceededResponse(
    'Too many requests',
    PUBLIC_API_CORS_HEADERS,
    120
  );
  assert.equal(default429.status, 429);
  assertSingleCacheControl(
    default429,
    'no-store',
    'rateLimitExceededResponse default'
  );
  assertPublicCorsHeaders(default429, 'rateLimitExceededResponse default');
  assert.equal(default429.headers.get('retry-after'), '120');
  assert.equal(
    default429.headers.get('access-control-expose-headers'),
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
  );
  assert.equal(default429.headers.get('ratelimit-limit'), '60');
  assert.deepEqual(await default429.json(), {
    ok: false,
    error: 'Too many requests',
    code: 'RATE_LIMIT_EXCEEDED',
  });

  // 4. rateLimitExceededResponse preserves caller-supplied Cache-Control (mixed or lowercase)
  const privateMixed429 = rateLimitExceededResponse('Too many requests', {
    ...PUBLIC_API_CORS_HEADERS,
    'Cache-Control': 'private, no-store',
  });
  assertSingleCacheControl(
    privateMixed429,
    'private, no-store',
    'rateLimitExceededResponse with Cache-Control: private, no-store'
  );
  assert.equal(privateMixed429.headers.get('retry-after'), '60');

  const privateLower429 = rateLimitExceededResponse('Too many requests', {
    ...PUBLIC_API_CORS_HEADERS,
    'cache-control': 'private, no-store',
  });
  assertSingleCacheControl(
    privateLower429,
    'private, no-store',
    'rateLimitExceededResponse with lowercase cache-control: private, no-store'
  );
  assert.equal(privateLower429.headers.get('retry-after'), '60');

  // 5. payloadTooLargeResponse defaults to Cache-Control: no-store
  const default413 = payloadTooLargeResponse(PUBLIC_API_CORS_HEADERS);
  assert.equal(default413.status, 413);
  assertSingleCacheControl(
    default413,
    'no-store',
    'payloadTooLargeResponse default'
  );
  assertPublicCorsHeaders(default413, 'payloadTooLargeResponse default');
  assert.deepEqual(await default413.json(), {
    ok: false,
    error: 'Request body too large',
    code: 'PAYLOAD_TOO_LARGE',
  });

  // 6. payloadTooLargeResponse preserves caller-supplied Cache-Control (mixed or lowercase)
  const privateMixed413 = payloadTooLargeResponse({
    ...PUBLIC_API_CORS_HEADERS,
    'Cache-Control': 'private, no-store',
  });
  assertSingleCacheControl(
    privateMixed413,
    'private, no-store',
    'payloadTooLargeResponse with Cache-Control: private, no-store'
  );

  const privateLower413 = payloadTooLargeResponse({
    ...PUBLIC_API_CORS_HEADERS,
    'cache-control': 'private, no-store',
  });
  assertSingleCacheControl(
    privateLower413,
    'private, no-store',
    'payloadTooLargeResponse with lowercase cache-control: private, no-store'
  );
}

async function testRoute400Responses() {
  const productsRoute = await import('@/app/api/v1/rate/products/route');
  const productSlugRoute =
    await import('@/app/api/v1/rate/products/[slug]/route');
  const compareRoute = await import('@/app/api/v1/rate/compare/route');

  // GET /api/v1/rate/products invalid category
  const invalidCategoryRes = await productsRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/products?category=nonexistent-category'
    )
  );
  assert.equal(invalidCategoryRes.status, 400);
  assertSingleCacheControl(
    invalidCategoryRes,
    'no-store',
    'GET /api/v1/rate/products 400 invalid category'
  );
  assertPublicCorsHeaders(
    invalidCategoryRes,
    'GET /api/v1/rate/products 400 invalid category'
  );
  assert.deepEqual(await invalidCategoryRes.json(), {
    ok: false,
    error:
      'Invalid category slug or price filter range (minPrice must not exceed maxPrice)',
  });

  // GET /api/v1/rate/products unsupported spec filter for category
  const badSpecRes = await productsRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/products?category=smartwatches&has5g=1'
    )
  );
  assert.equal(badSpecRes.status, 400);
  assertSingleCacheControl(
    badSpecRes,
    'no-store',
    'GET /api/v1/rate/products 400 unsupported spec filter'
  );
  assertPublicCorsHeaders(
    badSpecRes,
    'GET /api/v1/rate/products 400 unsupported spec filter'
  );
  assert.deepEqual(await badSpecRes.json(), {
    ok: false,
    error: 'Filters not available for category smartwatches: has5g',
  });

  // GET /api/v1/rate/products/[slug] invalid slug
  const invalidSlugRes = await productSlugRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/products/INVALID%20SLUG!'),
    { params: Promise.resolve({ slug: 'INVALID SLUG!' }) }
  );
  assert.equal(invalidSlugRes.status, 400);
  assertSingleCacheControl(
    invalidSlugRes,
    'no-store',
    'GET /api/v1/rate/products/[slug] 400 invalid slug'
  );
  assertPublicCorsHeaders(
    invalidSlugRes,
    'GET /api/v1/rate/products/[slug] 400 invalid slug'
  );
  assert.deepEqual(await invalidSlugRes.json(), {
    ok: false,
    error: 'Invalid product slug',
  });

  // GET /api/v1/rate/compare missing or invalid slugs
  const missingCompareRes = await compareRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/compare')
  );
  assert.equal(missingCompareRes.status, 400);
  assertSingleCacheControl(
    missingCompareRes,
    'no-store',
    'GET /api/v1/rate/compare 400 missing slugs'
  );
  assertPublicCorsHeaders(
    missingCompareRes,
    'GET /api/v1/rate/compare 400 missing slugs'
  );
  assert.deepEqual(await missingCompareRes.json(), {
    ok: false,
    error:
      'Missing or invalid ?slugs= parameter (provide 1 to 4 comma-separated master product slugs)',
    code: 'INVALID_QUERY',
  });

  const invalidCompareRes = await compareRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/compare?slugs=null,bad$slug')
  );
  assert.equal(invalidCompareRes.status, 400);
  assertSingleCacheControl(
    invalidCompareRes,
    'no-store',
    'GET /api/v1/rate/compare 400 invalid slugs'
  );
  assertPublicCorsHeaders(
    invalidCompareRes,
    'GET /api/v1/rate/compare 400 invalid slugs'
  );
  assert.deepEqual(await invalidCompareRes.json(), {
    ok: false,
    error:
      'Missing or invalid ?slugs= parameter (provide 1 to 4 comma-separated master product slugs)',
    code: 'INVALID_QUERY',
  });
}

async function main() {
  const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

  try {
    await testErrorResponseHelpers();
    await testRoute400Responses();

    // DOS/Rate#3729: Standard RFC RateLimit-* headers on public API helpers & 429 responses
    const {
      BoundedSlidingWindowRateLimiter,
      PUBLIC_API_CORS_HEADERS,
      PUBLIC_API_RATE_LIMIT_HEADERS,
      buildRateLimitHeaders,
      rateLimitExceededResponse,
    } = await import('@/server/rate/api-handler');
    const { buildBusinessApiResponseHeaders } =
      await import('@/server/rate/businesses');

    assert.equal(PUBLIC_API_CORS_HEADERS['RateLimit-Limit'], '120');
    assert.equal(PUBLIC_API_CORS_HEADERS['RateLimit-Remaining'], '120');
    assert.equal(PUBLIC_API_CORS_HEADERS['RateLimit-Reset'], '60');
    assert.equal(PUBLIC_API_CORS_HEADERS['RateLimit-Policy'], '120;w=60');
    assert.deepEqual(
      buildRateLimitHeaders({ limit: 30, remaining: 29, resetSeconds: 45 }),
      {
        'RateLimit-Limit': '30',
        'RateLimit-Remaining': '29',
        'RateLimit-Reset': '45',
      }
    );

    const limiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 2,
    });
    const check1 = limiter.check('198.51.100.10', 1_000_000);
    assert.deepEqual(check1, {
      allowed: true,
      limit: 2,
      remaining: 1,
      resetSeconds: 60,
    });
    const check2 = limiter.check('198.51.100.10', 1_010_000);
    assert.deepEqual(check2, {
      allowed: true,
      limit: 2,
      remaining: 0,
      resetSeconds: 50,
    });
    const check3 = limiter.check('198.51.100.10', 1_015_000);
    assert.deepEqual(check3, {
      allowed: false,
      limit: 2,
      remaining: 0,
      resetSeconds: 45,
    });

    const limitedRes = rateLimitExceededResponse(
      'Too many requests',
      PUBLIC_API_CORS_HEADERS,
      60,
      check3
    );
    assert.equal(limitedRes.status, 429);
    assert.equal(limitedRes.headers.get('ratelimit-limit'), '2');
    assert.equal(limitedRes.headers.get('ratelimit-remaining'), '0');
    assert.equal(limitedRes.headers.get('ratelimit-reset'), '45');
    assert.equal(limitedRes.headers.get('retry-after'), '45');
    assert.equal(
      limitedRes.headers.get('access-control-expose-headers'),
      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, X-Rate-Data-Freshness'
    );

    const bizPublicHeaders = buildBusinessApiResponseHeaders(
      new NextRequest('https://rate.vn/api/v1/rate/businesses'),
      'GET, OPTIONS',
      { publicCache: true }
    );
    assert.equal(
      bizPublicHeaders.headers['RateLimit-Limit'],
      PUBLIC_API_RATE_LIMIT_HEADERS['RateLimit-Limit']
    );
    assert.equal(
      bizPublicHeaders.headers['RateLimit-Remaining'],
      PUBLIC_API_RATE_LIMIT_HEADERS['RateLimit-Remaining']
    );
    assert.equal(
      bizPublicHeaders.headers['RateLimit-Reset'],
      PUBLIC_API_RATE_LIMIT_HEADERS['RateLimit-Reset']
    );

    console.warn(
      'All API error helper, RateLimit-* header, and route 400 Cache-Control tests passed (#2650, #3729).'
    );
  } finally {
    if (originalSupabaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = originalSupabaseUrl;
    }
    if (originalSupabaseAnonKey === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalSupabaseAnonKey;
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
