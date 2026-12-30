/**
 * Behavioral and static tests verifying `Cache-Control: no-store` on all error
 * responses (400, 404, 429, 500) across the public v1 directory, inspect,
 * leaderboard, lookup, merchants, and stats endpoints (DOS/Rate#2596), while
 * preserving OPTIONS 204 CORS headers and 200 `public, s-maxage=...` caching.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const stubFetch = (async (input: RequestInfo | URL) => {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const { pathname } = new URL(urlStr);

  if (pathname === '/rest/v1/categories') {
    return jsonResponse(200, [
      { id: 'cat-1', slug: 'smartphones', name: 'Smartphones' },
    ]);
  }
  if (pathname.startsWith('/rest/v1/rpc/')) {
    return jsonResponse(200, []);
  }
  if (pathname.startsWith('/rest/v1/')) {
    return jsonResponse(200, []);
  }
  return jsonResponse(200, []);
}) as typeof globalThis.fetch;

function parseDirectives(header: string | null): string[] {
  return (header ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function assertNoStoreErrorResponse(
  res: Response,
  expectedStatus: number,
  label: string
) {
  assert.equal(
    res.status,
    expectedStatus,
    `${label}: expected status ${expectedStatus}`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected CORS Allow-Origin *`
  );
  const cc = res.headers.get('cache-control');
  const directives = parseDirectives(cc);
  assert.ok(
    directives.includes('no-store'),
    `${label}: expected Cache-Control to include no-store, got "${cc}"`
  );
  assert.ok(
    !directives.includes('public'),
    `${label}: error response must not include public Cache-Control, got "${cc}"`
  );
}

function assertOptionsCorsUnchanged(res: Response, label: string) {
  assert.equal(res.status, 204, `${label}: OPTIONS expected 204`);
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: OPTIONS expected CORS Allow-Origin *`
  );
  assert.equal(
    res.headers.get('cache-control'),
    null,
    `${label}: OPTIONS must not set Cache-Control`
  );
}

function makeThrowingNextUrlRequest(
  url: string,
  headers?: HeadersInit
): NextRequest {
  const req = new NextRequest(url, { headers });
  Object.defineProperty(req, 'nextUrl', {
    get() {
      throw new Error('Synthetic nextUrl access failure');
    },
  });
  return req;
}

/**
 * Extracts balanced parenthesized call argument strings for `fnName(...)`
 * across `source` so static checks can inspect every response helper call.
 */
