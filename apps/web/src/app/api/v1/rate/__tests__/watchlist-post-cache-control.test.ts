/**
 * Behavioral and static tests verifying Cache-Control headers on
 * /api/v1/rate/watchlist (DOS/Rate#2584):
 * - Every POST response (413, 401, 403, 400, 422, 404, 429, 502, 200, 500)
 *   must return `Cache-Control: private, no-store`.
 * - Valid GET 200 responses preserve `public, s-maxage=30, stale-while-revalidate=120`.
 * - GET error responses return `Cache-Control: no-store`.
 * - OPTIONS preserves CORS preflight headers unchanged.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const GOOD_TOKEN = 'good-watchlist-user-token';
const USER = {
  id: '11111111-2222-4333-8444-555555555555',
  email: 'watcher@rate.test',
};

const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';
const ORG_CATEGORY_ID = '77777777-8888-4777-8666-208220822082';
const RETAIL_MASTER_ID = '99999999-8888-4777-8666-555555555555';
const RETAIL_SLUG = 'apple-iphone-16-128gb';
const ITEM_ID = '55555555-8888-4777-8666-111111111111';
const MULTI_SIZE_ITEM_SLUG = 'apple-iphone-16';
const ORG_MASTER_ID = '99999999-8888-4777-8666-208220822082';
const ORG_SLUG = 'vinhomes-org';

process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;

let rpcResponder: () => { status: number; json: unknown } = () => ({
  status: 200,
  json: { id: 'alert-1', target_price: 19000000 },
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const parsedUrl = new URL(urlStr);
  const { pathname, searchParams } = parsedUrl;
  const offset = Number(searchParams.get('offset') ?? 0);
  if (offset > 0) {
    return jsonResponse(200, []);
  }
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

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
    const res = rpcResponder();
    return jsonResponse(res.status, res.json);
  }

  if (pathname === '/rest/v1/categories') {
    const rows = [
      { id: PHONES_CATEGORY_ID, slug: 'smartphones' },
      { id: ORG_CATEGORY_ID, slug: 'real-estate-developers' },
    ];
    return jsonResponse(
      200,
      headers.accept?.includes('application/vnd.pgrst.object+json')
        ? (rows[0] ?? null)
        : rows
    );
  }

  if (pathname === '/rest/v1/items') {
    const slugParam = searchParams.get('slug');
    if (slugParam === `eq.${MULTI_SIZE_ITEM_SLUG}`) {
      const itemRow = {
        id: ITEM_ID,
        item_key: 'apple:iphone-16',
        slug: MULTI_SIZE_ITEM_SLUG,
        name: 'Apple iPhone 16',
        brand: 'Apple',
        model: 'iPhone 16',
        category_id: PHONES_CATEGORY_ID,
        default_variant_id: RETAIL_MASTER_ID,
        min_price: 20000000,
        max_price: 23000000,
        price_variant_count: 2,
        merchant_count: 2,
        listing_count: 2,
        unknown_variant_listing_count: 0,
        status: 'published',
      };
      return jsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? itemRow
          : [itemRow]
      );
    }
    return jsonResponse(
      200,
      headers.accept?.includes('application/vnd.pgrst.object+json') ? null : []
    );
  }

  if (pathname === '/rest/v1/master_products') {
    const slugParam = searchParams.get('slug');
    const itemIdParam = searchParams.get('item_id');
    if (itemIdParam === `eq.${ITEM_ID}`) {
      return jsonResponse(200, [
        {
          id: RETAIL_MASTER_ID,
          item_id: ITEM_ID,
          slug: RETAIL_SLUG,
          name: 'Apple iPhone 16 128GB',
          variant_key: '128gb',
          variant_name: '128GB',
          storage_gb: 128,
          min_price: 20000000,
          max_price: 22000000,
          merchant_count: 2,
          status: 'published',
        },
        {
          id: '99999999-8888-4777-8666-555555555556',
          item_id: ITEM_ID,
          slug: 'apple-iphone-16-256gb',
          name: 'Apple iPhone 16 256GB',
          variant_key: '256gb',
          variant_name: '256GB',
          storage_gb: 256,
          min_price: 23000000,
          max_price: 25000000,
          merchant_count: 2,
          status: 'published',
        },
      ]);
    }
    if (slugParam === `eq.${RETAIL_SLUG}`) {
      return jsonResponse(200, [
        {
          id: RETAIL_MASTER_ID,
          category_id: PHONES_CATEGORY_ID,
          slug: RETAIL_SLUG,
          name: 'Apple iPhone 16 128GB',
          brand: 'Apple',
          status: 'published',
          min_price: 20000000,
          max_price: 22000000,
          merchant_count: 2,
          specifications: {},
          key_specs: {},
        },
      ]);
    }
    if (slugParam === `eq.${ORG_SLUG}`) {
      return jsonResponse(200, [
        {
          id: ORG_MASTER_ID,
          category_id: ORG_CATEGORY_ID,
          slug: ORG_SLUG,
          name: 'Vinhomes',
          brand: 'Vinhomes',
          entity_type: 'organization',
          status: 'published',
          min_price: 0,
          max_price: 0,
          merchant_count: 0,
          specifications: {},
          key_specs: {},
        },
      ]);
    }
    return jsonResponse(200, []);
  }

  return jsonResponse(200, []);
}) as typeof fetch;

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
  return new NextRequest('http://localhost/api/v1/rate/watchlist', {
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

async function testBehavioralCacheHeaders() {
  const { GET, OPTIONS, POST } = await import('../watchlist/route');

  // 1. OPTIONS preflight keeps CORS headers unchanged.
  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    optRes.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS'
  );
  assert.equal(optRes.headers.get('cache-control'), null);

  // 2. POST 413 PAYLOAD_TOO_LARGE
  const res413 = await POST(
    postReq({
      slug: RETAIL_SLUG,
      targetPrice: 19000000,
      pad: 'a'.repeat(70_000),
    })
  );
  assert.equal(res413.status, 413);
  assertPrivateNoStore(res413, 'POST 413');

  // 3. POST 401 AUTH_REQUIRED (no Bearer, no cookie)
  const res401Missing = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 })
  );
  assert.equal(res401Missing.status, 401);
  assertPrivateNoStore(res401Missing, 'POST 401 AUTH_REQUIRED');

  // 4. POST 401 AUTH_INVALID (bad Bearer)
  const res401BadToken = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 }, 'bad-token')
  );
  assert.equal(res401BadToken.status, 401);
  assertPrivateNoStore(res401BadToken, 'POST 401 AUTH_INVALID');

  // 5. POST 403 CROSS_SITE (cookie auth from another origin)
  const res403CrossSite = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 }, undefined, {
      cookie: 'sb-stub-auth-token=base64-abc',
      origin: 'https://evil.example',
    })
  );
  assert.equal(res403CrossSite.status, 403);
  assertPrivateNoStore(res403CrossSite, 'POST 403 CROSS_SITE');

  // 6. POST 400 malformed JSON & invalid schema
  const res400Malformed = await POST(postReq('{not-json', GOOD_TOKEN));
  assert.equal(res400Malformed.status, 400);
  assertPrivateNoStore(res400Malformed, 'POST 400 malformed JSON');

  const res400Schema = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: -1 }, GOOD_TOKEN)
  );
  assert.equal(res400Schema.status, 400);
  assertPrivateNoStore(res400Schema, 'POST 400 invalid schema');

  // 7. POST 422 SIZE_REQUIRED
  const res422Size = await POST(
    postReq({ slug: MULTI_SIZE_ITEM_SLUG, targetPrice: 19000000 }, GOOD_TOKEN)
  );
  assert.equal(res422Size.status, 422);
  assertPrivateNoStore(res422Size, 'POST 422 SIZE_REQUIRED');

  // 8. POST 404 Master product not found
  const res404 = await POST(
    postReq({ slug: 'missing-product-slug', targetPrice: 19000000 }, GOOD_TOKEN)
  );
  assert.equal(res404.status, 404);
  assertPrivateNoStore(res404, 'POST 404');

  // 9. POST 422 NON_RETAIL_ENTITY
  const res422Org = await POST(
    postReq({ slug: ORG_SLUG, targetPrice: 19000000 }, GOOD_TOKEN)
  );
  assert.equal(res422Org.status, 422);
  assertPrivateNoStore(res422Org, 'POST 422 NON_RETAIL_ENTITY');

  // 10. POST 400 normalizedTargetPrice <= 0 (0.001 VND rounds down to 0)
  const res400Sanitized = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 0.001 }, GOOD_TOKEN)
  );
  assert.equal(res400Sanitized.status, 400);
  assertPrivateNoStore(res400Sanitized, 'POST 400 sanitized price <= 0');

  // 11. POST RPC rejections (422, 403, 429, 404)
  for (const [sqlstate, expectedStatus] of [
    ['22023', 422],
    ['42501', 403],
    ['54000', 429],
    ['P0002', 404],
  ] as const) {
    rpcResponder = () => ({
      status: 400,
      json: { code: sqlstate, message: 'rejected' },
    });
    const resRpcReject = await POST(
      postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 }, GOOD_TOKEN)
    );
    assert.equal(resRpcReject.status, expectedStatus);
    assertPrivateNoStore(
      resRpcReject,
      `POST RPC ${sqlstate} (${expectedStatus})`
    );
    if (expectedStatus === 429) {
      assert.equal(resRpcReject.headers.get('retry-after'), '60');
      assert.equal(
        resRpcReject.headers.get('access-control-expose-headers'),
        'Retry-After'
      );
      assert.equal(
        resRpcReject.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal(
        resRpcReject.headers.get('x-content-type-options'),
        'nosniff'
      );
      for (const rlHeader of [
        'ratelimit-limit',
        'ratelimit-remaining',
        'ratelimit-reset',
        'ratelimit-policy',
      ]) {
        assert.equal(
          resRpcReject.headers.get(rlHeader),
          null,
          `POST RPC 54000 (429) must omit ${rlHeader}`
        );
      }
      for (const [headerName] of resRpcReject.headers.entries()) {
        assert.ok(
          !headerName.toLowerCase().startsWith('ratelimit-'),
          `POST RPC 54000 (429) must emit zero RateLimit-* headers, found ${headerName}`
        );
      }
      const body429 = (await resRpcReject.json()) as { code?: string };
      assert.equal(body429.code, 'RATE_LIMITED');
    }
  }

  // 12. POST 502 PERSIST_FAILED
  rpcResponder = () => ({
    status: 500,
    json: { code: 'XX000', message: 'db error' },
  });
  const res502 = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 }, GOOD_TOKEN)
  );
  assert.equal(res502.status, 502);
  assertPrivateNoStore(res502, 'POST 502');

  // 13. POST 200 persistedInCloud: true
  rpcResponder = () => ({
    status: 200,
    json: { id: 'alert-1', target_price: 19000000 },
  });
  const res200Cloud = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 }, GOOD_TOKEN)
  );
  assert.equal(res200Cloud.status, 200);
  assertPrivateNoStore(res200Cloud, 'POST 200 persistedInCloud: true');

  // 14. POST 200 persistedInCloud: false (PGRST202 fallback)
  rpcResponder = () => ({
    status: 404,
    json: { code: 'PGRST202', message: 'missing function' },
  });
  const res200Fallback = await POST(
    postReq({ slug: RETAIL_SLUG, targetPrice: 19000000 }, GOOD_TOKEN)
  );
  assert.equal(res200Fallback.status, 200);
  assertPrivateNoStore(res200Fallback, 'POST 200 persistedInCloud: false');

  // 15. POST 500 catch path
  const throwingPostReq = {
    headers: new Headers({ 'content-type': 'application/json' }),
    get body() {
      throw new Error('synthetic body read failure');
    },
  } as unknown as NextRequest;
  const res500Post = await POST(throwingPostReq);
  assert.equal(res500Post.status, 500);
  assertPrivateNoStore(res500Post, 'POST 500');

  // 16. GET 200 empty slugs & valid slugs retain public caching
  const resGetEmpty = await GET(
    new NextRequest('http://localhost/api/v1/rate/watchlist')
  );
  assert.equal(resGetEmpty.status, 200);
  assert.equal(
    resGetEmpty.headers.get('cache-control'),
    'public, s-maxage=30, stale-while-revalidate=120'
  );

  const resGetValid = await GET(
    new NextRequest(
      `http://localhost/api/v1/rate/watchlist?slugs=${RETAIL_SLUG}`
    )
  );
  assert.equal(resGetValid.status, 200);
  assert.equal(
    resGetValid.headers.get('cache-control'),
    'public, s-maxage=30, stale-while-revalidate=120'
  );

  // 17. GET error path returns Cache-Control: no-store
  const brokenGetReq = {
    url: 'not a valid url',
    headers: new Headers(),
  } as unknown as NextRequest;
  const resGet500 = await GET(brokenGetReq);
  assert.equal(resGet500.status, 500);
  const getErrDirectives = parseDirectives(
    resGet500.headers.get('cache-control')
  );
  assert.ok(
    getErrDirectives.includes('no-store'),
    `GET 500 must include no-store, got "${resGet500.headers.get('cache-control')}"`
  );
  assert.ok(
    !getErrDirectives.includes('public'),
    'GET 500 must never be public'
  );
}

function testStaticRouteSource() {
  const routePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'watchlist',
    'route.ts'
  );
  const src = readFileSync(routePath, 'utf8');

  assert.match(
    src,
    /const\s+WATCHLIST_POST_HEADERS\b[\s\S]*?'Cache-Control':\s*'private, no-store'/,
    'watchlist/route.ts must declare WATCHLIST_POST_HEADERS with private, no-store'
  );
  assert.match(
    src,
    /function\s+buildWatchlist429Headers\s*\(/,
    'watchlist/route.ts must declare buildWatchlist429Headers()'
  );

  const postStart = src.indexOf('export async function POST(');
  assert.ok(postStart !== -1, 'POST handler must exist');
  const postBody = src.slice(postStart);

  for (const fn of [
    'NextResponse.json',
    'new NextResponse',
    'jsonApiError',
    'payloadTooLargeResponse',
    'rateLimitExceededResponse',
    'authenticateRateRequest',
  ]) {
    for (const args of findCallArgs(postBody, fn)) {
      assert.ok(
        args.includes('WATCHLIST_POST_HEADERS'),
        `POST ${fn} call must pass WATCHLIST_POST_HEADERS: ${args}`
      );
      assert.ok(
        !args.includes('WATCHLIST_CORS_HEADERS'),
        `POST ${fn} call must not pass bare WATCHLIST_CORS_HEADERS: ${args}`
      );
    }
  }
  assert.equal(
    findCallArgs(postBody, 'new Response').length,
    0,
    'POST must not construct bare Response objects'
  );

  const getStart = src.indexOf('export async function GET(');
  assert.ok(getStart !== -1 && getStart < postStart, 'GET handler must exist');
  const getBody = src.slice(getStart, postStart);

  const publicCacheMatches =
    getBody.match(
      /'Cache-Control':\s*'public, s-maxage=30, stale-while-revalidate=120'/g
    ) ?? [];
  assert.equal(
    publicCacheMatches.length,
    2,
    'GET 200 responses must retain public, s-maxage=30, stale-while-revalidate=120'
  );

  for (const args of findCallArgs(getBody, 'jsonApiError')) {
    assert.ok(
      !args.endsWith('WATCHLIST_CORS_HEADERS') &&
        !args.endsWith('WATCHLIST_CORS_HEADERS\n    '),
      `GET jsonApiError must include no-store headers: ${args}`
    );
  }
  assert.match(
    src,
    /const\s+WATCHLIST_GET_ERROR_HEADERS\b[\s\S]*?'Cache-Control':\s*'no-store'/,
    'watchlist/route.ts must declare WATCHLIST_GET_ERROR_HEADERS with no-store'
  );
}

async function main() {
  await testBehavioralCacheHeaders();
  testStaticRouteSource();
  console.warn('All watchlist POST/GET Cache-Control tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
