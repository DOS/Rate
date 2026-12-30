/**
 * Behavioral and static tests verifying Cache-Control headers on
 * /api/v1/rate/reviews (DOS/Rate#2619):
 * - Every POST response (v1 & v2: 413, 401, 403, 400, 404, 429, 502, 503, 200, 500)
 *   must return `Cache-Control: private, no-store` + CORS headers.
 * - Every GET 4xx/5xx error response (429, 400, 404, 500) must return
 *   `Cache-Control: no-store` + CORS headers.
 * - Valid GET 200 responses preserve `public, s-maxage=60, stale-while-revalidate=300`.
 * - OPTIONS 204 preserves CORS preflight headers unchanged.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'good-reviews-user-token';
const USER = {
  id: '11111111-2222-4333-8444-555555555555',
  email: 'reviewer@rate.test',
};

const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';
const MASTER_ID = '99999999-8888-4777-8666-555555555555';
const MASTER_SLUG = 'test-phone-cache-2619';
const DRAFT_MASTER_ID = '99999999-8888-4777-8666-444444444444';
const NO_CATEGORY_MASTER_ID = '99999999-8888-4777-8666-333333333333';

let rpcResponder: (rpcName: string) => {
  status: number;
  json: unknown;
} = () => ({
  status: 200,
  json: {
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    author_name: 'Tester',
    rating_star: 5,
    comment: 'Pin ổn, màn hình sáng rõ và mượt.',
    reviewer_type: 'user',
    criteria_ratings: {
      screen: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'unanalyzed',
    flag_category: null,
    include_in_rating: false,
    helpfulness_weight: 0,
    created_at: '2026-12-04T00:00:00Z',
  },
});

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function createStubFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsedUrl = new URL(urlStr);
    const { pathname, searchParams } = parsedUrl;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const isSingleObject = headers.accept?.includes(
      'application/vnd.pgrst.object+json'
    );

    if (pathname === '/auth/v1/user') {
      return headers.authorization === `Bearer ${GOOD_TOKEN}`
        ? jsonResponse(200, {
            ...USER,
            aud: 'authenticated',
            role: 'authenticated',
          })
        : jsonResponse(401, { code: 401, msg: 'invalid JWT' });
    }

    if (pathname.startsWith('/rest/v1/rpc/')) {
      const rpcName = pathname.slice('/rest/v1/rpc/'.length);
      const res = rpcResponder(rpcName);
      return jsonResponse(res.status, res.json);
    }

    if (pathname === '/rest/v1/categories') {
      const idFilter = searchParams.get('id');
      const rows =
        idFilter === `eq.${PHONES_CATEGORY_ID}` || !idFilter
          ? [{ id: PHONES_CATEGORY_ID, slug: 'smartphones' }]
          : [];
      return jsonResponse(200, isSingleObject ? (rows[0] ?? null) : rows);
    }

    if (pathname === '/rest/v1/master_products') {
      const idFilter = searchParams.get('id');
      const slugFilter = searchParams.get('slug');
      const statusFilter = searchParams.get('status');

      const publishedPhone = {
        id: MASTER_ID,
        slug: MASTER_SLUG,
        name: 'Test Phone Cache 2619',
        brand: 'TestBrand',
        status: 'published',
        category_id: PHONES_CATEGORY_ID,
        min_price: 15_000_000,
        max_price: 17_000_000,
        merchant_count: 2,
        specifications: {},
        key_specs: {},
      };
      const noCategoryPhone = {
        ...publishedPhone,
        id: NO_CATEGORY_MASTER_ID,
        slug: 'no-category-phone-2619',
        category_id: null,
      };

      if (idFilter === `eq.${MASTER_ID}`) {
        return jsonResponse(
          200,
          isSingleObject ? publishedPhone : [publishedPhone]
        );
      }
      if (idFilter === `eq.${NO_CATEGORY_MASTER_ID}`) {
        return jsonResponse(
          200,
          isSingleObject ? noCategoryPhone : [noCategoryPhone]
        );
      }
      if (
        idFilter === `eq.${DRAFT_MASTER_ID}` &&
        statusFilter === 'eq.published'
      ) {
        return jsonResponse(200, isSingleObject ? null : []);
      }
      if (slugFilter === `eq.${MASTER_SLUG}`) {
        return jsonResponse(
          200,
          isSingleObject ? publishedPhone : [publishedPhone]
        );
      }
      return jsonResponse(200, isSingleObject ? null : []);
    }

    if (pathname === '/rest/v1/products') {
      return jsonResponse(200, [], { 'Content-Range': '0-0/0' });
    }

    if (pathname === '/rest/v1/reviews') {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return jsonResponse(200, null, { 'Content-Range': '0-0/0' });
      }
      return jsonResponse(200, [], { 'Content-Range': '0-0/0' });
    }

    return jsonResponse(200, isSingleObject ? null : []);
  }) as typeof fetch;
}

function parseDirectives(header: string | null): string[] {
  assert.ok(header, 'expected Cache-Control header');
  return header
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function assertPrivateNoStore(response: Response, label: string) {
  const header = response.headers.get('cache-control');
  const directives = parseDirectives(header);
  assert.ok(
    directives.includes('private'),
    `${label}: expected private in Cache-Control, got "${header}"`
  );
  assert.ok(
    directives.includes('no-store'),
    `${label}: expected no-store in Cache-Control, got "${header}"`
  );
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS'
  );
}

function assertGetNoStoreError(
  response: Response,
  expectedStatus: number,
  label: string
) {
  assert.equal(response.status, expectedStatus, `${label}: unexpected status`);
  const header = response.headers.get('cache-control');
  const directives = parseDirectives(header);
  assert.ok(
    directives.includes('no-store'),
    `${label}: expected no-store in Cache-Control, got "${header}"`
  );
  assert.ok(
    !directives.includes('public'),
    `${label}: error response must never be public`
  );
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    response.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS'
  );
}

function postReq(
  body: unknown,
  token?: string,
  extraHeaders?: Record<string, string>
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new NextRequest('http://localhost/api/v1/rate/reviews', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function findCallArgs(source: string, fnName: string): string[] {
  const results: string[] = [];
  const pattern = new RegExp(`\\b${fnName.replace('.', '\\.')}\\s*\\(`, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    let idx = match.index + match[0].length;
    let depth = 1;
    let inString: string | null = null;
    let escaped = false;
    const start = idx;
    while (idx < source.length && depth > 0) {
      const ch = source[idx]!;
      if (escaped) {
        escaped = false;
      } else if (inString) {
        if (ch === '\\') escaped = true;
        else if (ch === inString) inString = null;
      } else if (ch === "'" || ch === '"' || ch === '`') {
        inString = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      idx += 1;
    }
    results.push(source.slice(start, idx - 1));
  }
  return results;
}

const validV1Review = {
  masterProductId: MASTER_ID,
  authorName: 'Tester',
  ratingStar: 5,
  comment: 'Pin ổn, màn hình sáng rõ, dùng cả ngày không nóng máy.',
  criteriaRatings: {
    screen: 5,
    performance: 4,
    camera: 4,
    battery: 5,
    value: 4,
  },
};

const validV2Review = {
  masterProductId: MASTER_ID,
  formVersion: 2,
  authorName: 'Tester',
  criteriaRatings: {
    performance: 4.5,
    camera: 4,
    battery: 5,
    display: 4,
    value: 3.5,
  },
  verdict: 'Hợp người chụp ảnh nhiều, pin rất bền cho cả ngày dài.',
  pros: ['Pin dùng được hơn 8 tiếng liên tục mỗi ngày'],
  cons: ['Giá niêm yết hơi cao so với mặt bằng chung'],
};

async function testBehavioralCacheHeaders() {
  const { GET, OPTIONS, POST } = await import('../reviews/route');

  // 1. OPTIONS preflight preserves CORS headers unchanged.
  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    optRes.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS'
  );
  assert.equal(
    optRes.headers.get('access-control-allow-headers'),
    'Content-Type, Authorization, X-Rate-Extension-Version'
  );
  assert.equal(optRes.headers.get('cache-control'), null);

  // 2. GET 400 (missing query params & invalid star) -> Cache-Control: no-store
  const resGet400Missing = await GET(
    new NextRequest('http://localhost/api/v1/rate/reviews', {
      headers: { 'x-forwarded-for': '198.51.100.210' },
    })
  );
  assertGetNoStoreError(resGet400Missing, 400, 'GET 400 missing params');

  const resGet400BadStar = await GET(
    new NextRequest(
      `http://localhost/api/v1/rate/reviews?slug=${MASTER_SLUG}&star=9`,
      { headers: { 'x-forwarded-for': '198.51.100.211' } }
    )
  );
  assertGetNoStoreError(resGet400BadStar, 400, 'GET 400 bad star');

  // 3. GET 404 (both masterProductId and slug paths) -> Cache-Control: no-store
  const resGet404ById = await GET(
    new NextRequest(
      `http://localhost/api/v1/rate/reviews?masterProductId=${DRAFT_MASTER_ID}`,
      { headers: { 'x-forwarded-for': '198.51.100.212' } }
    )
  );
  assertGetNoStoreError(resGet404ById, 404, 'GET 404 by masterProductId');

  const resGet404BySlug = await GET(
    new NextRequest(
      'http://localhost/api/v1/rate/reviews?slug=missing-phone-slug-2619',
      { headers: { 'x-forwarded-for': '198.51.100.213' } }
    )
  );
  assertGetNoStoreError(resGet404BySlug, 404, 'GET 404 by slug');

  // 4. GET 429 -> Cache-Control: no-store + Retry-After: 60
  const originalNow = Date.now;
  const pinnedNow = originalNow();
  Date.now = () => pinnedNow;
  try {
    let resGet429: Response | null = null;
    for (let i = 0; i < 61; i += 1) {
      const res = await GET(
        new NextRequest('http://localhost/api/v1/rate/reviews', {
          headers: { 'x-forwarded-for': '198.51.100.251' },
        })
      );
      if (res.status === 429) {
        resGet429 = res;
        break;
      }
    }
    assert.ok(resGet429, 'GET: expected 429 after 60 requests');
    assertGetNoStoreError(resGet429, 429, 'GET 429');
    assert.equal(resGet429.headers.get('retry-after'), '60');
  } finally {
    Date.now = originalNow;
  }

  // 5. GET 500 catch path -> Cache-Control: no-store
  const brokenGetReq = {
    headers: new Headers({ 'x-forwarded-for': '198.51.100.214' }),
    get nextUrl() {
      throw new Error('synthetic nextUrl failure');
    },
  } as unknown as NextRequest;
  const resGet500 = await GET(brokenGetReq);
  assertGetNoStoreError(resGet500, 500, 'GET 500');

  // 6. GET 200 preserves public s-maxage=60, stale-while-revalidate=300
  const resGet200 = await GET(
    new NextRequest(
      `http://localhost/api/v1/rate/reviews?slug=${MASTER_SLUG}`,
      { headers: { 'x-forwarded-for': '198.51.100.215' } }
    )
  );
  assert.equal(resGet200.status, 200);
  assert.equal(
    resGet200.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300'
  );
  assert.equal(resGet200.headers.get('access-control-allow-origin'), '*');

  // 7. POST 413 PAYLOAD_TOO_LARGE
  const res413 = await POST(
    postReq({ ...validV2Review, verdict: 'a'.repeat(40_000) })
  );
  assert.equal(res413.status, 413);
  assertPrivateNoStore(res413, 'POST 413');

  // 8. POST 401 AUTH_REQUIRED (no Bearer, no cookie)
  const res401Missing = await POST(postReq(validV2Review));
  assert.equal(res401Missing.status, 401);
  assertPrivateNoStore(res401Missing, 'POST 401 AUTH_REQUIRED');

  // 9. POST 401 AUTH_INVALID (bad Bearer)
  const res401BadToken = await POST(postReq(validV2Review, 'bad-token'));
  assert.equal(res401BadToken.status, 401);
  assertPrivateNoStore(res401BadToken, 'POST 401 AUTH_INVALID');

  // 10. POST 403 CROSS_SITE (cookie auth from another origin)
  const res403CrossSite = await POST(
    postReq(validV2Review, undefined, {
      cookie: 'sb-stub-auth-token=base64-abc',
      origin: 'https://evil.example',
    })
  );
  assert.equal(res403CrossSite.status, 403);
  assertPrivateNoStore(res403CrossSite, 'POST 403 CROSS_SITE');

  // 11. POST v2 path responses (400, 404, 503, 429, 409, 502, 200)
  const prevV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  try {
    delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;

    const resV2InvalidBody = await POST(postReq('{not-json', GOOD_TOKEN));
    assert.equal(resV2InvalidBody.status, 400);
    assertPrivateNoStore(resV2InvalidBody, 'POST v2 400 malformed JSON');

    const resV2NotFound = await POST(
      postReq(
        { ...validV2Review, masterProductId: DRAFT_MASTER_ID },
        GOOD_TOKEN
      )
    );
    assert.equal(resV2NotFound.status, 404);
    assertPrivateNoStore(resV2NotFound, 'POST v2 404 NOT_FOUND');

    const resV2NoCriteria = await POST(
      postReq(
        { ...validV2Review, masterProductId: NO_CATEGORY_MASTER_ID },
        GOOD_TOKEN
      )
    );
    assert.equal(resV2NoCriteria.status, 400);
    assertPrivateNoStore(resV2NoCriteria, 'POST v2 400 no category criteria');

    const resV2FieldErr = await POST(
      postReq({ ...validV2Review, verdict: '', pros: [] }, GOOD_TOKEN)
    );
    assert.equal(resV2FieldErr.status, 400);
    assertPrivateNoStore(resV2FieldErr, 'POST v2 400 INVALID_REVIEW');

    rpcResponder = () => ({
      status: 404,
      json: { code: 'PGRST202', message: 'missing v2 rpc' },
    });
    const resV2Unavailable = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2Unavailable.status, 503);
    assertPrivateNoStore(resV2Unavailable, 'POST v2 503 REVIEWS_UNAVAILABLE');

    rpcResponder = () => ({
      status: 400,
      json: { code: '22023', details: 'verdict', message: 'rejected' },
    });
    const resV2RpcField = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2RpcField.status, 400);
    assertPrivateNoStore(resV2RpcField, 'POST v2 400 RPC 22023');

    rpcResponder = () => ({
      status: 400,
      json: { code: 'P0002', details: 'master_product_id', message: 'missing' },
    });
    const resV2RpcNotFound = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2RpcNotFound.status, 404);
    assertPrivateNoStore(resV2RpcNotFound, 'POST v2 404 RPC P0002');

    rpcResponder = () => ({
      status: 400,
      json: { code: '54000', message: 'too many reviews' },
    });
    const resV2RateLimit = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2RateLimit.status, 429);
    assert.equal(resV2RateLimit.headers.get('retry-after'), '86400');
    assert.equal(resV2RateLimit.headers.get('ratelimit-limit'), '5');
    assert.equal(resV2RateLimit.headers.get('ratelimit-remaining'), '0');
    assert.equal(resV2RateLimit.headers.get('ratelimit-reset'), '86400');
    assert.equal(resV2RateLimit.headers.get('ratelimit-policy'), '5;w=86400');
    const v2Exposed429 = (
      resV2RateLimit.headers.get('access-control-expose-headers') ?? ''
    )
      .split(',')
      .map((h) => h.trim().toLowerCase());
    for (const required of [
      'retry-after',
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ]) {
      assert.ok(
        v2Exposed429.includes(required),
        `POST v2 429 must expose ${required} in Access-Control-Expose-Headers`
      );
    }
    assertPrivateNoStore(resV2RateLimit, 'POST v2 429 RATE_LIMIT_EXCEEDED');

    rpcResponder = () => ({
      status: 400,
      json: { code: '23505', message: 'duplicate' },
    });
    const resV2Duplicate = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2Duplicate.status, 409);
    assertPrivateNoStore(resV2Duplicate, 'POST v2 409 DUPLICATE_REVIEW');

    rpcResponder = () => ({
      status: 500,
      json: { code: 'XX000', message: 'db down' },
    });
    const resV2PersistFailed = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2PersistFailed.status, 502);
    assertPrivateNoStore(resV2PersistFailed, 'POST v2 502 PERSIST_FAILED');

    rpcResponder = () => ({
      status: 200,
      json: {
        id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        author_name: 'Tester',
        rating_star: 4,
        rating_exact: 4.3,
        criteria_ratings: validV2Review.criteriaRatings,
        verdict: validV2Review.verdict,
        comment: null,
        reviewer_type: 'user',
        flag_verdict: 'unanalyzed',
        flag_category: null,
        include_in_rating: false,
        created_at: '2026-12-04T00:00:00Z',
      },
    });
    const resV2Success = await POST(postReq(validV2Review, GOOD_TOKEN));
    assert.equal(resV2Success.status, 200);
    assertPrivateNoStore(resV2Success, 'POST v2 200');

    // 12. POST v1 path responses (400, 503, 429, 409, 502 x2, 200)
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';

    const resV1BadBody = await POST(
      postReq({ ...validV1Review, comment: 'short' }, GOOD_TOKEN)
    );
    assert.equal(resV1BadBody.status, 400);
    assertPrivateNoStore(resV1BadBody, 'POST v1 400 INVALID_BODY');

    rpcResponder = () => ({
      status: 404,
      json: { code: 'PGRST202', message: 'missing v1 rpc' },
    });
    const resV1Unavailable = await POST(postReq(validV1Review, GOOD_TOKEN));
    assert.equal(resV1Unavailable.status, 503);
    assertPrivateNoStore(resV1Unavailable, 'POST v1 503 REVIEWS_UNAVAILABLE');

    rpcResponder = () => ({
      status: 400,
      json: { code: '54000', message: 'rate limited' },
    });
    const resV1RateLimit = await POST(postReq(validV1Review, GOOD_TOKEN));
    assert.equal(resV1RateLimit.status, 429);
    assert.equal(resV1RateLimit.headers.get('retry-after'), '86400');
    assert.equal(resV1RateLimit.headers.get('ratelimit-limit'), '5');
    assert.equal(resV1RateLimit.headers.get('ratelimit-remaining'), '0');
    assert.equal(resV1RateLimit.headers.get('ratelimit-reset'), '86400');
    assert.equal(resV1RateLimit.headers.get('ratelimit-policy'), '5;w=86400');
    const v1Exposed429 = (
      resV1RateLimit.headers.get('access-control-expose-headers') ?? ''
    )
      .split(',')
      .map((h) => h.trim().toLowerCase());
    for (const required of [
      'retry-after',
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ]) {
      assert.ok(
        v1Exposed429.includes(required),
        `POST v1 429 must expose ${required} in Access-Control-Expose-Headers`
      );
    }
    assertPrivateNoStore(resV1RateLimit, 'POST v1 429 RATE_LIMIT_EXCEEDED');

    rpcResponder = () => ({
      status: 400,
      json: { code: '23505', message: 'duplicate' },
    });
    const resV1Duplicate = await POST(postReq(validV1Review, GOOD_TOKEN));
    assert.equal(resV1Duplicate.status, 409);
    assertPrivateNoStore(resV1Duplicate, 'POST v1 409 DUPLICATE_REVIEW');

    rpcResponder = () => ({
      status: 500,
      json: { code: 'XX000', message: 'db error' },
    });
    const resV1RpcError502 = await POST(postReq(validV1Review, GOOD_TOKEN));
    assert.equal(resV1RpcError502.status, 502);
    assertPrivateNoStore(resV1RpcError502, 'POST v1 502 rpcError');

    rpcResponder = () => ({ status: 200, json: {} });
    const resV1NoId502 = await POST(postReq(validV1Review, GOOD_TOKEN));
    assert.equal(resV1NoId502.status, 502);
    assertPrivateNoStore(resV1NoId502, 'POST v1 502 missing review id');

    rpcResponder = () => ({
      status: 200,
      json: {
        id: 'cccccccc-dddd-4eee-8fff-000000000000',
        author_name: 'Tester',
        rating_star: 5,
        comment: validV1Review.comment,
        reviewer_type: 'user',
        criteria_ratings: validV1Review.criteriaRatings,
        verdict: 'unanalyzed',
        flag_category: null,
        include_in_rating: false,
        helpfulness_weight: 0,
        created_at: '2026-12-04T00:00:00Z',
      },
    });
    const resV1Success = await POST(postReq(validV1Review, GOOD_TOKEN));
    assert.equal(resV1Success.status, 200);
    assertPrivateNoStore(resV1Success, 'POST v1 200');
  } finally {
    if (prevV2 === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    } else {
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = prevV2;
    }
  }

  // 13. POST 500 catch path
  const throwingPostReq = {
    headers: new Headers({ 'content-type': 'application/json' }),
    get body() {
      throw new Error('synthetic body read failure');
    },
  } as unknown as NextRequest;
  const res500Post = await POST(throwingPostReq);
  assert.equal(res500Post.status, 500);
  assertPrivateNoStore(res500Post, 'POST 500');
}

function testStaticRouteSource() {
  const routePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'reviews',
    'route.ts'
  );
  const src = readFileSync(routePath, 'utf8');

  assert.match(
    src,
    /const\s+REVIEWS_POST_HEADERS\b[\s\S]*?\.\.\.REVIEWS_CORS_HEADERS[\s\S]*?'Cache-Control':\s*'private, no-store'/,
    'reviews/route.ts must declare REVIEWS_POST_HEADERS with REVIEWS_CORS_HEADERS and private, no-store'
  );
  assert.match(
    src,
    /const\s+REVIEWS_GET_ERROR_HEADERS\b[\s\S]*?\.\.\.REVIEWS_CORS_HEADERS[\s\S]*?'Cache-Control':\s*'no-store'/,
    'reviews/route.ts must declare REVIEWS_GET_ERROR_HEADERS with REVIEWS_CORS_HEADERS and no-store'
  );
  assert.match(
    src,
    /function\s+withPostHeaders\s*\(/,
    'reviews/route.ts must define withPostHeaders helper'
  );

  const optionsStart = src.indexOf('export async function OPTIONS(');
  const getStart = src.indexOf('export async function GET(');
  const postStart = src.indexOf('export async function POST(');
  const v2Start = src.indexOf('async function submitReviewV2(');
  assert.ok(
    optionsStart !== -1 &&
      getStart > optionsStart &&
      postStart > getStart &&
      v2Start > postStart,
    'OPTIONS, GET, POST, and submitReviewV2 must exist in expected order'
  );

  const optionsBody = src.slice(optionsStart, getStart);
  for (const args of findCallArgs(optionsBody, 'new NextResponse')) {
    assert.ok(
      args.includes('REVIEWS_CORS_HEADERS'),
      `OPTIONS must preserve REVIEWS_CORS_HEADERS: ${args}`
    );
    assert.ok(
      !args.includes('REVIEWS_POST_HEADERS') &&
        !args.includes('REVIEWS_GET_ERROR_HEADERS'),
      `OPTIONS must not use POST or GET error headers: ${args}`
    );
  }

  const getBody = src.slice(getStart, postStart);
  assert.equal(
    findCallArgs(getBody, 'new Response').length,
    0,
    'GET must not construct bare Response objects'
  );
  for (const args of findCallArgs(getBody, 'jsonApiError')) {
    assert.ok(
      args.includes('REVIEWS_GET_ERROR_HEADERS'),
      `GET jsonApiError must pass REVIEWS_GET_ERROR_HEADERS: ${args}`
    );
    assert.ok(
      !args.includes('REVIEWS_CORS_HEADERS'),
      `GET jsonApiError must not pass bare REVIEWS_CORS_HEADERS: ${args}`
    );
  }
  for (const args of findCallArgs(getBody, 'rateLimitExceededResponse')) {
    assert.ok(
      args.includes('REVIEWS_GET_ERROR_HEADERS'),
      `GET rateLimitExceededResponse must pass REVIEWS_GET_ERROR_HEADERS: ${args}`
    );
  }
  const getJsonCalls = findCallArgs(getBody, 'NextResponse.json');
  let getSuccessCount = 0;
  for (const args of getJsonCalls) {
    if (
      args.includes(
        "'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300'"
      )
    ) {
      getSuccessCount += 1;
      assert.ok(
        args.includes('status: 200'),
        `GET public s-maxage response must be status 200: ${args}`
      );
      assert.ok(
        args.includes('...REVIEWS_CORS_HEADERS'),
        `GET 200 response must spread REVIEWS_CORS_HEADERS: ${args}`
      );
    } else {
      assert.ok(
        args.includes('REVIEWS_GET_ERROR_HEADERS'),
        `GET non-200 NextResponse.json must pass REVIEWS_GET_ERROR_HEADERS: ${args}`
      );
      assert.ok(
        !args.includes('REVIEWS_CORS_HEADERS'),
        `GET non-200 NextResponse.json must not pass bare REVIEWS_CORS_HEADERS: ${args}`
      );
    }
  }
  assert.equal(
    getSuccessCount,
    1,
    'GET must have exactly 1 200 response preserving public, s-maxage=60, stale-while-revalidate=300'
  );

  const postBody = src.slice(postStart, v2Start);
  assert.match(
    postBody,
    /withPostHeaders\(\s*await\s+submitReviewV2\(/,
    'POST must wrap submitReviewV2(...) with withPostHeaders(...)'
  );

  const postAndV2Body = src.slice(postStart);
  for (const fn of [
    'NextResponse.json',
    'new NextResponse',
    'jsonApiError',
    'payloadTooLargeResponse',
    'rateLimitExceededResponse',
    'authenticateRateRequest',
  ]) {
    for (const args of findCallArgs(postAndV2Body, fn)) {
      assert.ok(
        args.includes('REVIEWS_POST_HEADERS'),
        `POST/submitReviewV2 ${fn} call must pass REVIEWS_POST_HEADERS: ${args}`
      );
      assert.ok(
        !args.includes('REVIEWS_CORS_HEADERS'),
        `POST/submitReviewV2 ${fn} call must not pass bare REVIEWS_CORS_HEADERS: ${args}`
      );
    }
  }
  assert.equal(
    findCallArgs(postAndV2Body, 'new Response').length,
    0,
    'POST and submitReviewV2 must not construct bare Response objects'
  );
}

async function main() {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const originalReviewFormV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  const originalShortReviewFormV2 = process.env.REVIEW_FORM_V2;

  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
  globalThis.fetch = createStubFetch();

  try {
    await testBehavioralCacheHeaders();
    testStaticRouteSource();
    console.warn('All reviews POST/GET Cache-Control tests passed (#2619).');
  } finally {
    globalThis.fetch = originalFetch;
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
    if (originalReviewFormV2 === undefined) {
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    } else {
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = originalReviewFormV2;
    }
    if (originalShortReviewFormV2 === undefined) {
      delete process.env.REVIEW_FORM_V2;
    } else {
      process.env.REVIEW_FORM_V2 = originalShortReviewFormV2;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
