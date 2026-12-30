/**
 * Behavioral and static tests verifying `Cache-Control: no-store` on all
 * 4xx/5xx error responses across the remaining public routes (DOS/Rate#2611):
 * - /api/v1/rate/openapi
 * - /api/v1/rate/openapi.json
 * - /api/v1/rate/deals
 * - /api/leaderboard-rows
 *
 * Also verifies OPTIONS 204 CORS headers and 200 `public, s-maxage=...`
 * caching remain intact.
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

let failDatabaseReads = false;

const stubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const { pathname } = new URL(urlStr);

  if (failDatabaseReads && pathname.startsWith('/rest/v1/')) {
    return jsonResponse(500, { message: 'Synthetic database failure' });
  }

  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const isSingleObject = headers.accept?.includes(
    'application/vnd.pgrst.object+json'
  );

  if (pathname === '/rest/v1/categories') {
    const category = { id: 'cat-1', slug: 'smartphones', name: 'Smartphones' };
    return jsonResponse(200, isSingleObject ? category : [category]);
  }
  if (pathname.startsWith('/rest/v1/rpc/')) {
    return jsonResponse(200, []);
  }
  if (pathname.startsWith('/rest/v1/')) {
    return jsonResponse(200, isSingleObject ? null : []);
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
  const openapiRoute = await import('../openapi/route');
  const openapiJsonRoute = await import('../openapi.json/route');
  const dealsRoute = await import('../deals/route');
  const leaderboardRowsRoute = await import('../../../leaderboard-rows/route');

  // 1. openapi/route.ts: OPTIONS, 500, 200
  assertOptionsCorsUnchanged(await openapiRoute.OPTIONS(), 'openapi OPTIONS');

  const openapi500 = await openapiRoute.GET({
    url: 'not-a-valid-url',
    headers: new Headers(),
  } as unknown as Request);
  assertNoStoreErrorResponse(openapi500, 500, 'openapi 500');
  assert.deepEqual(await openapi500.json(), {
    ok: false,
    error: 'Failed to build OpenAPI specification',
  });

  const openapi200 = await openapiRoute.GET(
    new Request('https://rate.vn/api/v1/rate/openapi')
  );
  assert.equal(openapi200.status, 200);
  assert.equal(
    openapi200.headers.get('access-control-allow-origin'),
    '*',
    'openapi 200 expected CORS Allow-Origin *'
  );
  assert.equal(
    openapi200.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );

  // 2. openapi.json/route.ts: OPTIONS, 500, 200
  assertOptionsCorsUnchanged(
    await openapiJsonRoute.OPTIONS(),
    'openapi.json OPTIONS'
  );

  const openapiJson500 = await openapiJsonRoute.GET(
    makeThrowingNextUrlRequest('https://rate.vn/api/v1/rate/openapi.json')
  );
  assertNoStoreErrorResponse(openapiJson500, 500, 'openapi.json 500');
  assert.deepEqual(await openapiJson500.json(), {
    ok: false,
    error: 'Failed to build OpenAPI specification',
  });

  const openapiJson200 = await openapiJsonRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
  );
  assert.equal(openapiJson200.status, 200);
  assert.equal(
    openapiJson200.headers.get('access-control-allow-origin'),
    '*',
    'openapi.json 200 expected CORS Allow-Origin *'
  );
  assert.equal(
    openapiJson200.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );

  // 3. deals/route.ts: OPTIONS, 400 (bad URL), 500 (throwing getter), 503 (db outage), 200
  assertOptionsCorsUnchanged(await dealsRoute.OPTIONS(), 'deals OPTIONS');

  const dealsInvalidUrl400 = await dealsRoute.GET({
    url: 'not-a-valid-url',
    headers: new Headers(),
  } as unknown as Request);
  assertNoStoreErrorResponse(dealsInvalidUrl400, 400, 'deals 400 invalid URL');
  assert.deepEqual(await dealsInvalidUrl400.json(), {
    ok: false,
    error: 'Invalid request URL',
    code: 'INVALID_QUERY',
  });

  const dealsThrowingUrl500 = await dealsRoute.GET({
    get url() {
      throw new Error('Synthetic url access failure');
    },
    headers: new Headers(),
  } as unknown as Request);
  assertNoStoreErrorResponse(
    dealsThrowingUrl500,
    500,
    'deals 500 throwing url getter'
  );
  assert.deepEqual(await dealsThrowingUrl500.json(), {
    ok: false,
    error: 'Failed to load Cross-Platform Deal Radar',
    code: 'INTERNAL_ERROR',
  });

  failDatabaseReads = true;
  try {
    const dealsDb503 = await dealsRoute.GET(
      new Request(
        'https://rate.vn/api/v1/rate/deals?category=laptops&platform=shopee&limit=5'
      )
    );
    assertNoStoreErrorResponse(dealsDb503, 503, 'deals 503 db outage');
    assert.deepEqual(await dealsDb503.json(), {
      ok: false,
      error: 'Deal radar is temporarily unavailable',
      code: 'SERVICE_UNAVAILABLE',
    });
  } finally {
    failDatabaseReads = false;
  }

  const deals200 = await dealsRoute.GET(
    new Request('https://rate.vn/api/v1/rate/deals?category=tablets')
  );
  assert.equal(deals200.status, 200);
  assert.equal(
    deals200.headers.get('access-control-allow-origin'),
    '*',
    'deals 200 expected CORS Allow-Origin *'
  );
  assert.equal(
    deals200.headers.get('cache-control'),
    'public, s-maxage=120, stale-while-revalidate=300'
  );

  // 4. api/leaderboard-rows/route.ts: OPTIONS, 400, 503, 200
  assertOptionsCorsUnchanged(
    await leaderboardRowsRoute.OPTIONS(),
    'leaderboard-rows OPTIONS'
  );

  const lbMissing400 = await leaderboardRowsRoute.GET(
    new NextRequest('https://rate.vn/api/leaderboard-rows')
  );
  assertNoStoreErrorResponse(
    lbMissing400,
    400,
    'leaderboard-rows 400 missing category'
  );
  assert.deepEqual(await lbMissing400.json(), {
    ok: false,
    error: 'Unknown leaderboard category',
  });

  const lbUnknown400 = await leaderboardRowsRoute.GET(
    new NextRequest('https://rate.vn/api/leaderboard-rows?category=not-real')
  );
  assertNoStoreErrorResponse(
    lbUnknown400,
    400,
    'leaderboard-rows 400 unknown category'
  );

  failDatabaseReads = true;
  try {
    const lb503 = await leaderboardRowsRoute.GET(
      new NextRequest(
        'https://rate.vn/api/leaderboard-rows?category=laptops&locale=vi'
      )
    );
    assertNoStoreErrorResponse(lb503, 503, 'leaderboard-rows 503');
    assert.deepEqual(await lb503.json(), {
      ok: false,
      error: 'Leaderboard rows are unavailable',
    });
  } finally {
    failDatabaseReads = false;
  }

  const lb200 = await leaderboardRowsRoute.GET(
    new NextRequest(
      'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en'
    )
  );
  assert.equal(lb200.status, 200);
  assert.equal(
    lb200.headers.get('access-control-allow-origin'),
    '*',
    'leaderboard-rows 200 expected CORS Allow-Origin *'
  );
  assert.equal(
    lb200.headers.get('cache-control'),
    'public, s-maxage=300, stale-while-revalidate=600'
  );
}

function testStaticErrorHeaderCoverage() {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const rateApiDir = join(testDir, '..');
  const apiDir = join(rateApiDir, '..', '..');
  const serverRateDir = join(apiDir, '..', '..', 'server', 'rate');

  // Both /openapi and /openapi.json delegate directly to the shared handler
  // in src/server/rate/openapi-route.ts (DOS/Rate#3919).
  for (const rel of ['openapi', 'openapi.json'] as const) {
    const routeSrc = readFileSync(join(rateApiDir, rel, 'route.ts'), 'utf8');
    assert.ok(
      routeSrc.includes("from '@/server/rate/openapi-route'"),
      `${rel}/route.ts must delegate to @/server/rate/openapi-route`
    );
    assert.equal(
      findCallArgs(routeSrc, 'new Response').length,
      0,
      `${rel}/route.ts must not construct bare Response objects`
    );
    assert.equal(
      findCallArgs(routeSrc, 'NextResponse.json').length,
      0,
      `${rel}/route.ts must not duplicate inline NextResponse.json calls`
    );
    assert.equal(
      findCallArgs(routeSrc, 'jsonApiError').length,
      0,
      `${rel}/route.ts must not duplicate inline jsonApiError calls`
    );
  }

  const targets: Array<{
    label: string;
    path: string;
    expected200CacheControl: string;
    usesCacheHeadersConst?: boolean;
  }> = [
    {
      label: 'server/rate/openapi-route.ts',
      path: join(serverRateDir, 'openapi-route.ts'),
      expected200CacheControl:
        'public, s-maxage=3600, stale-while-revalidate=86400',
    },
    {
      label: 'deals/route.ts',
      path: join(rateApiDir, 'deals', 'route.ts'),
      expected200CacheControl:
        'public, s-maxage=120, stale-while-revalidate=300',
    },
    {
      label: 'api/leaderboard-rows/route.ts',
      path: join(apiDir, 'leaderboard-rows', 'route.ts'),
      expected200CacheControl:
        'public, s-maxage=300, stale-while-revalidate=600',
      usesCacheHeadersConst: true,
    },
  ];

  for (const target of targets) {
    const src = readFileSync(target.path, 'utf8');

    assert.match(
      src,
      /const\s+PUBLIC_API_ERROR_HEADERS\b[\s\S]*?\.\.\.PUBLIC_API_CORS_HEADERS[\s\S]*?'Cache-Control':\s*'no-store'/,
      `${target.label} must declare PUBLIC_API_ERROR_HEADERS with CORS + no-store`
    );

    const errorCalls = findCallArgs(src, 'jsonApiError');
    assert.ok(
      errorCalls.length >= 1,
      `${target.label} must have at least one jsonApiError call`
    );
    for (const args of errorCalls) {
      assert.ok(
        args.includes('PUBLIC_API_ERROR_HEADERS'),
        `${target.label} jsonApiError(...) must pass PUBLIC_API_ERROR_HEADERS: ${args}`
      );
    }

    const jsonCalls = findCallArgs(src, 'NextResponse.json');
    assert.ok(
      jsonCalls.length >= 1,
      `${target.label} must have at least one NextResponse.json call`
    );
    for (const args of jsonCalls) {
      if (target.usesCacheHeadersConst) {
        assert.match(
          src,
          new RegExp(
            `const\\s+CACHE_HEADERS\\b[\\s\\S]*?'Cache-Control':\\s*'${target.expected200CacheControl}'`
          ),
          `${target.label} CACHE_HEADERS must preserve ${target.expected200CacheControl}`
        );
        assert.match(
          args,
          /headers:\s*(?:[^,}]+\?\s*PUBLIC_API_ERROR_HEADERS\s*:\s*)?CACHE_HEADERS\b/,
          `${target.label} 200 NextResponse.json must use CACHE_HEADERS (or PUBLIC_API_ERROR_HEADERS when degraded): ${args}`
        );
      } else if (/status:\s*200\b/.test(args)) {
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

    const nextResponses = findCallArgs(src, 'new NextResponse');
    assert.equal(
      nextResponses.length,
      1,
      `${target.label} should have exactly one OPTIONS new NextResponse`
    );
    assert.ok(
      nextResponses[0]!.includes('status: 204') &&
        /headers:\s*(?:\{\s*\.\.\.)?PUBLIC_API_CORS_HEADERS\b/.test(
          nextResponses[0]!
        ),
      `${target.label} OPTIONS must preserve 204 + PUBLIC_API_CORS_HEADERS`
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
    await testBehavioralErrorCacheControl();
    testStaticErrorHeaderCoverage();
    console.warn(
      'All remaining routes (openapi, openapi.json, deals, leaderboard-rows) error Cache-Control tests passed.'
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
