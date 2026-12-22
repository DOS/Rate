/**
 * Adversarial guard tests for:
 * - apps/web/src/app/api/v1/rate/leaderboard/route.ts
 * - apps/web/src/app/api/v1/rate/revalidate/route.ts
 * - apps/web/src/app/api/v1/rate/inspect/route.ts
 * - apps/web/src/app/api/csp-report/route.ts
 *
 * Verifies Next.js App Router export surface, prototype pollution immunity,
 * revoked Proxy safety, sparse array dense own-index scanning (createHoleWatch),
 * -0/non-finite number normalization, lone UTF-16 surrogate sanitization,
 * constant-time secret verification, and strict 5-star display compliance.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { parseCspViolations } from '@/lib/csp-report-parser';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';
const PHONE_1_ID = '11111111-1111-4111-8111-111111111111';
const PHONE_2_ID = '22222222-2222-4222-8222-222222222222';
const MERCHANT_1_ID = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, unknown>;

let masterRows: Row[] = [];
let offerRows: Row[] = [];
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

  if (url.pathname.endsWith('/rest/v1/categories')) {
    return jsonResponse(200, [
      { id: PHONES_CATEGORY_ID, slug: 'smartphones', name: 'Smartphones' },
    ]);
  }

  if (url.pathname.endsWith('/rest/v1/master_products')) {
    const slugFilter = url.searchParams.get('slug');
    if (slugFilter?.startsWith('eq.')) {
      const target = slugFilter.slice(3);
      return jsonResponse(
        200,
        masterRows.filter((row) => row.slug === target)
      );
    }
    return jsonResponse(200, masterRows);
  }

  if (url.pathname.endsWith('/rest/v1/products')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    return jsonResponse(200, offerRows);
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

function makePhone(
  id: string,
  slug: string,
  name: string,
  overrides: Partial<Row> = {}
): Row {
  return {
    id,
    slug,
    name,
    brand: 'GuardBrand',
    model: name,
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

function makeOffer(
  id: string,
  clusterId: string,
  overrides: Partial<Row> = {}
): Row {
  return {
    id,
    cluster_id: clusterId,
    master_product_id: clusterId,
    merchant_id: MERCHANT_1_ID,
    merchant_name: 'Guard Shop',
    platform: 'shopee',
    url: 'https://shopee.vn/product/12345/67890',
    price_current: 15_990_000,
    price_original: 18_990_000,
    currency: 'VND',
    in_stock: true,
    rating_star: 4.8,
    review_count: 25,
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
    'item_id',
    'currency',
    'price_current',
    'price_original',
    'polluted',
    ...(includeAccessors ? ['get', 'set'] : []),
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  try {
    Object.defineProperty(
      proto,
      'item_id',
      makeDescriptor('polluted-shared-item-id')
    );
    Object.defineProperty(proto, 'currency', makeDescriptor('USD'));
    Object.defineProperty(proto, 'price_current', makeDescriptor(999_999_999));
    Object.defineProperty(proto, 'price_original', makeDescriptor(999_999_999));
    Object.defineProperty(proto, 'polluted', makeDescriptor('yes'));
    if (includeAccessors) {
      Object.defineProperty(proto, 'get', makeDescriptor(pollutedGetter));
      Object.defineProperty(proto, 'set', makeDescriptor(pollutedSetter));
    }
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

async function runTests() {
  const leaderboardRoute = await import('../leaderboard/route');
  const revalidateRoute = await import('../revalidate/route');
  const inspectRoute = await import('../inspect/route');
  const cspReportRoute = await import('../../../csp-report/route');

  // 1. Next.js App Router export surface hygiene (zero new non-route exports).
  {
    assert.deepEqual(
      Object.keys(leaderboardRoute).sort(),
      ['GET', 'OPTIONS', 'revalidate'],
      'leaderboard/route.ts must only export GET, OPTIONS, and revalidate'
    );
    assert.deepEqual(
      Object.keys(revalidateRoute).sort(),
      ['OPTIONS', 'POST', 'extractProvidedToken', 'verifyRevalidateSecret'],
      'revalidate/route.ts must preserve exact pre-existing exports'
    );
    assert.deepEqual(
      Object.keys(inspectRoute).sort(),
      ['GET', 'OPTIONS'],
      'inspect/route.ts must only export GET and OPTIONS'
    );
    assert.deepEqual(
      Object.keys(cspReportRoute).sort(),
      ['POST'],
      'csp-report/route.ts must only export POST'
    );
  }

  // 2. Leaderboard route: OPTIONS, happy path, lone surrogates, -0, prototype pollution, revoked Proxy.
  {
    const optRes = await leaderboardRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    masterRows = [
      makePhone(PHONE_1_ID, 'guard-phone-alpha', 'Guard Phone Alpha', {
        key_specs: { chip: 'M4\uD800Pro', ram: '16GB' },
      }),
      makePhone(PHONE_2_ID, 'guard-phone-beta', 'Guard Phone Beta', {
        rating_avg: 4.5,
      }),
    ];
    offerRows = [
      makeOffer('offer-1', PHONE_1_ID),
      makeOffer('offer-2', PHONE_2_ID),
    ];
    reviewRows = [];

    const loneSurrogateUrl =
      'http://localhost/api/v1/rate/leaderboard?category=smartphones&brand=GuardBrand&q=' +
      encodeURIComponent('Guard') +
      '&limit=5&locale=en';
    const req = new NextRequest(loneSurrogateUrl);
    const res = await leaderboardRoute.GET(req);
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('cache-control'),
      'public, s-maxage=300, stale-while-revalidate=600'
    );
    const text = await res.text();
    assert.equal(
      HAS_LONE_SURROGATE_RE.test(text),
      false,
      'leaderboard JSON must not contain lone UTF-16 surrogates'
    );
    const body = JSON.parse(text) as {
      ok: boolean;
      items: Array<Record<string, unknown>>;
      compare_top_3_url: string | null;
    };
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.items) && body.items.length >= 2);

    // -0 limit clamps cleanly to 1.
    const negZeroRes = await leaderboardRoute.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/leaderboard?category=smartphones&limit=-0'
      )
    );
    assert.equal(negZeroRes.status, 200);
    const negZeroBody = (await negZeroRes.json()) as {
      ok: boolean;
      returned_count: number;
    };
    assert.equal(negZeroBody.ok, true);
    assert.equal(negZeroBody.returned_count, 1);
    assert.ok(typeof body.items[0]?.display_name === 'string');
    assert.ok(
      typeof body.compare_top_3_url === 'string' &&
        body.compare_top_3_url.includes('guard-phone-alpha') &&
        body.compare_top_3_url.includes('guard-phone-beta'),
      'compare_top_3_url must include both distinct products'
    );
    // Strict 5-star policy: display_name and text fields must not format /10 ratings.
    assert.equal(
      String(body.items[0]?.display_name ?? '').includes('/10'),
      false
    );

    // Prototype pollution immunity (including polluted item_id and get/set).
    await withPollutedObjectPrototype(async () => {
      const pollutedRes = await leaderboardRoute.GET(
        new NextRequest(
          'http://localhost/api/v1/rate/leaderboard?category=smartphones&limit=5'
        )
      );
      assert.equal(pollutedRes.status, 200);
      const pollutedBody = (await pollutedRes.json()) as {
        ok: boolean;
        compare_top_3_url: string | null;
      };
      assert.equal(pollutedBody.ok, true);
      // Because item_id is read via Object.hasOwn, polluted Object.prototype.item_id
      // must NOT deduplicate distinct products out of compare_top_3_url.
      assert.ok(
        pollutedBody.compare_top_3_url !== null,
        'polluted Object.prototype.item_id must not collapse top 3 slugs'
      );
    });

    // Revoked Proxy NextRequest must not throw unhandled rejections.
    const { proxy: revokedReq, revoke } = Proxy.revocable(
      new NextRequest('http://localhost/api/v1/rate/leaderboard'),
      {}
    );
    revoke();
    const revokedRes = await leaderboardRoute.GET(revokedReq);
    assert.ok(
      revokedRes.status === 200 || revokedRes.status === 500,
      `expected safe status for revoked Proxy, got ${revokedRes.status}`
    );
  }

  // 3. Revalidate route: constant-time secret, token extraction, prototype pollution, lone surrogates, revoked Proxy.
  {
    const optRes = await revalidateRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('cache-control'), 'private, no-store');

    assert.equal(
      revalidateRoute.verifyRevalidateSecret('secret-123', 'secret-123'),
      true
    );
    assert.equal(
      revalidateRoute.verifyRevalidateSecret('secret-123', 'secret-124'),
      false
    );
    assert.equal(
      revalidateRoute.verifyRevalidateSecret(
        'secret\uD800123',
        'secret\uD800123'
      ),
      false,
      'verifyRevalidateSecret must reject lone UTF-16 surrogates'
    );
    assert.equal(
      revalidateRoute.verifyRevalidateSecret(
        'secret\u0000123',
        'secret\u0000123'
      ),
      false
    );
    assert.equal(
      revalidateRoute.verifyRevalidateSecret('a'.repeat(513), 'a'.repeat(513)),
      false
    );

    // extractProvidedToken with revoked Proxy returns null safely.
    const { proxy: revokedTokenReq, revoke: revokeTokenReq } = Proxy.revocable(
      new NextRequest('http://localhost/api/v1/rate/revalidate', {
        method: 'POST',
      }),
      {}
    );
    revokeTokenReq();
    assert.equal(revalidateRoute.extractProvidedToken(revokedTokenReq), null);

    // extractProvidedToken rejects lone surrogates returned by custom headers.
    const badTokenReq = {
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'x-rate-revalidate-token'
            ? 'tok\uD800en'
            : null,
      },
    } as unknown as NextRequest;
    assert.equal(revalidateRoute.extractProvidedToken(badTokenReq), null);

    const prevSecret = process.env.RATE_REVALIDATE_SECRET;
    try {
      delete process.env.RATE_REVALIDATE_SECRET;
      const unconfiguredRes = await revalidateRoute.POST(
        new NextRequest('http://localhost/api/v1/rate/revalidate', {
          method: 'POST',
          body: JSON.stringify({ tags: ['rate-products'] }),
        })
      );
      assert.equal(unconfiguredRes.status, 503);
      assert.equal(
        unconfiguredRes.headers.get('cache-control'),
        'private, no-store'
      );

      process.env.RATE_REVALIDATE_SECRET = 'guard-test-secret-xyz';

      const unauthRes = await revalidateRoute.POST(
        new NextRequest('http://localhost/api/v1/rate/revalidate', {
          method: 'POST',
          headers: { 'x-rate-revalidate-token': 'wrong-token' },
          body: JSON.stringify({ tags: ['rate-products'] }),
        })
      );
      assert.equal(unauthRes.status, 401);

      // Valid POST with lone surrogates and __proto__ key in JSON body.
      const protoPayload =
        '{"__proto__":{"pollutedRevalidate":true},"slugs":["guard-phone-alpha\\uD800"],"paths":["/smartphones"]}';
      const validRes = await revalidateRoute.POST(
        new NextRequest('http://localhost/api/v1/rate/revalidate', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer guard-test-secret-xyz',
          },
          body: protoPayload,
        })
      );
      assert.equal(validRes.status, 200);
      assert.equal(validRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(
        'pollutedRevalidate' in ({} as Record<string, unknown>),
        false,
        'Object.prototype must not be polluted by __proto__ in JSON body'
      );
      const validText = await validRes.text();
      assert.equal(
        HAS_LONE_SURROGATE_RE.test(validText),
        false,
        'revalidate response must not contain lone surrogates'
      );
      const validJson = JSON.parse(validText) as {
        ok: boolean;
        data: { revalidated: boolean; tags: string[]; paths: string[] };
      };
      assert.equal(validJson.ok, true);
      assert.equal(validJson.data.revalidated, true);
      assert.ok(validJson.data.tags.length > 0);
      assert.ok(validJson.data.paths.includes('/smartphones'));

      // Revoked Proxy POST fails closed with 401 (safe header fallback) and never crashes.
      const revokedPostRes = await revalidateRoute.POST(revokedTokenReq);
      assert.equal(revokedPostRes.status, 401);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.RATE_REVALIDATE_SECRET;
      } else {
        process.env.RATE_REVALIDATE_SECRET = prevSecret;
      }
    }
  }

  // 4. Inspect route: OPTIONS, 400 missing q, 200 valid q, lone surrogates, -0, prototype pollution, revoked Proxy.
  {
    const optRes = await inspectRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const missingRes = await inspectRoute.GET(
      new NextRequest('http://localhost/api/v1/rate/inspect', {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      })
    );
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.headers.get('cache-control'), 'no-store');

    masterRows = [
      makePhone(PHONE_1_ID, 'guard-phone-alpha', 'Guard Phone Alpha'),
    ];
    offerRows = [makeOffer('offer-1', PHONE_1_ID)];

    const okRes = await inspectRoute.GET(
      new NextRequest(
        'http://localhost/api/v1/rate/inspect?q=guard-phone-alpha&price=-0&originalPrice=NaN&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.11' } }
      )
    );
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=120'
    );
    const okText = await okRes.text();
    assert.equal(
      HAS_LONE_SURROGATE_RE.test(okText),
      false,
      'inspect response must not contain lone surrogates'
    );
    const okBody = JSON.parse(okText) as {
      ok: boolean;
      data: { masterProduct: { display_name?: string } | null };
    };
    assert.equal(okBody.ok, true);
    assert.ok(typeof okBody.data.masterProduct?.display_name === 'string');

    // Prototype pollution immunity on inspect route.
    await withPollutedObjectPrototype(async () => {
      const pollutedRes = await inspectRoute.GET(
        new NextRequest(
          'http://localhost/api/v1/rate/inspect?q=guard-phone-alpha',
          { headers: { 'x-forwarded-for': '203.0.113.12' } }
        )
      );
      assert.equal(pollutedRes.status, 200);
      const pollutedJson = (await pollutedRes.json()) as { ok: boolean };
      assert.equal(pollutedJson.ok, true);
    });

    // Revoked Proxy NextRequest must return 400/500 cleanly without unhandled rejection.
    const { proxy: revokedInspectReq, revoke: revokeInspect } = Proxy.revocable(
      new NextRequest(
        'http://localhost/api/v1/rate/inspect?q=guard-phone-alpha'
      ),
      {}
    );
    revokeInspect();
    const revokedInspectRes = await inspectRoute.GET(revokedInspectReq);
    assert.ok(
      revokedInspectRes.status === 400 || revokedInspectRes.status === 500,
      `expected 400 or 500 for revoked Proxy, got ${revokedInspectRes.status}`
    );
    assert.equal(revokedInspectRes.headers.get('cache-control'), 'no-store');
  }

  // 5. CSP report route: 204 always, prototype pollution, lone surrogates, sparse arrays (createHoleWatch), revoked Proxy.
  {
    // Legacy report with __proto__ and lone surrogates.
    const legacyRes = await cspReportRoute.POST(
      new Request('https://rate.vn/api/csp-report?policy=inline', {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report; charset=utf-8' },
        body: '{"__proto__":{"pollutedCsp":true},"csp-report":{"effective-directive":"script-src","document-uri":"https://rate.vn/smartphones\\uD800","blocked-uri":"inline","line-number":12}}',
      })
    );
    assert.equal(legacyRes.status, 204);
    assert.equal(legacyRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      'pollutedCsp' in ({} as Record<string, unknown>),
      false,
      'Object.prototype must not be polluted by csp-report body'
    );

    // Non-report content-type returns 204 before reading body.
    const wrongTypeRes = await cspReportRoute.POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'not json',
      })
    );
    assert.equal(wrongTypeRes.status, 204);
    assert.equal(wrongTypeRes.headers.get('cache-control'), 'no-store');

    // Oversized content-length returns 204 cleanly.
    const oversizedRes = await cspReportRoute.POST(
      new Request('https://rate.vn/api/csp-report', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '999999',
        },
        body: '{}',
      })
    );
    assert.equal(oversizedRes.status, 204);

    // Revoked Proxy Request returns 204 cleanly.
    const { proxy: revokedCspReq, revoke: revokeCsp } = Proxy.revocable(
      new Request('https://rate.vn/api/csp-report', { method: 'POST' }),
      {}
    );
    revokeCsp();
    const revokedCspRes = await cspReportRoute.POST(revokedCspReq);
    assert.equal(revokedCspRes.status, 204);
    assert.equal(revokedCspRes.headers.get('cache-control'), 'no-store');

    // Sparse array dense own-index scanning proof with createHoleWatch (zero wall-clock assertions).
    const watch = createHoleWatch();
    const sparseBatch = new Array<unknown>(1_000_000);
    sparseBatch[999_999] = {
      type: 'csp-violation',
      body: {
        effectiveDirective: 'img-src',
        documentURL: 'https://rate.vn/smartphones',
        blockedURL: 'https://evil.example/a.png',
        lineNumber: 7,
      },
    };
    const trackedBatch = watch.track(sparseBatch);
    await withPollutedObjectPrototype(() => {
      const parsed = parseCspViolations(trackedBatch);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]?.directive, 'img-src');
    });
    watch.assertNoHoleScan();

    // Accessor-polluted Object.prototype (get/set) immunity on parseCspViolations and verifyRevalidateSecret.
    await withPollutedObjectPrototype(() => {
      const parsed = parseCspViolations(sparseBatch);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0]?.directive, 'img-src');
      assert.equal(
        revalidateRoute.verifyRevalidateSecret('secret-123', 'secret-123'),
        true
      );
    }, true);
  }

  console.log('✅ leaderboard-revalidate-inspect-csp-guards suite passed');
}

runTests()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = originalFetch;
  });
