import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type * as CompareRouteModule from '@/app/api/v1/rate/compare/route';
import type * as MarkdownRouteModule from '@/app/api/v1/rate/markdown/route';
import type * as MerchantsRouteModule from '@/app/api/v1/rate/merchants/route';
import type * as OriginEvidenceRouteModule from '@/app/api/v1/rate/origin-evidence/[uid]/route';
import type * as IntentCheckRouteModule from '@/app/api/v1/rate/watchlist/intent-check/route';
import type * as IntentMatchRouteModule from '@/app/api/v1/rate/watchlist/intent-match/route';
import type * as IntentParseRouteModule from '@/app/api/v1/rate/watchlist/intent-parse/route';
import {
  handleOgTruthCardRequest,
  type OgTruthCardResolvers,
} from '@/app/api/v1/rate/og/route';
import { hasUnsafeOwnKey } from '@/lib/client-guards';
import { validateTelemetryPostgrestEnvelope } from '../item-view-telemetry';
import { validateReviewerPostgrestEnvelope } from '../reviewer-profiles';

const MIXED_CASE_UNSAFE_KEYS = [
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;
const LONE_SURROGATE_UNSAFE_KEYS = [
  '\uD800__proto__',
  '__PRO\uDC00TO__',
  'constructor\uDFFF',
  '\uDBFFConstructor\uD800',
  'proto\uD83Dtype',
  '\uDC00Prototype',
] as const;
const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c';
const SAMPLE_PLACE_ID = '22222222-2222-4222-8222-222222222222';

function withPatchedModules<T>(
  moduleId: string,
  mocks: Record<string, unknown>,
  fn: (mod: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const resolvedPath = require.resolve(moduleId);
  const prevEntry = require.cache[resolvedPath];
  delete require.cache[resolvedPath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(resolvedPath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[resolvedPath] = prevEntry;
      } else {
        delete require.cache[resolvedPath];
      }
    }
  })();
}

function attachOwnKey<T extends object>(
  target: T,
  key: string,
  enumerable: boolean
): T {
  Object.defineProperty(target, key, {
    value: { polluted: true },
    enumerable,
    writable: true,
    configurable: true,
  });
  return target;
}

function makeThrowingOwnKeysProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('ownKeys trap exploded');
    },
  });
}

function makeHostileObjects<T extends object>(
  baseFactory: () => T
): Array<{
  readonly label: string;
  readonly value: T;
}> {
  const cases: Array<{ readonly label: string; readonly value: T }> = [];
  for (const key of [
    ...MIXED_CASE_UNSAFE_KEYS,
    ...LONE_SURROGATE_UNSAFE_KEYS,
  ]) {
    for (const enumerable of [true, false]) {
      cases.push({
        label: `own ${JSON.stringify(key)} (enumerable=${String(enumerable)})`,
        value: attachOwnKey(baseFactory(), key, enumerable),
      });
    }
  }
  cases.push({
    label: 'throwing Proxy ownKeys',
    value: makeThrowingOwnKeysProxy(baseFactory()),
  });
  return cases;
}

function makeValidCorsPolicy(): Record<string, unknown> {
  return {
    origin: 'https://rate.vn',
    originAllowed: true,
    headers: {
      'Access-Control-Allow-Origin': 'https://rate.vn',
      Vary: 'Origin',
    },
  };
}

function makeOriginEvidenceQueryClient(
  result: () => Promise<unknown>
): Record<string, unknown> {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: result,
  };
  return {
    from: () => chain,
  };
}

