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
    'Retry-After'
  );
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
    console.warn(
      'All API error helper and route 400 Cache-Control tests passed (#2650).'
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
