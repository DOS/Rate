import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { DATA_FRESHNESS_HEADER } from '@/server/rate/agent-telemetry';
import { PUBLIC_API_BASE_EXPOSE_HEADERS } from '@/server/rate/api-handler';
import * as businessesSlugRoute from '../businesses/[slug]/route';

const SAMPLE_SLUG = 'fptshop-com-vn';
const PUBLIC_CACHE_CONTROL = 'public, s-maxage=120, stale-while-revalidate=300';

function makeValidDetail(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    business: {
      id: '11111111-1111-4111-8111-111111115621',
      slug: SAMPLE_SLUG,
      name: 'FPT Shop',
      legal_name: 'FPT Retail JSC',
      primary_type: 'seller',
      business_roles: ['seller', 'service_provider'],
      country_code: 'VN',
      website_url: 'https://fptshop.com.vn',
      primary_domain: 'fptshop.com.vn',
      additional_domains: [],
      logo_url: null,
      description: 'Verified retailer.',
      verification_status: 'verified',
      domain_verified_at: '2026-12-27T00:00:00.000Z',
      verified_at: '2026-12-27T00:00:00.000Z',
      approved_listing_count: 1,
      created_at: '2026-12-27T00:00:00.000Z',
      updated_at: '2026-12-27T00:00:00.000Z',
    },
    listings: [
      {
        id: '22222222-2222-4222-8222-222222225621',
        business_id: '11111111-1111-4111-8111-111111115621',
        item_id: '33333333-3333-4333-8333-333333335621',
        resolved_item_id: '33333333-3333-4333-8333-333333335621',
        master_product_id: null,
        merchant_id: null,
        listing_kind: 'product',
        relationship_role: 'authorized_seller',
        title: 'iPhone 16 Pro Max',
        category_slug: 'smartphones',
        summary: 'Official warranty unit',
        website_url: 'https://fptshop.com.vn/iphone-16-pro-max',
        address: null,
        province: null,
        price_vnd: 29990000,
        status: 'approved',
        item_slug: 'iphone-16-pro-max',
        item_name: 'iPhone 16 Pro Max',
        item_entity_type: 'product',
        item_category_slug: 'smartphones',
        item_thumbnail: null,
        average_rating: 4.8,
        user_rating_weighted: 4.8,
        authentic_review_count: 120,
        total_reviews: 140,
        min_price: 29990000,
        public_href: '/smartphones/iphone-16-pro-max',
        created_at: '2026-12-27T00:00:00.000Z',
        updated_at: '2026-12-27T00:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeGetRequest(
  slug = SAMPLE_SLUG,
  headers?: Record<string, string>
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/businesses/${encodeURIComponent(slug)}`,
    {
      method: 'GET',
      ...(headers ? { headers } : {}),
    }
  );
}

function makeOptionsRequest(
  slug = SAMPLE_SLUG,
  headers?: Record<string, string>
): NextRequest {
  return new NextRequest(
    `https://rate.vn/api/v1/rate/businesses/${encodeURIComponent(slug)}`,
    {
      method: 'OPTIONS',
      ...(headers ? { headers } : {}),
    }
  );
}

function makeContext(slug: string = SAMPLE_SLUG): {
  params: Promise<{ slug: string }>;
} {
  return { params: Promise.resolve({ slug }) };
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function assertBaseSecurityHeaders(response: Response, label: string): void {
  assert.equal(
    response.headers.get('vary'),
    'Origin',
    `${label}: expected Vary: Origin`
  );
  assert.equal(
    response.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
}

function assertNoStoreSecurityHeaders(response: Response, label: string): void {
  assertBaseSecurityHeaders(response, label);
  assert.equal(
    response.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
}

interface RouteModuleStubs {
  businesses?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof businessesSlugRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../businesses/[slug]/route');
  const realBusinesses = require('@/server/rate/businesses') as Record<
    string,
    unknown
  >;
  const realLogger = require('@/lib/logger') as Record<string, unknown>;
  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/businesses' && stubs.businesses) {
      return { ...realBusinesses, ...stubs.businesses };
    }
    if (req === '@/lib/logger' && stubs.logger) {
      return { ...realLogger, ...stubs.logger };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const freshRoute = require(routePath) as typeof businessesSlugRoute;
    await fn(freshRoute);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

describe('GET / OPTIONS /api/v1/rate/businesses/[slug] hardening (DOS/Rate#5621)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    const exportedKeys = Object.keys(businessesSlugRoute).sort();
    assert.deepEqual(exportedKeys, ['GET', 'OPTIONS']);
    assert.equal(typeof businessesSlugRoute.GET, 'function');
    assert.equal(typeof businessesSlugRoute.OPTIONS, 'function');
  });

  it('prevents CDN cache poisoning on nullish, non-plain, unknown-status, and non-boolean degraded results', async () => {
    const protoInheritedOk = Object.create({
      status: 'ok',
      degraded: false,
      detail: makeValidDetail(),
    });
    const ownProtoResult = Object.defineProperty(
      { status: 'ok', detail: makeValidDetail() },
      '__proto__',
      { value: {}, enumerable: true, configurable: true }
    );
    const ownConstructorResult = {
      status: 'ok',
      detail: makeValidDetail(),
      constructor: 'tampered',
    };
    const ownPrototypeResult = {
      status: 'ok',
      detail: makeValidDetail(),
      prototype: 'tampered',
    };
    const ownToJsonResult = {
      status: 'ok',
      detail: makeValidDetail(),
      toJSON: () => ({ hacked: true }),
    };
    const throwingStatusGetter = Object.defineProperty({}, 'status', {
      enumerable: true,
      get() {
        throw new Error('sensitive status getter error');
      },
    });
    const throwingDegradedGetter = Object.defineProperty(
      { status: 'ok', detail: makeValidDetail() },
      'degraded',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive degraded getter error');
        },
      }
    );
    const throwingDetailGetter = Object.defineProperty(
      { status: 'ok' },
      'detail',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive detail getter error');
        },
      }
    );

    class FakeResultClass {
      status = 'ok';
      detail = makeValidDetail();
    }

    const hostileResults: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'string ok', value: 'ok' },
      { label: 'number 200', value: 200 },
      { label: 'boolean true', value: true },
      { label: 'empty array', value: [] },
      { label: 'Date instance', value: new Date() },
      { label: 'Map instance', value: new Map() },
      { label: 'class instance', value: new FakeResultClass() },
      { label: 'revoked Proxy', value: makeRevokedProxy() },
      { label: 'prototype-inherited status ok', value: protoInheritedOk },
      { label: 'own __proto__ key', value: ownProtoResult },
      { label: 'own constructor key', value: ownConstructorResult },
      { label: 'own prototype key', value: ownPrototypeResult },
      { label: 'own toJSON key', value: ownToJsonResult },
      { label: 'empty object missing status', value: {} },
      { label: 'unknown status error', value: { status: 'error' } },
      { label: 'unknown status timeout', value: { status: 'timeout' } },
      {
        label: 'unknown status uppercase OK',
        value: { status: 'OK', detail: makeValidDetail() },
      },
      { label: 'numeric status 200', value: { status: 200 } },
      {
        label: 'string degraded true',
        value: { status: 'ok', degraded: 'true', detail: makeValidDetail() },
      },
      {
        label: 'string degraded false',
        value: { status: 'ok', degraded: 'false', detail: makeValidDetail() },
      },
      {
        label: 'numeric degraded 1',
        value: { status: 'ok', degraded: 1, detail: makeValidDetail() },
      },
      {
        label: 'null degraded',
        value: { status: 'ok', degraded: null, detail: makeValidDetail() },
      },
      {
        label: 'object degraded',
        value: { status: 'ok', degraded: {}, detail: makeValidDetail() },
      },
      { label: 'throwing status getter', value: throwingStatusGetter },
      { label: 'throwing degraded getter', value: throwingDegradedGetter },
      { label: 'throwing detail getter', value: throwingDetailGetter },
    ];

    for (const tc of hostileResults) {
      let publicCacheRequested = false;
      const realBusinesses = require('@/server/rate/businesses') as {
        buildBusinessApiResponseHeaders: (
          request: NextRequest,
          methods: string,
          options?: { readonly publicCache?: boolean }
        ) => unknown;
      };

      await withStubbedRouteDeps(
        {
          businesses: {
            getPublicBusinessDetailResult: async () => tc.value,
            buildBusinessApiResponseHeaders: (
              req: NextRequest,
              methods: string,
              opts?: { readonly publicCache?: boolean }
            ) => {
              if (opts?.publicCache === true) {
                publicCacheRequested = true;
              }
              return realBusinesses.buildBusinessApiResponseHeaders(
                req,
                methods,
                opts
              );
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeGetRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' }),
            makeContext()
          );
          assert.equal(
            res.status,
            500,
            `${tc.label}: must return 500 instead of falling through to 200`
          );
          assertNoStoreSecurityHeaders(res, tc.label);
          assert.equal(
            publicCacheRequested,
            false,
            `${tc.label}: must never request { publicCache: true }`
          );
          const body = (await res.json()) as {
            ok: boolean;
            code?: string;
            error?: string;
          };
          assert.equal(body.ok, false, tc.label);
          assert.equal(body.code, 'INTERNAL_ERROR', tc.label);
          assert.ok(
            !JSON.stringify(body).includes('sensitive'),
            `${tc.label}: must not leak internal error text`
          );
        }
      );
    }
  });

  it('serves cached 200 only for verified non-degraded ok results and no-store 200 for degraded ok results', async () => {
    const publicCacheCalls: boolean[] = [];
    const realBusinesses = require('@/server/rate/businesses') as {
      buildBusinessApiResponseHeaders: (
        request: NextRequest,
        methods: string,
        options?: { readonly publicCache?: boolean }
      ) => unknown;
    };

    for (const variant of [
      {
        label: 'omitted degraded',
        result: { status: 'ok', detail: makeValidDetail() },
        expectPublicCache: true,
      },
      {
        label: 'explicit degraded false',
        result: { status: 'ok', degraded: false, detail: makeValidDetail() },
        expectPublicCache: true,
      },
      {
        label: 'explicit degraded undefined',
        result: {
          status: 'ok',
          degraded: undefined,
          detail: makeValidDetail(),
        },
        expectPublicCache: true,
      },
      {
        label: 'explicit degraded true',
        result: { status: 'ok', degraded: true, detail: makeValidDetail() },
        expectPublicCache: false,
      },
    ]) {
      publicCacheCalls.length = 0;
      await withStubbedRouteDeps(
        {
          businesses: {
            getPublicBusinessDetailResult: async () => variant.result,
            buildBusinessApiResponseHeaders: (
              req: NextRequest,
              methods: string,
              opts?: { readonly publicCache?: boolean }
            ) => {
              publicCacheCalls.push(opts?.publicCache === true);
              return realBusinesses.buildBusinessApiResponseHeaders(
                req,
                methods,
                opts
              );
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeGetRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' }),
            makeContext()
          );
          assert.equal(res.status, 200, variant.label);
          assertBaseSecurityHeaders(res, variant.label);
          assert.equal(
            res.headers.get('access-control-allow-origin'),
            'https://rate.vn',
            variant.label
          );
          if (variant.expectPublicCache) {
            assert.equal(
              res.headers.get('cache-control'),
              PUBLIC_CACHE_CONTROL,
              variant.label
            );
            assert.equal(res.headers.get('ratelimit-limit'), '120');
            assert.equal(
              res.headers.get('access-control-expose-headers'),
              PUBLIC_API_BASE_EXPOSE_HEADERS
            );
            assert.deepEqual(publicCacheCalls, [false, true]);
          } else {
            assert.equal(
              res.headers.get('cache-control'),
              'no-store',
              variant.label
            );
            assert.equal(res.headers.get('ratelimit-limit'), null);
            assert.equal(
              res.headers.get('access-control-expose-headers'),
              DATA_FRESHNESS_HEADER
            );
            assert.deepEqual(publicCacheCalls, [false]);
          }
          const body = (await res.json()) as {
            ok: boolean;
            data: { business: { slug: string } };
          };
          assert.equal(body.ok, true);
          assert.equal(body.data.business.slug, SAMPLE_SLUG);
        }
      );
    }
  });

  it('exposes X-Rate-Data-Freshness on OPTIONS 204/403 and strips spoofed expose tokens on no-store (DOS/Rate#6821)', async () => {
    const allowedOpt = await businessesSlugRoute.OPTIONS(
      makeOptionsRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' })
    );
    assert.equal(allowedOpt.status, 204);
    assert.equal(
      allowedOpt.headers.get('access-control-expose-headers'),
      DATA_FRESHNESS_HEADER
    );
    assert.equal(allowedOpt.headers.get('ratelimit-limit'), null);

    const disallowedOpt = await businessesSlugRoute.OPTIONS(
      makeOptionsRequest(SAMPLE_SLUG, { Origin: 'https://evil.example' })
    );
    assert.equal(disallowedOpt.status, 403);
    assert.equal(
      disallowedOpt.headers.get('access-control-expose-headers'),
      DATA_FRESHNESS_HEADER
    );
    assert.equal(disallowedOpt.headers.get('ratelimit-limit'), null);

    await withStubbedRouteDeps(
      {
        businesses: {
          buildBusinessApiResponseHeaders: () => ({
            origin: 'https://rate.vn',
            originAllowed: true,
            headers: {
              'Access-Control-Allow-Origin': 'https://rate.vn',
              'Access-Control-Allow-Credentials': 'true',
              'access-control-expose-headers':
                'RateLimit-Limit, X-Evil, x-rate-data-freshness',
              'RateLimit-Limit': '120',
            },
          }),
        },
      },
      async (route) => {
        const optRes = await route.OPTIONS(
          makeOptionsRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' })
        );
        assert.equal(optRes.status, 204);
        assert.equal(
          optRes.headers.get('access-control-expose-headers'),
          DATA_FRESHNESS_HEADER
        );
        assert.equal(optRes.headers.get('ratelimit-limit'), null);
      }
    );
  });

  it('enforces Vary: Origin and X-Content-Type-Options: nosniff without mutating shared/frozen headers in OPTIONS or GET', async () => {
    const sharedFrozenHeaders = Object.freeze({
      'Cache-Control': 'no-store',
      Vary: 'Origin',
      'Access-Control-Allow-Origin': 'https://rate.vn',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });

    await withStubbedRouteDeps(
      {
        businesses: {
          buildBusinessApiResponseHeaders: () => ({
            headers: sharedFrozenHeaders,
            origin: 'https://rate.vn',
            originAllowed: true,
          }),
          getPublicBusinessDetailResult: async () => ({
            status: 'not_found',
          }),
        },
      },
      async (route) => {
        const opt1 = await route.OPTIONS(
          makeOptionsRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' })
        );
        assert.equal(opt1.status, 204);
        assertBaseSecurityHeaders(opt1, 'OPTIONS 204 allowed');
        assert.equal(
          opt1.headers.get('cache-control'),
          null,
          'OPTIONS 204 must omit Cache-Control'
        );
        assert.equal(
          opt1.headers.get('access-control-allow-origin'),
          'https://rate.vn'
        );
        assert.equal(
          sharedFrozenHeaders['Cache-Control'],
          'no-store',
          'shared header object must never be mutated in place'
        );

        const opt2 = await route.OPTIONS(
          makeOptionsRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' })
        );
        assert.equal(opt2.status, 204);
        assertBaseSecurityHeaders(opt2, 'OPTIONS 204 second call');
        assert.equal(opt2.headers.get('cache-control'), null);

        const get404 = await route.GET(
          makeGetRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' }),
          makeContext()
        );
        assert.equal(get404.status, 404);
        assertNoStoreSecurityHeaders(get404, 'GET 404');
      }
    );

    // Tampered lowercase/forbidden headers and disallowed origin CORS leaks are stripped.
    await withStubbedRouteDeps(
      {
        businesses: {
          buildBusinessApiResponseHeaders: () => ({
            headers: {
              'cache-control': 'public, max-age=999999',
              vary: '*',
              'x-content-type-options': 'invalid',
              'set-cookie': 'session=stolen',
              location: 'https://evil.example',
              'Access-Control-Allow-Origin': 'https://evil.example',
              'Access-Control-Allow-Credentials': 'true',
              'X-Bad-Header': 'ok\r\nX-Injected: 1',
            },
            origin: 'https://evil.example',
            originAllowed: false,
          }),
          getPublicBusinessDetailResult: async () => ({
            status: 'degraded',
          }),
        },
      },
      async (route) => {
        const opt403 = await route.OPTIONS(
          makeOptionsRequest(SAMPLE_SLUG, { Origin: 'https://evil.example' })
        );
        assert.equal(opt403.status, 403);
        assertNoStoreSecurityHeaders(opt403, 'OPTIONS 403 tampered helper');
        assert.equal(opt403.headers.get('access-control-allow-origin'), null);
        assert.equal(
          opt403.headers.get('access-control-allow-credentials'),
          null
        );
        assert.equal(opt403.headers.get('set-cookie'), null);
        assert.equal(opt403.headers.get('location'), null);
        assert.equal(opt403.headers.get('x-bad-header'), null);

        const get503 = await route.GET(
          makeGetRequest(SAMPLE_SLUG, { Origin: 'https://evil.example' }),
          makeContext()
        );
        assert.equal(get503.status, 503);
        assertNoStoreSecurityHeaders(get503, 'GET 503 tampered helper');
        assert.equal(get503.headers.get('access-control-allow-origin'), null);
        assert.equal(
          get503.headers.get('access-control-allow-credentials'),
          null
        );
        assert.equal(get503.headers.get('set-cookie'), null);
        assert.equal(get503.headers.get('location'), null);
        assert.equal(get503.headers.get('x-bad-header'), null);
      }
    );

    // CRLF-tainted origin claimed as allowed by buggy helper is rejected on OPTIONS and never echoed on GET.
    await withStubbedRouteDeps(
      {
        businesses: {
          buildBusinessApiResponseHeaders: () => ({
            headers: {
              'Access-Control-Allow-Origin': 'https://rate.vn\r\nX-Evil: 1',
              'Access-Control-Allow-Credentials': 'true',
            },
            origin: 'https://rate.vn\r\nX-Evil: 1',
            originAllowed: true,
          }),
          getPublicBusinessDetailResult: async () => ({
            status: 'ok',
            detail: makeValidDetail(),
          }),
        },
      },
      async (route) => {
        const optRes = await route.OPTIONS(makeOptionsRequest(SAMPLE_SLUG));
        assert.equal(optRes.status, 403);
        assertNoStoreSecurityHeaders(optRes, 'OPTIONS CRLF origin');
        assert.equal(optRes.headers.get('access-control-allow-origin'), null);

        const getRes = await route.GET(
          makeGetRequest(SAMPLE_SLUG),
          makeContext()
        );
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assertBaseSecurityHeaders(getRes, 'GET CRLF origin');
        assert.equal(getRes.headers.get('access-control-allow-origin'), null);
      }
    );

    // Wildcard ACAO or mismatched origin from helper is never echoed.
    await withStubbedRouteDeps(
      {
        businesses: {
          buildBusinessApiResponseHeaders: () => ({
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Credentials': 'false',
            },
            origin: 'https://rate.vn',
            originAllowed: true,
          }),
          getPublicBusinessDetailResult: async () => ({
            status: 'ok',
            detail: makeValidDetail(),
          }),
        },
      },
      async (route) => {
        const getRes = await route.GET(
          makeGetRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' }),
          makeContext()
        );
        assert.equal(getRes.status, 200);
        assertBaseSecurityHeaders(getRes, 'GET wildcard ACAO stripped');
        assert.equal(getRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          getRes.headers.get('access-control-allow-credentials'),
          null
        );
      }
    );
  });

  it('validates buildBusinessApiResponseHeaders envelopes so malformed or throwing helpers never strip no-store or crash catch', async () => {
    const throwingHeadersMap = Object.defineProperty({}, 'X-Boom', {
      enumerable: true,
      get() {
        throw new Error('sensitive header getter explosion');
      },
    });
    const throwingEnvelope = Object.defineProperty({}, 'headers', {
      enumerable: true,
      get() {
        throw new Error('sensitive envelope getter explosion');
      },
    });
    const malformedEnvelopes: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'array', value: [] },
      { label: 'empty object', value: {} },
      {
        label: 'null headers',
        value: { headers: null, origin: null, originAllowed: true },
      },
      {
        label: 'array headers',
        value: { headers: [], origin: null, originAllowed: true },
      },
      {
        label: 'non-string origin',
        value: { headers: {}, origin: 42, originAllowed: true },
      },
      {
        label: 'non-boolean originAllowed',
        value: { headers: {}, origin: null, originAllowed: 'true' },
      },
      {
        label: 'null origin with originAllowed false',
        value: { headers: {}, origin: null, originAllowed: false },
      },
      {
        label: 'throwing header map getter',
        value: {
          headers: throwingHeadersMap,
          origin: null,
          originAllowed: true,
        },
      },
      { label: 'throwing envelope getter', value: throwingEnvelope },
      { label: 'revoked Proxy envelope', value: makeRevokedProxy() },
      {
        label: 'revoked Proxy headers',
        value: {
          headers: makeRevokedProxy(),
          origin: null,
          originAllowed: true,
        },
      },
      {
        label: 'own __proto__ on headers',
        value: {
          headers: Object.defineProperty({}, '__proto__', {
            value: {},
            enumerable: true,
          }),
          origin: null,
          originAllowed: true,
        },
      },
    ];

    for (const tc of malformedEnvelopes) {
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: () => tc.value,
            getPublicBusinessDetailResult: async () => ({
              status: 'ok',
              detail: makeValidDetail(),
            }),
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(makeOptionsRequest(SAMPLE_SLUG));
          assert.equal(optRes.status, 500, `OPTIONS malformed (${tc.label})`);
          assertNoStoreSecurityHeaders(optRes, `OPTIONS (${tc.label})`);
          const optBody = (await optRes.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.equal(optBody.ok, false);
          assert.equal(optBody.code, 'INTERNAL_ERROR');

          const getRes = await route.GET(
            makeGetRequest(SAMPLE_SLUG),
            makeContext()
          );
          assert.equal(getRes.status, 500, `GET malformed (${tc.label})`);
          assertNoStoreSecurityHeaders(getRes, `GET (${tc.label})`);
          const getBody = (await getRes.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.equal(getBody.ok, false);
          assert.equal(getBody.code, 'INTERNAL_ERROR');
          assert.ok(!JSON.stringify(getBody).includes('sensitive'));
        }
      );
    }

    // Second buildBusinessApiResponseHeaders call ({ publicCache: true }) failing or throwing
    // preserves validated no-store fallback headers and never crashes.
    const realBusinesses = require('@/server/rate/businesses') as {
      buildBusinessApiResponseHeaders: (
        request: NextRequest,
        methods: string,
        options?: { readonly publicCache?: boolean }
      ) => unknown;
    };
    for (const mode of ['malformed', 'throw'] as const) {
      await withStubbedRouteDeps(
        {
          businesses: {
            buildBusinessApiResponseHeaders: (
              req: NextRequest,
              methods: string,
              opts?: { readonly publicCache?: boolean }
            ) => {
              if (opts?.publicCache === true) {
                if (mode === 'throw') {
                  throw new Error('sensitive publicCache helper failure');
                }
                return { headers: null, origin: null, originAllowed: true };
              }
              return realBusinesses.buildBusinessApiResponseHeaders(
                req,
                methods,
                opts
              );
            },
            getPublicBusinessDetailResult: async () => ({
              status: 'ok',
              detail: makeValidDetail(),
            }),
          },
          logger: {
            createLogger: () => ({
              error() {
                throw new Error('logger failure must never crash catch');
              },
            }),
          },
        },
        async (route) => {
          const getRes = await route.GET(
            makeGetRequest(SAMPLE_SLUG, { Origin: 'https://rate.vn' }),
            makeContext()
          );
          assert.equal(getRes.status, 500, `publicCache ${mode}`);
          assertNoStoreSecurityHeaders(getRes, `publicCache ${mode}`);
          assert.equal(
            getRes.headers.get('access-control-allow-origin'),
            'https://rate.vn'
          );
          const body = (await getRes.json()) as {
            ok: boolean;
            code?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INTERNAL_ERROR');
          assert.ok(!JSON.stringify(body).includes('sensitive'));
        }
      );
    }
  });

  it('hardens resolveSlugParam against non-plain params, control chars, lone surrogates, and embedded whitespace while preserving valid slugs', async () => {
    class CustomParams {
      slug = SAMPLE_SLUG;
    }
    class CustomContext {
      params = Promise.resolve({ slug: SAMPLE_SLUG });
    }

    const rejectedContexts: Array<{ label: string; context: unknown }> = [
      { label: 'non-plain context class', context: new CustomContext() },
      { label: 'array context', context: [] },
      { label: 'revoked Proxy context', context: makeRevokedProxy() },
      {
        label: 'inherited params on context',
        context: Object.create({
          params: Promise.resolve({ slug: SAMPLE_SLUG }),
        }),
      },
      {
        label: 'non-plain resolved params (Date)',
        context: { params: Promise.resolve(new Date()) },
      },
      {
        label: 'non-plain resolved params (Map)',
        context: { params: Promise.resolve(new Map([['slug', SAMPLE_SLUG]])) },
      },
      {
        label: 'non-plain resolved params (Array)',
        context: { params: Promise.resolve([SAMPLE_SLUG]) },
      },
      {
        label: 'non-plain resolved params (class instance)',
        context: { params: Promise.resolve(new CustomParams()) },
      },
      {
        label: 'prototype-inherited slug',
        context: {
          params: Promise.resolve(Object.create({ slug: SAMPLE_SLUG })),
        },
      },
      {
        label: 'revoked Proxy resolved params',
        context: { params: Promise.resolve(makeRevokedProxy()) },
      },
      {
        label: 'own __proto__ on resolved params',
        context: {
          params: Promise.resolve(
            Object.defineProperty({ slug: SAMPLE_SLUG }, '__proto__', {
              value: {},
              enumerable: true,
            })
          ),
        },
      },
      {
        label: 'own constructor on resolved params',
        context: {
          params: Promise.resolve({
            slug: SAMPLE_SLUG,
            constructor: 'tampered',
          }),
        },
      },
      {
        label: 'throwing slug getter',
        context: {
          params: Promise.resolve(
            Object.defineProperty({}, 'slug', {
              enumerable: true,
              get() {
                throw new Error('sensitive slug getter error');
              },
            })
          ),
        },
      },
      { label: 'null byte in slug', context: makeContext('fptshop\0com') },
      { label: 'CR in slug', context: makeContext('fptshop\rcom') },
      { label: 'LF in slug', context: makeContext('fptshop\ncom') },
      { label: 'leading LF in slug', context: makeContext('\nfptshop') },
      { label: 'tab in slug', context: makeContext('fptshop\tcom') },
      { label: 'DEL control char', context: makeContext('fptshop\x7fcom') },
      { label: 'C1 control char', context: makeContext('fptshop\u0085com') },
      { label: 'lone high surrogate', context: makeContext('fptshop\uD800') },
      { label: 'lone low surrogate', context: makeContext('fptshop\uDC00') },
      {
        label: 'reversed surrogate pair',
        context: makeContext('fptshop\uDC00\uD800'),
      },
      { label: 'embedded ASCII space', context: makeContext('fptshop com') },
      { label: 'embedded NBSP', context: makeContext('fptshop\u00A0com') },
      { label: 'leading NBSP', context: makeContext('\u00A0fptshop') },
      { label: 'embedded em space', context: makeContext('fptshop\u2003com') },
      {
        label: 'embedded ideographic space',
        context: makeContext('fptshop\u3000com'),
      },
      {
        label: 'embedded line separator',
        context: makeContext('fptshop\u2028com'),
      },
      {
        label: 'leading line separator',
        context: makeContext('\u2028fptshop'),
      },
      {
        label: 'embedded paragraph separator',
        context: makeContext('fptshop\u2029com'),
      },
      { label: 'leading BOM', context: makeContext('\uFEFFfptshop') },
      { label: 'embedded BOM', context: makeContext('fptshop\uFEFFcom') },
      { label: 'empty string', context: makeContext('') },
      { label: 'spaces only', context: makeContext('   ') },
      { label: '256 chars over limit', context: makeContext('a'.repeat(256)) },
      {
        label: 'excessive outer whitespace DoS',
        context: makeContext(`${' '.repeat(1025)}fptshop`),
      },
    ];

    for (const tc of rejectedContexts) {
      let serviceCalled = false;
      await withStubbedRouteDeps(
        {
          businesses: {
            getPublicBusinessDetailResult: async () => {
              serviceCalled = true;
              return { status: 'ok', detail: makeValidDetail() };
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeGetRequest(SAMPLE_SLUG),
            tc.context as { params: Promise<{ slug: string }> }
          );
          assert.equal(res.status, 400, `${tc.label}: expected 400`);
          assertNoStoreSecurityHeaders(res, tc.label);
          assert.equal(
            serviceCalled,
            false,
            `${tc.label}: rejected slug must not invoke service`
          );
          const body = (await res.json()) as { ok: boolean; code?: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INVALID_SLUG');
        }
      );
    }

    // Valid slugs <= 255 chars (including domain, percent-encoded dot, exact 255, outer ASCII spaces, null-proto params) remain accepted.
    const nullProtoParams = Object.create(null) as { slug: string };
    nullProtoParams.slug = SAMPLE_SLUG;
    const acceptedCases: Array<{
      label: string;
      context: { params: Promise<{ slug: string }> };
      expectedSlug: string;
    }> = [
      {
        label: 'standard slug',
        context: makeContext('fptshop-com-vn'),
        expectedSlug: 'fptshop-com-vn',
      },
      {
        label: 'domain slug',
        context: makeContext('fptshop.com.vn'),
        expectedSlug: 'fptshop.com.vn',
      },
      {
        label: 'percent-encoded domain',
        context: makeContext('fptshop%2Ecom%2Evn'),
        expectedSlug: 'fptshop%2Ecom%2Evn',
      },
      {
        label: 'exact 255 char slug',
        context: makeContext('a'.repeat(255)),
        expectedSlug: 'a'.repeat(255),
      },
      {
        label: 'outer ASCII spaces trimmed',
        context: makeContext('  fptshop-com-vn  '),
        expectedSlug: 'fptshop-com-vn',
      },
      {
        label: 'null-prototype resolved params',
        context: { params: Promise.resolve(nullProtoParams) },
        expectedSlug: SAMPLE_SLUG,
      },
    ];

    for (const tc of acceptedCases) {
      let receivedSlug: string | null = null;
      await withStubbedRouteDeps(
        {
          businesses: {
            getPublicBusinessDetailResult: async (slug: string) => {
              receivedSlug = slug;
              return { status: 'ok', detail: makeValidDetail() };
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest(SAMPLE_SLUG), tc.context);
          assert.equal(res.status, 200, tc.label);
          assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
          assertBaseSecurityHeaders(res, tc.label);
          assert.equal(receivedSlug, tc.expectedSlug, tc.label);
        }
      );
    }
  });

  it('guards result.detail against non-plain objects, throwing getters, prototype keys, non-finite numbers, cycles, and lone surrogates', async () => {
    class FakeDetailClass {
      business = makeValidDetail().business;
      listings = [];
    }

    const cyclicDetail = makeValidDetail();
    (cyclicDetail.business as Record<string, unknown>).self =
      cyclicDetail.business;

    const sparseListings: unknown[] = [];
    sparseListings.length = 1;

    const extraPropListings = Object.assign([], { extra: 'bad' });

    const deepNested: Record<string, unknown> = { leaf: 'ok' };
    let cursor: Record<string, unknown> = deepNested;
    for (let i = 0; i < 12; i += 1) {
      const next: Record<string, unknown> = {};
      cursor.nested = next;
      cursor = next;
    }

    const detailWithThrowingNestedGetter = makeValidDetail();
    Object.defineProperty(
      detailWithThrowingNestedGetter.business as object,
      'description',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive nested detail getter error');
        },
      }
    );

    const detailWithThrowingListingIndex = makeValidDetail();
    Object.defineProperty(
      detailWithThrowingListingIndex.listings as unknown[],
      '0',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive listing index getter error');
        },
      }
    );

    const detailWithNonEnumerableProtoKey = makeValidDetail();
    Object.defineProperty(
      detailWithNonEnumerableProtoKey.business as object,
      '__proto__',
      { value: {}, enumerable: false, configurable: true }
    );

    const detailWithNonEnumerableToJson = makeValidDetail();
    Object.defineProperty(
      detailWithNonEnumerableToJson.business as object,
      'toJSON',
      { value: () => ({ pwned: true }), enumerable: false, configurable: true }
    );

    const detailWithSurrogateKey = makeValidDetail();
    (detailWithSurrogateKey.business as Record<string, unknown>)[
      'bad\uD800key'
    ] = 'x';

    const hostileDetails: Array<{ label: string; detail: unknown }> = [
      { label: 'null detail', detail: null },
      { label: 'undefined detail', detail: undefined },
      { label: 'primitive detail', detail: 'bad' },
      { label: 'array detail', detail: [] },
      { label: 'Date detail', detail: new Date() },
      { label: 'Map detail', detail: new Map() },
      { label: 'class detail', detail: new FakeDetailClass() },
      { label: 'revoked Proxy detail', detail: makeRevokedProxy() },
      {
        label: 'missing business',
        detail: { listings: [] },
      },
      {
        label: 'missing listings',
        detail: { business: makeValidDetail().business },
      },
      {
        label: 'non-plain business (Date)',
        detail: makeValidDetail({ business: new Date() }),
      },
      {
        label: 'empty business.id',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            id: '   ',
          },
        }),
      },
      {
        label: 'control char in business.slug',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            slug: 'fpt\nshop',
          },
        }),
      },
      {
        label: 'non-object entry in listings',
        detail: makeValidDetail({ listings: [null] }),
      },
      {
        label: 'throwing nested business getter',
        detail: detailWithThrowingNestedGetter,
      },
      {
        label: 'throwing listing array index getter',
        detail: detailWithThrowingListingIndex,
      },
      {
        label: 'enumerable __proto__ in business',
        detail: makeValidDetail({
          business: Object.defineProperty(
            { ...(makeValidDetail().business as Record<string, unknown>) },
            '__proto__',
            { value: {}, enumerable: true, configurable: true }
          ),
        }),
      },
      {
        label: 'non-enumerable __proto__ in business',
        detail: detailWithNonEnumerableProtoKey,
      },
      {
        label: 'own constructor key in listing',
        detail: makeValidDetail({
          listings: [
            {
              ...(makeValidDetail().listings as Record<string, unknown>[])[0],
              constructor: 'bad',
            },
          ],
        }),
      },
      {
        label: 'mixed-case CONSTRUCTOR key in business',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            CONSTRUCTOR: 'bad',
          },
        }),
      },
      {
        label: 'own prototype key in business',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            prototype: 'bad',
          },
        }),
      },
      {
        label: 'own toJSON on detail',
        detail: makeValidDetail({ toJSON: () => ({ hacked: true }) }),
      },
      {
        label: 'non-enumerable toJSON on business',
        detail: detailWithNonEnumerableToJson,
      },
      {
        label: 'NaN number in business',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            approved_listing_count: Number.NaN,
          },
        }),
      },
      {
        label: 'Infinity in listing rating',
        detail: makeValidDetail({
          listings: [
            {
              ...(makeValidDetail().listings as Record<string, unknown>[])[0],
              average_rating: Number.POSITIVE_INFINITY,
            },
          ],
        }),
      },
      {
        label: 'negative Infinity in listing price',
        detail: makeValidDetail({
          listings: [
            {
              ...(makeValidDetail().listings as Record<string, unknown>[])[0],
              price_vnd: Number.NEGATIVE_INFINITY,
            },
          ],
        }),
      },
      {
        label: 'lone high surrogate in business name',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            name: 'FPT Shop \uD800',
          },
        }),
      },
      {
        label: 'lone low surrogate in listing title',
        detail: makeValidDetail({
          listings: [
            {
              ...(makeValidDetail().listings as Record<string, unknown>[])[0],
              title: 'Phone \uDC00',
            },
          ],
        }),
      },
      {
        label: 'lone surrogate in object key',
        detail: detailWithSurrogateKey,
      },
      {
        label: 'cyclic business reference',
        detail: cyclicDetail,
      },
      {
        label: 'sparse listings array',
        detail: makeValidDetail({ listings: sparseListings }),
      },
      {
        label: 'listings array with extra property',
        detail: makeValidDetail({ listings: extraPropListings }),
      },
      {
        label: 'BigInt value',
        detail: makeValidDetail({
          listings: [
            {
              ...(makeValidDetail().listings as Record<string, unknown>[])[0],
              price_vnd: BigInt(100),
            },
          ],
        }),
      },
      {
        label: 'Function value',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            extra: () => 'x',
          },
        }),
      },
      {
        label: 'Symbol value',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            extra: Symbol('x'),
          },
        }),
      },
      {
        label: 'nested Date instance',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            created_at: new Date(),
          },
        }),
      },
      {
        label: 'excessive nesting depth',
        detail: makeValidDetail({
          business: {
            ...(makeValidDetail().business as Record<string, unknown>),
            extra: deepNested,
          },
        }),
      },
    ];

    for (const tc of hostileDetails) {
      let publicCacheRequested = false;
      const realBusinesses = require('@/server/rate/businesses') as {
        buildBusinessApiResponseHeaders: (
          request: NextRequest,
          methods: string,
          options?: { readonly publicCache?: boolean }
        ) => unknown;
      };

      await withStubbedRouteDeps(
        {
          businesses: {
            getPublicBusinessDetailResult: async () => ({
              status: 'ok',
              detail: tc.detail,
            }),
            buildBusinessApiResponseHeaders: (
              req: NextRequest,
              methods: string,
              opts?: { readonly publicCache?: boolean }
            ) => {
              if (opts?.publicCache === true) {
                publicCacheRequested = true;
              }
              return realBusinesses.buildBusinessApiResponseHeaders(
                req,
                methods,
                opts
              );
            },
          },
        },
        async (route) => {
          const res = await route.GET(
            makeGetRequest(SAMPLE_SLUG),
            makeContext()
          );
          assert.equal(res.status, 500, `${tc.label}: expected 500`);
          assertNoStoreSecurityHeaders(res, tc.label);
          assert.equal(
            publicCacheRequested,
            false,
            `${tc.label}: hostile detail must never request publicCache`
          );
          const body = (await res.json()) as { ok: boolean; code?: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INTERNAL_ERROR');
          assert.ok(!JSON.stringify(body).includes('sensitive'));
        }
      );
    }

    // Stateful TOCTOU getter is read at most once (cloned to plain data), -0 is normalized to 0,
    // and valid UTF-16 surrogate pairs (emoji) are preserved.
    let getterReads = 0;
    const toctouDetail = makeValidDetail();
    const bizObj = toctouDetail.business as Record<string, unknown>;
    bizObj.approved_listing_count = -0;
    Object.defineProperty(bizObj, 'description', {
      enumerable: true,
      configurable: true,
      get() {
        getterReads += 1;
        if (getterReads > 1) {
          throw new Error('TOCTOU second read must not happen');
        }
        return 'Verified shop \uD83D\uDE80';
      },
    });

    await withStubbedRouteDeps(
      {
        businesses: {
          getPublicBusinessDetailResult: async () => ({
            status: 'ok',
            detail: toctouDetail,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(makeGetRequest(SAMPLE_SLUG), makeContext());
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assertBaseSecurityHeaders(res, 'TOCTOU single-read clone');
        assert.equal(getterReads, 1, 'getter must be read at most once');
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            business: {
              description: string;
              approved_listing_count: number;
            };
          };
        };
        assert.equal(body.ok, true);
        assert.equal(
          body.data.business.description,
          'Verified shop \uD83D\uDE80'
        );
        assert.equal(
          Object.is(body.data.business.approved_listing_count, 0),
          true
        );
      }
    );
  });
});