function findCallArgs(source: string, fnName: string): string[] {
  const calls: string[] = [];
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${escaped}\\s*\\(`, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    let i = match.index + match[0].length;
    let depth = 1;
    let quote: string | null = null;
    while (i < source.length && depth > 0) {
      const ch = source[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else {
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
        } else if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
        }
      }
      i += 1;
    }
    calls.push(source.slice(match.index + match[0].length, i - 1));
  }
  return calls;
}

async function testBehavioralErrorCacheControl() {
  const { handleChainBranchesGet } =
    await import('@/server/rate/chain-branches-api');
  const inspectRoute = await import('../inspect/route');
  const leaderboardRoute = await import('../leaderboard/route');
  const lookupRoute = await import('../lookup/route');
  const merchantsDirectoryRoute = await import('../merchants/directory/route');
  const merchantsRoute = await import('../merchants/route');
  const statsRoute = await import('../stats/route');

  // 1. chain-branches-api: 400 (slug), 400 (query), 404 (not found), 500 (throw), 200 (ok)
  const badSlugRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/..bad/branches'),
    { params: Promise.resolve({ slug: '..bad' }) }
  );
  assertNoStoreErrorResponse(badSlugRes, 400, 'chain-branches invalid slug');

  const badSortRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?sort=invalid'
    ),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) }
  );
  assertNoStoreErrorResponse(badSortRes, 400, 'chain-branches invalid sort');

  const badLimitRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?limit=0'
    ),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) }
  );
  assertNoStoreErrorResponse(badLimitRes, 400, 'chain-branches invalid limit');

  const notFoundChainRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/missing-chain/branches'),
    { params: Promise.resolve({ slug: 'missing-chain' }) },
    { resolveChain: async () => null }
  );
  assertNoStoreErrorResponse(notFoundChainRes, 404, 'chain-branches not found');

  const chainErrRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) },
    {
      resolveChain: async () => ({
        id: '11111111-1111-4111-8111-111111111111',
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        categorySlug: 'chains',
      }),
      readBranches: async () => {
        throw new Error('Synthetic branch failure');
      },
    }
  );
  assertNoStoreErrorResponse(chainErrRes, 500, 'chain-branches 500');

  const chainOkRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) },
    {
      resolveChain: async () => ({
        id: '11111111-1111-4111-8111-111111111111',
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        categorySlug: 'chains',
      }),
      readBranches: async () => ({
        branches: [],
        total: 0,
        filtered_total: 0,
        limit: 20,
        offset: 0,
        provinces: [],
        districts: [],
      }),
    }
  );
  assert.equal(chainOkRes.status, 200);
  assert.equal(
    chainOkRes.headers.get('cache-control'),
    'public, s-maxage=300, stale-while-revalidate=600'
  );

  // 2. inspect/route.ts: OPTIONS, 400, 429, 500, 200
  assertOptionsCorsUnchanged(await inspectRoute.OPTIONS(), 'inspect OPTIONS');

  const originalInspectNow = Date.now;
  const pinnedInspectNow = originalInspectNow();
  Date.now = () => pinnedInspectNow;
  try {
    const inspect400 = await inspectRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/inspect', {
        headers: { 'x-forwarded-for': '198.51.100.241' },
      })
    );
    assertNoStoreErrorResponse(inspect400, 400, 'inspect 400 missing query');

    // Exhaust 30 req/min limit for 198.51.100.241 (1 already used above, 29 more -> 30).
    for (let i = 0; i < 29; i += 1) {
      const r = await inspectRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/inspect', {
          headers: { 'x-forwarded-for': '198.51.100.241' },
        })
      );
      assert.equal(r.status, 400);
    }
    const inspect429 = await inspectRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/inspect', {
        headers: { 'x-forwarded-for': '198.51.100.241' },
      })
    );
    assertNoStoreErrorResponse(inspect429, 429, 'inspect 429');
    assert.equal(inspect429.headers.get('retry-after'), '60');
  } finally {
    Date.now = originalInspectNow;
  }

  const inspect500 = await inspectRoute.GET(
    makeThrowingNextUrlRequest('https://rate.vn/api/v1/rate/inspect?q=iphone', {
      'x-forwarded-for': '198.51.100.242',
    })
  );
  assertNoStoreErrorResponse(inspect500, 500, 'inspect 500');

  const inspect200 = await inspectRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/inspect?q=iphone-16', {
      headers: { 'x-forwarded-for': '198.51.100.242' },
    })
  );
  assert.equal(inspect200.status, 200);
  assert.equal(
    inspect200.headers.get('cache-control'),
    'public, s-maxage=30, stale-while-revalidate=120'
  );

  // 3. lookup/route.ts: OPTIONS, 400, 429, 500, 200
  assertOptionsCorsUnchanged(await lookupRoute.OPTIONS(), 'lookup OPTIONS');

  const originalLookupNow = Date.now;
  const pinnedLookupNow = originalLookupNow();
  Date.now = () => pinnedLookupNow;
  try {
    const lookup400 = await lookupRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/lookup', {
        headers: { 'x-forwarded-for': '198.51.100.243' },
      })
    );
    assertNoStoreErrorResponse(lookup400, 400, 'lookup 400 missing query');

    for (let i = 0; i < 29; i += 1) {
      const r = await lookupRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/lookup', {
          headers: { 'x-forwarded-for': '198.51.100.243' },
        })
      );
      assert.equal(r.status, 400);
    }
    const lookup429 = await lookupRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/lookup', {
        headers: { 'x-forwarded-for': '198.51.100.243' },
      })
    );
    assertNoStoreErrorResponse(lookup429, 429, 'lookup 429');
    assert.equal(lookup429.headers.get('retry-after'), '60');
  } finally {
    Date.now = originalLookupNow;
  }

  const lookup500 = await lookupRoute.GET(
    makeThrowingNextUrlRequest('https://rate.vn/api/v1/rate/lookup?q=iphone', {
      'x-forwarded-for': '198.51.100.244',
    })
  );
  assertNoStoreErrorResponse(lookup500, 500, 'lookup 500');

  const lookup200 = await lookupRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/lookup?q=iphone-16', {
      headers: { 'x-forwarded-for': '198.51.100.244' },
    })
  );
  assert.equal(lookup200.status, 200);
  assert.equal(
    lookup200.headers.get('cache-control'),
    'public, s-maxage=30, stale-while-revalidate=120'
  );

  // 4. merchants/route.ts: OPTIONS, 400, 500, 200
  assertOptionsCorsUnchanged(
    await merchantsRoute.OPTIONS(),
    'merchants OPTIONS'
  );

  const merchants400 = await merchantsRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/merchants?platform=not-a-platform'
    )
  );
  assertNoStoreErrorResponse(
    merchants400,
    400,
    'merchants 400 invalid platform'
  );

  const merchants500 = await merchantsRoute.GET(
    makeThrowingNextUrlRequest('https://rate.vn/api/v1/rate/merchants')
  );
  assertNoStoreErrorResponse(merchants500, 500, 'merchants 500');

  const merchants200 = await merchantsRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/merchants')
  );
  assert.equal(merchants200.status, 200);
  assert.equal(
    merchants200.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300'
  );

  // 5. merchants/directory/route.ts: OPTIONS, 500, 200
  assertOptionsCorsUnchanged(
    await merchantsDirectoryRoute.OPTIONS(),
    'merchants/directory OPTIONS'
  );

  const directory500 = await merchantsDirectoryRoute.GET(
    makeThrowingNextUrlRequest(
      'https://rate.vn/api/v1/rate/merchants/directory'
    )
  );
  assertNoStoreErrorResponse(directory500, 500, 'merchants/directory 500');

  const directory200 = await merchantsDirectoryRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/merchants/directory')
  );
  assert.equal(directory200.status, 200);
  assert.equal(
    directory200.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300'
  );

  // 6. leaderboard/route.ts: OPTIONS, 400, 500, 200
  assertOptionsCorsUnchanged(
    await leaderboardRoute.OPTIONS(),
    'leaderboard OPTIONS'
  );

  const leaderboard400 = await leaderboardRoute.GET({
    url: 'not-a-valid-url',
    headers: new Headers(),
  } as unknown as NextRequest);
  assertNoStoreErrorResponse(
    leaderboard400,
    400,
    'leaderboard 400 invalid URL'
  );

  const leaderboard500 = await leaderboardRoute.GET(
    makeThrowingNextUrlRequest(
      'https://rate.vn/api/v1/rate/leaderboard?category=smartphones'
    )
  );
  assertNoStoreErrorResponse(leaderboard500, 500, 'leaderboard 500');

  const leaderboard200 = await leaderboardRoute.GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/leaderboard?category=smartphones'
    )
  );
  assert.equal(leaderboard200.status, 200);
  assert.equal(
    leaderboard200.headers.get('cache-control'),
    'public, s-maxage=300, stale-while-revalidate=600'
  );

  // 7. stats/route.ts: OPTIONS, 500, 200
  assertOptionsCorsUnchanged(await statsRoute.OPTIONS(), 'stats OPTIONS');

  const stats500 = await statsRoute.GET(
    makeThrowingNextUrlRequest('https://rate.vn/api/v1/rate/stats?locale=en')
  );
  assertNoStoreErrorResponse(stats500, 500, 'stats 500');

  const stats200 = await statsRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/stats')
  );
  assert.equal(stats200.status, 200);
  assert.equal(
    stats200.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300'
  );
}

function testStaticErrorHeaderCoverage() {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const rateApiDir = join(testDir, '..');
  const serverRateDir = join(
    rateApiDir,
    '..',
    '..',
    '..',
    '..',
    'server',
    'rate'
  );

  const targets: Array<{
    label: string;
    path: string;
    hasOptions: boolean;
    expected200CacheControl: string;
  }> = [
    {
      label: 'server/rate/chain-branches-api.ts',
      path: join(serverRateDir, 'chain-branches-api.ts'),
      hasOptions: false,
      expected200CacheControl:
        'public, s-maxage=300, stale-while-revalidate=600',
    },
    {
      label: 'inspect/route.ts',
      path: join(rateApiDir, 'inspect', 'route.ts'),
      hasOptions: true,
      expected200CacheControl:
        'public, s-maxage=30, stale-while-revalidate=120',
    },
    {
      label: 'leaderboard/route.ts',
      path: join(rateApiDir, 'leaderboard', 'route.ts'),
      hasOptions: true,
      expected200CacheControl:
        'public, s-maxage=300, stale-while-revalidate=600',
    },
    {
      label: 'lookup/route.ts',
      path: join(rateApiDir, 'lookup', 'route.ts'),
      hasOptions: true,
      expected200CacheControl:
        'public, s-maxage=30, stale-while-revalidate=120',
    },
    {
      label: 'merchants/directory/route.ts',
      path: join(rateApiDir, 'merchants', 'directory', 'route.ts'),
      hasOptions: true,
      expected200CacheControl:
        'public, s-maxage=60, stale-while-revalidate=300',
    },
    {
      label: 'merchants/route.ts',
      path: join(rateApiDir, 'merchants', 'route.ts'),
      hasOptions: true,
      expected200CacheControl:
        'public, s-maxage=60, stale-while-revalidate=300',
    },
    {
      label: 'stats/route.ts',
      path: join(rateApiDir, 'stats', 'route.ts'),
      hasOptions: true,
      expected200CacheControl:
        'public, s-maxage=60, stale-while-revalidate=300',
    },
  ];

  for (const target of targets) {
    const src = readFileSync(target.path, 'utf8');

    assert.match(
      src,
      /const\s+PUBLIC_API_ERROR_HEADERS\b[\s\S]*?\.\.\.PUBLIC_API_CORS_HEADERS[\s\S]*?'Cache-Control':\s*'no-store'/,
      `${target.label} must declare PUBLIC_API_ERROR_HEADERS with CORS + no-store`
    );

    for (const helper of [
      'jsonApiError',
      'inspectRateLimitResponse',
      'rateLimitExceededResponse',
    ]) {
      for (const args of findCallArgs(src, helper)) {
        assert.ok(
          args.includes('PUBLIC_API_ERROR_HEADERS'),
          `${target.label} ${helper}(...) must pass PUBLIC_API_ERROR_HEADERS: ${args}`
        );
      }
    }

    const jsonCalls = findCallArgs(src, 'NextResponse.json');
    assert.ok(
      jsonCalls.length >= 1,
      `${target.label} must have at least one NextResponse.json call`
    );
    for (const args of jsonCalls) {
      if (/status:\s*200\b/.test(args)) {
        assert.match(
          args,
          new RegExp(
            `'Cache-Control':\\s*(?:[^,}]+\\?\\s*'no-store'\\s*:\\s*)?'${target.expected200CacheControl}'`
          ),
          `${target.label} 200 response must preserve ${target.expected200CacheControl}`
        );
      } else {
        assert.ok(
          args.includes('PUBLIC_API_ERROR_HEADERS'),
          `${target.label} non-200 NextResponse.json must pass PUBLIC_API_ERROR_HEADERS: ${args}`
        );
      }
    }

    assert.equal(
      findCallArgs(src, 'new Response').length,
      0,
      `${target.label} must not construct bare Response objects`
    );

    if (target.hasOptions) {
      const nextResponses = findCallArgs(src, 'new NextResponse');
      assert.equal(
        nextResponses.length,
        1,
        `${target.label} should have exactly one OPTIONS new NextResponse`
      );
      const usesNosniffCorsHeaders =
        /headers:\s*(?:\{\s*\.\.\.)?PUBLIC_API_NOSNIFF_HEADERS\b/.test(
          nextResponses[0]!
        );
      if (usesNosniffCorsHeaders) {
        assert.match(
          src,
          /const\s+PUBLIC_API_NOSNIFF_HEADERS\b[\s\S]*?\.\.\.PUBLIC_API_CORS_HEADERS[\s\S]*?'X-Content-Type-Options':\s*'nosniff'/,
          `${target.label} PUBLIC_API_NOSNIFF_HEADERS must merge PUBLIC_API_CORS_HEADERS and nosniff`
        );
      }
      const usesMergedCorsPolicyHeaders =
        /headers:\s*\{\s*\.\.\.PUBLIC_API_CORS_HEADERS\s*,\s*(?:\.\.\.buildPublicPolicyRateLimitHeaders\([^)]*\)\s*,\s*)?\[DATA_FRESHNESS_HEADER\]:\s*DATA_FRESHNESS_UNKNOWN\s*,?\s*\}/.test(
          nextResponses[0]!
        );
      assert.ok(
        nextResponses[0]!.includes('status: 204') &&
          (nextResponses[0]!.includes('headers: PUBLIC_API_CORS_HEADERS') ||
            usesNosniffCorsHeaders ||
            usesMergedCorsPolicyHeaders),
        `${target.label} OPTIONS must preserve 204 + PUBLIC_API_CORS_HEADERS`
      );
    } else {
      assert.equal(
        findCallArgs(src, 'new NextResponse').length,
        0,
        `${target.label} must not construct unguarded new NextResponse errors`
      );
    }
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
    await testBehavioralErrorCacheControl();
    testStaticErrorHeaderCoverage();
    console.warn(
      'All directory/inspect/leaderboard/lookup/merchants/stats error Cache-Control tests passed.'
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