describe('Mixed-case unsafe own keys and throwing ownKeys (DOS/Rate#6276)', () => {
  it('shared hasUnsafeOwnKey rejects mixed-case unsafe own keys and fails closed on throwing ownKeys', () => {
    for (const key of [
      '__proto__',
      'constructor',
      'prototype',
      ...MIXED_CASE_UNSAFE_KEYS,
      ...LONE_SURROGATE_UNSAFE_KEYS,
    ]) {
      const label = JSON.stringify(key);
      assert.equal(
        hasUnsafeOwnKey(attachOwnKey({ ok: true }, key, true)),
        true,
        `expected enumerable ${label} to be rejected`
      );
      assert.equal(
        hasUnsafeOwnKey(attachOwnKey({ ok: true }, key, false)),
        true,
        `expected non-enumerable ${label} to be rejected`
      );
      const nullProto = Object.create(null) as Record<string, unknown>;
      assert.equal(
        hasUnsafeOwnKey(attachOwnKey(nullProto, key, false)),
        true,
        `expected null-proto ${label} to be rejected`
      );
    }

    assert.equal(hasUnsafeOwnKey(makeThrowingOwnKeysProxy({ ok: true })), true);
    assert.equal(hasUnsafeOwnKey({ ok: true, [Symbol('safe')]: 1 }), false);
    assert.equal(
      hasUnsafeOwnKey(
        attachOwnKey({ ok: true }, 'TOSTRING', false),
        new Set(['__proto__', 'constructor', 'prototype', 'tostring'])
      ),
      true
    );
    assert.equal(
      hasUnsafeOwnKey(
        attachOwnKey({ ok: true }, 'to\uD800String', false),
        new Set(['tostring'])
      ),
      true,
      'custom unsafeKeys must also match after lone surrogates are stripped'
    );
    for (const key of [
      '\uD800name',
      'constructor\u{1F600}',
      'my_constructor',
    ]) {
      assert.equal(
        hasUnsafeOwnKey(attachOwnKey({ ok: true }, key, true)),
        false,
        `expected safe key ${JSON.stringify(key)} to be accepted`
      );
    }
  });

  it('1. item-view-telemetry rejects mixed-case unsafe own keys and throwing ownKeys on envelopes and arrays', () => {
    for (const c of makeHostileObjects(() => ({
      status: 200,
      error: null,
      data: { ok: true },
    }))) {
      const res = validateTelemetryPostgrestEnvelope(c.value, {
        expectData: 'object',
      });
      assert.equal(res.ok, false, `envelope ${c.label} must be rejected`);
    }

    for (const c of makeHostileObjects(() => [{ id: 'row-1' }] as unknown[])) {
      const res = validateTelemetryPostgrestEnvelope(
        { status: 200, error: null, data: c.value },
        { expectData: 'array' }
      );
      assert.equal(res.ok, false, `array data ${c.label} must be rejected`);
    }

    const ok = validateTelemetryPostgrestEnvelope(
      { status: 200, error: null, data: { ok: true } },
      { expectData: 'object' }
    );
    assert.equal(ok.ok, true);
  });

  it('2. reviewer-profiles rejects mixed-case unsafe own keys and throwing ownKeys on envelopes', () => {
    for (const c of makeHostileObjects(() => ({
      status: 200,
      error: null,
      data: { id: 'rev-1' },
      count: 1,
    }))) {
      const res = validateReviewerPostgrestEnvelope(c.value, {
        expectData: 'object',
      });
      assert.equal(res.ok, false, `envelope ${c.label} must be rejected`);
    }

    const ok = validateReviewerPostgrestEnvelope(
      { status: 200, error: null, data: { id: 'rev-1' }, count: 1 },
      { expectData: 'object' }
    );
    assert.equal(ok.ok, true);
  });

  it('3. origin-evidence/[uid] rejects mixed-case unsafe own keys and throwing ownKeys on envelope and error objects', async () => {
    const realRateApi = require('@/lib/rate-api') as Record<string, unknown>;
    let nextQuery: () => Promise<unknown> = async () => ({
      status: 200,
      error: null,
      data: null,
    });

    await withPatchedModules<typeof OriginEvidenceRouteModule>(
      '@/app/api/v1/rate/origin-evidence/[uid]/route',
      {
        '@/lib/rate-api': {
          ...realRateApi,
          getRateClient: () => makeOriginEvidenceQueryClient(() => nextQuery()),
        },
      },
      async (route) => {
        for (const [idx, c] of makeHostileObjects(() => ({
          status: 200,
          error: null,
          data: null,
        })).entries()) {
          nextQuery = async () => c.value;
          const req = new NextRequest(
            `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}`,
            { headers: { 'x-forwarded-for': `198.51.101.${idx + 10}` } }
          );
          const res = await route.GET(req, {
            params: Promise.resolve({ uid: SAMPLE_UID }),
          });
          assert.equal(
            res.status,
            500,
            `envelope ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }

        for (const [idx, c] of makeHostileObjects(() => {
          const err = new Error('timeout reading attestation') as Error & {
            code?: string;
          };
          err.code = '57014';
          return err;
        }).entries()) {
          nextQuery = async () => {
            throw c.value;
          };
          const req = new NextRequest(
            `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}`,
            { headers: { 'x-forwarded-for': `198.51.101.${idx + 50}` } }
          );
          const res = await route.GET(req, {
            params: Promise.resolve({ uid: SAMPLE_UID }),
          });
          assert.equal(
            res.status,
            500,
            `thrown error ${c.label}: expected 500 fail-closed (not 503)`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }
      }
    );
  });

  it('4. markdown rejects mixed-case unsafe own keys and throwing ownKeys on place_details envelope and error objects', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realRateApi = require('@/lib/rate-api') as Record<string, unknown>;
    const realItemRoute = require('@/server/rate/item-route') as Record<
      string,
      unknown
    >;
    const realItemApi = require('@/server/rate/item-api') as Record<
      string,
      unknown
    >;
    const realItemDirectory = require('@/server/rate/item-directory') as Record<
      string,
      unknown
    >;
    let nextPlaceRes: unknown = { status: 200, error: null, data: null };
    let placeDetailsCalls = 0;

    const samplePlaceMaster = {
      id: SAMPLE_PLACE_ID,
      slug: 'safe-cafe-6276',
      name: 'Safe Cafe 6276',
      category_id: 'cat-places',
      category_slug: 'cafes',
      entity_type: 'place',
      category: { slug: 'cafes', name: 'Cafes' },
      is_published: true,
      avg_rating: 4.2,
      review_count: 10,
      updated_at: '2026-12-28T00:00:00.000Z',
    };

    const chain = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => {
        placeDetailsCalls += 1;
        return nextPlaceRes;
      },
    };

    await withPatchedModules<typeof MarkdownRouteModule>(
      '@/app/api/v1/rate/markdown/route',
      {
        '@/lib/rate-api': {
          ...realRateApi,
          getRateClient: () => ({ from: () => chain }),
        },
        '@/server/rate/item-api': {
          ...realItemApi,
          resolveApiItemContext: async () => null,
        },
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          whenItemModel: async () => null,
        },
        '@/server/rate/item-route': {
          ...realItemRoute,
          getCachedCatalogSlugResolution: async () => null,
          getCachedItemVariants: async () => [],
        },
        '@/server/rate': {
          ...realServerRate,
          withRateDataCache: <TArgs extends unknown[], TResult>(
            fn: (...args: TArgs) => Promise<TResult>
          ) => fn,
          getMasterProductCategorySlug: () => 'cafes',
          getMasterProductHref: () => '/cafes/safe-cafe-6276',
          getCachedMasterProductBySlug: async () => samplePlaceMaster,
          getCachedMasterProductOffers: async () => [],
          getCachedMasterProductPriceHistory: async () => ({
            points: [],
            byOffer: {},
            lowestEverPrice: null,
            lowestEverDate: null,
            lowestEverMerchant: null,
            highestEverPrice: null,
            currentMinPrice: null,
            fakeDiscountCount: 0,
            genuineDealCount: 0,
            windowTruncated: false,
          }),
          getCachedMasterProductReviewSummary: async () => null,
          getCachedMasterProductExpertCitations: async () => [],
          getCachedItemRelations: async () => [],
          getCachedFilteredReviewCountsByMaster: async () => ({}),
        },
      },
      async (route) => {
        const cleanReq = new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/cafes/safe-cafe-6276'
        );
        const cleanRes = await route.GET(cleanReq);
        assert.equal(
          cleanRes.status,
          200,
          `clean markdown request must return 200 (got ${cleanRes.status}: ${await cleanRes.text()})`
        );
        assert.ok(
          placeDetailsCalls >= 1,
          'clean request must query place_details'
        );

        for (const c of makeHostileObjects(() => ({
          status: 200,
          error: null,
          data: null,
        }))) {
          const before = placeDetailsCalls;
          nextPlaceRes = c.value;
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/cafes/safe-cafe-6276'
          );
          const res = await route.GET(req);
          assert.ok(
            placeDetailsCalls > before,
            `envelope ${c.label}: must reach place_details`
          );
          assert.ok(
            res.status >= 500 ||
              res.headers.get('cache-control')?.includes('no-store') === true,
            `envelope ${c.label}: expected fail-closed 5xx or no-store (got ${res.status})`
          );
        }

        for (const c of makeHostileObjects(() => {
          return new Error('SECRET_INTERNAL_DETAIL_6276');
        })) {
          const before = placeDetailsCalls;
          nextPlaceRes = { status: 500, error: c.value, data: null };
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/cafes/safe-cafe-6276'
          );
          const res = await route.GET(req);
          assert.ok(
            placeDetailsCalls > before,
            `error ${c.label}: must reach place_details`
          );
          const text = await res.text();
          assert.equal(
            text.includes('SECRET_INTERNAL_DETAIL_6276'),
            false,
            `error ${c.label}: must not leak message from hostile Error object`
          );
          assert.ok(
            res.status >= 500 ||
              res.headers.get('cache-control')?.includes('no-store') === true,
            `error ${c.label}: expected fail-closed 5xx or no-store (got ${res.status})`
          );
        }
      }
    );
  });

  it('5. og rejects mixed-case unsafe own keys and throwing ownKeys on resolvers object', async () => {
    for (const c of makeHostileObjects(() => {
      const spyLimiter = {
        check: () => {
          throw new Error('hostile resolvers.rateLimiter must not be used');
        },
      };
      return { rateLimiter: spyLimiter } as unknown as OgTruthCardResolvers;
    })) {
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=invalid'
      );
      const res = await handleOgTruthCardRequest(req, c.value);
      assert.equal(
        res.status,
        400,
        `resolvers ${c.label}: expected safe fallback returning 400 INVALID_QUERY`
      );
    }
  });

  it('6. watchlist/intent-check rejects mixed-case unsafe own keys and throwing ownKeys on CORS policy', async () => {
    const realShoppingIntent =
      require('@/server/rate/shopping-intent') as Record<string, unknown>;
    let nextCors: unknown = makeValidCorsPolicy();

    await withPatchedModules<typeof IntentCheckRouteModule>(
      '@/app/api/v1/rate/watchlist/intent-check/route',
      {
        '@/server/rate/shopping-intent': {
          ...realShoppingIntent,
          resolveShoppingIntentOriginHeaders: () => nextCors,
        },
      },
      async (route) => {
        const cleanRes = await route.OPTIONS(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-check',
            { method: 'OPTIONS', headers: { origin: 'https://rate.vn' } }
          )
        );
        assert.equal(
          cleanRes.status,
          204,
          'clean intent-check OPTIONS must return 204'
        );

        for (const c of makeHostileObjects(() => makeValidCorsPolicy())) {
          nextCors = c.value;
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-check',
            {
              method: 'OPTIONS',
              headers: { origin: 'https://rate.vn' },
            }
          );
          const res = await route.OPTIONS(req);
          assert.equal(
            res.status,
            500,
            `intent-check CORS ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }
      }
    );
  });

  it('7. watchlist/intent-match rejects mixed-case unsafe own keys and throwing ownKeys on CORS policy', async () => {
    const realShoppingIntent =
      require('@/server/rate/shopping-intent') as Record<string, unknown>;
    let nextCors: unknown = makeValidCorsPolicy();

    await withPatchedModules<typeof IntentMatchRouteModule>(
      '@/app/api/v1/rate/watchlist/intent-match/route',
      {
        '@/server/rate/shopping-intent': {
          ...realShoppingIntent,
          resolveShoppingIntentOriginHeaders: () => nextCors,
        },
      },
      async (route) => {
        const cleanRes = await route.OPTIONS(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            { method: 'OPTIONS', headers: { origin: 'https://rate.vn' } }
          )
        );
        assert.equal(
          cleanRes.status,
          204,
          'clean intent-match OPTIONS must return 204'
        );

        for (const c of makeHostileObjects(() => makeValidCorsPolicy())) {
          nextCors = c.value;
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-match',
            {
              method: 'OPTIONS',
              headers: { origin: 'https://rate.vn' },
            }
          );
          const res = await route.OPTIONS(req);
          assert.equal(
            res.status,
            500,
            `intent-match CORS ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }
      }
    );
  });

  it('8. watchlist/intent-parse rejects mixed-case unsafe own keys and throwing ownKeys on CORS policy', async () => {
    const realShoppingIntent =
      require('@/server/rate/shopping-intent') as Record<string, unknown>;
    let nextCors: unknown = makeValidCorsPolicy();

    await withPatchedModules<typeof IntentParseRouteModule>(
      '@/app/api/v1/rate/watchlist/intent-parse/route',
      {
        '@/server/rate/shopping-intent': {
          ...realShoppingIntent,
          resolveShoppingIntentOriginHeaders: () => nextCors,
        },
      },
      async (route) => {
        const cleanRes = await route.OPTIONS(
          new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            { method: 'OPTIONS', headers: { origin: 'https://rate.vn' } }
          )
        );
        assert.equal(
          cleanRes.status,
          204,
          'clean intent-parse OPTIONS must return 204'
        );

        for (const c of makeHostileObjects(() => makeValidCorsPolicy())) {
          nextCors = c.value;
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/watchlist/intent-parse',
            {
              method: 'OPTIONS',
              headers: { origin: 'https://rate.vn' },
            }
          );
          const res = await route.OPTIONS(req);
          assert.equal(
            res.status,
            500,
            `intent-parse CORS ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }
      }
    );
  });

  it('9. compare rejects mixed-case unsafe own keys and throwing ownKeys on item model envelope', async () => {
    const realItemDirectory = require('@/server/rate/item-directory') as Record<
      string,
      unknown
    >;
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    let nextItemResult: unknown = {
      degraded: false,
      itemModelActive: false,
      value: [],
    };
    let itemModelCalls = 0;

    await withPatchedModules<typeof CompareRouteModule>(
      '@/app/api/v1/rate/compare/route',
      {
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          whenItemModelResult: async () => {
            itemModelCalls += 1;
            return nextItemResult;
          },
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedCompareMasterProducts: async () => [],
          getCachedMasterProductBySlug: async () => null,
          getMasterProductOffersBatch: async () => new Map(),
        },
      },
      async (route) => {
        const cleanReq = new NextRequest(
          'https://rate.vn/api/v1/rate/compare?slugs=item-a,item-b'
        );
        const cleanRes = await route.GET(cleanReq);
        assert.equal(
          cleanRes.status,
          200,
          `clean compare request must return 200 (got ${cleanRes.status}: ${await cleanRes.text()})`
        );
        assert.ok(
          itemModelCalls >= 1,
          'clean request must call whenItemModelResult'
        );

        for (const c of makeHostileObjects(() => ({
          degraded: false,
          itemModelActive: false,
          value: [],
        }))) {
          const before = itemModelCalls;
          nextItemResult = c.value;
          const req = new NextRequest(
            'https://rate.vn/api/v1/rate/compare?slugs=item-a,item-b'
          );
          const res = await route.GET(req);
          assert.ok(
            itemModelCalls > before,
            `compare itemResult ${c.label}: must call whenItemModelResult`
          );
          assert.equal(
            res.status,
            500,
            `compare itemResult ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }
      }
    );
  });

  it('10. merchants rejects mixed-case unsafe own keys and throwing ownKeys on list array and merchant entries', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    let nextMerchants: unknown = [];

    await withPatchedModules<typeof MerchantsRouteModule>(
      '@/app/api/v1/rate/merchants/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantsList: async () => nextMerchants,
        },
      },
      async (route) => {
        const cleanRes = await route.GET(
          new NextRequest('https://rate.vn/api/v1/rate/merchants')
        );
        assert.equal(
          cleanRes.status,
          200,
          'clean merchants request must return 200'
        );

        for (const c of makeHostileObjects(() => [] as unknown[])) {
          nextMerchants = c.value;
          const req = new NextRequest('https://rate.vn/api/v1/rate/merchants');
          const res = await route.GET(req);
          assert.equal(
            res.status,
            500,
            `merchants list ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }

        for (const c of makeHostileObjects(() => ({
          id: 'm-1',
          shop_name: 'Safe Shop',
          platform: 'shopee',
          trust_score: 4.5,
          total_products: 10,
        }))) {
          nextMerchants = [c.value];
          const req = new NextRequest('https://rate.vn/api/v1/rate/merchants');
          const res = await route.GET(req);
          assert.equal(
            res.status,
            500,
            `merchant entry ${c.label}: expected 500 fail-closed`
          );
          assert.equal(res.headers.get('cache-control'), 'no-store');
        }
      }
    );
  });
});
