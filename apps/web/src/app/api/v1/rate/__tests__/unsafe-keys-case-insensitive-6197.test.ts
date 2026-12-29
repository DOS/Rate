import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@/lib/rate-api';
import type { MerchantSummary } from '@/lib/rate-domain';
import { extractMcpPayloadFreshness } from '@/server/rate/agent-telemetry';
import type * as LeaderboardRouteModule from '../leaderboard/route';
import type * as MarkdownRouteModule from '../markdown/route';
import type * as MerchantsDirectoryRouteModule from '../merchants/directory/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const TARGET_FILES = [
  'src/app/api/v1/rate/markdown/route.ts',
  'src/server/rate/agent-telemetry.ts',
  'src/app/api/v1/rate/leaderboard/route.ts',
  'src/app/api/v1/rate/merchants/directory/route.ts',
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;

const MIXED_UNSAFE_VARIANTS = [
  '__PROTO__',
  'Constructor',
  'Prototype',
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

let ipSeq = 1;
function nextTestIp(): string {
  ipSeq += 1;
  return `198.51.100.${(ipSeq % 240) + 10}`;
}

const SURROGATE_FOLDED_FILES = new Set<string>([
  'src/server/rate/agent-telemetry.ts',
]);

describe('Case-insensitive isUnsafeKey guards (DOS/Rate#6197)', () => {
  it('leaves zero direct UNSAFE_KEYS.has(...) calls outside isUnsafeKey across all 4 files', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const matches = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      if (SURROGATE_FOLDED_FILES.has(relPath)) {
        assert.equal(
          matches.length,
          2,
          `${relPath}: expected exactly 2 UNSAFE_KEYS.has(...) calls inside isUnsafeKey, found ${matches.length}`
        );
        assert.match(
          source,
          /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{[\s\S]*?UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\)[\s\S]*?sanitizeLoneSurrogates\(key\)[\s\S]*?UNSAFE_KEYS\.has\(cleaned\.toLowerCase\(\)\)/,
          `${relPath}: missing canonical case-insensitive + surrogate-cleaned isUnsafeKey helper`
        );
      } else {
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
    }
  });

  it('agent-telemetry extractMcpPayloadFreshness skips mixed-case and lowercase unsafe keys identically', () => {
    const safeTs = '2026-01-15T08:00:00.000Z';
    const poisonTs = '2026-12-28T12:00:00.000Z';

    const entries: Array<[string, unknown]> = [
      ['data', { price_observed_at: safeTs }],
    ];
    for (const variant of UNSAFE_VARIANTS) {
      entries.push([variant, { price_observed_at: poisonTs }]);
    }

    const payload = defineOwnProps(entries);
    assert.equal(extractMcpPayloadFreshness(payload), safeTs);

    const onlyUnsafe = defineOwnProps(
      MIXED_UNSAFE_VARIANTS.map((variant) => [
        variant,
        { observed_at: poisonTs, price_observed_at: poisonTs },
      ])
    );
    assert.equal(extractMcpPayloadFreshness(onlyUnsafe), 'unknown');
  });

  it('leaderboard route strips mixed-case and lowercase unsafe keys from key_specs and filtered_review_counts', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realLeaderboardEngine = require('@/lib/leaderboard-engine') as Record<
      string,
      unknown
    >;
    const realRank = realLeaderboardEngine.rankMasterProductsForLeaderboard as (
      ...args: unknown[]
    ) => unknown;
    let capturedFilteredCounts: Record<string, unknown> | null = null;
    const freshObservedAt = '2026-12-27T10:00:00.000Z';
    const masterUpdatedAt = '2026-12-27T09:00:00.000Z';
    const productId = '11111111-1111-4111-8111-000000006197';

    const unsafeNestedSpecs = defineOwnProps([
      ['size', '6.9 inch'],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 'poison'] as readonly [string, unknown]
      ),
    ]);
    const keySpecs = defineOwnProps([
      ['chip', 'Snapdragon 8 Elite'],
      ['display', unsafeNestedSpecs],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
    ]);

    const phone = {
      id: productId,
      slug: 'wave205-safe-phone',
      name: 'Wave205 Safe Phone',
      brand: 'TestBrand',
      model: 'Wave205',
      category_slug: 'smartphones',
      category_id: 'cat-smartphones',
      entity_type: 'product',
      status: 'published',
      thumbnail: 'https://cdn.example.com/wave205.jpg',
      min_price: 20_000_000,
      max_price: 25_000_000,
      merchant_count: 1,
      rating_score: 4.6,
      average_rating: 4.6,
      review_count: 10,
      authentic_review_count: 10,
      expert_score_10: 8.6,
      expert_score_origin: null,
      updated_at: masterUpdatedAt,
      key_specs: keySpecs,
      metadata: { category_slug: 'smartphones' },
    } as unknown as MasterProduct;

    const unsafeFilteredCounts = defineOwnProps([
      [productId, 2],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 999] as readonly [string, unknown]
      ),
    ]);

    await withPatchedModules<typeof LeaderboardRouteModule>(
      '../leaderboard/route',
      {
        '@/lib/leaderboard-engine': {
          ...realLeaderboardEngine,
          rankMasterProductsForLeaderboard: (
            products: unknown,
            options: Record<string, unknown>
          ) => {
            capturedFilteredCounts = (options.filteredReviewCounts ??
              null) as Record<string, unknown> | null;
            return realRank(products, options);
          },
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedMasterProducts: async () => [phone],
          getMasterProductOffersBatch: async () =>
            new Map([
              [
                productId,
                [
                  {
                    id: 'offer-6197',
                    master_product_id: productId,
                    platform: 'shopee',
                    title: 'Wave205 Safe Phone Official',
                    price_current: 20_000_000,
                    currency: 'VND',
                    in_stock: true,
                    url: 'https://shopee.vn/product/6197',
                    observed_at: freshObservedAt,
                    merchant_id: 'merchant-6197',
                    merchant_name: 'Official Store',
                    is_official_mall: true,
                  },
                ],
              ],
            ]),
          getCachedFilteredReviewCountsByMaster: async () =>
            unsafeFilteredCounts,
        },
      },
      async (route) => {
        const query = new URLSearchParams({
          category: 'smartphones',
          __PROTO__: 'polluted',
          Constructor: 'polluted',
          Prototype: 'polluted',
        });
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/leaderboard?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          items: Array<{
            key_specs: Record<string, unknown> | null;
            filtered_noise_review_count?: number;
          }>;
        };
        assert.equal(body.items.length, 1);
        assert.ok(
          capturedFilteredCounts && typeof capturedFilteredCounts === 'object'
        );
        assert.equal(hasOwnUnsafeVariant(capturedFilteredCounts), false);
        assert.equal(capturedFilteredCounts[productId], 2);
        assert.equal(body.items[0]?.filtered_noise_review_count, 2);
        const returnedSpecs = body.items[0]?.key_specs;
        assert.ok(returnedSpecs && typeof returnedSpecs === 'object');
        assert.equal(hasOwnUnsafeVariant(returnedSpecs), false);
        assert.equal(returnedSpecs.chip, 'Snapdragon 8 Elite');
        const display = returnedSpecs.display as Record<string, unknown>;
        assert.equal(hasOwnUnsafeVariant(display), false);
        assert.equal(display.size, '6.9 inch');
      }
    );
  });

  it('merchants directory route strips mixed-case and lowercase unsafe keys from nested JSON records', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const breakdown = defineOwnProps([
      ['total_reviews', 42],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 999] as readonly [string, unknown]
      ),
    ]);
    const merchant = {
      id: '11111111-1111-4111-8111-000000006198',
      name: 'Wave205 Safe Store',
      slug: 'wave205-safe-store',
      platform: 'shopee',
      shop_url: 'https://shopee.vn/wave205-safe-store',
      is_official: true,
      trust_score: 94,
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 6,
      review_risk_breakdown: breakdown,
      seeding_risk_score: 4,
      review_count: 42,
      rating_star: 4.8,
      follower_count: 5_000,
      product_count: 18,
    } as unknown as MerchantSummary;

    await withPatchedModules<typeof MerchantsDirectoryRouteModule>(
      '../merchants/directory/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantsList: async () => [merchant],
        },
      },
      async (route) => {
        const query = new URLSearchParams({
          __PROTO__: 'polluted',
          Constructor: 'polluted',
          Prototype: 'polluted',
        });
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/merchants/directory?${query.toString()}`,
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          ok: boolean;
          data: {
            items: Array<{
              review_risk_breakdown?: Record<string, unknown>;
            }>;
          };
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.items.length, 1);
        const returnedBreakdown = body.data.items[0]?.review_risk_breakdown;
        assert.ok(returnedBreakdown && typeof returnedBreakdown === 'object');
        assert.equal(hasOwnUnsafeVariant(returnedBreakdown), false);
        assert.equal(returnedBreakdown.total_reviews, 42);
      }
    );
  });

  it('markdown /deals route rejects mixed-case and lowercase unsafe productSlug and canonical slug values', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realServerRateDeals = require('@/server/rate/deals') as Record<
      string,
      unknown
    >;
    const lookedUpSlugs: string[] = [];
    const observedAt = '2026-12-27T11:00:00.000Z';

    const genuineDeals = [
      ...UNSAFE_VARIANTS.map((variant, idx) => ({
        productSlug: variant,
        productName: `Unsafe Deal ${variant}`,
        productHref: `/smartphones/${encodeURIComponent(variant)}`,
        categorySlug: 'smartphones',
        platform: 'shopee',
        merchantName: 'Unsafe Store',
        isOfficialMall: true,
        verdict: 'genuine_deal',
        currency: 'VND',
        priceCurrent: 10_000_000,
        marketMedianPrice: 12_000_000,
        savingsVsMedianPct: 16,
        offerUrl: `https://shopee.vn/unsafe-${idx}`,
        observedAt,
      })),
      {
        productSlug: 'safe-deal-phone',
        productName: 'Safe Deal Phone',
        productHref: '/smartphones/safe-deal-phone',
        categorySlug: 'smartphones',
        platform: 'shopee',
        merchantName: 'Safe Store',
        isOfficialMall: true,
        verdict: 'genuine_deal',
        currency: 'VND',
        priceCurrent: 15_000_000,
        marketMedianPrice: 18_000_000,
        savingsVsMedianPct: 17,
        offerUrl: 'https://shopee.vn/safe-deal-phone',
        observedAt,
      },
    ];

    await withPatchedModules<typeof MarkdownRouteModule>(
      '../markdown/route',
      {
        '@/server/rate/deals': {
          ...realServerRateDeals,
          getCrossPlatformDealRadarWithStatus: async () => ({
            radar: {
              generatedAt: observedAt,
              totalClustersAnalyzed: 7,
              totalOffersAnalyzed: 7,
              totalMerchantsAnalyzed: 2,
              genuineDeals,
              fakeSaleTraps: [],
              priceSpreadLeaders: [],
            },
            degraded: false,
            categoryMapDegraded: false,
            itemLinksDegraded: false,
          }),
        },
        '@/server/rate': {
          ...realServerRate,
          getCachedMasterProductBySlug: async (slug: string) => {
            lookedUpSlugs.push(slug);
            return {
              id: '11111111-1111-4111-8111-000000006199',
              slug: 'Constructor',
              name: 'Safe Deal Phone',
              category_slug: 'smartphones',
              rating_score: 4.5,
              average_rating: 4.5,
              review_count: 10,
              updated_at: observedAt,
            };
          },
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/deals',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        const markdown = await res.text();
        assert.equal(res.status, 200, markdown);
        assert.deepEqual(
          lookedUpSlugs,
          ['safe-deal-phone'],
          'Expected mixed-case and lowercase unsafe productSlug entries to be skipped before lookup'
        );
        assert.match(markdown, /Safe Deal Phone/);
        const constructorRow = markdown
          .split('\n')
          .find((line) => line.includes('Unsafe Deal Constructor'));
        assert.ok(constructorRow, 'Expected Unsafe Deal Constructor row');
        assert.doesNotMatch(
          constructorRow,
          /4\.5/,
          'Expected canonical unsafe slug Constructor not to receive user rating mapping'
        );
      }
    );
  });
});
