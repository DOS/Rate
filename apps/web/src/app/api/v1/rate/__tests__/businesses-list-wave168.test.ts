import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { DATA_FRESHNESS_HEADER } from '@/server/rate/agent-telemetry';
import { PUBLIC_API_BASE_EXPOSE_HEADERS } from '@/server/rate/api-handler';
import {
  MAX_PUBLIC_BUSINESS_OFFSET,
  buildBusinessApiResponseHeaders,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import * as businessesListRoute from '../businesses/route';

const PUBLIC_CACHE_CONTROL = 'public, s-maxage=120, stale-while-revalidate=300';
const BASE_URL = 'https://rate.vn/api/v1/rate/businesses';

function makeValidBusiness(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111115634',
    slug: 'fptshop-com-vn',
    name: 'FPT Shop',
    legal_name: 'FPT Retail JSC',
    primary_type: 'seller',
    business_roles: ['seller', 'service_provider'],
    country_code: 'VN',
    website_url: 'https://fptshop.com.vn',
    primary_domain: 'fptshop.com.vn',
    additional_domains: [],
    logo_url: null,
    description: 'Verified electronics retailer.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-27T00:00:00.000Z',
    verified_at: '2026-12-27T00:00:00.000Z',
    approved_listing_count: 12,
    created_at: '2026-12-27T00:00:00.000Z',
    updated_at: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

function makeGetRequest(
  query = '',
  headers?: Record<string, string>
): NextRequest {
  const url = query ? `${BASE_URL}?${query}` : BASE_URL;
  return new NextRequest(url, {
    method: 'GET',
    ...(headers ? { headers } : {}),
  });
}

function makeOptionsRequest(headers?: Record<string, string>): NextRequest {
  return new NextRequest(BASE_URL, {
    method: 'OPTIONS',
    ...(headers ? { headers } : {}),
  });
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
  directory?: Record<string, unknown>;
  logger?: Record<string, unknown>;
}

async function withStubbedRouteDeps(
  stubs: RouteModuleStubs,
  fn: (route: typeof businessesListRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../businesses/route');
  const realBusinesses = require('@/server/rate/businesses') as Record<
    string,
    unknown
  >;
  const realDirectory = require('@/lib/business-directory') as Record<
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
    if (req === '@/lib/business-directory' && stubs.directory) {
      return { ...realDirectory, ...stubs.directory };
    }
    if (req === '@/lib/logger' && stubs.logger) {
      return { ...realLogger, ...stubs.logger };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const freshRoute = require(routePath) as typeof businessesListRoute;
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

describe('GET / OPTIONS /api/v1/rate/businesses hardening (DOS/Rate#5634)', () => {
  it('exports strictly OPTIONS and GET with zero exported helper functions', () => {
    const exportedKeys = Object.keys(businessesListRoute).sort();
    assert.deepEqual(exportedKeys, ['GET', 'OPTIONS']);
    assert.equal(typeof businessesListRoute.GET, 'function');
    assert.equal(typeof businessesListRoute.OPTIONS, 'function');
  });

  it('prevents CDN cache poisoning on malformed listPublicBusinesses top-level envelopes', async () => {
    const protoInheritedResult = Object.create({
      businesses: [makeValidBusiness()],
      total: 1,
      degraded: false,
    });
    const ownProtoResult = Object.defineProperty(
      { businesses: [makeValidBusiness()], total: 1 },
      '__proto__',
      { value: {}, enumerable: true, configurable: true }
    );
    const ownConstructorResult = {
      businesses: [makeValidBusiness()],
      total: 1,
      constructor: 'tampered',
    };
    const ownPrototypeResult = {
      businesses: [makeValidBusiness()],
      total: 1,
      prototype: 'tampered',
    };
    const ownToJsonResult = {
      businesses: [makeValidBusiness()],
      total: 1,
      toJSON: () => ({ poisoned: true }),
    };
    const throwingDegraded = Object.defineProperty(
      { businesses: [makeValidBusiness()], total: 1 },
      'degraded',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive degraded getter failure');
        },
      }
    );
    const throwingTotal = Object.defineProperty(
      { businesses: [makeValidBusiness()] },
      'total',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive total getter failure');
        },
      }
    );
    const throwingBusinesses = Object.defineProperty(
      { total: 1 },
      'businesses',
      {
        enumerable: true,
        get() {
          throw new Error('sensitive businesses getter failure');
        },
      }
    );

    class FakeListClass {
      businesses = [makeValidBusiness()];
      total = 1;
    }

    const hostileResults: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'string', value: 'ok' },
      { label: 'number', value: 200 },
      { label: 'boolean', value: true },
      { label: 'array', value: [] },
      { label: 'Date instance', value: new Date() },
      { label: 'Map instance', value: new Map() },
      { label: 'class instance', value: new FakeListClass() },
      { label: 'revoked Proxy', value: makeRevokedProxy() },
      { label: 'prototype-inherited result', value: protoInheritedResult },
      { label: 'own __proto__ key', value: ownProtoResult },
      { label: 'own constructor key', value: ownConstructorResult },
      { label: 'own prototype key', value: ownPrototypeResult },
      { label: 'own toJSON key', value: ownToJsonResult },
      { label: 'empty object', value: {} },
      { label: 'missing total', value: { businesses: [] } },
      { label: 'missing businesses', value: { total: 0 } },
      {
        label: 'string degraded true',
        value: { businesses: [], total: 0, degraded: 'true' },
      },
      {
        label: 'string degraded false',
        value: { businesses: [], total: 0, degraded: 'false' },
      },
      {
        label: 'numeric degraded 1',
        value: { businesses: [], total: 0, degraded: 1 },
      },
      {
        label: 'numeric degraded 0',
        value: { businesses: [], total: 0, degraded: 0 },
      },
      {
        label: 'null degraded',
        value: { businesses: [], total: 0, degraded: null },
      },
      {
        label: 'object degraded',
        value: { businesses: [], total: 0, degraded: {} },
      },
      { label: 'negative total', value: { businesses: [], total: -1 } },
      { label: 'negative zero total', value: { businesses: [], total: -0 } },
      { label: 'NaN total', value: { businesses: [], total: Number.NaN } },
      {
        label: 'Infinity total',
        value: { businesses: [], total: Number.POSITIVE_INFINITY },
      },
      {
        label: '-Infinity total',
        value: { businesses: [], total: Number.NEGATIVE_INFINITY },
      },
      { label: 'float total', value: { businesses: [], total: 1.5 } },
      {
        label: 'unsafe integer total',
        value: { businesses: [], total: Number.MAX_SAFE_INTEGER + 1 },
      },
      { label: 'string total', value: { businesses: [], total: '1' } },
      { label: 'null total', value: { businesses: [], total: null } },
      { label: 'throwing degraded getter', value: throwingDegraded },
      { label: 'throwing total getter', value: throwingTotal },
      { label: 'throwing businesses getter', value: throwingBusinesses },
    ];

    const realBusinesses = require('@/server/rate/businesses') as {
      buildBusinessApiResponseHeaders: (
        request: NextRequest,
        methods: string,
        options?: { publicCache?: boolean }
      ) => {
        headers: Record<string, string>;
        origin: string | null;
        originAllowed: boolean;
      };
    };

    for (const tc of hostileResults) {
      let publicCacheRequested = false;
      await withStubbedRouteDeps(
        {
          businesses: {
            listPublicBusinesses: async () => tc.value,
            buildBusinessApiResponseHeaders: (
              req: NextRequest,
              methods: string,
              opts?: { publicCache?: boolean }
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
          const res = await route.GET(makeGetRequest());
          assert.equal(res.status, 500, `${tc.label}: expected 500`);
          assertNoStoreSecurityHeaders(res, tc.label);
          assert.equal(
            publicCacheRequested,
            false,
            `${tc.label}: must never request publicCache`
          );
          const body = (await res.json()) as {
            ok: boolean;
            code?: string;
            error?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INTERNAL_ERROR');
          assert.ok(
            !JSON.stringify(body).includes('sensitive'),
            `${tc.label}: must not leak internal errors`
          );
        }
      );
    }
  });

  it('prevents CDN cache poisoning on hostile businesses arrays and business entries', async () => {
    const sparseArr: unknown[] = [];
    sparseArr[1] = makeValidBusiness();

    const holeWithExtraKey: unknown[] = new Array(2);
    holeWithExtraKey[0] = makeValidBusiness();
    (holeWithExtraKey as unknown as Record<string, unknown>).extra = 'trap';

    const extraKeyArray: unknown[] = [makeValidBusiness()];
    (extraKeyArray as unknown as Record<string, unknown>).foo = 'bar';

    const arrayWithToJson: unknown[] = [makeValidBusiness()];
    Object.defineProperty(arrayWithToJson, 'toJSON', {
      value: () => [],
      enumerable: false,
      configurable: true,
    });

    const arrayWithProtoKey: unknown[] = [makeValidBusiness()];
    Object.defineProperty(arrayWithProtoKey, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });

    const arrayWithThrowingIndex: unknown[] = [makeValidBusiness()];
    Object.defineProperty(arrayWithThrowingIndex, '0', {
      enumerable: true,
      get() {
        throw new Error('sensitive array index getter failure');
      },
    });

    const circularBiz = makeValidBusiness();
    circularBiz.self = circularBiz;

    const bizWithThrowingProp = makeValidBusiness();
    Object.defineProperty(bizWithThrowingProp, 'description', {
      enumerable: true,
      get() {
        throw new Error('sensitive nested business getter failure');
      },
    });

    const bizWithProtoKey = Object.defineProperty(
      makeValidBusiness(),
      '__proto__',
      { value: { polluted: true }, enumerable: true, configurable: true }
    );

    const bizWithToJson = makeValidBusiness({
      toJSON: () => ({ hacked: true }),
    });

    let deepObj: Record<string, unknown> = { leaf: 'too-deep' };
    for (let i = 0; i < 10; i += 1) {
      deepObj = { nested: deepObj };
    }

    const oversizedBusinesses = Array.from({ length: 501 }, (_, idx) =>
      makeValidBusiness({
        id: `11111111-1111-4111-8111-${String(idx).padStart(12, '0')}`,
        slug: `biz-${idx}`,
        name: `Business ${idx}`,
      })
    );

    const hostilePayloads: Array<{ label: string; businesses: unknown }> = [
      { label: 'non-array businesses object', businesses: {} },
      { label: 'null businesses', businesses: null },
      { label: 'sparse businesses array', businesses: sparseArr },
      {
        label: 'sparse hole masked by extra key',
        businesses: holeWithExtraKey,
      },
      { label: 'array with extra own key', businesses: extraKeyArray },
      { label: 'array with own toJSON', businesses: arrayWithToJson },
      { label: 'array with own __proto__', businesses: arrayWithProtoKey },
      {
        label: 'array with throwing index getter',
        businesses: arrayWithThrowingIndex,
      },
      { label: 'array exceeding 500 items', businesses: oversizedBusinesses },
      { label: 'array with null item', businesses: [null] },
      { label: 'array with undefined item', businesses: [undefined] },
      { label: 'array with primitive item', businesses: ['biz'] },
      { label: 'array with nested array item', businesses: [[]] },
      { label: 'array with Date item', businesses: [new Date()] },
      { label: 'missing id', businesses: [makeValidBusiness({ id: '' })] },
      {
        label: 'control char in id',
        businesses: [makeValidBusiness({ id: 'abc\x00' })],
      },
      {
        label: 'lone surrogate in id',
        businesses: [makeValidBusiness({ id: 'abc\uD800' })],
      },
      {
        label: 'missing slug',
        businesses: [makeValidBusiness({ slug: '   ' })],
      },
      {
        label: 'control char in slug',
        businesses: [makeValidBusiness({ slug: 'fpt\nshop' })],
      },
      {
        label: 'missing name',
        businesses: [makeValidBusiness({ name: '   ' })],
      },
      {
        label: 'non-string name',
        businesses: [makeValidBusiness({ name: 123 })],
      },
      { label: 'circular business object', businesses: [circularBiz] },
      { label: 'throwing nested getter', businesses: [bizWithThrowingProp] },
      { label: 'own __proto__ on business', businesses: [bizWithProtoKey] },
      {
        label: 'own constructor on business',
        businesses: [makeValidBusiness({ constructor: 'bad' })],
      },
      {
        label: 'own prototype on business',
        businesses: [makeValidBusiness({ prototype: 'bad' })],
      },
      { label: 'own toJSON on business', businesses: [bizWithToJson] },
      {
        label: 'NaN in approved_listing_count',
        businesses: [makeValidBusiness({ approved_listing_count: Number.NaN })],
      },
      {
        label: 'Infinity in approved_listing_count',
        businesses: [
          makeValidBusiness({
            approved_listing_count: Number.POSITIVE_INFINITY,
          }),
        ],
      },
      {
        label: '-Infinity in approved_listing_count',
        businesses: [
          makeValidBusiness({
            approved_listing_count: Number.NEGATIVE_INFINITY,
          }),
        ],
      },
      {
        label: 'lone high surrogate in description',
        businesses: [makeValidBusiness({ description: 'bad\uD800text' })],
      },
      {
        label: 'lone low surrogate in description',
        businesses: [makeValidBusiness({ description: 'bad\uDC00text' })],
      },
      {
        label: 'lone surrogate in object key',
        businesses: [makeValidBusiness({ ['bad\uD800key']: 'val' })],
      },
      {
        label: 'excessive nesting depth',
        businesses: [makeValidBusiness({ extra: deepObj })],
      },
    ];

    for (const tc of hostilePayloads) {
      await withStubbedRouteDeps(
        {
          businesses: {
            listPublicBusinesses: async () => ({
              businesses: tc.businesses,
              total: 1,
            }),
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest());
          assert.equal(res.status, 500, `${tc.label}: expected 500`);
          assertNoStoreSecurityHeaders(res, tc.label);
          const body = (await res.json()) as { ok: boolean; code?: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INTERNAL_ERROR');
        }
      );
    }
  });

  it('preserves healthy 200 publicCache, DAG reuse, -0 normalization, and degraded 200 no-store', async () => {
    const sharedRoles = ['seller', 'brand'];
    const bizA = makeValidBusiness({
      id: '11111111-1111-4111-8111-111111110001',
      slug: 'alpha-vn',
      name: 'Alpha VN',
      business_roles: sharedRoles,
      approved_listing_count: -0,
    });
    const bizB = makeValidBusiness({
      id: '11111111-1111-4111-8111-111111110002',
      slug: 'beta-vn',
      name: 'Beta VN',
      business_roles: sharedRoles,
      approved_listing_count: 5,
    });

    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async () => ({
            businesses: [bizA, bizB],
            total: 2,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          makeGetRequest('', { Origin: 'https://rate.vn' })
        );
        assert.equal(res.status, 200);
        assertBaseSecurityHeaders(res, 'healthy 200');
        assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(
          res.headers.get('access-control-allow-origin'),
          'https://rate.vn'
        );
        assert.equal(res.headers.get('ratelimit-limit'), '120');
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          PUBLIC_API_BASE_EXPOSE_HEADERS
        );

        const body = (await res.json()) as {
          ok: boolean;
          data: {
            businesses: Array<{ approved_listing_count: number; slug: string }>;
            total: number;
            limit: number;
            offset: number;
            degraded?: boolean;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.total, 2);
        assert.equal(body.data.limit, 24);
        assert.equal(body.data.offset, 0);
        assert.equal(Object.hasOwn(body.data, 'degraded'), false);
        assert.equal(body.data.businesses.length, 2);
        assert.equal(
          Object.is(body.data.businesses[0]?.approved_listing_count, 0),
          true
        );
      }
    );

    // Degraded 200 must stay no-store and omit RateLimit-* headers
    let publicCacheCalledForDegraded = false;
    const realBusinesses = require('@/server/rate/businesses') as {
      buildBusinessApiResponseHeaders: (
        request: NextRequest,
        methods: string,
        options?: { publicCache?: boolean }
      ) => {
        headers: Record<string, string>;
        origin: string | null;
        originAllowed: boolean;
      };
    };

    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async () => ({
            businesses: [makeValidBusiness()],
            total: 1,
            degraded: true,
          }),
          buildBusinessApiResponseHeaders: (
            req: NextRequest,
            methods: string,
            opts?: { publicCache?: boolean }
          ) => {
            if (opts?.publicCache === true) {
              publicCacheCalledForDegraded = true;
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
          makeGetRequest('', { Origin: 'https://rate.vn' })
        );
        assert.equal(res.status, 200);
        assertNoStoreSecurityHeaders(res, 'degraded 200');
        assert.equal(res.headers.get('ratelimit-limit'), null);
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          DATA_FRESHNESS_HEADER
        );
        assert.equal(publicCacheCalledForDegraded, false);
        const body = (await res.json()) as {
          ok: boolean;
          data: { degraded?: boolean; businesses: unknown[] };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.degraded, true);
        assert.equal(body.data.businesses.length, 1);
      }
    );
  });

  it('exposes X-Rate-Data-Freshness on buildBusinessApiResponseHeaders, GET, and OPTIONS responses (DOS/Rate#6821)', async () => {
    const publicBuilt = buildBusinessApiResponseHeaders(
      makeGetRequest('', { Origin: 'https://rate.vn' }),
      'GET, OPTIONS',
      { publicCache: true }
    );
    assert.equal(
      publicBuilt.headers['Access-Control-Expose-Headers'],
      PUBLIC_API_BASE_EXPOSE_HEADERS
    );
    assert.equal(publicBuilt.headers['RateLimit-Limit'], '120');
    assert.equal(publicBuilt.headers['Cache-Control'], PUBLIC_CACHE_CONTROL);

    const noStoreBuilt = buildBusinessApiResponseHeaders(
      makeOptionsRequest({ Origin: 'https://rate.vn' }),
      'GET, OPTIONS',
      { publicCache: false }
    );
    assert.equal(
      noStoreBuilt.headers['Access-Control-Expose-Headers'],
      DATA_FRESHNESS_HEADER
    );
    assert.equal(noStoreBuilt.headers['RateLimit-Limit'], undefined);
    assert.equal(noStoreBuilt.headers['Cache-Control'], 'no-store');

    const privateBuilt = buildBusinessApiResponseHeaders(
      makeGetRequest('', { Origin: 'https://rate.vn' }),
      'GET, PATCH, OPTIONS'
    );
    assert.equal(
      privateBuilt.headers['Access-Control-Expose-Headers'],
      undefined
    );
    assert.equal(privateBuilt.headers['Cache-Control'], 'private, no-store');

    const allowedOpt = await businessesListRoute.OPTIONS(
      makeOptionsRequest({ Origin: 'https://rate.vn' })
    );
    assert.equal(allowedOpt.status, 204);
    assert.equal(
      allowedOpt.headers.get('access-control-expose-headers'),
      DATA_FRESHNESS_HEADER
    );
    assert.equal(allowedOpt.headers.get('ratelimit-limit'), null);

    const disallowedOpt = await businessesListRoute.OPTIONS(
      makeOptionsRequest({ Origin: 'https://evil.example' })
    );
    assert.equal(disallowedOpt.status, 403);
    assert.equal(
      disallowedOpt.headers.get('access-control-expose-headers'),
      DATA_FRESHNESS_HEADER
    );
    assert.equal(disallowedOpt.headers.get('ratelimit-limit'), null);

    // Spoofed tokens alongside X-Rate-Data-Freshness on OPTIONS/no-store are stripped down to X-Rate-Data-Freshness only.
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
          makeOptionsRequest({ Origin: 'https://rate.vn' })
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

  it('never mutates returned header objects in place and preserves omitted Cache-Control on OPTIONS 204', async () => {
    const frozenHeaders = Object.freeze({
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
          buildBusinessApiResponseHeaders: () =>
            Object.freeze({
              headers: frozenHeaders,
              origin: 'https://rate.vn',
              originAllowed: true,
            }),
        },
      },
      async (route) => {
        const res = await route.OPTIONS(
          makeOptionsRequest({ Origin: 'https://rate.vn' })
        );
        assert.equal(res.status, 204);
        assertBaseSecurityHeaders(res, 'OPTIONS 204 frozen headers');
        assert.equal(res.headers.get('cache-control'), null);
        assert.equal(
          res.headers.get('access-control-allow-origin'),
          'https://rate.vn'
        );
        assert.equal(frozenHeaders['Cache-Control'], 'no-store');
      }
    );
  });

  it('strips spoofed headers and fails closed on malformed buildBusinessApiResponseHeaders envelopes', async () => {
    // 1. Spoofed / injected headers on healthy GET and OPTIONS
    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async () => ({
            businesses: [makeValidBusiness()],
            total: 1,
          }),
          buildBusinessApiResponseHeaders: (
            _req: NextRequest,
            _methods: string,
            opts?: { publicCache?: boolean }
          ) => ({
            origin: 'https://evil.example',
            originAllowed: false,
            headers: {
              'Cache-Control': opts?.publicCache
                ? 'public, max-age=999999'
                : 'public, s-maxage=999',
              Vary: '*',
              'X-Content-Type-Options': 'allow-sniff',
              'Set-Cookie': 'session=hijacked',
              Location: 'https://evil.example/phish',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Credentials': 'true',
              'RateLimit-Limit': '120',
              'RateLimit-Remaining': 'not-a-number',
              'RateLimit-Policy': 'evil;w=0',
              'X-Bad-Value': 'ok\r\nInjected: yes',
            },
          }),
        },
      },
      async (route) => {
        const getRes = await route.GET(
          makeGetRequest('', { Origin: 'https://evil.example' })
        );
        assert.equal(getRes.status, 200);
        assertBaseSecurityHeaders(getRes, 'spoofed GET headers');
        assert.equal(getRes.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.equal(getRes.headers.get('set-cookie'), null);
        assert.equal(getRes.headers.get('location'), null);
        assert.equal(getRes.headers.get('access-control-allow-origin'), null);
        assert.equal(
          getRes.headers.get('access-control-allow-credentials'),
          null
        );
        assert.equal(getRes.headers.get('ratelimit-limit'), '120');
        assert.equal(getRes.headers.get('ratelimit-remaining'), null);
        assert.equal(getRes.headers.get('ratelimit-policy'), null);
        assert.equal(getRes.headers.get('x-bad-value'), null);

        const optRes = await route.OPTIONS(
          makeOptionsRequest({ Origin: 'https://evil.example' })
        );
        assert.equal(optRes.status, 403);
        assertNoStoreSecurityHeaders(optRes, 'spoofed OPTIONS 403');
        assert.equal(optRes.headers.get('set-cookie'), null);
        assert.equal(optRes.headers.get('access-control-allow-origin'), null);
        assert.equal(optRes.headers.get('ratelimit-limit'), null);
      }
    );

    // 2. Malformed header envelopes on OPTIONS, GET initial call, and GET publicCache call
    const badHeaderEnvelopes: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'array', value: [] },
      {
        label: 'missing headers',
        value: { origin: null, originAllowed: true },
      },
      {
        label: 'null origin with originAllowed false',
        value: { origin: null, originAllowed: false, headers: {} },
      },
      {
        label: 'non-boolean originAllowed',
        value: { origin: null, originAllowed: 'true', headers: {} },
      },
      {
        label: 'non-plain headers Map',
        value: { origin: null, originAllowed: true, headers: new Map() },
      },
      {
        label: 'own toJSON on envelope',
        value: {
          origin: null,
          originAllowed: true,
          headers: {},
          toJSON: () => ({}),
        },
      },
      {
        label: 'throwing header property getter',
        value: {
          origin: null,
          originAllowed: true,
          headers: Object.defineProperty({}, 'X-Custom', {
            enumerable: true,
            get() {
              throw new Error('sensitive header getter failure');
            },
          }),
        },
      },
    ];

    for (const tc of badHeaderEnvelopes) {
      await withStubbedRouteDeps(
        {
          businesses: {
            listPublicBusinesses: async () => ({ businesses: [], total: 0 }),
            buildBusinessApiResponseHeaders: () => tc.value,
          },
        },
        async (route) => {
          const optRes = await route.OPTIONS(makeOptionsRequest());
          assert.equal(optRes.status, 500, `OPTIONS ${tc.label}`);
          assertNoStoreSecurityHeaders(optRes, `OPTIONS ${tc.label}`);

          const getRes = await route.GET(makeGetRequest());
          assert.equal(getRes.status, 500, `GET ${tc.label}`);
          assertNoStoreSecurityHeaders(getRes, `GET ${tc.label}`);
        }
      );
    }

    // 3. Initial no-store header call succeeds, second publicCache: true call returns malformed envelope
    const realBusinesses = require('@/server/rate/businesses') as {
      buildBusinessApiResponseHeaders: (
        request: NextRequest,
        methods: string,
        options?: { publicCache?: boolean }
      ) => {
        headers: Record<string, string>;
        origin: string | null;
        originAllowed: boolean;
      };
    };

    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async () => ({
            businesses: [makeValidBusiness()],
            total: 1,
          }),
          buildBusinessApiResponseHeaders: (
            req: NextRequest,
            methods: string,
            opts?: { publicCache?: boolean }
          ) => {
            if (opts?.publicCache === true) {
              return { origin: null, originAllowed: true, headers: null };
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
          makeGetRequest('', { Origin: 'https://rate.vn' })
        );
        assert.equal(res.status, 500);
        assertNoStoreSecurityHeaders(res, 'malformed publicCache header call');
        assert.equal(
          res.headers.get('access-control-allow-origin'),
          'https://rate.vn'
        );
      }
    );
  });

  it('supports standard Fetch Request fallback, caps query param count, and rejects hostile URLs safely', async () => {
    const receivedCalls: Array<Record<string, unknown>> = [];

    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async (opts: Record<string, unknown>) => {
            receivedCalls.push(opts);
            return { businesses: [], total: 0 };
          },
        },
      },
      async (route) => {
        // 1. Standard Fetch Request without nextUrl
        const stdReq = new Request(
          `${BASE_URL}?q=fptshop&type=seller&role=brand&limit=10&offset=20`,
          { method: 'GET' }
        );
        assert.equal('nextUrl' in stdReq, false);
        const stdRes = await route.GET(stdReq as unknown as NextRequest);
        assert.equal(stdRes.status, 200);
        assert.equal(stdRes.headers.get('cache-control'), PUBLIC_CACHE_CONTROL);
        assert.deepEqual(receivedCalls.at(-1), {
          q: 'fptshop',
          type: 'seller',
          roles: ['brand'],
          limit: 10,
          offset: 20,
        });

        // 2. Partial nextUrl without searchParams falls back to request.url
        const partialNextUrlReq = {
          headers: new Headers(),
          nextUrl: {},
          url: `${BASE_URL}?type=manufacturer&limit=5&offset=15`,
        } as unknown as NextRequest;
        const partialRes = await route.GET(partialNextUrlReq);
        assert.equal(partialRes.status, 200);
        assert.deepEqual(receivedCalls.at(-1), {
          q: null,
          type: 'manufacturer',
          roles: null,
          limit: 5,
          offset: 15,
        });

        // 3. Relative URL fallback
        const relativeUrlReq = {
          headers: new Headers(),
          url: '/api/v1/rate/businesses?q=cellphones&limit=12',
        } as unknown as NextRequest;
        const relativeRes = await route.GET(relativeUrlReq);
        assert.equal(relativeRes.status, 200);
        assert.deepEqual(receivedCalls.at(-1), {
          q: 'cellphones',
          type: null,
          roles: null,
          limit: 12,
          offset: 0,
        });

        const callsBeforeInvalid = receivedCalls.length;

        // 4. Excessive query params (> 64) -> 400 INVALID_QUERY no-store
        const tooManyParams = Array.from(
          { length: 65 },
          (_, i) => `k${i}=v${i}`
        ).join('&');
        const tooManyRes = await route.GET(makeGetRequest(tooManyParams));
        assert.equal(tooManyRes.status, 400);
        assertNoStoreSecurityHeaders(tooManyRes, 'too many query params');
        assert.equal((await tooManyRes.json()).code, 'INVALID_QUERY');

        // 5. Overlong URL (> 8192) -> 400 INVALID_QUERY no-store
        const overlongUrlReq = {
          headers: new Headers(),
          url: `${BASE_URL}?q=${'a'.repeat(8_200)}`,
        } as unknown as NextRequest;
        const overlongRes = await route.GET(overlongUrlReq);
        assert.equal(overlongRes.status, 400);
        assertNoStoreSecurityHeaders(overlongRes, 'overlong URL');
        assert.equal((await overlongRes.json()).code, 'INVALID_QUERY');

        // 6. Control chars or lone surrogates in raw URL or nextUrl.href -> 400 INVALID_QUERY
        for (const badReq of [
          {
            headers: new Headers(),
            url: `${BASE_URL}?q=abc\r\n`,
          },
          {
            headers: new Headers(),
            url: `${BASE_URL}?q=abc\uD800`,
          },
          {
            headers: new Headers(),
            url: 'http://[::1',
          },
          {
            headers: new Headers(),
            nextUrl: {
              href: `${BASE_URL}?q=abc\x00`,
              searchParams: new URLSearchParams(),
            },
          },
          {
            headers: new Headers(),
            nextUrl: {
              searchParams: { entries: () => 'not-iterable' },
            },
          },
        ]) {
          const badRes = await route.GET(badReq as unknown as NextRequest);
          assert.equal(badRes.status, 400);
          assertNoStoreSecurityHeaders(badRes, 'invalid query URL');
          assert.equal((await badRes.json()).code, 'INVALID_QUERY');
        }

        // 7. Throwing nextUrl, searchParams, entries(), or url getters -> 500 INTERNAL_ERROR no-store
        for (const throwingReq of [
          {
            headers: new Headers(),
            get nextUrl() {
              throw new Error('sensitive nextUrl failure');
            },
          },
          {
            headers: new Headers(),
            nextUrl: {
              get searchParams() {
                throw new Error('sensitive searchParams failure');
              },
            },
          },
          {
            headers: new Headers(),
            nextUrl: {
              searchParams: {
                entries() {
                  throw new Error('sensitive entries failure');
                },
              },
            },
          },
          {
            headers: new Headers(),
            get url() {
              throw new Error('sensitive url failure');
            },
          },
        ]) {
          const errRes = await route.GET(throwingReq as unknown as NextRequest);
          assert.equal(errRes.status, 500);
          assertNoStoreSecurityHeaders(errRes, 'throwing request getter');
          const body = (await errRes.json()) as {
            ok: boolean;
            code?: string;
            error?: string;
          };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'INTERNAL_ERROR');
          assert.ok(!JSON.stringify(body).includes('sensitive'));
        }

        assert.equal(
          receivedCalls.length,
          callsBeforeInvalid,
          'invalid/throwing query requests must never invoke listPublicBusinesses'
        );
      }
    );
  });

  it('bounds and sanitizes q and rawType, and validates parseBusinessRoleFilters envelopes', async () => {
    const receivedCalls: Array<Record<string, unknown>> = [];

    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async (opts: Record<string, unknown>) => {
            receivedCalls.push(opts);
            return { businesses: [], total: 0 };
          },
        },
      },
      async (route) => {
        // 1. q strips control chars, collapses whitespace, eliminates lone surrogates, and bounds length safely
        const controlAndSpaceQ = `  FPT\x00\n\tShop  ${'a'.repeat(300)}`;
        const qReq = {
          headers: new Headers(),
          nextUrl: {
            searchParams: new URLSearchParams([['q', controlAndSpaceQ]]),
          },
        } as unknown as NextRequest;
        const qRes = await route.GET(qReq);
        assert.equal(qRes.status, 200);
        const passedQ = receivedCalls.at(-1)?.q as string;
        assert.equal(typeof passedQ, 'string');
        assert.ok(passedQ.length <= 200);
        assert.ok(passedQ.startsWith('FPT Shop '));
        assert.ok(!/\p{Cc}/u.test(passedQ));
        assert.ok(!/[\uD800-\uDFFF]/.test(passedQ));

        const loneSurrogateQReq = {
          headers: new Headers(),
          nextUrl: {
            searchParams: {
              entries: () => [['q', 'FPT\uD800Shop']],
            },
          },
        } as unknown as NextRequest;
        const loneSurrogateQRes = await route.GET(loneSurrogateQReq);
        assert.equal(loneSurrogateQRes.status, 200);
        const passedSurrogateQ = receivedCalls.at(-1)?.q as string;
        assert.equal(typeof passedSurrogateQ, 'string');
        assert.ok(!/[\uD800-\uDFFF]/.test(passedSurrogateQ));

        // 2. Surrogate pair at truncation boundary does not split into a lone surrogate
        const emojiBoundaryQ = `${'a'.repeat(199)}\uD83D\uDD25`;
        const emojiReq = {
          headers: new Headers(),
          nextUrl: {
            searchParams: new URLSearchParams([['q', emojiBoundaryQ]]),
          },
        } as unknown as NextRequest;
        const emojiRes = await route.GET(emojiReq);
        assert.equal(emojiRes.status, 200);
        const passedEmojiQ = receivedCalls.at(-1)?.q as string;
        assert.equal(passedEmojiQ.length, 199);
        assert.ok(!/[\uD800-\uDFFF]/.test(passedEmojiQ));

        // 3. Control-only / whitespace-only q becomes null
        const emptySanitizedQReq = {
          headers: new Headers(),
          nextUrl: {
            searchParams: new URLSearchParams([['q', '\x00\x01\r\n\t   ']]),
          },
        } as unknown as NextRequest;
        const emptyQRes = await route.GET(emptySanitizedQReq);
        assert.equal(emptyQRes.status, 200);
        assert.equal(receivedCalls.at(-1)?.q, null);

        // 4. Empty or whitespace-only type stays null (backward compatible)
        const emptyTypeRes = await route.GET(makeGetRequest('type=%20%20'));
        assert.equal(emptyTypeRes.status, 200);
        assert.equal(receivedCalls.at(-1)?.type, null);

        // 5. Invalid rawType: control chars, lone surrogates, overlong, or unknown -> 400 INVALID_TYPE
        const callsBeforeBadType = receivedCalls.length;
        for (const badType of [
          'bogus',
          'seller\x00',
          '\x00',
          'seller\uD800',
          'a'.repeat(65),
        ]) {
          const badTypeReq = {
            headers: new Headers(),
            nextUrl: {
              searchParams: new URLSearchParams([['type', badType]]),
            },
          } as unknown as NextRequest;
          const badTypeRes = await route.GET(badTypeReq);
          assert.equal(badTypeRes.status, 400);
          assertNoStoreSecurityHeaders(badTypeRes, `bad type ${badType}`);
          assert.equal((await badTypeRes.json()).code, 'INVALID_TYPE');
        }
        assert.equal(receivedCalls.length, callsBeforeBadType);
      }
    );

    // 6. Malformed parseBusinessRoleFilters envelopes fail closed with 500 no-store
    const sparseRoles: unknown[] = [];
    sparseRoles[1] = 'seller';
    const throwingRoles = Object.defineProperty({ ok: true }, 'roles', {
      enumerable: true,
      get() {
        throw new Error('sensitive roles getter failure');
      },
    });

    const malformedRoleResults: Array<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'array', value: [] },
      { label: 'missing ok', value: { roles: ['seller'] } },
      { label: 'string ok', value: { ok: 'true', roles: ['seller'] } },
      { label: 'non-array roles', value: { ok: true, roles: 'seller' } },
      { label: 'sparse roles', value: { ok: true, roles: sparseRoles } },
      {
        label: 'unknown business type inside roles',
        value: { ok: true, roles: ['seller', 'evil;DROP'] },
      },
      {
        label: 'own toJSON on envelope',
        value: { ok: true, roles: [], toJSON: () => ({}) },
      },
      {
        label: 'own __proto__ on envelope',
        value: Object.defineProperty({ ok: true, roles: [] }, '__proto__', {
          value: {},
          enumerable: true,
          configurable: true,
        }),
      },
      {
        label: 'too many roles (> 32)',
        value: { ok: true, roles: Array.from({ length: 33 }, () => 'seller') },
      },
      { label: 'throwing roles getter', value: throwingRoles },
    ];

    for (const tc of malformedRoleResults) {
      let calledList = false;
      await withStubbedRouteDeps(
        {
          directory: {
            parseBusinessRoleFilters: () => tc.value,
          },
          businesses: {
            listPublicBusinesses: async () => {
              calledList = true;
              return { businesses: [], total: 0 };
            },
          },
        },
        async (route) => {
          const res = await route.GET(makeGetRequest('role=seller'));
          assert.equal(res.status, 500, `malformed role result: ${tc.label}`);
          assertNoStoreSecurityHeaders(
            res,
            `malformed role result: ${tc.label}`
          );
          assert.equal(calledList, false);
          assert.equal((await res.json()).code, 'INTERNAL_ERROR');
        }
      );
    }
  });

  it('parses limit and offset strictly and enforces safe upper bound on offset', async () => {
    const receivedCalls: Array<Record<string, unknown>> = [];

    await withStubbedRouteDeps(
      {
        businesses: {
          listPublicBusinesses: async (opts: Record<string, unknown>) => {
            receivedCalls.push(opts);
            return { businesses: [], total: 0 };
          },
        },
      },
      async (route) => {
        const cases: Array<{
          label: string;
          query: string;
          expectedLimit: number;
          expectedOffset: number;
        }> = [
          {
            label: 'defaults',
            query: '',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'valid values',
            query: 'limit=12&offset=48',
            expectedLimit: 12,
            expectedOffset: 48,
          },
          {
            label: 'leading zeros',
            query: 'limit=0005&offset=00020',
            expectedLimit: 5,
            expectedOffset: 20,
          },
          {
            label: 'zero limit clamps to 1',
            query: 'limit=0&offset=0',
            expectedLimit: 1,
            expectedOffset: 0,
          },
          {
            label: 'over-max limit clamps to 50',
            query: 'limit=999&offset=10',
            expectedLimit: 50,
            expectedOffset: 10,
          },
          {
            label: 'partial junk rejected',
            query: 'limit=10abc&offset=25xyz',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'negative zero rejected',
            query: 'limit=-0&offset=-0',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'negative numbers rejected',
            query: 'limit=-5&offset=-10',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'leading plus rejected',
            query: 'limit=%2B10&offset=%2B20',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'floats rejected',
            query: 'limit=12.5&offset=3.14',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'scientific notation rejected',
            query: 'limit=1e2&offset=1e3',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'hex notation rejected',
            query: 'limit=0x10&offset=0x20',
            expectedLimit: 24,
            expectedOffset: 0,
          },
          {
            label: 'overlong all-digit strings clamp to upper bounds',
            query: `limit=${'9'.repeat(17)}&offset=${'9'.repeat(17)}`,
            expectedLimit: 50,
            expectedOffset: MAX_PUBLIC_BUSINESS_OFFSET + 1,
          },
          {
            label: 'very long all-digit offset clamps to over-cap sentinel',
            query: `offset=${'9'.repeat(64)}`,
            expectedLimit: 24,
            expectedOffset: MAX_PUBLIC_BUSINESS_OFFSET + 1,
          },
          {
            label: 'offset at cap 10000 preserved',
            query: 'offset=10000',
            expectedLimit: 24,
            expectedOffset: MAX_PUBLIC_BUSINESS_OFFSET,
          },
          {
            label: 'offset above cap 10001 reaches service short-circuit cap',
            query: 'offset=10001',
            expectedLimit: 24,
            expectedOffset: MAX_PUBLIC_BUSINESS_OFFSET + 1,
          },
          {
            label: 'huge offset clamps to over-cap sentinel 10001',
            query: 'offset=9999999999',
            expectedLimit: 24,
            expectedOffset: MAX_PUBLIC_BUSINESS_OFFSET + 1,
          },
        ];

        for (const tc of cases) {
          const res = await route.GET(makeGetRequest(tc.query));
          assert.equal(res.status, 200, tc.label);
          const body = (await res.json()) as {
            ok: boolean;
            data: { limit: number; offset: number };
          };
          assert.equal(body.ok, true, tc.label);
          assert.equal(
            body.data.limit,
            tc.expectedLimit,
            `${tc.label} body.limit`
          );
          assert.equal(
            body.data.offset,
            tc.expectedOffset,
            `${tc.label} body.offset`
          );
          assert.equal(
            Object.is(body.data.offset, -0),
            false,
            `${tc.label} no -0`
          );
          assert.equal(
            receivedCalls.at(-1)?.limit,
            tc.expectedLimit,
            `${tc.label} arg.limit`
          );
          assert.equal(
            receivedCalls.at(-1)?.offset,
            tc.expectedOffset,
            `${tc.label} arg.offset`
          );
        }

        // Control chars and lone surrogates in limit/offset fall back to defaults
        const hostileIntReq = {
          headers: new Headers(),
          nextUrl: {
            searchParams: new URLSearchParams([
              ['limit', '10\x00'],
              ['offset', '20\uD800'],
            ]),
          },
        } as unknown as NextRequest;
        const hostileIntRes = await route.GET(hostileIntReq);
        assert.equal(hostileIntRes.status, 200);
        const hostileIntBody = (await hostileIntRes.json()) as {
          data: { limit: number; offset: number };
        };
        assert.equal(hostileIntBody.data.limit, 24);
        assert.equal(hostileIntBody.data.offset, 0);
      }
    );
  });

  it('preserves listPublicBusinesses zero-DB deep-offset guard for offsets above MAX_PUBLIC_BUSINESS_OFFSET', async () => {
    let dbQueries = 0;
    const spyClient = {
      schema() {
        dbQueries += 1;
        throw new Error('unexpected DB query for over-cap offset');
      },
    } as unknown as BusinessesClient;

    setBusinessesTestOverrides({
      readClient: spyClient,
      adminClient: spyClient,
    });
    try {
      for (const rawOffset of [
        String(MAX_PUBLIC_BUSINESS_OFFSET + 1),
        '9999999999',
        '9'.repeat(25),
      ]) {
        const res = await businessesListRoute.GET(
          makeGetRequest(`offset=${rawOffset}`, { Origin: 'https://rate.vn' })
        );
        assert.equal(res.status, 200, `offset=${rawOffset} must return 200`);
        assertBaseSecurityHeaders(res, `over-cap offset=${rawOffset}`);
        assert.equal(
          res.headers.get('cache-control'),
          PUBLIC_CACHE_CONTROL,
          `offset=${rawOffset} must preserve public cache control`
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            businesses: unknown[];
            total: number;
            offset: number;
            degraded?: boolean;
          };
        };
        assert.equal(body.ok, true);
        assert.deepEqual(body.data.businesses, []);
        assert.equal(body.data.total, 0);
        assert.equal(body.data.offset, MAX_PUBLIC_BUSINESS_OFFSET + 1);
        assert.equal(Object.hasOwn(body.data, 'degraded'), false);
      }
      assert.equal(
        dbQueries,
        0,
        'offsets above MAX_PUBLIC_BUSINESS_OFFSET must never query Postgres'
      );
    } finally {
      resetBusinessesTestOverrides();
    }
  });

  it('guards throwing error loggers so 500 no-store responses never escape', async () => {
    const throwingLoggerStub = {
      createLogger: () => ({
        error() {
          throw new Error('logger transport exploded');
        },
      }),
      serializeError() {
        throw new Error('serializer exploded');
      },
    };

    await withStubbedRouteDeps(
      {
        logger: throwingLoggerStub,
        businesses: {
          buildBusinessApiResponseHeaders: () => {
            throw new Error('sensitive header failure');
          },
        },
      },
      async (route) => {
        const optRes = await route.OPTIONS(makeOptionsRequest());
        assert.equal(optRes.status, 500);
        assertNoStoreSecurityHeaders(optRes, 'OPTIONS throwing logger');
        const optBody = (await optRes.json()) as { ok: boolean; code?: string };
        assert.equal(optBody.ok, false);
        assert.equal(optBody.code, 'INTERNAL_ERROR');

        const getRes = await route.GET(makeGetRequest());
        assert.equal(getRes.status, 500);
        assertNoStoreSecurityHeaders(getRes, 'GET throwing logger on headers');
        const getBody = (await getRes.json()) as { ok: boolean; code?: string };
        assert.equal(getBody.ok, false);
        assert.equal(getBody.code, 'INTERNAL_ERROR');
      }
    );

    await withStubbedRouteDeps(
      {
        logger: throwingLoggerStub,
        businesses: {
          listPublicBusinesses: async () => {
            throw new Error('sensitive db crash');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          makeGetRequest('', { Origin: 'https://rate.vn' })
        );
        assert.equal(res.status, 500);
        assertNoStoreSecurityHeaders(
          res,
          'GET throwing logger on listPublicBusinesses'
        );
        assert.equal(
          res.headers.get('access-control-allow-origin'),
          'https://rate.vn'
        );
        const body = (await res.json()) as {
          ok: boolean;
          code?: string;
          error?: string;
        };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'INTERNAL_ERROR');
        assert.ok(!JSON.stringify(body).includes('sensitive db crash'));
        assert.ok(!JSON.stringify(body).includes('logger transport'));
      }
    );
  });
});
