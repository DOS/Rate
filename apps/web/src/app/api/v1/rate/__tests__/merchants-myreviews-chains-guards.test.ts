/**
 * Adversarial guard tests for:
 * - apps/web/src/app/api/v1/rate/merchants/route.ts
 * - apps/web/src/app/api/v1/rate/merchants/[id]/route.ts
 * - apps/web/src/app/api/v1/rate/merchants/directory/route.ts
 * - apps/web/src/app/api/v1/rate/reviews/my-ids/route.ts
 * - apps/web/src/app/api/v1/rate/reviews/my-values/route.ts
 * - apps/web/src/app/api/v1/rate/chains/[slug]/branches/route.ts
 *
 * Verifies Next.js App Router export surface, prototype pollution immunity,
 * revoked Proxy safety, throwing getters, sparse array dense own-index scanning
 * (createHoleWatch, zero tight wall-clock assertions), -0/non-finite/radix
 * normalization, lone UTF-16 surrogate sanitization, CORS/Cache-Control
 * preservation, and strict 5-star display compliance.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import {
  pageMerchantDirectory,
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
} from '@/lib/merchant-directory';
import { parseReviewIds } from '@/lib/review-value-display';
import type { MerchantSummary } from '@/lib/rate-domain';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const VALID_NEXT_ROUTE_EXPORTS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'runtime',
  'dynamic',
  'dynamicParams',
  'revalidate',
  'fetchCache',
  'preferredRegion',
  'maxDuration',
]);

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const GOOD_TOKEN = 'good-merchant-guard-token';
const USER_ID = '11111111-2222-4333-8444-555555555555';
const MERCHANT_1_ID = '22222222-2222-4222-8222-222222222222';
const MASTER_1_ID = '33333333-3333-4333-8333-333333333333';
const REVIEW_1_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const REVIEW_2_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const CHAIN_1_ID = '44444444-4444-4444-8444-444444444444';
const BRANCH_1_ID = '55555555-5555-4555-8555-555555555555';

const ELIGIBLE_USER = {
  id: USER_ID,
  email: 'reviewer@rate.test',
  email_confirmed_at: '2025-01-01T00:00:00Z',
  created_at: '2025-01-01T00:00:00Z',
  is_anonymous: false,
};

type Row = Record<string, unknown>;

let rpcHandler: (
  rpcName: string,
  body: Record<string, unknown> | null
) => { status: number; body: unknown } = (rpcName) => {
  if (rpcName === 'my_review_ids') {
    return {
      status: 200,
      body: [
        { review_id: REVIEW_1_ID.toUpperCase() },
        { review_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
      ],
    };
  }
  if (rpcName === 'my_review_values') {
    return {
      status: 200,
      body: [
        {
          review_id: REVIEW_1_ID,
          value_score: 82,
          value_breakdown: {
            tier: 'excellent',
            gaps: [],
          },
        },
      ],
    };
  }
  return { status: 200, body: [] };
};

const merchantRows: Row[] = [
  {
    id: MERCHANT_1_ID,
    name: 'Guard\uD800Shop Official',
    slug: 'guard-shop',
    platform: 'shopee',
    shop_url: 'https://shopee.vn/guard-shop',
    is_official: true,
    trust_score: 88,
    seeding_risk_score: 12,
    review_risk_score: 15,
    review_count: 120,
    rating_star: 4.8,
    follower_count: 5000,
    product_count: 14,
  },
];

let productRows: Row[] = [
  {
    id: '66666666-6666-4666-8666-666666666666',
    merchant_id: MERCHANT_1_ID,
    master_product_id: MASTER_1_ID,
    title: 'Guard Phone\uDC00 Pro',
    url: 'https://shopee.vn/product/1/2',
    price_current: 12_000_000,
    price_original: 14_000_000,
    currency: 'VND',
    rating_star: 4.7,
    review_count: 25,
    in_stock: true,
    master_products: {
      id: MASTER_1_ID,
      slug: 'guard-phone-pro',
      name: 'Guard Phone\uD800 Pro',
      brand: 'GuardBrand',
      category_slug: 'smartphones',
      display_names: {
        vi: 'Dien thoai Guard Phone\uD800 Pro',
        en: 'GuardBrand Guard Phone\uDC00 Pro',
      },
    },
  },
];

const reviewRows: Row[] = [
  {
    id: REVIEW_1_ID,
    product_id: '66666666-6666-4666-8666-666666666666',
    merchant_id: MERCHANT_1_ID,
    author_name: 'Buyer\uD800',
    rating_star: 5,
    comment: 'Great shop\uDC00 with fast shipping.',
    created_at: '2026-12-01T00:00:00Z',
    product_title: 'Guard Phone\uD800 Pro',
  },
];

const chainRows: Row[] = [
  {
    id: CHAIN_1_ID,
    slug: 'highlands-coffee',
    name: 'Highlands Coffee',
    entity_type: 'chain',
    status: 'published',
    category_slug: 'coffee-tea-chains',
  },
];

const branchRows: Row[] = [
  {
    id: BRANCH_1_ID,
    slug: 'highlands-coffee-q1',
    name: 'Highlands Coffee Q1',
    entity_type: 'place',
    status: 'published',
    parent_chain_id: CHAIN_1_ID,
    category_slug: 'cafes',
    rating_score: 4.5,
    review_count: 40,
    metadata: {
      province_code: 'ho-chi-minh',
      district_code: 'quan-1',
    },
  },
];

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

  if (url.pathname.endsWith('/auth/v1/user')) {
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') === `Bearer ${GOOD_TOKEN}`) {
      return jsonResponse(200, ELIGIBLE_USER);
    }
    return jsonResponse(401, { message: 'invalid jwt' });
  }

  if (url.pathname.includes('/rest/v1/rpc/')) {
    const rpcName = url.pathname.split('/rest/v1/rpc/')[1] ?? '';
    let parsedBody: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        parsedBody = null;
      }
    }
    const reply = rpcHandler(rpcName, parsedBody);
    return jsonResponse(reply.status, reply.body);
  }

  if (url.pathname.endsWith('/rest/v1/merchants')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    const idFilter = url.searchParams.get('id');
    const slugFilter = url.searchParams.get('slug');
    const orFilter = url.searchParams.get('or');
    const accept = reqHeaders.get('accept') ?? '';
    const isSingle = accept.includes('vnd.pgrst.object+json');
    let filtered = merchantRows;
    if (idFilter?.startsWith('eq.')) {
      const target = idFilter.slice(3);
      filtered = merchantRows.filter((r) => r.id === target);
    } else if (slugFilter?.startsWith('eq.')) {
      const target = slugFilter.slice(3);
      filtered = merchantRows.filter((r) => r.slug === target);
    } else if (orFilter) {
      filtered = merchantRows.filter(
        (r) =>
          orFilter.includes(String(r.id)) || orFilter.includes(String(r.slug))
      );
    } else if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    if (isSingle) {
      if (filtered.length === 0) {
        return jsonResponse(406, { code: 'PGRST116', message: 'Not found' });
      }
      return jsonResponse(200, filtered[0]);
    }
    return jsonResponse(200, filtered);
  }

  if (url.pathname.endsWith('/rest/v1/products')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    return jsonResponse(200, productRows);
  }

  if (url.pathname.endsWith('/rest/v1/reviews')) {
    const reqHeaders = new Headers(init?.headers);
    const range = reqHeaders.get('range') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    if (offset > 0 || (range && !range.startsWith('0-'))) {
      return jsonResponse(200, []);
    }
    return jsonResponse(200, reviewRows);
  }

  if (url.pathname.endsWith('/rest/v1/master_products')) {
    const slugFilter = url.searchParams.get('slug');
    const parentFilter = url.searchParams.get('parent_chain_id');
    const accept = new Headers(init?.headers).get('accept') ?? '';
    const isSingle = accept.includes('vnd.pgrst.object+json');
    if (parentFilter?.startsWith('eq.')) {
      const target = parentFilter.slice(3);
      const matches = branchRows.filter((r) => r.parent_chain_id === target);
      return jsonResponse(200, matches);
    }
    if (slugFilter?.startsWith('eq.')) {
      const target = slugFilter.slice(3);
      const matches = chainRows.filter((r) => r.slug === target);
      if (isSingle) {
        if (matches.length === 0) {
          return jsonResponse(406, { code: 'PGRST116', message: 'Not found' });
        }
        return jsonResponse(200, matches[0]);
      }
      return jsonResponse(200, matches);
    }
    return jsonResponse(200, [...chainRows, ...branchRows]);
  }

  return jsonResponse(200, []);
}) as typeof fetch;

function pollutedGetter(): never {
  throw new Error('polluted getter');
}

function pollutedSetter(): never {
  throw new Error('polluted setter');
}

function makeValueDescriptor(value: unknown): PropertyDescriptor {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

async function withPollutedObjectPrototype<T>(
  fn: () => Promise<T> | T,
  includeAccessors = false
): Promise<T> {
  const keys = [
    'ids',
    'platform',
    'officialOnly',
    'id',
    'slug',
    'params',
    'polluted',
    ...(includeAccessors ? ['get', 'set'] : []),
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  Object.defineProperty(
    Object.prototype,
    'ids',
    makeValueDescriptor([REVIEW_1_ID])
  );
  Object.defineProperty(
    Object.prototype,
    'platform',
    makeValueDescriptor('shopee')
  );
  Object.defineProperty(
    Object.prototype,
    'officialOnly',
    makeValueDescriptor(true)
  );
  Object.defineProperty(
    Object.prototype,
    'id',
    makeValueDescriptor(MERCHANT_1_ID)
  );
  Object.defineProperty(
    Object.prototype,
    'slug',
    makeValueDescriptor('highlands-coffee')
  );
  Object.defineProperty(
    Object.prototype,
    'params',
    makeValueDescriptor(Promise.resolve({ id: MERCHANT_1_ID }))
  );
  Object.defineProperty(
    Object.prototype,
    'polluted',
    makeValueDescriptor('yes')
  );
  if (includeAccessors) {
    Object.defineProperty(
      Object.prototype,
      'get',
      makeValueDescriptor(pollutedGetter)
    );
    Object.defineProperty(
      Object.prototype,
      'set',
      makeValueDescriptor(pollutedSetter)
    );
  }

  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

function assertNoLoneSurrogates(value: unknown, path = '$'): void {
  if (typeof value === 'string') {
    assert.equal(
      HAS_LONE_SURROGATE_RE.test(value),
      false,
      `Found lone UTF-16 surrogate at ${path}`
    );
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoLoneSurrogates(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.equal(
        HAS_LONE_SURROGATE_RE.test(k),
        false,
        `Found lone UTF-16 surrogate in key ${path}.${k}`
      );
      assertNoLoneSurrogates(v, `${path}.${k}`);
    }
  }
}

async function runTests() {
  const [
    merchantsRoute,
    merchantByIdRoute,
    merchantsDirectoryRoute,
    myIdsRoute,
    myValuesRoute,
    chainBranchesRoute,
  ] = await Promise.all([
    import('../merchants/route'),
    import('../merchants/[id]/route'),
    import('../merchants/directory/route'),
    import('../reviews/my-ids/route'),
    import('../reviews/my-values/route'),
    import('../chains/[slug]/branches/route'),
  ]);

  // 1. Verify Next.js App Router export surface (zero non-route exports).
  const routeModules: Array<{ name: string; mod: Record<string, unknown> }> = [
    { name: 'merchants/route.ts', mod: merchantsRoute },
    { name: 'merchants/[id]/route.ts', mod: merchantByIdRoute },
    { name: 'merchants/directory/route.ts', mod: merchantsDirectoryRoute },
    { name: 'reviews/my-ids/route.ts', mod: myIdsRoute },
    { name: 'reviews/my-values/route.ts', mod: myValuesRoute },
    { name: 'chains/[slug]/branches/route.ts', mod: chainBranchesRoute },
  ];

  for (const { name, mod } of routeModules) {
    const exportedKeys = Object.keys(mod).filter((k) => k !== 'default');
    for (const key of exportedKeys) {
      assert.equal(
        VALID_NEXT_ROUTE_EXPORTS.has(key),
        true,
        `${name} has disallowed non-route export "${key}"`
      );
    }
  }

  // 2. merchants/route.ts
  {
    const optRes = await merchantsRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    // Unknown and unsafe platform keys return 400 with no-store.
    for (const badPlatform of [
      '__proto__',
      'constructor',
      'prototype',
      'ebay',
    ]) {
      const req = new NextRequest(
        `https://rate.test/api/v1/rate/merchants?platform=${encodeURIComponent(badPlatform)}`
      );
      const res = await merchantsRoute.GET(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // Valid request with adversarial radix, -0, and lone surrogates.
    const req = new NextRequest(
      'https://rate.test/api/v1/rate/merchants?platform=shopee&min_trust=-0&limit=0x10&q=Guard%ED%A0%80'
    );
    const res = await merchantsRoute.GET(req);
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=300'
    );
    const body = (await res.json()) as {
      ok: boolean;
      count: number;
      data: Array<Record<string, unknown>>;
    };
    assert.equal(body.ok, true);
    assertNoLoneSurrogates(body);
    assert.equal(JSON.stringify(body).includes('/10'), false);

    // Revoked Proxy request returns 500 with no-store cleanly without uncaught throw.
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const revokedRes = await merchantsRoute.GET(
      revoked.proxy as unknown as NextRequest
    );
    assert.equal(revokedRes.status, 500);
    assert.equal(revokedRes.headers.get('cache-control'), 'no-store');

    // Prototype pollution immunity.
    await withPollutedObjectPrototype(async () => {
      const pollutedReq = new NextRequest(
        'https://rate.test/api/v1/rate/merchants?platform=shopee&limit=5'
      );
      const pollutedRes = await merchantsRoute.GET(pollutedReq);
      assert.equal(pollutedRes.status, 200);
      const pollutedBody = (await pollutedRes.json()) as { ok: boolean };
      assert.equal(pollutedBody.ok, true);
    });
  }

  // 3. merchants/[id]/route.ts
  {
    const optRes = await merchantByIdRoute.OPTIONS();
    assert.equal(optRes.status, 204);

    // Unsafe / invalid merchant identifiers return 400 with no-store.
    for (const badId of [
      '__proto__',
      'constructor',
      'prototype',
      '../etc',
      '',
    ]) {
      const req = new Request('https://rate.test/api/v1/rate/merchants/bad');
      const res = await merchantByIdRoute.GET(req, {
        params: Promise.resolve({ id: badId }),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // Revoked Proxy context/params returns 400 cleanly.
    const revokedCtx = Proxy.revocable({}, {});
    revokedCtx.revoke();
    const revokedRes = await merchantByIdRoute.GET(
      new Request('https://rate.test/api/v1/rate/merchants/x'),
      revokedCtx.proxy as unknown as { params: Promise<{ id: string }> }
    );
    assert.equal(revokedRes.status, 400);

    // Throwing getter on params.id returns 400 cleanly.
    const throwingParams = {};
    Object.defineProperty(throwingParams, 'id', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    const throwingRes = await merchantByIdRoute.GET(
      new Request('https://rate.test/api/v1/rate/merchants/x'),
      { params: Promise.resolve(throwingParams as { id: string }) }
    );
    assert.equal(throwingRes.status, 400);

    // Valid merchant profile sanitizes lone surrogates and works under prototype pollution.
    await withPollutedObjectPrototype(async () => {
      const req = new Request(
        `https://rate.test/api/v1/rate/merchants/${MERCHANT_1_ID}?locale=en`
      );
      const res = await merchantByIdRoute.GET(req, {
        params: Promise.resolve({ id: MERCHANT_1_ID }),
      });
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=300'
      );
      const body = (await res.json()) as { ok: boolean; data: Row };
      assert.equal(body.ok, true);
      assertNoLoneSurrogates(body);
      assert.equal(JSON.stringify(body).includes('/10'), false);
    });

    // Paginated merchant profile with >1,050 listings must not be truncated.
    const prevProductRows = productRows;
    try {
      const largeListingCount = 1_055;
      const manyListings: Row[] = [];
      for (let i = 0; i < largeListingCount; i += 1) {
        manyListings.push({
          id: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`,
          merchant_id: MERCHANT_1_ID,
          master_product_id: null,
          title: `Listing #${i}`,
          url: `https://shopee.vn/product/1/${i}`,
          price_current: 1_000_000 + i,
          price_original: 1_200_000 + i,
          currency: 'VND',
          rating_star: 4.5,
          review_count: 10,
          in_stock: true,
        });
      }
      productRows = manyListings;
      const largeRes = await merchantByIdRoute.GET(
        new Request(
          `https://rate.test/api/v1/rate/merchants/${MERCHANT_1_ID}?locale=vi`
        ),
        { params: Promise.resolve({ id: MERCHANT_1_ID }) }
      );
      assert.equal(largeRes.status, 200);
      const largeBody = (await largeRes.json()) as {
        ok: boolean;
        data: { listings: unknown[] };
      };
      assert.equal(largeBody.ok, true);
      assert.equal(largeBody.data.listings.length, largeListingCount);

      // Overflow pagination (?offset=&limit=) slices listings cleanly while keeping
      // full product_count, and safely bounds malformed/hex/negative query params (#4302).
      const pagedRes = await merchantByIdRoute.GET(
        new Request(
          `https://rate.test/api/v1/rate/merchants/${MERCHANT_1_ID}?locale=vi&offset=10&limit=10`
        ),
        { params: Promise.resolve({ id: MERCHANT_1_ID }) }
      );
      assert.equal(pagedRes.status, 200);
      const pagedBody = (await pagedRes.json()) as {
        ok: boolean;
        data: { product_count: number; listings: Array<{ id: string }> };
      };
      assert.equal(pagedBody.ok, true);
      assert.equal(pagedBody.data.product_count, largeListingCount);
      assert.equal(pagedBody.data.listings.length, 10);
      assert.equal(
        pagedBody.data.listings[0]?.id,
        `66666666-6666-4666-8666-${String(10).padStart(12, '0')}`
      );
      assert.equal(
        pagedBody.data.listings[9]?.id,
        `66666666-6666-4666-8666-${String(19).padStart(12, '0')}`
      );

      const badPageRes = await merchantByIdRoute.GET(
        new Request(
          `https://rate.test/api/v1/rate/merchants/${MERCHANT_1_ID}?offset=-0&limit=0x10`
        ),
        { params: Promise.resolve({ id: MERCHANT_1_ID }) }
      );
      assert.equal(badPageRes.status, 200);
      const badPageBody = (await badPageRes.json()) as {
        ok: boolean;
        data: { listings: unknown[] };
      };
      assert.equal(badPageBody.ok, true);
      assert.equal(badPageBody.data.listings.length, 10);

      const clampedLimitRes = await merchantByIdRoute.GET(
        new Request(
          `https://rate.test/api/v1/rate/merchants/${MERCHANT_1_ID}?offset=-5&limit=999`
        ),
        { params: Promise.resolve({ id: MERCHANT_1_ID }) }
      );
      assert.equal(clampedLimitRes.status, 200);
      const clampedLimitBody = (await clampedLimitRes.json()) as {
        ok: boolean;
        data: { listings: unknown[] };
      };
      assert.equal(clampedLimitBody.ok, true);
      assert.equal(clampedLimitBody.data.listings.length, 100);
    } finally {
      productRows = prevProductRows;
    }

    // Missing merchant returns 404 NOT_FOUND with no-store.
    const missingRes = await merchantByIdRoute.GET(
      new Request('https://rate.test/api/v1/rate/merchants/missing-id'),
      { params: Promise.resolve({ id: 'missing-id' }) }
    );
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.headers.get('cache-control'), 'no-store');
  }

  // 4. merchants/directory/route.ts + sparse array guard (createHoleWatch)
  {
    const optRes = await merchantsDirectoryRoute.OPTIONS();
    assert.equal(optRes.status, 204);

    // Sparse array guard on pageMerchantDirectory using createHoleWatch (no wall-clock assertions).
    const holeWatch = createHoleWatch();
    const sparseMerchants = new Array<MerchantSummary>(10_000_000);
    sparseMerchants[0] = {
      id: MERCHANT_1_ID,
      name: 'Sparse Shop',
      slug: 'sparse-shop',
      platform: 'shopee',
      shop_url: 'https://shopee.vn/sparse-shop',
      is_official: true,
      trust_score: 90,
      seeding_risk_score: 5,
      review_count: 50,
      rating_star: 4.9,
      follower_count: 1000,
      product_count: 10,
    } as unknown as MerchantSummary;
    const trackedMerchants = holeWatch.track(sparseMerchants);
    const paged = pageMerchantDirectory(
      trackedMerchants,
      DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      0,
      10
    );
    assert.equal(paged.items.length, 1);
    holeWatch.assertNoHoleScan();

    // Adversarial query params: radix prefix, -0, lone surrogates, revoked proxy, pollution.
    const req = new NextRequest(
      'https://rate.test/api/v1/rate/merchants/directory?offset=-0&limit=0x10&q=Shop%ED%A0%80'
    );
    const res = await merchantsDirectoryRoute.GET(req);
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('cache-control'),
      'public, s-maxage=60, stale-while-revalidate=300'
    );
    const body = (await res.json()) as {
      ok: boolean;
      data: { offset: number; matched: number; items: unknown[] };
    };
    assert.equal(body.ok, true);
    assert.equal(Object.is(body.data.offset, -0), false);
    assertNoLoneSurrogates(body);

    const revokedReq = Proxy.revocable({}, {});
    revokedReq.revoke();
    const revokedRes = await merchantsDirectoryRoute.GET(
      revokedReq.proxy as unknown as NextRequest
    );
    assert.equal(revokedRes.status, 500);
    assert.equal(revokedRes.headers.get('cache-control'), 'no-store');

    await withPollutedObjectPrototype(async () => {
      const pollutedReq = new NextRequest(
        'https://rate.test/api/v1/rate/merchants/directory?offset=0&limit=10'
      );
      const pollutedRes = await merchantsDirectoryRoute.GET(pollutedReq);
      assert.equal(pollutedRes.status, 200);
    });
  }

  // 5. reviews/my-ids/route.ts
  {
    const optRes = await myIdsRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('cache-control'), 'private, no-store');

    // Sparse array guard on parseReviewIds via createHoleWatch.
    const holeWatch = createHoleWatch();
    const sparseIds = new Array<string>(10_000_000);
    sparseIds[5] = REVIEW_1_ID;
    const parsedSparseIds = parseReviewIds(holeWatch.track(sparseIds), 200);
    assert.equal(parsedSparseIds, null);
    const sparseWithinLimit = new Array<string>(200);
    sparseWithinLimit[5] = REVIEW_1_ID;
    const parsedWithinLimit = parseReviewIds(
      holeWatch.track(sparseWithinLimit),
      200
    );
    assert.equal(parsedWithinLimit, null);
    holeWatch.assertNoHoleScan();

    // Inherited `ids` via Object.prototype must NOT be accepted on `{}`.
    await withPollutedObjectPrototype(async () => {
      const req = new Request('https://rate.test/api/v1/rate/reviews/my-ids', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${GOOD_TOKEN}`,
        },
        body: JSON.stringify({}),
      });
      const res = await myIdsRoute.POST(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    });

    // Valid authenticated request under prototype pollution.
    await withPollutedObjectPrototype(async () => {
      const req = new Request('https://rate.test/api/v1/rate/reviews/my-ids', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${GOOD_TOKEN}`,
        },
        body: JSON.stringify({ ids: [REVIEW_1_ID, REVIEW_2_ID] }),
      });
      const res = await myIdsRoute.POST(req);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok: boolean; ids: string[] };
      assert.equal(body.ok, true);
      assert.deepEqual(body.ids, [REVIEW_1_ID]);
    });

    // Oversized body returns 413 with private, no-store.
    const bigReq = new Request('https://rate.test/api/v1/rate/reviews/my-ids', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${GOOD_TOKEN}`,
      },
      body: JSON.stringify({ pad: 'a'.repeat(18 * 1024) }),
    });
    const bigRes = await myIdsRoute.POST(bigReq);
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.headers.get('cache-control'), 'private, no-store');

    // RPC error mappings (42501 -> 403, missing RPC -> 503).
    const prevRpc = rpcHandler;
    try {
      rpcHandler = () => ({
        status: 400,
        body: { code: '42501', message: 'forbidden' },
      });
      const forbiddenRes = await myIdsRoute.POST(
        new Request('https://rate.test/api/v1/rate/reviews/my-ids', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${GOOD_TOKEN}`,
          },
          body: JSON.stringify({ ids: [REVIEW_1_ID] }),
        })
      );
      assert.equal(forbiddenRes.status, 403);

      rpcHandler = () => ({
        status: 404,
        body: { code: 'PGRST202', message: 'Could not find the function' },
      });
      const missingRpcRes = await myIdsRoute.POST(
        new Request('https://rate.test/api/v1/rate/reviews/my-ids', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${GOOD_TOKEN}`,
          },
          body: JSON.stringify({ ids: [REVIEW_1_ID] }),
        })
      );
      assert.equal(missingRpcRes.status, 503);
    } finally {
      rpcHandler = prevRpc;
    }

    // Revoked Proxy request is handled without uncaught throw.
    const revokedReq = Proxy.revocable({}, {});
    revokedReq.revoke();
    const revokedRes = await myIdsRoute.POST(
      revokedReq.proxy as unknown as Request
    );
    assert.ok(revokedRes.status === 400 || revokedRes.status === 500);
    assert.equal(revokedRes.headers.get('cache-control'), 'private, no-store');
  }

  // 6. reviews/my-values/route.ts
  {
    const optRes = await myValuesRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('cache-control'), 'private, no-store');

    // Inherited `ids` via Object.prototype must NOT be accepted on `{}`.
    await withPollutedObjectPrototype(async () => {
      const req = new Request(
        'https://rate.test/api/v1/rate/reviews/my-values',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${GOOD_TOKEN}`,
          },
          body: JSON.stringify({}),
        }
      );
      const res = await myValuesRoute.POST(req);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
    });

    // Valid authenticated request under prototype pollution.
    await withPollutedObjectPrototype(async () => {
      const req = new Request(
        'https://rate.test/api/v1/rate/reviews/my-values',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${GOOD_TOKEN}`,
          },
          body: JSON.stringify({ ids: [REVIEW_1_ID] }),
        }
      );
      const res = await myValuesRoute.POST(req);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as {
        ok: boolean;
        values: Array<{ id: string }>;
      };
      assert.equal(body.ok, true);
      assertNoLoneSurrogates(body);
    });

    // Oversized body returns 413.
    const bigReq = new Request(
      'https://rate.test/api/v1/rate/reviews/my-values',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${GOOD_TOKEN}`,
        },
        body: JSON.stringify({ pad: 'a'.repeat(10 * 1024) }),
      }
    );
    const bigRes = await myValuesRoute.POST(bigReq);
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.headers.get('cache-control'), 'private, no-store');

    // Revoked Proxy request is handled without uncaught throw.
    const revokedReq = Proxy.revocable({}, {});
    revokedReq.revoke();
    const revokedRes = await myValuesRoute.POST(
      revokedReq.proxy as unknown as Request
    );
    assert.ok(revokedRes.status === 400 || revokedRes.status === 500);
    assert.equal(revokedRes.headers.get('cache-control'), 'private, no-store');
  }

  // 7. chains/[slug]/branches/route.ts
  {
    const optRes = await chainBranchesRoute.OPTIONS();
    assert.equal(optRes.status, 204);

    // Unsafe slugs return 400 with no-store.
    for (const badSlug of [
      '__proto__',
      'constructor',
      'prototype',
      'null',
      'undefined',
      'bad..slug',
      'trailing.',
      '',
    ]) {
      const req = new NextRequest(
        `https://rate.test/api/v1/rate/chains/${encodeURIComponent(badSlug || 'x')}/branches`
      );
      const res = await chainBranchesRoute.GET(req, {
        params: Promise.resolve({ slug: badSlug }),
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // Revoked Proxy context and request return 400 cleanly.
    const revokedCtx = Proxy.revocable({}, {});
    revokedCtx.revoke();
    const badCtxRes = await chainBranchesRoute.GET(
      new NextRequest(
        'https://rate.test/api/v1/rate/chains/highlands-coffee/branches'
      ),
      revokedCtx.proxy as unknown as { params: Promise<{ slug: string }> }
    );
    assert.equal(badCtxRes.status, 400);

    const revokedReq = Proxy.revocable({}, {});
    revokedReq.revoke();
    const badReqRes = await chainBranchesRoute.GET(
      revokedReq.proxy as unknown as NextRequest,
      { params: Promise.resolve({ slug: 'highlands-coffee' }) }
    );
    assert.equal(badReqRes.status, 400);

    // Non-decimal radix in limit returns 400.
    const hexLimitRes = await chainBranchesRoute.GET(
      new NextRequest(
        'https://rate.test/api/v1/rate/chains/highlands-coffee/branches?limit=0x10'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) }
    );
    assert.equal(hexLimitRes.status, 400);

    // Negative zero offset normalized cleanly, lone surrogates stripped, immune to prototype pollution.
    await withPollutedObjectPrototype(async () => {
      const req = new NextRequest(
        'https://rate.test/api/v1/rate/chains/highlands-coffee/branches?offset=-0&limit=10&locale=en%ED%A0%80'
      );
      const res = await chainBranchesRoute.GET(req, {
        params: Promise.resolve({ slug: 'highlands-coffee\uD800' }),
      });
      assert.ok(res.status === 200 || res.status === 404);
      const body = (await res.json()) as Record<string, unknown>;
      assertNoLoneSurrogates(body);
      if (res.status === 200) {
        const data = body.data as Record<string, unknown>;
        assert.equal(Object.is(data.offset, -0), false);
        assert.equal(
          res.headers.get('cache-control'),
          'public, s-maxage=300, stale-while-revalidate=600'
        );
      }
    });
  }

  console.log('merchants-myreviews-chains-guards tests passed');
}

runTests()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = originalFetch;
  });
