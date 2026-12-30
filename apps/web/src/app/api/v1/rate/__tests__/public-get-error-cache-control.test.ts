/**
 * Behavioral and static tests verifying `Cache-Control: no-store` on all
 * 4xx/5xx error responses across public GET routes (DOS/Rate#2595):
 * - /api/v1/rate/extension/lookup
 * - /api/v1/rate/item-size/[slug]
 * - /api/v1/rate/merchants/[id]
 * - /api/v1/rate/versus
 *
 * Also verifies OPTIONS 204 CORS headers, 200 public s-maxage headers,
 * Retry-After on 429, and diagnostic fields remain intact.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

const WEB_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..'
);

const ITEM_ID = '55555555-8888-4777-8666-111111112595';
const VARIANT_ID = '99999999-8888-4777-8666-555555552595';
const MERCHANT_ID = '11111111-1111-4111-8111-111111112595';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'content-range': '0-0/*' },
  });
}

function parseSlugFilter(filter: string | null): string[] | null {
  if (!filter) return null;
  if (filter.startsWith('eq.')) return [filter.slice(3)];
  if (filter.startsWith('in.(')) {
    return filter
      .slice(4, -1)
      .split(',')
      .map((s) => s.replace(/^"|"$/g, ''));
  }
  return null;
}

const PHONE_A = {
  id: '22222222-2222-4222-8222-222222222591',
  slug: 'test-phone-alpha',
  name: 'Test Phone Alpha',
  brand: 'Alpha',
  model: 'Alpha',
  status: 'published',
  category_id: null,
  rating_score: 4.5,
  user_rating_weighted: 4.5,
  average_rating: 4.5,
  expert_rating: null,
  total_reviews: 25,
  authentic_review_count: 25,
  min_price: 10_000_000,
  max_price: 11_000_000,
  merchant_count: 2,
  expert_criteria_scores: {
    screen: 8,
    performance: 8,
    camera: 8,
    battery: 8,
    value: 8,
  },
  criteria_scores: {},
  metadata: { category_slug: 'smartphones' },
  specifications: { category_slug: 'smartphones' },
  key_specs: {},
  thumbnail: null,
  images: [],
};

const PHONE_B = {
  ...PHONE_A,
  id: '22222222-2222-4222-8222-222222222592',
  slug: 'test-phone-beta',
  name: 'Test Phone Beta',
  brand: 'Beta',
  model: 'Beta',
  min_price: 12_000_000,
  max_price: 13_000_000,
};

const stubFetch: typeof fetch = async (
  input: RequestInfo | URL,
  init?: RequestInit
) => {
  const url = new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  );
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const isSingleObject = headers.accept?.includes(
    'application/vnd.pgrst.object+json'
  );

  if (url.pathname === '/rest/v1/rpc/search_master_products') {
    return jsonResponse(200, [PHONE_A]);
  }

  if (url.pathname === '/rest/v1/merchants') {
    const idFilter = url.searchParams.get('id');
    if (idFilter === `eq.${MERCHANT_ID}`) {
      const merchant = {
        id: MERCHANT_ID,
        platform: 'shopee',
        platform_shop_id: 'shop-2595',
        name: 'Verified Test Merchant',
        slug: 'verified-test-merchant',
        url: 'https://shopee.vn/verified-test-merchant',
        is_official: true,
        rating_star: 4.9,
        follower_count: 1000,
        location: 'Ho Chi Minh',
        dosafe_risk_score: 5,
        review_risk_score: 5,
        risk_score: 5,
        trust_score: 95,
        product_count: 0,
        min_price: 0,
        max_price: 0,
        review_risk_breakdown: { total_reviews: 10 },
        updated_at: '2026-12-01T00:00:00Z',
      };
      return jsonResponse(200, isSingleObject ? merchant : [merchant]);
    }
    return jsonResponse(200, isSingleObject ? null : []);
  }

  if (url.pathname === '/rest/v1/items') {
    const slugFilter = url.searchParams.get('slug');
    const idFilter = url.searchParams.get('id');
    if (slugFilter === 'eq.test-item-phone' || idFilter === `eq.${ITEM_ID}`) {
      const item = {
        id: ITEM_ID,
        item_key: 'alpha:test-item-phone',
        slug: 'test-item-phone',
        name: 'Test Item Phone',
        brand: 'Alpha',
        model: 'Test Item Phone',
        category_id: 'cat-smartphones',
        default_variant_id: VARIANT_ID,
        min_price: 10_000_000,
        max_price: 12_000_000,
        price_variant_count: 1,
        merchant_count: 2,
        listing_count: 2,
        unknown_variant_listing_count: 0,
        status: 'published',
      };
      return jsonResponse(200, isSingleObject ? item : [item]);
    }
    return jsonResponse(200, isSingleObject ? null : []);
  }

  if (url.pathname === '/rest/v1/master_products') {
    const wantedSlugs = parseSlugFilter(url.searchParams.get('slug'));
    const itemIdFilter = url.searchParams.get('item_id');
    const variantRow = {
      ...PHONE_A,
      id: VARIANT_ID,
      item_id: ITEM_ID,
      slug: 'test-item-phone-128gb',
      name: 'Test Item Phone 128GB',
      variant_key: '128gb',
      variant_name: '128GB',
      storage_gb: 128,
    };
    const allRows = [PHONE_A, PHONE_B, variantRow];
    let matched: Array<Record<string, unknown>> = [];
    if (wantedSlugs) {
      matched = allRows.filter((row) => wantedSlugs.includes(row.slug));
    } else if (itemIdFilter === `eq.${ITEM_ID}`) {
      matched = [variantRow];
    }
    return jsonResponse(200, isSingleObject ? (matched[0] ?? null) : matched);
  }

  return jsonResponse(200, isSingleObject ? null : []);
};

function assertNoStoreErrorHeaders(
  res: Response,
  expectedStatus: number,
  label: string
) {
  assert.equal(res.status, expectedStatus, `${label}: unexpected status`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected CORS Allow-Origin: *`
  );
}

async function testExtensionLookup() {
  const { GET, OPTIONS } = await import('../extension/lookup/route');

  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('cache-control'), null);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    optRes.headers.get('access-control-allow-headers'),
    'Content-Type, X-Rate-Extension-Version'
  );

  // 400: missing url/title/externalId preserves capabilities
  const res400 = await GET(
    new NextRequest('http://localhost/api/v1/rate/extension/lookup', {
      headers: { 'x-forwarded-for': '198.51.100.201' },
    })
  );
  assertNoStoreErrorHeaders(res400, 400, 'extension/lookup 400');
  const body400 = (await res400.json()) as {
    ok: boolean;
    capabilities?: unknown;
  };
  assert.equal(body400.ok, false);
  assert.ok(
    body400.capabilities,
    'extension/lookup 400 must keep capabilities'
  );

  // 429: exhaust 60 req/min limit for dedicated IP and preserve Retry-After
  const originalNow = Date.now;
  const pinnedNow = originalNow();
  Date.now = () => pinnedNow;
  try {
    let res429: Response | null = null;
    for (let i = 0; i < 61; i += 1) {
      const res = await GET(
        new NextRequest('http://localhost/api/v1/rate/extension/lookup', {
          headers: { 'x-forwarded-for': '198.51.100.250' },
        })
      );
      if (res.status === 429) {
        res429 = res;
        break;
      }
    }
    assert.ok(res429, 'extension/lookup: expected 429 after 60 requests');
    assertNoStoreErrorHeaders(res429, 429, 'extension/lookup 429');
    assert.equal(res429.headers.get('retry-after'), '60');
    assert.equal(
      res429.headers.get('access-control-expose-headers'),
      'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, X-Rate-Data-Freshness'
    );
    assert.equal(res429.headers.get('ratelimit-policy'), '60;w=60');
    assert.equal(res429.headers.get('ratelimit-limit'), '60');
    assert.equal(res429.headers.get('ratelimit-remaining'), '0');
    const body429 = (await res429.json()) as { ok: boolean; code?: string };
    assert.equal(body429.ok, false);
    assert.equal(body429.code, 'RATE_LIMIT_EXCEEDED');
  } finally {
    Date.now = originalNow;
  }

  // 500: catch path emits no-store
  const origError = console.error;
  console.error = () => undefined;
  try {
    const brokenReq = {
      headers: new Headers({ 'x-forwarded-for': '198.51.100.202' }),
      get nextUrl() {
        throw new Error('synthetic nextUrl failure');
      },
    } as unknown as NextRequest;
    const res500 = await GET(brokenReq);
    assertNoStoreErrorHeaders(res500, 500, 'extension/lookup 500');
  } finally {
    console.error = origError;
  }

  // 200: preserves public s-maxage=30, stale-while-revalidate=120
  const res200 = await GET(
    new NextRequest(
      'http://localhost/api/v1/rate/extension/lookup?title=Test+Phone+Alpha&mode=pill',
      { headers: { 'x-forwarded-for': '198.51.100.203' } }
    )
  );
  assert.equal(res200.status, 200);
  assert.equal(
    res200.headers.get('cache-control'),
    'public, s-maxage=30, stale-while-revalidate=120'
  );
}

async function testItemSize() {
  const prevItemModel = process.env.RATE_ITEM_MODEL;
  process.env.RATE_ITEM_MODEL = '1';
  const { GET, OPTIONS } = await import('../item-size/[slug]/route');

  try {
    const optRes = await OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('cache-control'), null);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    // 400: invalid slug
    for (const badSlug of ['', 'bad/slug', 'x'.repeat(121)]) {
      const res400 = await GET(
        new Request(`http://localhost/api/v1/rate/item-size/${badSlug}`),
        { params: Promise.resolve({ slug: badSlug }) }
      );
      assertNoStoreErrorHeaders(
        res400,
        400,
        `item-size 400 (${badSlug || 'empty'})`
      );
    }

    // 404: missing slug preserves code: NOT_FOUND
    const res404 = await GET(
      new Request('http://localhost/api/v1/rate/item-size/missing-size-slug'),
      { params: Promise.resolve({ slug: 'missing-size-slug' }) }
    );
    assertNoStoreErrorHeaders(res404, 404, 'item-size 404');
    const body404 = (await res404.json()) as { ok: boolean; code?: string };
    assert.equal(body404.ok, false);
    assert.equal(body404.code, 'NOT_FOUND');

    // 500: catch path emits no-store
    const origError = console.error;
    console.error = () => undefined;
    try {
      const res500 = await GET(
        new Request(
          'http://localhost/api/v1/rate/item-size/test-item-phone-128gb'
        ),
        { params: Promise.reject(new Error('synthetic params failure')) }
      );
      assertNoStoreErrorHeaders(res500, 500, 'item-size 500');
    } finally {
      console.error = origError;
    }

    // 200: valid variant slug preserves public s-maxage=300, stale-while-revalidate=600
    const res200 = await GET(
      new Request(
        'http://localhost/api/v1/rate/item-size/test-item-phone-128gb'
      ),
      { params: Promise.resolve({ slug: 'test-item-phone-128gb' }) }
    );
    assert.equal(res200.status, 200);
    assert.equal(
      res200.headers.get('cache-control'),
      'public, s-maxage=300, stale-while-revalidate=600'
    );
  } finally {
    if (prevItemModel === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = prevItemModel;
  }
}

async function testMerchantsById() {
  const { GET, OPTIONS } = await import('../merchants/[id]/route');

  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('cache-control'), null);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  // 400: invalid merchant id
  for (const badId of ['', 'bad/id', 'x'.repeat(121)]) {
    const res400 = await GET(
      new Request(`http://localhost/api/v1/rate/merchants/${badId}`),
      { params: Promise.resolve({ id: badId }) }
    );
    assertNoStoreErrorHeaders(
      res400,
      400,
      `merchants/[id] 400 (${badId || 'empty'})`
    );
  }

  // 404: missing merchant preserves code: NOT_FOUND
  const res404 = await GET(
    new Request('http://localhost/api/v1/rate/merchants/missing-merchant-id'),
    { params: Promise.resolve({ id: 'missing-merchant-id' }) }
  );
  assertNoStoreErrorHeaders(res404, 404, 'merchants/[id] 404');
  const body404 = (await res404.json()) as { ok: boolean; code?: string };
  assert.equal(body404.ok, false);
  assert.equal(body404.code, 'NOT_FOUND');

  // 500: catch path emits no-store
  const origError = console.error;
  console.error = () => undefined;
  try {
    const res500 = await GET(
      new Request(`http://localhost/api/v1/rate/merchants/${MERCHANT_ID}`),
      { params: Promise.reject(new Error('synthetic params failure')) }
    );
    assertNoStoreErrorHeaders(res500, 500, 'merchants/[id] 500');
  } finally {
    console.error = origError;
  }

  // 200: preserves public s-maxage=60, stale-while-revalidate=300
  const res200 = await GET(
    new Request(`http://localhost/api/v1/rate/merchants/${MERCHANT_ID}`),
    { params: Promise.resolve({ id: MERCHANT_ID }) }
  );
  assert.equal(res200.status, 200);
  assert.equal(
    res200.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300'
  );
}

async function testVersus() {
  const { GET, OPTIONS } = await import('../versus/route');

  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('cache-control'), null);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  // 400: missing or invalid pair
  const res400 = await GET(
    new NextRequest('http://localhost/api/v1/rate/versus?slugA=same&slugB=same')
  );
  assertNoStoreErrorHeaders(res400, 400, 'versus 400');
  assert.equal(
    ((await res400.json()) as { code?: string }).code,
    'INVALID_QUERY'
  );

  // 404: variant pin with invalid item slug grammar (starts with '-')
  const res404PinGrammar = await GET(
    new NextRequest(
      'http://localhost/api/v1/rate/versus?slugA=-bad-slug@128gb&slugB=test-phone-beta'
    )
  );
  assertNoStoreErrorHeaders(res404PinGrammar, 404, 'versus 404 pin grammar');
  const body404Pin = (await res404PinGrammar.json()) as {
    ok: boolean;
    code?: string;
    requested_pair?: string[];
  };
  assert.equal(body404Pin.ok, false);
  assert.equal(body404Pin.code, 'NOT_FOUND');
  assert.deepEqual(body404Pin.requested_pair, [
    '-bad-slug@128gb',
    'test-phone-beta',
  ]);

  // 404: plan.kind === 'not_found' when RATE_ITEM_MODEL=1
  const prevItemModel = process.env.RATE_ITEM_MODEL;
  process.env.RATE_ITEM_MODEL = '1';
  try {
    const res404Plan = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/versus?slugA=missing-one&slugB=missing-two'
      )
    );
    assertNoStoreErrorHeaders(res404Plan, 404, 'versus 404 plan not_found');
    const body404Plan = (await res404Plan.json()) as {
      ok: boolean;
      code?: string;
      requested_pair?: string[];
    };
    assert.equal(body404Plan.ok, false);
    assert.equal(body404Plan.code, 'NOT_FOUND');
    assert.deepEqual(body404Plan.requested_pair, [
      'missing-one',
      'missing-two',
    ]);
  } finally {
    if (prevItemModel === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = prevItemModel;
  }

  // 404: compared.length < 2 fallback when Item model check is off
  const prevItemModelForCompare = process.env.RATE_ITEM_MODEL;
  process.env.RATE_ITEM_MODEL = '0';
  try {
    const res404Compared = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/versus?slugA=missing-one&slugB=missing-two'
      )
    );
    assertNoStoreErrorHeaders(res404Compared, 404, 'versus 404 compared < 2');
    const body404Compared = (await res404Compared.json()) as {
      ok: boolean;
      code?: string;
      requested_pair?: string[];
    };
    assert.equal(body404Compared.ok, false);
    assert.equal(body404Compared.code, 'NOT_FOUND');
    assert.deepEqual(body404Compared.requested_pair, [
      'missing-one',
      'missing-two',
    ]);
  } finally {
    if (prevItemModelForCompare === undefined) {
      delete process.env.RATE_ITEM_MODEL;
    } else {
      process.env.RATE_ITEM_MODEL = prevItemModelForCompare;
    }
  }

  // 400: malformed URL fails closed with INVALID_QUERY and no-store (#5728)
  const invalidUrlReq = {
    url: 'not-a-valid-url',
    headers: new Headers(),
  } as unknown as NextRequest;
  const res400InvalidUrl = await GET(invalidUrlReq);
  assertNoStoreErrorHeaders(res400InvalidUrl, 400, 'versus 400 invalid URL');
  const body400InvalidUrl = (await res400InvalidUrl.json()) as {
    ok: boolean;
    code?: string;
  };
  assert.equal(body400InvalidUrl.ok, false);
  assert.equal(body400InvalidUrl.code, 'INVALID_QUERY');

  // 500: catch path emits no-store
  const origError = console.error;
  console.error = () => undefined;
  try {
    const brokenReq = {
      get nextUrl() {
        throw new Error('synthetic nextUrl failure');
      },
      headers: new Headers(),
    } as unknown as NextRequest;
    const res500 = await GET(brokenReq);
    assertNoStoreErrorHeaders(res500, 500, 'versus 500');
  } finally {
    console.error = origError;
  }

  // 200: valid pair preserves public s-maxage=300, stale-while-revalidate=600
  const res200 = await GET(
    new NextRequest(
      'http://localhost/api/v1/rate/versus?slugA=test-phone-alpha&slugB=test-phone-beta'
    )
  );
  assert.equal(res200.status, 200);
  assert.equal(
    res200.headers.get('cache-control'),
    'public, s-maxage=300, stale-while-revalidate=600'
  );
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

function testStaticRouteErrorHeaders() {
  const routes = [
    {
      file: 'src/app/api/v1/rate/extension/lookup/route.ts',
      corsConst: 'CORS_HEADERS',
      successCacheControl: 'public, s-maxage=30, stale-while-revalidate=120',
    },
    {
      file: 'src/app/api/v1/rate/item-size/[slug]/route.ts',
      corsConst: 'PUBLIC_API_CORS_HEADERS',
      successCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
    },
    {
      file: 'src/app/api/v1/rate/merchants/[id]/route.ts',
      corsConst: 'PUBLIC_API_CORS_HEADERS',
      successCacheControl: 'public, s-maxage=60, stale-while-revalidate=300',
    },
    {
      file: 'src/app/api/v1/rate/versus/route.ts',
      corsConst: 'PUBLIC_API_CORS_HEADERS',
      successCacheControl: 'public, s-maxage=300, stale-while-revalidate=600',
    },
  ];

  for (const route of routes) {
    const src = readFileSync(join(WEB_ROOT, route.file), 'utf8');

    assert.match(
      src,
      new RegExp(
        `const\\s+ERROR_HEADERS\\b[\\s\\S]*?\\.\\.\\.${route.corsConst}[\\s\\S]*?'Cache-Control':\\s*'no-store'`
      ),
      `${route.file}: ERROR_HEADERS must spread ${route.corsConst} and set 'Cache-Control': 'no-store'`
    );

    const optionsStart = src.indexOf('export async function OPTIONS(');
    const getStart = src.indexOf('export async function GET(');
    assert.ok(
      optionsStart !== -1 && getStart !== -1,
      `${route.file}: missing OPTIONS or GET`
    );

    const optionsBody = src.slice(
      optionsStart,
      getStart > optionsStart ? getStart : undefined
    );
    for (const args of findCallArgs(optionsBody, 'new NextResponse')) {
      assert.ok(
        args.includes(route.corsConst),
        `${route.file}: OPTIONS must preserve ${route.corsConst}`
      );
      assert.ok(
        !args.includes('ERROR_HEADERS'),
        `${route.file}: OPTIONS must not use ERROR_HEADERS`
      );
    }

    const getBody = src.slice(getStart);
    assert.equal(
      findCallArgs(getBody, 'new Response').length,
      0,
      `${route.file}: GET must not construct bare Response objects`
    );

    for (const args of findCallArgs(getBody, 'jsonApiError')) {
      assert.ok(
        args.includes('ERROR_HEADERS'),
        `${route.file}: jsonApiError must pass ERROR_HEADERS: ${args}`
      );
    }

    for (const args of findCallArgs(getBody, 'rateLimitExceededResponse')) {
      assert.ok(
        args.includes('ERROR_HEADERS'),
        `${route.file}: rateLimitExceededResponse must pass ERROR_HEADERS: ${args}`
      );
    }

    const nextJsonCalls = findCallArgs(getBody, 'NextResponse.json');
    let successCount = 0;
    for (const args of nextJsonCalls) {
      if (args.includes(route.successCacheControl)) {
        successCount += 1;
        assert.ok(
          args.includes('status: 200'),
          `${route.file}: public s-maxage response must be status 200: ${args}`
        );
      } else {
        assert.ok(
          args.includes('ERROR_HEADERS'),
          `${route.file}: non-200 NextResponse.json must pass ERROR_HEADERS: ${args}`
        );
      }
    }
    assert.equal(
      successCount,
      1,
      `${route.file}: expected exactly 1 200 response preserving '${route.successCacheControl}'`
    );
  }
}

async function main() {
  const originalFetch = globalThis.fetch;
  const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
  globalThis.fetch = stubFetch;

  try {
    await testExtensionLookup();
    await testItemSize();
    await testMerchantsById();
    await testVersus();
    testStaticRouteErrorHeaders();
    console.warn(
      'All public GET error Cache-Control no-store tests passed (#2595).'
    );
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
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
