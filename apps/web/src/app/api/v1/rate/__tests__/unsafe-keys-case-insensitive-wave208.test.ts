import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import type * as CompareRouteModule from '../compare/route';
import type * as DealsRouteModule from '../deals/route';
import type * as InspectRouteModule from '../inspect/route';
import type * as MerchantByIdRouteModule from '../merchants/[id]/route';
import type * as MerchantsRouteModule from '../merchants/route';
import type * as ProductBySlugRouteModule from '../products/[slug]/route';
import type * as ProductsRouteModule from '../products/route';
import type * as VersusRouteModule from '../versus/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const TARGET_FILES = [
  'src/app/api/v1/rate/merchants/[id]/route.ts',
  'src/app/api/v1/rate/products/[slug]/route.ts',
  'src/app/api/v1/rate/compare/route.ts',
  'src/app/api/v1/rate/products/route.ts',
  'src/app/api/v1/rate/merchants/route.ts',
  'src/app/api/v1/rate/versus/route.ts',
  'src/app/api/v1/rate/deals/route.ts',
  'src/app/api/v1/rate/inspect/route.ts',
] as const;

const MIXED_UNSAFE_VARIANTS = [
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  ...MIXED_UNSAFE_VARIANTS,
] as const;

function defineOwnProps(
  entries: ReadonlyArray<readonly [string, unknown]>
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

function hasOwnUnsafeVariant(obj: unknown): boolean {
  if (obj === null || typeof obj !== 'object') return false;
  for (const key of UNSAFE_VARIANTS) {
    if (Object.hasOwn(obj, key)) return true;
  }
  return false;
}

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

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
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

function captureAppendedSearchParamKeys<T>(
  fn: () => Promise<T>
): Promise<{ result: T; appendedKeys: string[] }> {
  const origAppend = URLSearchParams.prototype.append;
  const appendedKeys: string[] = [];
  URLSearchParams.prototype.append = function patchedAppend(
    this: URLSearchParams,
    name: string,
    value: string
  ): void {
    appendedKeys.push(name);
    return origAppend.call(this, name, value);
  };
  return (async () => {
    try {
      const result = await fn();
      return { result, appendedKeys };
    } finally {
      URLSearchParams.prototype.append = origAppend;
    }
  })();
}

let ipSeq = 1;
function nextTestIp(): string {
  ipSeq += 1;
  return `198.51.102.${(ipSeq % 240) + 10}`;
}

function buildUnsafeQueryEntries(
  base: ReadonlyArray<readonly [string, string]>
): URLSearchParams {
  return new URLSearchParams([
    ...base.map(([k, v]) => [k, v] as [string, string]),
    ...UNSAFE_VARIANTS.map(
      (variant) => [variant, 'polluted'] as [string, string]
    ),
  ]);
}

function assertNoUnsafeKeysAppended(
  appendedKeys: readonly string[],
  label: string
): void {
  for (const variant of UNSAFE_VARIANTS) {
    assert.equal(
      appendedKeys.includes(variant),
      false,
      `${label}: expected unsafe query key ${variant} to be skipped`
    );
  }
}

describe('Case-insensitive isUnsafeKey guards on core read routes (DOS/Rate#6248)', () => {
  it('leaves zero direct UNSAFE_KEYS.has(...) calls outside isUnsafeKey across all 8 routes', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const matches = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      assert.equal(
        matches.length,
        1,
        `${relPath}: expected exactly 1 UNSAFE_KEYS.has(...) inside isUnsafeKey, found ${matches.length}`
      );
      assert.match(
        source,
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*return\s+UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\);\s*\}/,
        `${relPath}: missing canonical case-insensitive isUnsafeKey helper`
      );
    }
  });

  it('merchants/[id] rejects unsafe IDs and strips mixed-case unsafe own keys from profile and nested review records', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const unsafeBreakdown = defineOwnProps([
      ['total_reviews', 18],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 999] as readonly [string, unknown]
      ),
    ]);
    const unsafeDisplayNames = defineOwnProps([
      ['vi', 'Safe Phone VI'],
      ['en', 'Safe Phone EN'],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 'poison'] as readonly [string, unknown]
      ),
    ]);
    const unsafeProfile = defineOwnProps([
      ['id', 'safe-merchant-6248'],
      ['name', 'Safe Merchant 6248'],
      ['platform', 'shopee'],
      ['review_risk_breakdown', unsafeBreakdown],
      ['listings', []],
      [
        'recent_reviews',
        [
          defineOwnProps([
            ['id', 'rev-6248'],
            ['product_title', 'Safe Phone'],
            ['product_display_names', unsafeDisplayNames],
            ['updated_at', observedAt],
            ...UNSAFE_VARIANTS.map(
              (variant) => [variant, 'poison'] as readonly [string, unknown]
            ),
          ]),
        ],
      ],
      ['updated_at', observedAt],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof MerchantByIdRouteModule>(
      '../merchants/[id]/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantProfileById: async () => unsafeProfile,
        },
      },
      async (route) => {
        for (const variant of UNSAFE_VARIANTS) {
          const badReq = new NextRequest(
            `https://rate.vn/api/v1/rate/merchants/${encodeURIComponent(variant)}`,
            { headers: { 'x-forwarded-for': nextTestIp() } }
          );
          const badRes = await route.GET(badReq, {
            params: Promise.resolve({ id: variant }),
          });
          assert.equal(
            badRes.status,
            400,
            `merchants/[id] should reject ${variant}`
          );
        }

        const query = buildUnsafeQueryEntries([['locale', 'en']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/merchants/safe-merchant-6248?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() =>
            route.GET(req, {
              params: Promise.resolve({ id: 'safe-merchant-6248' }),
            })
          );
        assert.equal(res.status, 200);
        assertNoUnsafeKeysAppended(appendedKeys, 'merchants/[id]');
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            review_risk_breakdown: Record<string, unknown>;
            recent_reviews: Array<Record<string, unknown>>;
          } & Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(hasOwnUnsafeVariant(body.data), false);
        assert.equal(
          hasOwnUnsafeVariant(body.data.review_risk_breakdown),
          false
        );
        assert.equal(body.data.review_risk_breakdown.total_reviews, 18);
        assert.equal(body.data.recent_reviews.length, 1);
        assert.equal(hasOwnUnsafeVariant(body.data.recent_reviews[0]), false);
      }
    );
  });

  it('products/[slug] strips mixed-case unsafe own keys from query params and product/item payload', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realItemApi = require('@/server/rate/item-api') as Record<
      string,
      unknown
    >;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const productId = '11111111-1111-4111-8111-000000006248';
    const unsafeProduct = defineOwnProps([
      ['id', productId],
      ['slug', 'wave208-safe-phone'],
      ['name', 'Wave208 Safe Phone'],
      ['brand', 'TestBrand'],
      ['model', 'Wave208'],
      ['category_slug', 'smartphones'],
      ['entity_type', 'product'],
      ['status', 'published'],
      ['rating_score', 4.5],
      ['average_rating', 4.5],
      ['review_count', 12],
      ['authentic_review_count', 12],
      ['updated_at', observedAt],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof ProductBySlugRouteModule>(
      '../products/[slug]/route',
      {
        '@/server/rate/item-api': {
          ...realItemApi,
          resolveApiItemContext: async () => null,
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedMasterProductBySlug: async () => unsafeProduct,
          getCachedMasterProductOffers: async () => [],
          getCachedMasterProductReviews: async () => [],
          getCachedMasterProductExpertCitations: async () => [],
          getCachedMasterProductReviewSummary: async () => null,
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
          }),
        },
      },
      async (route) => {
        const query = buildUnsafeQueryEntries([['locale', 'en']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/products/wave208-safe-phone?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() =>
            route.GET(req, {
              params: Promise.resolve({ slug: 'wave208-safe-phone' }),
            })
          );
        assert.equal(res.status, 200, await res.clone().text());
        assertNoUnsafeKeysAppended(appendedKeys, 'products/[slug]');
        const body = (await res.json()) as {
          ok: boolean;
          data: { product: Record<string, unknown> } & Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(hasOwnUnsafeVariant(body.data), false);
        assert.equal(hasOwnUnsafeVariant(body.data.product), false);
        assert.equal(body.data.product.slug, 'wave208-safe-phone');
      }
    );
  });

  it('compare strips mixed-case unsafe own keys from query params and compared product records', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realItemDirectory = require('@/server/rate/item-directory') as Record<
      string,
      unknown
    >;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const unsafeProduct = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006249'],
      ['slug', 'wave208-compare-a'],
      ['name', 'Wave208 Compare A'],
      ['brand', 'TestBrand'],
      ['model', 'CompareA'],
      ['category_slug', 'smartphones'],
      ['entity_type', 'product'],
      ['status', 'published'],
      ['rating_score', 4.6],
      ['average_rating', 4.6],
      ['review_count', 8],
      ['authentic_review_count', 8],
      ['updated_at', observedAt],
      ...MIXED_UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    const cleanProduct = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006249'],
      ['slug', 'wave208-compare-a'],
      ['name', 'Wave208 Compare A'],
      ['brand', 'TestBrand'],
      ['model', 'CompareA'],
      ['category_slug', 'smartphones'],
      ['entity_type', 'product'],
      ['status', 'published'],
      ['rating_score', 4.6],
      ['average_rating', 4.6],
      ['review_count', 8],
      ['authentic_review_count', 8],
      ['updated_at', observedAt],
    ]);
    let nextProducts: unknown[] = [unsafeProduct];

    await withPatchedModules<typeof CompareRouteModule>(
      '../compare/route',
      {
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          whenItemModelResult: async () => ({
            itemModelActive: false,
            degraded: false,
            value: null,
          }),
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedCompareMasterProducts: async () => nextProducts,
          getMasterProductOffersBatch: async () => new Map(),
        },
      },
      async (route) => {
        const hostileReq = new NextRequest(
          `https://rate.vn/api/v1/rate/compare?slugs=wave208-compare-a`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const hostileRes = await route.GET(hostileReq);
        assert.equal(hostileRes.status, 500, await hostileRes.clone().text());
        assert.equal(hostileRes.headers.get('cache-control'), 'no-store');

        nextProducts = [cleanProduct];
        const query = buildUnsafeQueryEntries([['slugs', 'wave208-compare-a']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/compare?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() => route.GET(req));
        assert.equal(res.status, 200, await res.clone().text());
        assertNoUnsafeKeysAppended(appendedKeys, 'compare');
        const body = (await res.json()) as {
          ok: boolean;
          data: Array<Record<string, unknown>>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.length, 1);
        assert.equal(hasOwnUnsafeVariant(body.data[0]), false);
        assert.equal(body.data[0]?.slug, 'wave208-compare-a');
      }
    );
  });

  it('products strips mixed-case unsafe own keys from query params and catalog records', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const unsafeProduct = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006250'],
      ['slug', 'wave208-catalog-phone'],
      ['name', 'Wave208 Catalog Phone'],
      ['brand', 'TestBrand'],
      ['model', 'CatalogPhone'],
      ['category_slug', 'smartphones'],
      ['entity_type', 'product'],
      ['status', 'published'],
      ['rating_score', 4.4],
      ['average_rating', 4.4],
      ['review_count', 9],
      ['authentic_review_count', 9],
      ['updated_at', observedAt],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof ProductsRouteModule>(
      '../products/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getMasterProducts: async () => [unsafeProduct],
          getMasterProductOffersBatch: async () => new Map(),
        },
      },
      async (route) => {
        const query = buildUnsafeQueryEntries([['category', 'smartphones']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/products?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() => route.GET(req));
        assert.equal(res.status, 200);
        assertNoUnsafeKeysAppended(appendedKeys, 'products');
        const body = (await res.json()) as {
          ok: boolean;
          data: Array<Record<string, unknown>>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.length, 1);
        assert.equal(hasOwnUnsafeVariant(body.data[0]), false);
        assert.equal(body.data[0]?.slug, 'wave208-catalog-phone');
      }
    );
  });

  it('merchants strips mixed-case unsafe own keys from query params and rejects unsafe platform values', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const unsafeMerchant = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006251'],
      ['name', 'Wave208 Safe Merchant'],
      ['slug', 'wave208-safe-merchant'],
      ['platform', 'shopee'],
      ['shop_url', 'https://shopee.vn/wave208-safe-merchant'],
      ['is_official', true],
      ['trust_score', 90],
      ['seeding_risk_score', 8],
      ['dosafe_risk_score', 0],
      ['dosafe_risk_known', false],
      ['review_risk_score', 14],
      [
        'review_risk_breakdown',
        defineOwnProps([
          ['total_reviews', 0],
          ...MIXED_UNSAFE_VARIANTS.map(
            (variant) => [variant, 999] as readonly [string, unknown]
          ),
        ]),
      ],
      ['review_count', 20],
      ['rating_star', 4.8],
      ['follower_count', 1000],
      ['product_count', 10],
      ['updated_at', observedAt],
      ...MIXED_UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    const cleanMerchant = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006251'],
      ['slug', 'wave208-safe-merchant'],
      ['name', 'Wave208 Safe Merchant'],
      ['platform', 'shopee'],
      ['trust_score', 90],
      [
        'review_risk_breakdown',
        defineOwnProps([
          ['total_reviews', 0],
          ...MIXED_UNSAFE_VARIANTS.map(
            (variant) => [variant, 999] as readonly [string, unknown]
          ),
        ]),
      ],
      ['review_count', 20],
      ['rating_star', 4.8],
      ['follower_count', 1000],
      ['product_count', 10],
      ['updated_at', observedAt],
    ]);
    let nextMerchants: unknown[] = [unsafeMerchant];

    await withPatchedModules<typeof MerchantsRouteModule>(
      '../merchants/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantsList: async () => nextMerchants,
        },
      },
      async (route) => {
        for (const variant of UNSAFE_VARIANTS) {
          const badReq = new NextRequest(
            `https://rate.vn/api/v1/rate/merchants?platform=${encodeURIComponent(variant)}`,
            { headers: { 'x-forwarded-for': nextTestIp() } }
          );
          const badRes = await route.GET(badReq);
          assert.equal(
            badRes.status,
            400,
            `merchants should reject ${variant}`
          );
        }

        const hostileReq = new NextRequest(
          'https://rate.vn/api/v1/rate/merchants?platform=shopee',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const hostileRes = await route.GET(hostileReq);
        assert.equal(hostileRes.status, 500, await hostileRes.clone().text());
        assert.equal(hostileRes.headers.get('cache-control'), 'no-store');

        nextMerchants = [cleanMerchant];
        const query = buildUnsafeQueryEntries([['platform', 'shopee']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/merchants?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() => route.GET(req));
        assert.equal(res.status, 200, await res.clone().text());
        assertNoUnsafeKeysAppended(appendedKeys, 'merchants');
        const body = (await res.json()) as {
          ok: boolean;
          data: Array<Record<string, unknown>>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.length, 1);
        assert.equal(hasOwnUnsafeVariant(body.data[0]), false);
        assert.equal(
          hasOwnUnsafeVariant(body.data[0]?.review_risk_breakdown),
          false
        );
        assert.equal(body.data[0]?.slug, 'wave208-safe-merchant');
      }
    );
  });

  it('versus strips mixed-case unsafe own keys from query params and filtered review counts', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realItemCompare = require('@/server/rate/item-compare') as Record<
      string,
      unknown
    >;
    const realItemDirectory = require('@/server/rate/item-directory') as Record<
      string,
      unknown
    >;
    const realLeaderboardEngine = require('@/lib/leaderboard-engine') as Record<
      string,
      unknown
    >;
    const realScore =
      realLeaderboardEngine.scoreMasterProductForLeaderboard as (
        ...args: unknown[]
      ) => unknown;
    const capturedCounts: Array<Record<string, unknown>> = [];
    const observedAt = '2026-12-27T10:00:00.000Z';
    const idA = '11111111-1111-4111-8111-000000006252';
    const idB = '11111111-1111-4111-8111-000000006253';

    const makePhone = (id: string, slug: string, name: string) =>
      defineOwnProps([
        ['id', id],
        ['slug', slug],
        ['name', name],
        ['brand', 'TestBrand'],
        ['model', slug],
        ['category_slug', 'smartphones'],
        ['entity_type', 'product'],
        ['status', 'published'],
        ['rating_score', 4.6],
        ['user_rating_weighted', 4.6],
        ['average_rating', 4.6],
        ['review_count', 15],
        ['total_reviews', 15],
        ['authentic_review_count', 15],
        ['min_price', 20_000_000],
        ['max_price', 24_000_000],
        ['merchant_count', 2],
        ['updated_at', observedAt],
        ['specifications', { category_slug: 'smartphones', custom_fields: {} }],
        [
          'key_specs',
          defineOwnProps([
            ['chip', 'Snapdragon 8 Elite'],
            ...UNSAFE_VARIANTS.map(
              (variant) => [variant, 'poison'] as readonly [string, unknown]
            ),
          ]),
        ],
      ]);

    const unsafeFilteredCounts = defineOwnProps([
      [idA, 3],
      [idB, 1],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 999] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof VersusRouteModule>(
      '../versus/route',
      {
        '@/server/rate/item-compare': {
          ...realItemCompare,
          resolveVersusPlanResult: async () => ({
            degraded: false,
            plan: null,
          }),
        },
        '@/server/rate/item-directory': {
          ...realItemDirectory,
          whenItemModelResult: async () => ({
            itemModelActive: false,
            degraded: false,
            value: null,
          }),
          getItemSlugsForResult: async () => ({
            slugs: null,
            degraded: false,
          }),
        },
        '@/lib/leaderboard-engine': {
          ...realLeaderboardEngine,
          scoreMasterProductForLeaderboard: (
            product: unknown,
            mode: unknown,
            counts: Record<string, unknown>
          ) => {
            capturedCounts.push(counts);
            return realScore(product, mode, counts);
          },
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedCompareMasterProducts: async () => [
            makePhone(idA, 'wave208-versus-a', 'Wave208 Versus A'),
            makePhone(idB, 'wave208-versus-b', 'Wave208 Versus B'),
          ],
          getCachedFilteredReviewCountsByMaster: async () =>
            unsafeFilteredCounts,
          getMasterProductOffersBatch: async () => new Map(),
        },
      },
      async (route) => {
        const query = buildUnsafeQueryEntries([
          ['pair', 'wave208-versus-a-vs-wave208-versus-b'],
        ]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/versus?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() => route.GET(req));
        assert.equal(res.status, 200, await res.clone().text());
        assertNoUnsafeKeysAppended(appendedKeys, 'versus');
        assert.ok(capturedCounts.length >= 2);
        for (const counts of capturedCounts) {
          assert.equal(hasOwnUnsafeVariant(counts), false);
          assert.equal(counts[idA], 3);
          assert.equal(counts[idB], 1);
        }
        const body = (await res.json()) as {
          ok: boolean;
          product_a: { key_specs: Record<string, unknown> };
          product_b: { key_specs: Record<string, unknown> };
        };
        assert.equal(body.ok, true);
        assert.equal(hasOwnUnsafeVariant(body.product_a.key_specs), false);
        assert.equal(hasOwnUnsafeVariant(body.product_b.key_specs), false);
        assert.equal(body.product_a.key_specs.chip, 'Snapdragon 8 Elite');
        assert.equal(body.product_b.key_specs.chip, 'Snapdragon 8 Elite');
      }
    );
  });

  it('deals strips mixed-case unsafe own keys from query params and radar payload', async () => {
    const realDeals = require('@/server/rate/deals') as Record<string, unknown>;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const unsafeRadar = defineOwnProps([
      ['generatedAt', observedAt],
      ['totalClustersAnalyzed', 1],
      ['totalOffersAnalyzed', 1],
      ['totalMerchantsAnalyzed', 1],
      ['genuineDeals', []],
      ['fakeSaleTraps', []],
      ['priceSpreadLeaders', []],
      ['safeMeta', 'ok'],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    const dealsMock = {
      ...realDeals,
      getCrossPlatformDealRadarWithStatus: async () => ({
        radar: unsafeRadar,
        degraded: false,
        categoryMapDegraded: false,
        itemLinksDegraded: false,
      }),
    };

    await withPatchedModules<typeof DealsRouteModule>(
      '../deals/route',
      {
        '@/server/rate/deals': dealsMock,
        '../../../../../server/rate/deals': dealsMock,
      },
      async (route) => {
        const query = buildUnsafeQueryEntries([['category', 'smartphones']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/deals?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() => route.GET(req));
        assert.equal(res.status, 200, await res.clone().text());
        assertNoUnsafeKeysAppended(appendedKeys, 'deals');
        const body = (await res.json()) as {
          ok: boolean;
          data: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.safeMeta, 'ok');
        assert.equal(hasOwnUnsafeVariant(body.data), false);
      }
    );
  });

  it('inspect strips mixed-case unsafe own keys from query params and inspection payload', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-27T10:00:00.000Z';
    const unsafeInspection = defineOwnProps([
      ['matchedType', 'search_suggestions'],
      ['masterProduct', null],
      ['suggestions', []],
      ['matchedOffer', null],
      ['allOffers', []],
      ['merchantProfile', null],
      ['safeMeta', 'ok'],
      ['updated_at', observedAt],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof InspectRouteModule>(
      '../inspect/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedInspectProductOrShopUrl: async () => unsafeInspection,
        },
      },
      async (route) => {
        const query = buildUnsafeQueryEntries([['q', 'safe-phone']]);
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/inspect?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const { result: res, appendedKeys } =
          await captureAppendedSearchParamKeys(() => route.GET(req));
        assert.equal(res.status, 200);
        assertNoUnsafeKeysAppended(appendedKeys, 'inspect');
        const body = (await res.json()) as {
          ok: boolean;
          data: Record<string, unknown>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.safeMeta, 'ok');
        assert.equal(hasOwnUnsafeVariant(body.data), false);
      }
    );
  });
});
