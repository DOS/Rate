/**
 * Adversarial guard tests for:
 * - apps/web/src/app/api/leaderboard-rows/route.ts
 * - apps/web/src/app/api/v1/rate/stats/route.ts
 * - apps/web/src/app/api/v1/rate/openapi/route.ts
 * - apps/web/src/app/api/v1/rate/openapi.json/route.ts
 * - apps/web/src/app/api/health/route.ts
 * - apps/web/src/app/api/mcp/route.ts
 *
 * Verifies Next.js App Router export surface, prototype pollution immunity,
 * revoked Proxy safety, sparse array dense own-index scanning (createHoleWatch),
 * -0/non-finite number normalization, lone UTF-16 surrogate sanitization,
 * /api/health verify-live.mjs contract, and strict 5-star display compliance.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { resetHealthCacheForTests } from '@/server/health';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';
const PHONE_1_ID = '11111111-1111-4111-8111-111111111111';
const MERCHANT_1_ID = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, unknown>;

let failDatabaseReads = false;
let masterRows: Row[] = [];
let reviewRows: Row[] = [];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const url = new URL(urlStr);
  if (url.origin !== 'https://stub.supabase.test') {
    return originalFetch(input, init);
  }

  if (failDatabaseReads) {
    return jsonResponse(500, { message: 'Synthetic database failure' });
  }

  if (url.pathname.endsWith('/rest/v1/categories')) {
    return jsonResponse(200, [
      { id: PHONES_CATEGORY_ID, slug: 'smartphones', name: 'Smartphones' },
    ]);
  }

  if (url.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
    let parsedBody: { p_offset?: number } = {};
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as { p_offset?: number };
      } catch {
        parsedBody = {};
      }
    }
    return jsonResponse(
      200,
      Number(parsedBody.p_offset ?? 0) > 0 ? [] : masterRows
    );
  }

  if (url.pathname.endsWith('/rest/v1/master_products')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    return jsonResponse(200, masterRows);
  }

  if (url.pathname.endsWith('/rest/v1/products')) {
    return jsonResponse(200, []);
  }

  if (url.pathname.endsWith('/rest/v1/merchants')) {
    return jsonResponse(200, [
      {
        id: MERCHANT_1_ID,
        name: 'Guard Shop',
        slug: 'guard-shop',
        platform: 'shopee',
        shop_url: 'https://shopee.vn/guard-shop',
        rating_star: 4.9,
        review_count: 120,
      },
    ]);
  }

  if (url.pathname.endsWith('/rest/v1/reviews')) {
    return jsonResponse(200, reviewRows);
  }

  return jsonResponse(200, []);
}) as typeof fetch;

function makePhone(overrides: Partial<Row> = {}): Row {
  return {
    id: PHONE_1_ID,
    slug: 'guard-phone-pro',
    name: 'Guard Phone Pro',
    brand: 'GuardBrand',
    model: 'Guard Phone Pro',
    category_id: PHONES_CATEGORY_ID,
    category: 'smartphones',
    category_slug: 'smartphones',
    metadata: { category_slug: 'smartphones' },
    entity_type: 'product',
    status: 'published',
    thumbnail: 'https://cdn.rate.test/phone.jpg',
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    rating_avg: 4.6,
    rating_count: 42,
    review_count: 42,
    total_reviews: 42,
    authentic_review_count: 42,
    expert_rating: 8.6,
    expert_score_10: 8.6,
    min_price: 15_990_000,
    max_price: 17_990_000,
    merchant_count: 2,
    key_specs: {
      chip: 'Snapdragon 8 Elite',
      ram: '12GB',
      storage: '256GB',
    },
    criteria_scores: {
      screen: 4.7,
      performance: 4.8,
      camera: 4.5,
      battery: 4.6,
      value: 4.4,
    },
    ...overrides,
  };
}

function pollutedGetter(): never {
  throw new Error('polluted getter');
}

function pollutedSetter(): never {
  throw new Error('polluted setter');
}

function makeDescriptor(value: unknown): PropertyDescriptor {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.writable = true;
  desc.enumerable = true;
  return desc;
}

async function withPollutedObjectPrototype(
  fn: () => Promise<void> | void,
  includeAccessors = false
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = [
    'polluted',
    'status',
    'commit',
    'database',
    'recentReviewsSample',
    'product_display_name',
    ...(includeAccessors ? ['get', 'set'] : []),
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  try {
    for (const key of keys) {
      if (key === 'get') {
        const desc = Object.create(null) as PropertyDescriptor;
        desc.get = pollutedGetter;
        desc.configurable = true;
        desc.enumerable = false;
        Object.defineProperty(proto, key, desc);
      } else if (key === 'set') {
        const desc = Object.create(null) as PropertyDescriptor;
        desc.set = pollutedSetter;
        desc.configurable = true;
        desc.enumerable = false;
        Object.defineProperty(proto, key, desc);
      } else {
        Object.defineProperty(proto, key, makeDescriptor('POLLUTED_VALUE'));
      }
    }
    await fn();
  } finally {
    for (const [key, prev] of saved.entries()) {
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

function makeRevokedProxy<T extends object>(): T {
  const { proxy, revoke } = Proxy.revocable({} as T, {});
  revoke();
  return proxy;
}

function assertNoLoneSurrogates(value: unknown, label: string): void {
  const serialized = JSON.stringify(value);
  assert.ok(
    !HAS_LONE_SURROGATE_RE.test(serialized),
    `${label}: response must not contain lone UTF-16 surrogates`
  );
}

async function testRouteExportSurfaces() {
  const leaderboardRows = await import('../../../leaderboard-rows/route');
  const stats = await import('../stats/route');
  const openapi = await import('../openapi/route');
  const openapiJson = await import('../openapi.json/route');
  const health = await import('../../../health/route');
  const mcp = await import('../../../mcp/route');

  assert.deepEqual(
    Object.keys(leaderboardRows).sort(),
    ['GET', 'OPTIONS', 'revalidate'],
    'leaderboard-rows/route.ts must only export valid Next.js route exports'
  );
  assert.equal(leaderboardRows.revalidate, 300);

  assert.deepEqual(
    Object.keys(stats).sort(),
    ['GET', 'OPTIONS'],
    'v1/rate/stats/route.ts must only export valid Next.js route exports'
  );

  assert.deepEqual(
    Object.keys(openapi).sort(),
    ['GET', 'OPTIONS'],
    'v1/rate/openapi/route.ts must only export valid Next.js route exports'
  );

  assert.deepEqual(
    Object.keys(openapiJson).sort(),
    ['GET', 'OPTIONS'],
    'v1/rate/openapi.json/route.ts must only export valid Next.js route exports'
  );

  assert.deepEqual(
    Object.keys(health).sort(),
    ['GET', 'dynamic'],
    'health/route.ts must only export valid Next.js route exports'
  );
  assert.equal(health.dynamic, 'force-dynamic');

  assert.deepEqual(
    Object.keys(mcp).sort(),
    ['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST', 'PUT'],
    'mcp/route.ts must only export valid Next.js route exports'
  );
}

async function testLeaderboardRowsRouteGuards() {
  const route = await import('../../../leaderboard-rows/route');
  masterRows = [
    makePhone({
      name: 'Guard Phone \uD800 Pro',
      rating_score: -0,
    }),
  ];

  // OPTIONS preflight
  const optRes = await route.OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  // Revoked Proxy request -> 400 with no-store
  const revokedRes = await route.GET(makeRevokedProxy<NextRequest>());
  assert.equal(revokedRes.status, 400);
  assert.match(revokedRes.headers.get('cache-control') ?? '', /no-store/i);

  // Invalid URL -> 400 with no-store
  const badUrlRes = await route.GET({
    url: 'not-a-valid-url',
  } as unknown as NextRequest);
  assert.equal(badUrlRes.status, 400);
  assert.match(badUrlRes.headers.get('cache-control') ?? '', /no-store/i);

  // Lone surrogates in query params -> handled cleanly
  const surrogateRes = await route.GET(
    new NextRequest(
      'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=en%ED%A0%80'
    )
  );
  assert.equal(surrogateRes.status, 200);
  assert.equal(
    surrogateRes.headers.get('cache-control'),
    'public, s-maxage=300, stale-while-revalidate=600'
  );
  const body = (await surrogateRes.json()) as Record<string, unknown>;
  assertNoLoneSurrogates(body, 'leaderboard-rows 200');
  assert.ok(
    !JSON.stringify(body).includes('/10'),
    'leaderboard-rows payload must not contain /10 display strings'
  );

  // Prototype pollution immunity
  await withPollutedObjectPrototype(async () => {
    const res = await route.GET(
      new NextRequest(
        'https://rate.vn/api/leaderboard-rows?category=smartphones&locale=vi'
      )
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(Object.hasOwn(json, 'polluted'), false);
  });

  // Sparse array hole-watch check (dense own-key iteration does not scan holes)
  const watch = createHoleWatch();
  const sparse = new Array<Row>(5_000_000);
  sparse[4_999_999] = makePhone();
  const tracked = watch.track(sparse);
  const ownIndices = Object.getOwnPropertyNames(tracked).filter((k) =>
    /^(?:0|[1-9]\d*)$/.test(k)
  );
  assert.deepEqual(ownIndices, ['4999999']);
  watch.assertNoHoleScan();

  // Upstream DB failure -> 503 with no-store
  failDatabaseReads = true;
  try {
    const errRes = await route.GET(
      new NextRequest('https://rate.vn/api/leaderboard-rows?category=laptops')
    );
    assert.equal(errRes.status, 503);
    assert.match(errRes.headers.get('cache-control') ?? '', /no-store/i);
  } finally {
    failDatabaseReads = false;
  }
}

async function testStatsRouteGuards() {
  const route = await import('../stats/route');
  masterRows = [makePhone()];
  reviewRows = [
    {
      id: 'rev-1',
      product_id: PHONE_1_ID,
      master_product_id: PHONE_1_ID,
      rating: 5,
      content: 'Great phone \uD800 battery',
      author_name: 'Buyer \uDC00 One',
      product_title: 'Guard Phone \uD800 Pro',
      is_authentic: true,
      trust_weight: 1,
      created_at: '2026-12-01T00:00:00.000Z',
    },
  ];

  // OPTIONS preflight
  const optRes = await route.OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  // Valid GET with locale
  const okRes = await route.GET(
    new Request('https://rate.vn/api/v1/rate/stats?locale=en')
  );
  assert.equal(okRes.status, 200);
  assert.equal(
    okRes.headers.get('cache-control'),
    'public, s-maxage=60, stale-while-revalidate=300'
  );
  const okBody = (await okRes.json()) as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(okBody.ok, true);
  assert.ok(Array.isArray(okBody.data.recentReviewsSample));
  assertNoLoneSurrogates(okBody, 'stats 200');

  // Revoked Proxy request -> parseApiDisplayLocale safely falls back to default locale ('vi') -> clean 200
  const revokedRes = await route.GET(makeRevokedProxy<Request>());
  assert.equal(revokedRes.status, 200);
  const revokedBody = (await revokedRes.json()) as {
    ok: boolean;
    data: Record<string, unknown>;
  };
  assert.equal(revokedBody.ok, true);
  assertNoLoneSurrogates(revokedBody, 'stats revoked proxy 200');

  // Throwing nextUrl getter -> propagates to route-level 500 with Cache-Control: no-store
  const throwingNextUrlRequest = Object.defineProperty({}, 'nextUrl', {
    enumerable: true,
    get() {
      throw new Error('simulated nextUrl getter failure');
    },
  }) as unknown as Request;
  const errRes = await route.GET(throwingNextUrlRequest);
  assert.equal(errRes.status, 500);
  assert.match(errRes.headers.get('cache-control') ?? '', /no-store/i);

  // Prototype pollution immunity
  await withPollutedObjectPrototype(async () => {
    const res = await route.GET(
      new Request('https://rate.vn/api/v1/rate/stats?locale=cs')
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      data: Record<string, unknown>;
    };
    assert.equal(json.ok, true);
    assert.equal(Object.hasOwn(json, 'polluted'), false);
    assert.equal(Object.hasOwn(json.data, 'polluted'), false);
  });
}

async function testOpenApiRouteGuards() {
  const openapiRoute = await import('../openapi/route');
  const openapiJsonRoute = await import('../openapi.json/route');

  // OPTIONS preflight
  assert.equal((await openapiRoute.OPTIONS()).status, 204);
  assert.equal((await openapiJsonRoute.OPTIONS()).status, 204);

  // Valid GET for both routes
  const res1 = await openapiRoute.GET(
    new Request('https://rate.vn/api/v1/rate/openapi')
  );
  assert.equal(res1.status, 200);
  assert.equal(
    res1.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  const spec1 = (await res1.json()) as {
    openapi: string;
    servers: Array<{ url: string }>;
  };
  assert.equal(spec1.openapi, '3.1.0');
  assert.equal(spec1.servers[0]?.url, 'https://rate.vn');
  assertNoLoneSurrogates(spec1, 'openapi 200');

  const res2 = await openapiJsonRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
  );
  assert.equal(res2.status, 200);
  assert.equal(
    res2.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  const spec2 = (await res2.json()) as {
    openapi: string;
    servers: Array<{ url: string }>;
    paths?: Record<
      string,
      {
        get?: {
          responses?: Record<
            string,
            {
              content?: Record<
                string,
                {
                  schema?: {
                    properties?: {
                      data?: {
                        properties?: {
                          priceSpreadLeaders?: {
                            items?: {
                              properties?: Record<
                                string,
                                { description?: string }
                              >;
                            };
                          };
                        };
                      };
                    };
                  };
                }
              >;
            }
          >;
        };
      }
    >;
  };
  assert.equal(spec2.openapi, '3.1.0');
  assert.equal(spec2.servers[0]?.url, 'https://rate.vn');
  assertNoLoneSurrogates(spec2, 'openapi.json 200');
  const servedSpreadProps =
    spec2.paths?.['/api/v1/rate/deals']?.get?.responses?.['200']?.content?.[
      'application/json'
    ]?.schema?.properties?.data?.properties?.priceSpreadLeaders?.items
      ?.properties;
  assert.match(
    String(servedSpreadProps?.platformCount?.description ?? ''),
    /distinct in-band platforms.*median-band outlier/i
  );
  assert.match(
    String(servedSpreadProps?.offerCount?.description ?? ''),
    /cluster-wide.*all valid offers/i
  );

  // openapi/route.ts: revoked Proxy & javascript: protocol -> 500 with no-store
  const revoked1 = await openapiRoute.GET(makeRevokedProxy<Request>());
  assert.equal(revoked1.status, 500);
  assert.match(revoked1.headers.get('cache-control') ?? '', /no-store/i);

  const jsProto = await openapiRoute.GET({
    url: 'javascript:alert(1)',
  } as unknown as Request);
  assert.equal(jsProto.status, 500);
  assert.match(jsProto.headers.get('cache-control') ?? '', /no-store/i);

  // openapi.json/route.ts: revoked Proxy -> 500 with no-store
  const revoked2 = await openapiJsonRoute.GET(makeRevokedProxy<NextRequest>());
  assert.equal(revoked2.status, 500);
  assert.match(revoked2.headers.get('cache-control') ?? '', /no-store/i);

  // openapi.json/route.ts: non-http origin or lone surrogates -> falls back to https://rate.vn
  const badOriginRes = await openapiJsonRoute.GET({
    nextUrl: { origin: 'javascript:alert(1)\uD800' },
  } as unknown as NextRequest);
  assert.equal(badOriginRes.status, 200);
  const badOriginSpec = (await badOriginRes.json()) as {
    servers: Array<{ url: string }>;
  };
  assert.equal(badOriginSpec.servers[0]?.url, 'https://rate.vn');

  // Prototype pollution immunity
  await withPollutedObjectPrototype(async () => {
    const p1 = await openapiRoute.GET(
      new Request('https://rate.vn/api/v1/rate/openapi')
    );
    assert.equal(p1.status, 200);
    const p2 = await openapiJsonRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
    );
    assert.equal(p2.status, 200);
  });
}

async function testHealthRouteGuards() {
  const healthRoute = await import('../../../health/route');
  const openapiJsonRoute = await import('../openapi.json/route');
  const originalCommit = process.env.VERCEL_GIT_COMMIT_SHA;

  const openapiRes = await openapiJsonRoute.GET(
    new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
  );
  assert.equal(openapiRes.status, 200);
  type OpenApiHeaderSpec = {
    description?: string;
    schema?: { type?: string; example?: string | number };
  };
  const openapiSpec = (await openapiRes.json()) as {
    paths?: Record<
      string,
      {
        get?: {
          responses?: Record<
            string,
            {
              headers?: Record<string, OpenApiHeaderSpec>;
            }
          >;
        };
      }
    >;
  };
  const healthResponses = openapiSpec.paths?.['/api/health']?.get?.responses;

  function assertHealthHeaderParity(res: Response, statusCode: '200' | '503') {
    const documentedHeaders: Record<string, OpenApiHeaderSpec> | undefined =
      healthResponses?.[statusCode]?.headers;
    assert.ok(
      documentedHeaders,
      `OpenAPI /api/health ${statusCode} must define headers`
    );
    for (const [headerName, expectedValue] of [
      ['Cache-Control', 'no-store, max-age=0'],
      ['X-Content-Type-Options', 'nosniff'],
    ] as const) {
      const runtimeValue = res.headers.get(headerName.toLowerCase());
      assert.equal(
        runtimeValue,
        expectedValue,
        `/api/health ${statusCode} runtime ${headerName} header mismatch`
      );
      const specHeader: OpenApiHeaderSpec | undefined =
        Object.prototype.hasOwnProperty.call(documentedHeaders, headerName)
          ? documentedHeaders[headerName]
          : undefined;
      assert.equal(
        specHeader?.schema?.type,
        'string',
        `OpenAPI /api/health ${statusCode} ${headerName} schema.type must be string`
      );
      assert.equal(
        specHeader?.schema?.example,
        runtimeValue,
        `OpenAPI /api/health ${statusCode} ${headerName} example must match runtime`
      );
      assert.ok(
        typeof specHeader?.description === 'string' &&
          specHeader.description.length > 0,
        `OpenAPI /api/health ${statusCode} ${headerName} must include a description`
      );
    }
  }

  try {
    // Healthy DB + clean commit SHA
    resetHealthCacheForTests();
    failDatabaseReads = false;
    process.env.VERCEL_GIT_COMMIT_SHA =
      '0123456789abcdef0123456789abcdef01234567';
    const okRes = await healthRoute.GET();
    assert.equal(okRes.status, 200);
    assertHealthHeaderParity(okRes, '200');
    const okBody = (await okRes.json()) as {
      status: string;
      service: string;
      version: string;
      timestamp: string;
      commit: string | null;
      checks: { database: string };
    };
    assert.equal(okBody.status, 'ok');
    assert.equal(okBody.service, 'rate-web');
    assert.equal(okBody.version, '2.0.0');
    assert.equal(okBody.commit, '0123456789abcdef0123456789abcdef01234567');
    assert.equal(okBody.checks.database, 'ok');
    assert.ok(!Number.isNaN(Date.parse(okBody.timestamp)));

    // Lone surrogates and control chars in VERCEL_GIT_COMMIT_SHA are stripped
    resetHealthCacheForTests();
    process.env.VERCEL_GIT_COMMIT_SHA = '  abc123\uD800\u0007def  ';
    const cleanShaRes = await healthRoute.GET();
    assert.equal(cleanShaRes.status, 200);
    const cleanShaBody = (await cleanShaRes.json()) as {
      commit: string | null;
    };
    assert.equal(cleanShaBody.commit, 'abc123def');
    assertNoLoneSurrogates(cleanShaBody, 'health commit sha');

    // Unset commit SHA -> null
    resetHealthCacheForTests();
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    const nullShaRes = await healthRoute.GET();
    assert.equal(nullShaRes.status, 200);
    const nullShaBody = (await nullShaRes.json()) as { commit: string | null };
    assert.equal(nullShaBody.commit, null);

    // Unhealthy DB -> 503 degraded
    resetHealthCacheForTests();
    failDatabaseReads = true;
    const degradedRes = await healthRoute.GET();
    assert.equal(degradedRes.status, 503);
    assertHealthHeaderParity(degradedRes, '503');
    const degradedBody = (await degradedRes.json()) as {
      status: string;
      checks: { database: string };
    };
    assert.equal(degradedBody.status, 'degraded');
    assert.equal(degradedBody.checks.database, 'error');

    // Prototype pollution immunity
    resetHealthCacheForTests();
    failDatabaseReads = false;
    await withPollutedObjectPrototype(async () => {
      const res = await healthRoute.GET();
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.status, 'ok');
      assert.equal(Object.hasOwn(body, 'polluted'), false);
    });
  } finally {
    failDatabaseReads = false;
    resetHealthCacheForTests();
    if (originalCommit === undefined) {
      delete process.env.VERCEL_GIT_COMMIT_SHA;
    } else {
      process.env.VERCEL_GIT_COMMIT_SHA = originalCommit;
    }
  }
}

async function testMcpRouteGuards() {
  const mcpRoute = await import('../../../mcp/route');

  // OPTIONS -> 204
  const optRes = await mcpRoute.OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('allow'), 'POST, OPTIONS');

  // GET, DELETE, PUT & PATCH -> 405 JSON-RPC -32600 with stateless headers
  const { MCP_CORS_HEADERS, MCP_RATE_LIMIT_POLICY } =
    await import('@/server/rate/mcp');
  for (const method of ['GET', 'DELETE', 'PUT', 'PATCH'] as const) {
    const handler = mcpRoute[method];
    const res = await handler(
      new NextRequest('https://rate.vn/api/mcp', { method })
    );
    assert.equal(res.status, 405, `${method} /api/mcp must return 405`);
    assert.equal(
      res.headers.get('allow'),
      'POST, OPTIONS',
      `${method} /api/mcp must emit Allow: POST, OPTIONS`
    );
    assert.equal(
      res.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes',
      `${method} /api/mcp must emit Content-Signal`
    );
    assert.equal(
      res.headers.get('x-content-type-options'),
      'nosniff',
      `${method} /api/mcp must emit X-Content-Type-Options: nosniff`
    );
    assert.equal(
      res.headers.get('ratelimit-policy'),
      MCP_RATE_LIMIT_POLICY,
      `${method} /api/mcp must emit RateLimit-Policy`
    );
    for (const key of Object.keys(MCP_CORS_HEADERS)) {
      assert.equal(
        res.headers.get(key.toLowerCase()),
        MCP_CORS_HEADERS[key],
        `${method} /api/mcp must match MCP_CORS_HEADERS[${key}]`
      );
    }
    const body = (await res.json()) as {
      jsonrpc: string;
      id: null;
      error: { code: number };
    };
    assert.equal(body.jsonrpc, '2.0', `${method} /api/mcp jsonrpc version`);
    assert.equal(body.id, null, `${method} /api/mcp id`);
    assert.equal(body.error.code, -32600, `${method} /api/mcp error code`);
  }

  // POST with revoked Proxy request -> 400 JSON-RPC -32600
  const revokedRes = await mcpRoute.POST(makeRevokedProxy<NextRequest>());
  assert.equal(revokedRes.status, 400);
  assert.match(revokedRes.headers.get('cache-control') ?? '', /no-store/i);
  const revokedBody = (await revokedRes.json()) as {
    jsonrpc: string;
    error: { code: number };
  };
  assert.equal(revokedBody.jsonrpc, '2.0');
  assert.equal(revokedBody.error.code, -32600);

  // POST with lone surrogate in MCP-Protocol-Version -> 400 JSON-RPC -32600
  const badProtoRes = await mcpRoute.POST({
    headers: {
      get(name: string) {
        if (name.toLowerCase() === 'mcp-protocol-version') {
          return '2025-03-26\uD800';
        }
        return null;
      },
    },
  } as unknown as NextRequest);
  assert.equal(badProtoRes.status, 400);
  const badProtoBody = (await badProtoRes.json()) as {
    error: { code: number };
  };
  assert.equal(badProtoBody.error.code, -32600);

  // POST with malformed Content-Length (-1, non-safe integer) -> 400 JSON-RPC -32600
  for (const badLen of ['-1', '-0', '12abc', '999999999999999999999']) {
    const badLenRes = await mcpRoute.POST({
      headers: {
        get(name: string) {
          if (name.toLowerCase() === 'content-length') return badLen;
          if (name.toLowerCase() === 'content-type') return 'application/json';
          return null;
        },
      },
    } as unknown as NextRequest);
    assert.equal(
      badLenRes.status,
      400,
      `Content-Length=${badLen} should return 400`
    );
  }

  // Valid POST initialize request -> 200
  const initRes = await mcpRoute.POST(
    new NextRequest('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-forwarded-for': '198.51.100.77',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'guard-test', version: '1.0.0' },
        },
      }),
    })
  );
  assert.equal(initRes.status, 200);
  const initBody = (await initRes.json()) as {
    jsonrpc: string;
    id: number;
    result?: { serverInfo?: { name?: string } };
  };
  assert.equal(initBody.jsonrpc, '2.0');
  assert.equal(initBody.id, 1);
  assert.ok(initBody.result?.serverInfo?.name);

  // Prototype pollution payload in JSON body -> rejected with 400 and never pollutes Object.prototype
  const protoRes = await mcpRoute.POST(
    new NextRequest('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-forwarded-for': '198.51.100.78',
      },
      body: '{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{"__proto__":{"polluted":"yes"}},"clientInfo":{"name":"guard-test","version":"1.0.0"}}}',
    })
  );
  assert.equal(protoRes.status, 400);
  assert.equal(
    Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'),
    false,
    'MCP POST must not pollute Object.prototype'
  );

  // Prototype pollution immunity on OPTIONS/GET/DELETE/PUT/PATCH/POST
  await withPollutedObjectPrototype(async () => {
    assert.equal((await mcpRoute.OPTIONS()).status, 204);
    assert.equal((await mcpRoute.GET()).status, 405);
    assert.equal((await mcpRoute.DELETE()).status, 405);
    assert.equal((await mcpRoute.PUT()).status, 405);
    assert.equal((await mcpRoute.PATCH()).status, 405);
    const badReq = await mcpRoute.POST(null as unknown as NextRequest);
    assert.equal(badReq.status, 400);
  });

  // DOS/Rate#4089: RATE_MCP_INTERNAL_TOKEN constant-time Bearer check & dedicated 600 req/min bucket
  const { handleMcpHttpPost, MCP_INTERNAL_RATE_LIMIT_MAX_REQUESTS } =
    await import('@/server/rate/mcp');
  const { BoundedSlidingWindowRateLimiter } =
    await import('@/server/rate/api-handler');
  assert.equal(MCP_INTERNAL_RATE_LIMIT_MAX_REQUESTS, 600);

  const internalToken = 'rate_mcp_internal_secret_token_4089';
  const publicLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxBuckets: 50,
  });
  const internalLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 4,
    maxBuckets: 50,
  });

  const makePingReq = (authHeader?: string) =>
    new NextRequest('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-forwarded-for': '203.0.113.89',
        ...(authHeader ? { authorization: authHeader } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4089, method: 'ping' }),
    });

  // 1. Public unauthenticated + wrong-token callers share the public bucket (2 req/min here)
  //    and invalid tokens fall back silently to public (never 401/403).
  const pub1 = await handleMcpHttpPost(makePingReq(), {
    rateLimiter: publicLimiter,
    internalRateLimiter: internalLimiter,
    internalToken,
  });
  assert.equal(pub1.status, 200);

  const badTok = await handleMcpHttpPost(
    makePingReq('Bearer wrong-short-token'),
    {
      rateLimiter: publicLimiter,
      internalRateLimiter: internalLimiter,
      internalToken,
    }
  );
  assert.equal(badTok.status, 200);

  // 3rd request without valid internal token hits public 429 (public bucket exhausted).
  const pubBlocked = await handleMcpHttpPost(
    makePingReq(`Bearer ${internalToken}X`),
    {
      rateLimiter: publicLimiter,
      internalRateLimiter: internalLimiter,
      internalToken,
    }
  );
  assert.equal(pubBlocked.status, 429);

  // 2. Valid Bearer token routes to dedicated internal bucket even while same IP's public bucket is 429!
  for (let i = 0; i < 4; i += 1) {
    const intOk = await handleMcpHttpPost(
      makePingReq(`Bearer ${internalToken}`),
      {
        rateLimiter: publicLimiter,
        internalRateLimiter: internalLimiter,
        internalToken,
      }
    );
    assert.equal(intOk.status, 200, `Internal MCP call #${i + 1} should pass`);
  }

  // 5th internal call hits internal limiter 429 with 600 req/min limit message.
  const intBlocked = await handleMcpHttpPost(
    makePingReq(`Bearer ${internalToken}`),
    {
      rateLimiter: publicLimiter,
      internalRateLimiter: internalLimiter,
      internalToken,
    }
  );
  assert.equal(intBlocked.status, 429);
  const intBlockedBody = (await intBlocked.json()) as {
    error: { code: number; message: string };
  };
  assert.equal(intBlockedBody.error.code, -32029);
  assert.match(intBlockedBody.error.message, /600/);

  // 3. When RATE_MCP_INTERNAL_TOKEN env is unset, sending Bearer falls back cleanly to public bucket.
  const prevEnvToken = process.env.RATE_MCP_INTERNAL_TOKEN;
  delete process.env.RATE_MCP_INTERNAL_TOKEN;
  try {
    const fallbackLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
      maxBuckets: 10,
    });
    const fallbackOk = await handleMcpHttpPost(
      makePingReq(`Bearer ${internalToken}`),
      {
        rateLimiter: fallbackLimiter,
        internalRateLimiter: internalLimiter,
      }
    );
    assert.equal(fallbackOk.status, 200);
    const fallbackRl = await handleMcpHttpPost(
      makePingReq(`Bearer ${internalToken}`),
      {
        rateLimiter: fallbackLimiter,
        internalRateLimiter: internalLimiter,
      }
    );
    assert.equal(fallbackRl.status, 429);
  } finally {
    if (prevEnvToken === undefined) {
      delete process.env.RATE_MCP_INTERNAL_TOKEN;
    } else {
      process.env.RATE_MCP_INTERNAL_TOKEN = prevEnvToken;
    }
  }
}

async function main() {
  try {
    await testRouteExportSurfaces();
    await testLeaderboardRowsRouteGuards();
    await testStatsRouteGuards();
    await testOpenApiRouteGuards();
    await testHealthRouteGuards();
    await testMcpRouteGuards();
    console.warn(
      'All stats, openapi, health, leaderboard-rows, and mcp route guard tests passed.'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
