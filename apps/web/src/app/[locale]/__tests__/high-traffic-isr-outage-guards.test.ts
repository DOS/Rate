import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, before, describe, it } from 'node:test';
import React from 'react';
import type { MasterProduct } from '@repo/shared-data';
import {
  EMPTY_PLACE_PHOTOS_SUMMARY,
  EMPTY_RATE_PLATFORM_STATS,
  ItemModelUnavailableError,
  RateDataUnavailableError,
  fetchProductSocialSummary,
  fetchProductSocialSummaryResult,
  getPlacePhotosSummary,
  getPlacePhotosSummaryResult,
  resetRateClientForTests,
  type MerchantProfileDetail,
  type PlacePhotosSummary,
  type RatePlatformStats,
} from '@/lib/rate-api';
import type { ProductSocialSummary } from '@/lib/social-signals';
import { EMPTY_PRODUCT_ORIGIN_PROFILE } from '@/lib/product-origin-profile';
import { EMPTY_CHAIN_BRANCHES_PAYLOAD } from '@/lib/chain-branches';
import { EMPTY_ITEM_RELATIONS } from '@/lib/item-relations';
import type { CrossPlatformDealRadarResponse } from '@/server/rate/deals';
import type { PublicBusinessDetail } from '@/lib/business-directory';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import type { RewardsHubSummary } from '@/lib/rewards-hub-shared';

type ModuleLoader = {
  _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};

const ENV_KEYS = [
  'NEXT_PHASE',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

async function withEnv<T>(
  overrides: Partial<Record<EnvKey, string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<EnvKey, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  try {
    for (const [key, value] of Object.entries(overrides) as Array<
      [EnvKey, string | undefined]
    >) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    resetRateClientForTests();
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const prev = saved.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    resetRateClientForTests();
  }
}

const RUNTIME_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: undefined,
  NEXT_PUBLIC_SUPABASE_URL: 'https://isr-4909.supabase.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
};

const BUILD_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: 'phase-production-build',
  NEXT_PUBLIC_SUPABASE_URL: 'https://isr-4909.supabase.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
};

const UNCONFIGURED_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: undefined,
  NEXT_PUBLIC_SUPABASE_URL: undefined,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: undefined,
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
};

const CI_PLACEHOLDER_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: undefined,
  NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder-anon-key',
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
};

const isRateUnavailable = (err: unknown): boolean =>
  err instanceof RateDataUnavailableError ||
  (typeof err === 'object' &&
    err !== null &&
    Object.prototype.hasOwnProperty.call(err, 'name') &&
    (err as { name?: unknown }).name === 'RateDataUnavailableError');

const MISSING_PGRST205 = Object.assign(
  new Error('Could not find the table in schema cache'),
  { code: 'PGRST205' }
);
const MISSING_42P01 = Object.assign(
  new Error('relation "rate.optional_table" does not exist'),
  { code: '42P01' }
);
const ITEM_MODEL_MISSING = new ItemModelUnavailableError('items', {
  code: 'PGRST205',
  message: 'table missing',
});
const RUNTIME_TIMEOUT_ERR = Object.assign(
  new Error('canceling statement due to statement timeout'),
  { code: '57014' }
);

const EMPTY_DEAL_RADAR: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-25T00:00:00Z',
  categoryFilter: 'all',
  totalClustersAnalyzed: 0,
  totalOffersAnalyzed: 0,
  totalMerchantsAnalyzed: 0,
  genuineDeals: [],
  fakeSaleTraps: [],
  priceSpreadLeaders: [],
};

function makeProduct(overrides: Partial<MasterProduct> = {}): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'iphone-16-pro-max-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    model_key: 'apple:iphone-16-pro-max:256gb',
    variant_name: '256GB',
    category_id: 'c0000000-0000-4000-8000-000000000001',
    status: 'published',
    entity_type: 'product',
    min_price: 29_990_000,
    max_price: 31_990_000,
    merchant_count: 3,
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    average_rating: 4.8,
    expert_rating: 9.2,
    authentic_review_count: 12,
    total_reviews: 12,
    images: [],
    thumbnail: null,
    key_specs: {},
    metadata: { category_slug: 'smartphones' },
    specifications: {
      category_slug: 'smartphones',
    } as MasterProduct['specifications'],
    ...overrides,
  } as unknown as MasterProduct;
}

function makeMerchant(): MerchantProfileDetail {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Test Flagship Store',
    platform: 'shopee',
    platform_shop_id: '123456',
    is_official: true,
    rating_star: 4.9,
    follower_count: 5000,
    product_count: 10,
    trust_score: 92,
    risk_score: 8,
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 6,
    review_risk_breakdown: {
      total_reviews: 10,
      authentic_count: 10,
      seeding_fake_count: 0,
      coin_spam_count: 0,
      sabotage_or_bombing_count: 0,
    },
    listings: [
      {
        id: 'offer-1',
        product_id: '11111111-1111-4111-8111-111111111111',
        price: 29_990_000,
        original_price: 31_990_000,
        currency: 'VND',
        availability: 'in_stock',
        url: 'https://shopee.vn/item-1',
        last_crawled_at: '2026-12-25T00:00:00Z',
        master_product: makeProduct(),
      },
    ],
    recent_reviews: [],
    url: 'https://shopee.vn/test-flagship',
    logo_url: null,
    location: 'Ho Chi Minh City',
    updated_at: '2026-12-25T00:00:00Z',
  } as unknown as MerchantProfileDetail;
}

function makeBusinessDetail(): PublicBusinessDetail {
  return {
    business: {
      id: '33333333-3333-4333-8333-333333333333',
      slug: 'acme-corp',
      name: 'Acme Corp',
      legal_name: 'Acme Corporation',
      primary_domain: 'acme.example.com',
      website_url: 'https://acme.example.com',
      description: 'Verified test business',
      country_code: 'VN',
      primary_type: 'brand',
      business_roles: ['brand'],
      logo_url: null,
      domain_verified_at: '2026-12-01T00:00:00Z',
    },
    listings: [],
  } as unknown as PublicBusinessDetail;
}

function makeExternalExpertProfile(): PublicReviewerProfile {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    slug: 'gsmarena',
    displayName: 'GSMArena',
    profileKind: 'external_expert',
    avatarUrl: null,
    bio: 'Independent mobile device lab reviews.',
    createdAt: '2026-01-01T00:00:00Z',
    rankTier: 'gold',
    level: 10,
    reviewWeightStandard: 1.5,
    reviewWeightVerified: 2.5,
    xpBreakdown: {
      verifiedReviews: 0,
      extensionPrices: 0,
      helpfulVotes: 0,
      spamReports: 0,
    },
    expertSource: {
      slug: 'gsmarena',
      name: 'GSMArena',
      domain: 'gsmarena.com',
      sourceKind: 'lab_benchmark',
      citationCount: 15,
      labWeightMultiplier: 1.25,
      categoryCount: 2,
    },
    recentExpertScores: [],
    recentReviews: [],
  } as unknown as PublicReviewerProfile;
}

function makeHealthyRewardsSummary(): RewardsHubSummary {
  return {
    authenticated: false,
    degraded: false,
    account: null,
    epoch: {
      epochNumber: 51,
      poolRate: 50_000,
      startsAt: '2026-12-07T00:00:00Z',
      endsAt: '2026-12-14T00:00:00Z',
    },
    quests: [],
    ledger: [],
    spendUtilities: [],
    rankPerks: [],
  } as unknown as RewardsHubSummary;
}

describe('Direct Supabase/RPC outage guards for fetchProductSocialSummaryResult and getPlacePhotosSummaryResult (DOS/Rate#4923)', () => {
  it('distinguishes transient RPC/DB outages from empty data, unconfigured env, and missing schema across runtime and CI placeholder env', async () => {
    const origFetch = globalThis.fetch;
    const masterId = '11111111-1111-4111-8111-111111111111';
    let socialMode:
      | 'ok'
      | 'empty'
      | '42883'
      | 'PGRST202'
      | 'PGRST205'
      | '42P01'
      | '42501'
      | 'http404Codeless'
      | '57014'
      | 'PGRST002'
      | 'http502'
      | 'nonArray'
      | 'http204'
      | 'network' = 'ok';
    let photoMode:
      | 'ok'
      | 'empty'
      | 'PGRST205'
      | '42P01'
      | '42501'
      | 'http404Codeless'
      | '57014'
      | 'PGRST002'
      | 'http502'
      | 'nonArray'
      | 'http204'
      | 'network' = 'ok';
    let fetchCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCount += 1;
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes('/rest/v1/rpc/get_product_social_summary')) {
        if (socialMode === 'network') {
          throw new TypeError('fetch failed');
        }
        if (socialMode === 'http502') {
          return new Response('Bad Gateway', { status: 502 });
        }
        if (socialMode === '57014') {
          return new Response(
            JSON.stringify({
              code: '57014',
              message: 'canceling statement due to statement timeout',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        if (socialMode === 'PGRST002') {
          return new Response(
            JSON.stringify({
              code: 'PGRST002',
              message:
                'Could not query the database for the schema cache. Retrying.',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        if (socialMode === 'http204') {
          return new Response(null, { status: 204 });
        }
        if (socialMode === 'nonArray') {
          return new Response(JSON.stringify({ unexpected: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (socialMode === 'http404Codeless') {
          return new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          socialMode === '42883' ||
          socialMode === 'PGRST202' ||
          socialMode === 'PGRST205' ||
          socialMode === '42P01' ||
          socialMode === '42501'
        ) {
          return new Response(
            JSON.stringify({
              code: socialMode,
              message: `missing schema or grant ${socialMode}`,
            }),
            {
              status: socialMode === '42501' ? 403 : 404,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        if (socialMode === 'empty') {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              master_product_id: masterId,
              social_review_count: 3,
              social_rating_weighted: 4.2,
              social_weight_total: 2.5,
              source_breakdown: { youtube: 1, reddit: 2 },
              criteria_averages: { battery: 4.5 },
              top_highlights: [
                {
                  source_platform: 'youtube',
                  source_kind: 'video_review',
                  sentiment: 'pro',
                  ai_rating_5: 4.5,
                  ai_summary: 'Great battery life across 30 days.',
                  canonical_url: 'https://www.youtube.com/watch?v=abc123',
                },
              ],
              recurring_warnings: [],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/rest/v1/place_photos')) {
        if (photoMode === 'network') {
          throw new TypeError('fetch failed');
        }
        if (photoMode === 'http502') {
          return new Response('Bad Gateway', { status: 502 });
        }
        if (photoMode === '57014') {
          return new Response(
            JSON.stringify({
              code: '57014',
              message: 'canceling statement due to statement timeout',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        if (photoMode === 'PGRST002') {
          return new Response(
            JSON.stringify({
              code: 'PGRST002',
              message:
                'Could not query the database for the schema cache. Retrying.',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        if (photoMode === 'http204') {
          return new Response(null, { status: 204 });
        }
        if (photoMode === 'nonArray') {
          return new Response(JSON.stringify({ unexpected: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (photoMode === 'http404Codeless') {
          return new Response(JSON.stringify({ message: 'Not Found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (
          photoMode === 'PGRST205' ||
          photoMode === '42P01' ||
          photoMode === '42501'
        ) {
          return new Response(
            JSON.stringify({
              code: photoMode,
              message: `missing schema or grant ${photoMode}`,
            }),
            {
              status: photoMode === '42501' ? 403 : 404,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        if (photoMode === 'empty') {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'photo-1',
              place_id: masterId,
              uploader_display_name: 'Minh',
              source: 'review',
              review_id: null,
              storage_path: `${masterId}/front.webp`,
              thumb_storage_path: `${masterId}/front-thumb.webp`,
              width: 1200,
              height: 800,
              status: 'approved',
              is_primary: true,
              created_at: '2026-12-25T00:00:00Z',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      for (const { env, expectedPhotoCount } of [
        { env: RUNTIME_ENV, expectedPhotoCount: 1 },
        { env: CI_PLACEHOLDER_ENV, expectedPhotoCount: 0 },
      ]) {
        await withEnv(env, async () => {
          // 1. Social summary: ok & genuine empty
          socialMode = 'ok';
          const okSocial = await fetchProductSocialSummaryResult(masterId);
          assert.equal(okSocial.degraded, false);
          assert.equal(okSocial.summary?.social_review_count, 3);
          assert.equal(
            (await fetchProductSocialSummary(masterId))?.social_review_count,
            3
          );

          socialMode = 'empty';
          assert.deepEqual(await fetchProductSocialSummaryResult(masterId), {
            summary: null,
            degraded: false,
          });

          // 2. Social summary: missing RPC/table codes, missing grant (42501), & code-less 404 fail open (degraded: false)
          for (const code of [
            '42883',
            'PGRST202',
            'PGRST205',
            '42P01',
            '42501',
            'http404Codeless',
          ] as const) {
            socialMode = code;
            assert.deepEqual(
              await fetchProductSocialSummaryResult(masterId),
              { summary: null, degraded: false },
              `social summary ${code} must be non-degraded`
            );
          }

          // 3. Social summary: transient DB/RPC outages & malformed non-array payloads set degraded: true while legacy stays null
          for (const mode of [
            '57014',
            'PGRST002',
            'http502',
            'nonArray',
            'http204',
            'network',
          ] as const) {
            socialMode = mode;
            assert.deepEqual(
              await fetchProductSocialSummaryResult(masterId),
              { summary: null, degraded: true },
              `social summary ${mode} must be degraded`
            );
            assert.equal(await fetchProductSocialSummary(masterId), null);
          }

          // 4. Place photos: ok & genuine empty
          photoMode = 'ok';
          const okPhotos = await getPlacePhotosSummaryResult(masterId);
          assert.equal(okPhotos.degraded, false);
          assert.equal(okPhotos.summary.ownPhotoCount, expectedPhotoCount);
          assert.equal(
            (await getPlacePhotosSummary(masterId)).ownPhotoCount,
            expectedPhotoCount
          );

          photoMode = 'empty';
          assert.deepEqual(await getPlacePhotosSummaryResult(masterId), {
            summary: { ownPhotoCount: 0, photos: [] },
            degraded: false,
          });

          // 5. Place photos: missing optional schema, missing grant (42501), & code-less 404 fail open (degraded: false)
          for (const code of [
            'PGRST205',
            '42P01',
            '42501',
            'http404Codeless',
          ] as const) {
            photoMode = code;
            assert.deepEqual(
              await getPlacePhotosSummaryResult(masterId),
              { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: false },
              `place photos ${code} must be non-degraded`
            );
          }

          // 6. Place photos: transient DB outages & malformed non-array payloads set degraded: true while legacy stays empty
          for (const mode of [
            '57014',
            'PGRST002',
            'http502',
            'nonArray',
            'http204',
            'network',
          ] as const) {
            photoMode = mode;
            assert.deepEqual(
              await getPlacePhotosSummaryResult(masterId),
              { summary: EMPTY_PLACE_PHOTOS_SUMMARY, degraded: true },
              `place photos ${mode} must be degraded`
            );
            assert.deepEqual(
              await getPlacePhotosSummary(masterId),
              EMPTY_PLACE_PHOTOS_SUMMARY
            );
          }
        });
      }

      // Unconfigured env returns non-degraded empty without calling fetch
      await withEnv(UNCONFIGURED_ENV, async () => {
        const beforeCount = fetchCount;
        assert.deepEqual(await fetchProductSocialSummaryResult(masterId), {
          summary: null,
          degraded: false,
        });
        assert.deepEqual(await getPlacePhotosSummaryResult(masterId), {
          summary: EMPTY_PLACE_PHOTOS_SUMMARY,
          degraded: false,
        });
        assert.equal(fetchCount, beforeCount);
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('getCachedPopulatedCategorySlugs & getCachedPopulatedCategorySlugsStrict ISR outage guards (DOS/Rate#4909, #4918)', () => {
  it('keeps getCachedPopulatedCategorySlugs fail-open on runtime DB outages while getCachedPopulatedCategorySlugsStrict fails closed at runtime and fails open on build/unconfigured/missing-schema', async () => {
    const mod = Module as unknown as ModuleLoader;
    const origLoad = mod._load;
    const origFetch = globalThis.fetch;

    let fetchMode: 'ok' | 'timeout' | 'pgrst205' | '42p01' = 'ok';
    let cacheBypassCounter = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes('/rest/v1/categories')) {
        if (fetchMode === 'timeout') {
          return new Response(
            JSON.stringify({
              code: '57014',
              message: 'canceling statement due to statement timeout',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        if (fetchMode === 'pgrst205') {
          return new Response(
            JSON.stringify({ code: 'PGRST205', message: 'table missing' }),
            { status: 404, headers: { 'content-type': 'application/json' } }
          );
        }
        if (fetchMode === '42p01') {
          return new Response(
            JSON.stringify({
              code: '42P01',
              message: 'relation "rate.categories" does not exist',
            }),
            { status: 404, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify([
            { id: 'cat-1', slug: 'smartphones', display_order: 1 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/rest/v1/master_products')) {
        if (url.includes('category_id=eq.cat-1')) {
          return new Response(JSON.stringify([{ id: 'm-1' }]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    mod._load = function patchedLoad(req, parent, isMain) {
      if (req === 'react') {
        return {
          ...React,
          cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        };
      }
      if (req === './cache-tags') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          withRateDataCache: (fn: (...args: never[]) => Promise<unknown>) => {
            cacheBypassCounter += 1;
            return fn;
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const spec = '../../../server/rate/index?test4909=1';
      const {
        getCachedPopulatedCategorySlugs,
        getCachedPopulatedCategorySlugsStrict,
      } = (await import(spec)) as typeof import('@/server/rate');

      assert.ok(cacheBypassCounter > 0);

      await withEnv(RUNTIME_ENV, async () => {
        fetchMode = 'ok';
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), [
          'smartphones',
        ]);
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), [
          'smartphones',
        ]);

        fetchMode = 'timeout';
        // Non-strict variant must stay nonfatal for force-dynamic routes
        // (/inspect, /compare, /deals) on transient category-nav blips.
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        // Strict ISR variant must fail closed with RateDataUnavailableError.
        await assert.rejects(
          () => getCachedPopulatedCategorySlugsStrict(),
          isRateUnavailable
        );

        fetchMode = 'pgrst205';
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);

        fetchMode = '42p01';
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);
      });

      await withEnv(BUILD_ENV, async () => {
        fetchMode = 'timeout';
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);
      });

      await withEnv(UNCONFIGURED_ENV, async () => {
        fetchMode = 'timeout';
        assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
        assert.deepEqual(await getCachedPopulatedCategorySlugsStrict(), []);
      });
    } finally {
      globalThis.fetch = origFetch;
      mod._load = origLoad;
    }
  });
});

describe('High-traffic ISR pages outage guards (DOS/Rate#4909)', () => {
  const mod = Module as unknown as ModuleLoader;
  const origLoad = mod._load;

  const passThroughComponent = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);

  const noopProxyModule = new Proxy<Record<string, unknown>>(
    { __esModule: true, default: passThroughComponent },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        return passThroughComponent;
      },
    }
  );

  // Mutable per-test mock handlers
  let homeMasterProducts: MasterProduct[] = [makeProduct()];
  let homeGroupWithStatusFn: (rows: MasterProduct[]) => Promise<{
    rows: MasterProduct[];
    itemModelActive: boolean;
    degraded: boolean;
  }> = async (rows) => ({
    rows,
    itemModelActive: true,
    degraded: false,
  });
  let homePlaceDetailsBatchFn: (
    ids: string[]
  ) => Promise<Map<string, unknown>> = async () => new Map();
  let homeMerchantsFn: () => Promise<unknown[]> = async () => [];
  let homeStatsFn: () => Promise<RatePlatformStats> = async () => ({
    ...EMPTY_RATE_PLATFORM_STATS,
    categoriesWithCounts: [
      {
        id: 'c0000000-0000-4000-8000-000000000001',
        parent_id: null,
        slug: 'smartphones',
        name: 'Smartphones',
        icon: null,
        display_order: 1,
        routeHref: '/smartphones',
        productCount: 10,
      },
      {
        id: 'c0000000-0000-4000-8000-000000000009',
        parent_id: null,
        slug: 'cafes',
        name: 'Cafes',
        icon: null,
        display_order: 2,
        routeHref: '/cafes',
        productCount: 5,
      },
    ],
  });
  let merchantOfferAuditFn: () => Promise<unknown> = async () => ({
    activeOfferCount: 2,
    fakeDiscountCount: 0,
    hasUnauditedDiscount: false,
  });
  let merchantDealRadarWithStatusFn: () => Promise<{
    radar: CrossPlatformDealRadarResponse;
    categoryMapDegraded: boolean;
    itemLinksDegraded?: boolean;
    degraded?: boolean;
  }> = async () => ({
    radar: EMPTY_DEAL_RADAR,
    categoryMapDegraded: false,
    itemLinksDegraded: false,
    degraded: false,
  });
  let populatedCategorySlugsFn: () => Promise<string[]> = async () => [
    'smartphones',
  ];
  let populatedCategorySlugsStrictFn: () => Promise<string[]> = async () => [
    'smartphones',
  ];
  let pdpProduct: MasterProduct = makeProduct();
  let pdpCategorySlugMapFn: () => Promise<Map<string, string>> = async () =>
    new Map([
      ['c0000000-0000-4000-8000-000000000001', 'smartphones'],
      ['c0000000-0000-4000-8000-000000000009', 'cafes'],
      ['c0000000-0000-4000-8000-000000000010', 'chains'],
    ]);
  let pdpOffersFn: () => Promise<unknown[]> = async () => [];
  let pdpPlaceDetailFn: () => Promise<unknown> = async () => null;
  let pdpReviewCategoryFn: () => Promise<{
    category: string | null;
  }> = async () => ({ category: 'smartphones' });
  let pdpSocialSummaryFn: () => Promise<ProductSocialSummary | null> =
    async () => null;
  let pdpSocialSummaryResultFn: () => Promise<{
    summary: ProductSocialSummary | null;
    degraded: boolean;
  }> = async () => ({ summary: null, degraded: false });
  let pdpOriginProfileResultFn: () => Promise<{
    profile: typeof EMPTY_PRODUCT_ORIGIN_PROFILE;
    degraded: boolean;
  }> = async () => ({
    profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
    degraded: false,
  });
  let liveCouponsWithStatusFn: () => Promise<{
    coupons: unknown[];
    degraded: boolean;
    expiresAtMsById?: ReadonlyMap<string, number>;
  }> = async () => ({ coupons: [], degraded: false });
  let pdpPeerGroupingDegraded = false;
  let pdpItemRelationsFn: () => Promise<unknown> = async () =>
    EMPTY_ITEM_RELATIONS;
  let pdpChainBranchesFn: () => Promise<unknown> = async () =>
    EMPTY_CHAIN_BRANCHES_PAYLOAD;
  let pdpPlacePhotosFn: () => Promise<PlacePhotosSummary> = async () =>
    EMPTY_PLACE_PHOTOS_SUMMARY;
  let pdpPlacePhotosResultFn: () => Promise<{
    summary: PlacePhotosSummary;
    degraded: boolean;
  }> = async () => ({
    summary: EMPTY_PLACE_PHOTOS_SUMMARY,
    degraded: false,
  });
  let merchantItemSlugsResultFn: () => Promise<{
    slugs: Record<string, string> | null;
    degraded: boolean;
  }> = async () => ({
    slugs: { 'iphone-16-pro-max-256gb': 'iphone-16-pro-max' },
    degraded: false,
  });
  let reviewRequestsWriteAvailableFn: () => Promise<boolean> = async () => true;
  let reviewRequestsWriteAvailabilityResultFn: () => Promise<{
    enabled: boolean;
    degraded: boolean;
  }> = async () => ({ enabled: true, degraded: false });
  let expertClaimEnabledFn: () => Promise<boolean> = async () => true;
  let expertClaimAvailabilityResultFn: () => Promise<{
    enabled: boolean;
    degraded: boolean;
  }> = async () => ({ enabled: true, degraded: false });

  function resetMockHandlers() {
    homeMasterProducts = [makeProduct()];
    homeMasterProductsFn = async () => homeMasterProducts;
    homeGroupWithStatusFn = async (rows) => ({
      rows,
      itemModelActive: true,
      degraded: false,
    });
    homePlaceDetailsBatchFn = async () => new Map();
    homeMerchantsFn = async () => [];
    homeStatsFn = async () => ({
      ...EMPTY_RATE_PLATFORM_STATS,
      categoriesWithCounts: [
        {
          id: 'c0000000-0000-4000-8000-000000000001',
          parent_id: null,
          slug: 'smartphones',
          name: 'Smartphones',
          icon: null,
          display_order: 1,
          routeHref: '/smartphones',
          productCount: 10,
        },
        {
          id: 'c0000000-0000-4000-8000-000000000009',
          parent_id: null,
          slug: 'cafes',
          name: 'Cafes',
          icon: null,
          display_order: 2,
          routeHref: '/cafes',
          productCount: 5,
        },
      ],
    });
    merchantOfferAuditFn = async () => ({
      activeOfferCount: 2,
      fakeDiscountCount: 0,
      hasUnauditedDiscount: false,
    });
    merchantDealRadarWithStatusFn = async () => ({
      radar: EMPTY_DEAL_RADAR,
      categoryMapDegraded: false,
      itemLinksDegraded: false,
      degraded: false,
    });
    populatedCategorySlugsFn = async () => ['smartphones'];
    populatedCategorySlugsStrictFn = async () => ['smartphones'];
    pdpProduct = makeProduct();
    pdpCategorySlugMapFn = async () =>
      new Map([
        ['c0000000-0000-4000-8000-000000000001', 'smartphones'],
        ['c0000000-0000-4000-8000-000000000009', 'cafes'],
        ['c0000000-0000-4000-8000-000000000010', 'chains'],
      ]);
    pdpOffersFn = async () => [];
    pdpPlaceDetailFn = async () => null;
    pdpReviewCategoryFn = async () => ({ category: 'smartphones' });
    pdpSocialSummaryFn = async () => null;
    pdpSocialSummaryResultFn = async () => ({
      summary: null,
      degraded: false,
    });
    pdpOriginProfileResultFn = async () => ({
      profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
      degraded: false,
    });
    liveCouponsWithStatusFn = async () => ({ coupons: [], degraded: false });
    pdpPeerGroupingDegraded = false;
    pdpItemRelationsFn = async () => EMPTY_ITEM_RELATIONS;
    pdpChainBranchesFn = async () => EMPTY_CHAIN_BRANCHES_PAYLOAD;
    pdpPlacePhotosFn = async () => EMPTY_PLACE_PHOTOS_SUMMARY;
    pdpPlacePhotosResultFn = async () => ({
      summary: EMPTY_PLACE_PHOTOS_SUMMARY,
      degraded: false,
    });
    merchantItemSlugsResultFn = async () => ({
      slugs: { 'iphone-16-pro-max-256gb': 'iphone-16-pro-max' },
      degraded: false,
    });
    reviewRequestsWriteAvailableFn = async () => true;
    reviewRequestsWriteAvailabilityResultFn = async () => ({
      enabled: true,
      degraded: false,
    });
    expertClaimEnabledFn = async () => true;
    expertClaimAvailabilityResultFn = async () => ({
      enabled: true,
      degraded: false,
    });
    compareSelectionFn = async () => ({
      catalogCandidates: [makeProduct()],
      rawCandidateSlugs: [makeProduct().slug],
      activeCategory: 'smartphones',
      initialProducts: [makeProduct()],
      hasExplicitCategory: false,
      hasExplicitSlugs: false,
      hasExplicitEmpty: false,
      resolvedSelection: [],
    });
  }

  let compareSelectionFn: () => Promise<{
    catalogCandidates: MasterProduct[];
    rawCandidateSlugs: string[];
    activeCategory: string;
    initialProducts: MasterProduct[];
    hasExplicitCategory: boolean;
    hasExplicitSlugs: boolean;
    hasExplicitEmpty: boolean;
    resolvedSelection: readonly string[] | null | undefined;
  }> = async () => ({
    catalogCandidates: [makeProduct()],
    rawCandidateSlugs: [makeProduct().slug],
    activeCategory: 'smartphones',
    initialProducts: [makeProduct()],
    hasExplicitCategory: false,
    hasExplicitSlugs: false,
    hasExplicitEmpty: false,
    resolvedSelection: [],
  });
  let homeMasterProductsFn: () => Promise<MasterProduct[]> = async () => [
    makeProduct(),
  ];
  let HomeMod: typeof import('../page');
  let CompareMod: typeof import('../compare/page');
  let DealsMod: typeof import('../deals/page');
  let MerchantMod: typeof import('../merchants/[id]/page');
  let MerchantsMod: typeof import('../merchants/page');
  let PdpMod: typeof import('../smartphones/[slug]/page');
  let VersusMod: typeof import('../compare/[versus]/page');
  let WatchlistMod: typeof import('../watchlist/page');
  let BusinessMod: typeof import('../businesses/[slug]/page');
  let RequestsMod: typeof import('../requests/page');
  let ReviewerMod: typeof import('../reviewers/[slug]/page');
  let RewardsMod: typeof import('../rewards/page');

  before(async () => {
    mod._load = function patchedLoad(req, parent, isMain) {
      if (req.endsWith('.css') || req.endsWith('.scss')) {
        const cssProxy = new Proxy<Record<string, string>>(
          {},
          { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
        );
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next-intl/server') {
        const translator = Object.assign((key: string) => key, {
          rich: (key: string) => key,
          has: () => true,
        });
        return {
          setRequestLocale: () => {},
          getTranslations: async () => translator,
          getMessages: async () => ({}),
        };
      }
      if (
        req === './components/page-shell' ||
        req === '../components/page-shell' ||
        req === '../../components/page-shell' ||
        (req.startsWith('@/components/') &&
          req !== '@/components/business/business-labels' &&
          req !== '@/components/merchants/merchant-review-filters' &&
          req !== '@/components/product/compact-client-props' &&
          req !== '@/components/home/compact-hero-products' &&
          req !== '@/components/deals/deals-client-payload' &&
          req !== '@/components/deals/deals-radar-hydrate')
      ) {
        return noopProxyModule;
      }
      if (req === '@/lib/rate-api') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          fetchProductSocialSummary: () => pdpSocialSummaryFn(),
          fetchProductSocialSummaryResult: () => pdpSocialSummaryResultFn(),
          getPlacePhotosSummary: () => pdpPlacePhotosFn(),
          getPlacePhotosSummaryResult: () => pdpPlacePhotosResultFn(),
        };
      }
      if (req === '@/lib/product-origin-profile') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getProductOriginProfile: () =>
            pdpOriginProfileResultFn().then((res) => res.profile),
          getProductOriginProfileResult: () => pdpOriginProfileResultFn(),
        };
      }
      if (req === '@/server/rate/item-route') {
        return {
          getCachedCategorySlugById: () => pdpCategorySlugMapFn(),
          resolveItemRoute: async () => null,
        };
      }
      if (req === '@/server/rate/item-page') {
        return {
          itemSizePanelBytes: () => 0,
          loadItemPageContext: async () => null,
          pickRenderedSize: () => null,
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          getItemSlugsFor: async () =>
            (await merchantItemSlugsResultFn()).slugs,
          getItemSlugsForResult: () => merchantItemSlugsResultFn(),
        };
      }
      if (req === '@/server/rate/compare-selection') {
        return {
          getComparePageSelection: () => compareSelectionFn(),
          getComparePageSelectionStrict: () => compareSelectionFn(),
        };
      }
      if (req === '@/server/rate/item-compare') {
        return {
          resolveVersusPlan: async () => null,
        };
      }
      if (req === '@/server/rate/business-claim') {
        return {
          getMerchantBusinessClaimStatus: async () => ({ claimed: false }),
        };
      }
      if (req === './merchant-v5-data') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getLinkedVerifiedBusinessForMerchant: async () => null,
          getSellerRepliesForReviewIds: async () => ({}),
          getSimilarMerchantsForProfile: async () => [],
        };
      }
      if (req === '@/server/rate/accesstrade-coupons') {
        return {
          getCachedLiveCoupons: async () =>
            (await liveCouponsWithStatusFn()).coupons,
          getCachedLiveCouponsWithStatus: () => liveCouponsWithStatusFn(),
        };
      }
      if (req === '@/server/rate/place-photo-bridge-loader') {
        return {
          loadPlacePhotoBridge: async () => null,
        };
      }
      if (req === '@/server/rate/businesses') {
        return {
          getPublicBusinessDetailResult: async () => ({
            status: 'ok' as const,
            detail: makeBusinessDetail(),
            degraded: false,
          }),
          getPublicBusinessOrganizationRatingResult: async () => ({
            rating: null,
            degraded: false,
          }),
        };
      }
      if (req === '@/server/rate/review-requests') {
        return {
          listReviewRequests: async () => ({
            ok: true,
            requests: [],
            totalOpenCount: 0,
            topRespondents: [],
            sort: 'hot',
            schemaReady: true,
            degraded: false,
          }),
          isReviewRequestsWriteAvailable: () =>
            reviewRequestsWriteAvailableFn(),
          getReviewRequestsWriteAvailabilityResult: () =>
            reviewRequestsWriteAvailabilityResultFn(),
        };
      }
      if (req === '@/server/rate/reviewer-profiles') {
        return {
          getPublicReviewerProfile: async () => makeExternalExpertProfile(),
          isExpertClaimEnabled: () => expertClaimEnabledFn(),
          getExpertClaimAvailabilityResult: () =>
            expertClaimAvailabilityResultFn(),
          isValidReviewerSlug: () => true,
        };
      }
      if (req === '@/server/rate/rewards-hub') {
        return {
          getRewardsHubSummary: async () => makeHealthyRewardsSummary(),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedHomeExpertMasterProducts: async () => [],
          getCachedMasterPlaceDetailsBatch: (ids: string[]) =>
            homePlaceDetailsBatchFn(ids),
          getCachedMasterProducts: () => homeMasterProductsFn(),
          getCachedMerchantsList: () => homeMerchantsFn(),
          getCachedRatePlatformStats: () => homeStatsFn(),
          getCrossPlatformDealRadar: async () => EMPTY_DEAL_RADAR,
          getCrossPlatformDealRadarWithStatus: () =>
            merchantDealRadarWithStatusFn(),
          groupCatalogRowsByItem: async (rows: MasterProduct[]) => rows,
          groupCatalogRowsByItemWithStatus: async (rows: MasterProduct[]) => {
            if (pdpPeerGroupingDegraded) {
              return {
                rows,
                itemModelActive: true,
                degraded: true,
              };
            }
            return homeGroupWithStatusFn(rows);
          },
          getCachedMerchantProfileById: async () => makeMerchant(),
          getCachedMerchantProfileOfferAudit: () => merchantOfferAuditFn(),
          getCachedPopulatedCategorySlugs: () => populatedCategorySlugsFn(),
          getCachedPopulatedCategorySlugsStrict: () =>
            populatedCategorySlugsStrictFn(),
          getCachedCompareMasterProducts: async () => [
            makeProduct({ slug: 'apple-iphone-16-pro-max-256gb' }),
            makeProduct({
              id: '11111111-1111-4111-8111-111111111122',
              slug: 'samsung-galaxy-s25-ultra-256gb',
              name: 'Samsung Galaxy S25 Ultra 256GB',
              brand: 'Samsung',
            }),
          ],
          getMasterProductCategorySlug: () => 'smartphones',
          getMasterProductHref: (p: { slug: string }) =>
            `/smartphones/${p.slug}`,
          getCachedMasterProductBySlug: async () => pdpProduct,
          getCachedMasterProductOffers: () => pdpOffersFn(),
          getCachedMasterPlaceDetail: () => pdpPlaceDetailFn(),
          getCachedPublishedMasterProductCategory: () => pdpReviewCategoryFn(),
          getCachedItemRelations: () => pdpItemRelationsFn(),
          getCachedChainBranches: () => pdpChainBranchesFn(),
          getCachedMasterProductPoints: async () => ({
            rows: [],
            reviewCount: 0,
          }),
          getCachedMasterProductExpertCitations: async () => [],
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
          getCachedPlaceBranchSiblings: async () => [],
          getCachedMasterProductReviewsPage: async () => ({
            reviews: [],
            nextCursor: null,
            totalCount: 0,
          }),
          getCachedMasterProductReviewStarCounts: async () => ({
            1: 0,
            2: 0,
            3: 0,
            4: 0,
            5: 0,
          }),
          getCachedMasterProductReviewSummary: async () => null,
          getCachedMasterProductSiblings: async () => [],
          computeProductRadarSignal: () => ({
            verdict: 'none',
            spreadPct: 0,
            savingsVsMedianPct: 0,
            bestMerchantName: null,
            bestPrice: null,
            medianPrice: null,
            offerCount: 0,
            fakeDiscountCount: 0,
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    const [
      homeMod,
      compareMod,
      dealsMod,
      merchantMod,
      merchantsMod,
      pdpMod,
      versusMod,
      watchlistMod,
      businessMod,
      requestsMod,
      reviewerMod,
      rewardsMod,
    ] = await Promise.all([
      import('../page?test4909=1' as '../page'),
      import('../compare/page?test4909=1' as '../compare/page'),
      import('../deals/page?test4909=1' as '../deals/page'),
      import('../merchants/[id]/page?test4909=1' as '../merchants/[id]/page'),
      import('../merchants/page?test4909=1' as '../merchants/page'),
      import(
        '../smartphones/[slug]/page?test4909=1' as '../smartphones/[slug]/page'
      ),
      import(
        '../compare/[versus]/page?test4909=1' as '../compare/[versus]/page'
      ),
      import('../watchlist/page?test4909=1' as '../watchlist/page'),
      import(
        '../businesses/[slug]/page?test4909=1' as '../businesses/[slug]/page'
      ),
      import('../requests/page?test4909=1' as '../requests/page'),
      import(
        '../reviewers/[slug]/page?test4909=1' as '../reviewers/[slug]/page'
      ),
      import('../rewards/page?test4909=1' as '../rewards/page'),
    ]);

    HomeMod = homeMod;
    CompareMod = compareMod;
    DealsMod = dealsMod;
    MerchantMod = merchantMod;
    MerchantsMod = merchantsMod;
    PdpMod = pdpMod;
    VersusMod = versusMod;
    WatchlistMod = watchlistMod;
    BusinessMod = businessMod;
    RequestsMod = requestsMod;
    ReviewerMod = reviewerMod;
    RewardsMod = rewardsMod;

    assert.equal(HomeMod.revalidate, 600);
    assert.equal(CompareMod.revalidate, 600);
    assert.equal(DealsMod.revalidate, 600);
    assert.equal(MerchantMod.revalidate, 1800);
    assert.equal(MerchantsMod.revalidate, 600);
    assert.equal(PdpMod.revalidate, 1800);
    assert.equal(VersusMod.revalidate, 1800);
    assert.equal(WatchlistMod.revalidate, 600);
    assert.equal(BusinessMod.revalidate, 1800);
    assert.equal(RequestsMod.revalidate, 300);
    assert.equal(ReviewerMod.revalidate, 1800);
    assert.equal(RewardsMod.revalidate, 300);
  });

  after(() => {
    mod._load = origLoad;
  });

  it('Home: fails closed on runtime item-grouping and place-details outages, fails open on build/unconfigured/missing-schema', async () => {
    const placeProduct = makeProduct({
      id: '11111111-1111-4111-8111-111111111199',
      slug: 'highlands-coffee-ben-thanh',
      name: 'Highlands Coffee Ben Thanh',
      entity_type: 'place',
      category_id: 'c0000000-0000-4000-8000-000000000009',
      metadata: { category_slug: 'cafes' },
      specifications: {
        category_slug: 'cafes',
      } as MasterProduct['specifications'],
    });

    await withEnv(RUNTIME_ENV, async () => {
      resetMockHandlers();
      // Healthy render
      assert.ok(
        React.isValidElement(
          await HomeMod.default({ params: Promise.resolve({ locale: 'vi' }) })
        )
      );

      // 1a. resolveHomeGroupedCatalog rejects on injected groupByItem runtime outage
      await assert.rejects(
        () =>
          HomeMod.resolveHomeGroupedCatalog([makeProduct()], async () => {
            throw RUNTIME_TIMEOUT_ERR;
          }),
        isRateUnavailable
      );

      // 1b. resolveHomeGroupedCatalog fails open on ItemModelUnavailableError / PGRST205 / 42P01
      for (const missingErr of [
        ITEM_MODEL_MISSING,
        MISSING_PGRST205,
        MISSING_42P01,
      ]) {
        const res = await HomeMod.resolveHomeGroupedCatalog(
          [makeProduct()],
          async () => {
            throw missingErr;
          }
        );
        assert.equal(res.gridProducts.length, 1);
      }

      // 1c. Home() propagates degraded item grouping status during runtime ISR
      homeGroupWithStatusFn = async (rows) => ({
        rows,
        itemModelActive: true,
        degraded: true,
      });
      await assert.rejects(
        () => HomeMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // 1d. Home() propagates getCachedMasterPlaceDetailsBatch outage during runtime ISR
      resetMockHandlers();
      homeMasterProducts = [placeProduct];
      homePlaceDetailsBatchFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => HomeMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // 1e. Home() fails open on missing-schema place details error
      homePlaceDetailsBatchFn = async () => {
        throw MISSING_PGRST205;
      };
      assert.ok(
        React.isValidElement(
          await HomeMod.default({ params: Promise.resolve({ locale: 'vi' }) })
        )
      );

      // 1f. Home() propagates degraded deal radar status during runtime ISR
      // Exercise each degraded flag independently (without short-circuiting).
      for (const degradedPayload of [
        {
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: true,
          itemLinksDegraded: false,
          degraded: false,
        },
        {
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: true,
          degraded: false,
        },
        {
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: false,
          degraded: true,
        },
      ]) {
        resetMockHandlers();
        merchantDealRadarWithStatusFn = async () => degradedPayload;
        await assert.rejects(
          () => HomeMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
          isRateUnavailable
        );
      }
    });

    // Build phase & unconfigured env fail open cleanly
    for (const env of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(env, async () => {
        resetMockHandlers();
        homeMasterProducts = [placeProduct];
        homeGroupWithStatusFn = async (rows) => ({
          rows,
          itemModelActive: true,
          degraded: true,
        });
        homePlaceDetailsBatchFn = async () => {
          throw RUNTIME_TIMEOUT_ERR;
        };
        merchantDealRadarWithStatusFn = async () => ({
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: true,
          degraded: true,
        });
        assert.ok(
          React.isValidElement(
            await HomeMod.default({
              params: Promise.resolve({ locale: 'en' }),
            })
          )
        );
      });
    }
  });

  it('Merchant Profile: fails closed on runtime offer-audit and degraded deal-radar outages, fails open on build/unconfigured/missing-schema', async () => {
    const params = () =>
      Promise.resolve({
        locale: 'vi',
        id: '22222222-2222-4222-8222-222222222222',
      });

    await withEnv(RUNTIME_ENV, async () => {
      resetMockHandlers();
      assert.ok(
        React.isValidElement(await MerchantMod.default({ params: params() }))
      );

      // Offer audit runtime outage -> RateDataUnavailableError
      merchantOfferAuditFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => MerchantMod.default({ params: params() }),
        isRateUnavailable
      );

      // Missing schema on offer audit -> fail open
      merchantOfferAuditFn = async () => {
        throw MISSING_42P01;
      };
      assert.ok(
        React.isValidElement(await MerchantMod.default({ params: params() }))
      );

      // Deal radar degraded (categoryMapDegraded / itemLinksDegraded / degraded) -> RateDataUnavailableError
      for (const degradedPayload of [
        {
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: true,
          itemLinksDegraded: false,
          degraded: false,
        },
        {
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: true,
          degraded: false,
        },
        {
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: false,
          degraded: true,
        },
      ]) {
        resetMockHandlers();
        merchantDealRadarWithStatusFn = async () => degradedPayload;
        await assert.rejects(
          () => MerchantMod.default({ params: params() }),
          isRateUnavailable
        );
      }

      // Item-slug lookup degraded -> RateDataUnavailableError at runtime (DOS/Rate#4923)
      resetMockHandlers();
      merchantItemSlugsResultFn = async () => ({
        slugs: null,
        degraded: true,
      });
      await assert.rejects(
        () => MerchantMod.default({ params: params() }),
        isRateUnavailable
      );

      // Item-slug lookup unavailable (Item model off / missing schema) -> fail open
      resetMockHandlers();
      merchantItemSlugsResultFn = async () => ({
        slugs: null,
        degraded: false,
      });
      assert.ok(
        React.isValidElement(await MerchantMod.default({ params: params() }))
      );
    });

    for (const env of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(env, async () => {
        resetMockHandlers();
        merchantOfferAuditFn = async () => {
          throw RUNTIME_TIMEOUT_ERR;
        };
        merchantDealRadarWithStatusFn = async () => ({
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: true,
          degraded: true,
        });
        merchantItemSlugsResultFn = async () => ({
          slugs: null,
          degraded: true,
        });
        assert.ok(
          React.isValidElement(await MerchantMod.default({ params: params() }))
        );
      });
    }
  });

  it('PDP generateMetadata & ProductDetailView: fail closed on runtime DB outages across all optional reads, fail open on build/unconfigured/missing-schema', async () => {
    const baseProduct = makeProduct({
      item_id: '55555555-5555-4555-8555-555555555555',
    } as Partial<MasterProduct>);
    const placeProduct = makeProduct({
      id: '11111111-1111-4111-8111-111111111198',
      slug: 'highlands-coffee-q1',
      entity_type: 'place',
      category_id: 'c0000000-0000-4000-8000-000000000009',
      metadata: { category_slug: 'cafes' },
      specifications: {
        category_slug: 'cafes',
      } as MasterProduct['specifications'],
    });
    const chainProduct = makeProduct({
      id: '11111111-1111-4111-8111-111111111197',
      slug: 'highlands-coffee-chain',
      entity_type: 'organization',
      category_id: 'c0000000-0000-4000-8000-000000000010',
      item_id: '55555555-5555-4555-8555-555555555556',
      metadata: { category_slug: 'chains' },
      specifications: {
        category_slug: 'chains',
      } as MasterProduct['specifications'],
    } as Partial<MasterProduct>);

    await withEnv(RUNTIME_ENV, async () => {
      // generateMetadata: offers outage
      resetMockHandlers();
      pdpProduct = baseProduct;
      pdpOffersFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () =>
          PdpMod.generateCategoryProductMetadata(
            Promise.resolve({ locale: 'vi', slug: baseProduct.slug }),
            '/smartphones'
          ),
        isRateUnavailable
      );

      // generateMetadata: place detail outage
      resetMockHandlers();
      pdpProduct = placeProduct;
      pdpPlaceDetailFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () =>
          PdpMod.generateCategoryProductMetadata(
            Promise.resolve({ locale: 'vi', slug: placeProduct.slug }),
            '/cafes'
          ),
        isRateUnavailable
      );

      // generateMetadata: missing-schema fails open
      pdpPlaceDetailFn = async () => {
        throw MISSING_PGRST205;
      };
      const meta = await PdpMod.generateCategoryProductMetadata(
        Promise.resolve({ locale: 'vi', slug: placeProduct.slug }),
        '/cafes'
      );
      assert.ok(meta.title);

      // ProductDetailView: each optional read runtime outage fails closed
      const retailFaultCases: Array<{ name: string; inject: () => void }> = [
        {
          name: 'getCachedPublishedMasterProductCategory',
          inject: () => {
            pdpReviewCategoryFn = async () => {
              throw RUNTIME_TIMEOUT_ERR;
            };
          },
        },
        {
          name: 'fetchProductSocialSummaryResult (degraded: true)',
          inject: () => {
            pdpSocialSummaryResultFn = async () => ({
              summary: null,
              degraded: true,
            });
          },
        },
        {
          name: 'fetchProductSocialSummaryResult (rejected)',
          inject: () => {
            pdpSocialSummaryResultFn = async () => {
              throw RUNTIME_TIMEOUT_ERR;
            };
          },
        },
        {
          name: 'getProductOriginProfileResult (degraded: true)',
          inject: () => {
            pdpOriginProfileResultFn = async () => ({
              profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
              degraded: true,
            });
          },
        },
        {
          name: 'getProductOriginProfileResult (rejected)',
          inject: () => {
            pdpOriginProfileResultFn = async () => {
              throw RUNTIME_TIMEOUT_ERR;
            };
          },
        },
        {
          name: 'groupCatalogRowsByItemWithStatus (degraded peers)',
          inject: () => {
            pdpPeerGroupingDegraded = true;
          },
        },
        {
          name: 'getCachedItemRelations',
          inject: () => {
            pdpItemRelationsFn = async () => {
              throw RUNTIME_TIMEOUT_ERR;
            };
          },
        },
      ];

      for (const tc of retailFaultCases) {
        resetMockHandlers();
        pdpProduct = baseProduct;
        tc.inject();
        await assert.rejects(
          () =>
            PdpMod.ProductDetailView({
              params: Promise.resolve({ locale: 'vi', slug: baseProduct.slug }),
              categoryBasePath: '/smartphones',
            }),
          isRateUnavailable,
          `ProductDetailView must fail closed when ${tc.name} fails at runtime`
        );
      }

      // ProductDetailView: getCachedChainBranches runtime outage on chains
      resetMockHandlers();
      pdpProduct = chainProduct;
      pdpChainBranchesFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () =>
          PdpMod.ProductDetailView({
            params: Promise.resolve({ locale: 'vi', slug: chainProduct.slug }),
            categoryBasePath: '/chains',
          }),
        isRateUnavailable
      );

      // ProductDetailView: getPlacePhotosSummaryResult runtime outage on place (degraded & rejected)
      resetMockHandlers();
      pdpProduct = placeProduct;
      pdpPlacePhotosResultFn = async () => ({
        summary: EMPTY_PLACE_PHOTOS_SUMMARY,
        degraded: true,
      });
      await assert.rejects(
        () =>
          PdpMod.ProductDetailView({
            params: Promise.resolve({ locale: 'vi', slug: placeProduct.slug }),
            categoryBasePath: '/cafes',
          }),
        isRateUnavailable
      );

      pdpPlacePhotosResultFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () =>
          PdpMod.ProductDetailView({
            params: Promise.resolve({ locale: 'vi', slug: placeProduct.slug }),
            categoryBasePath: '/cafes',
          }),
        isRateUnavailable
      );

      // ProductDetailView: missing place_photos schema (degraded: false) fails open
      pdpPlacePhotosResultFn = async () => ({
        summary: EMPTY_PLACE_PHOTOS_SUMMARY,
        degraded: false,
      });
      assert.ok(
        React.isValidElement(
          await PdpMod.ProductDetailView({
            params: Promise.resolve({ locale: 'vi', slug: placeProduct.slug }),
            categoryBasePath: '/cafes',
          })
        )
      );

      // ProductDetailView: pre-rollout missing schema errors fail open
      resetMockHandlers();
      pdpProduct = baseProduct;
      pdpReviewCategoryFn = async () => {
        throw MISSING_PGRST205;
      };
      pdpSocialSummaryResultFn = async () => ({
        summary: null,
        degraded: false,
      });
      pdpOriginProfileResultFn = async () => ({
        profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
        degraded: false,
      });
      pdpItemRelationsFn = async () => {
        throw ITEM_MODEL_MISSING;
      };
      assert.ok(
        React.isValidElement(
          await PdpMod.ProductDetailView({
            params: Promise.resolve({ locale: 'vi', slug: baseProduct.slug }),
            categoryBasePath: '/smartphones',
          })
        )
      );
    });

    // Build phase & unconfigured env fail open for both metadata and render
    for (const env of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(env, async () => {
        resetMockHandlers();
        pdpProduct = baseProduct;
        pdpOffersFn = async () => {
          throw RUNTIME_TIMEOUT_ERR;
        };
        const meta = await PdpMod.generateCategoryProductMetadata(
          Promise.resolve({ locale: 'en', slug: baseProduct.slug }),
          '/smartphones'
        );
        assert.ok(meta.title);

        resetMockHandlers();
        pdpProduct = baseProduct;
        pdpReviewCategoryFn = async () => {
          throw RUNTIME_TIMEOUT_ERR;
        };
        pdpSocialSummaryResultFn = async () => ({
          summary: null,
          degraded: true,
        });
        pdpOriginProfileResultFn = async () => ({
          profile: EMPTY_PRODUCT_ORIGIN_PROFILE,
          degraded: true,
        });
        pdpPeerGroupingDegraded = true;
        pdpItemRelationsFn = async () => {
          throw RUNTIME_TIMEOUT_ERR;
        };
        assert.ok(
          React.isValidElement(
            await PdpMod.ProductDetailView({
              params: Promise.resolve({ locale: 'en', slug: baseProduct.slug }),
              categoryBasePath: '/smartphones',
            })
          )
        );

        resetMockHandlers();
        pdpProduct = placeProduct;
        pdpPlacePhotosResultFn = async () => ({
          summary: EMPTY_PLACE_PHOTOS_SUMMARY,
          degraded: true,
        });
        assert.ok(
          React.isValidElement(
            await PdpMod.ProductDetailView({
              params: Promise.resolve({
                locale: 'en',
                slug: placeProduct.slug,
              }),
              categoryBasePath: '/cafes',
            })
          )
        );
      });
    }
  });

  it('Compare hub: fails closed on runtime selection, item-slug, popular-pair, and populated-category outages, fails open on build/unconfigured/missing-schema (DOS/Rate#7080)', async () => {
    const strictOutage = () =>
      new RateDataUnavailableError(
        'populated category slugs',
        RUNTIME_TIMEOUT_ERR
      );

    await withEnv(RUNTIME_ENV, async () => {
      // Healthy render succeeds
      resetMockHandlers();
      assert.ok(
        React.isValidElement(
          await CompareMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          })
        )
      );

      // Selection / catalog outage -> fails closed
      resetMockHandlers();
      compareSelectionFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => CompareMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Item slug lookup degraded -> fails closed
      resetMockHandlers();
      merchantItemSlugsResultFn = async () => ({
        slugs: null,
        degraded: true,
      });
      await assert.rejects(
        () => CompareMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Popular pairs remote fallback outage -> fails closed
      resetMockHandlers();
      compareSelectionFn = async () => ({
        catalogCandidates: [],
        rawCandidateSlugs: [],
        activeCategory: 'smartphones',
        initialProducts: [],
        hasExplicitCategory: false,
        hasExplicitSlugs: false,
        hasExplicitEmpty: false,
        resolvedSelection: [],
      });
      homeMasterProductsFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => CompareMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Populated category slugs strict outage -> fails closed
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () => CompareMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Missing schema / item model unavailable -> fails open cleanly
      for (const missingErr of [
        MISSING_PGRST205,
        MISSING_42P01,
        ITEM_MODEL_MISSING,
      ]) {
        resetMockHandlers();
        compareSelectionFn = async () => {
          throw missingErr;
        };
        assert.ok(
          React.isValidElement(
            await CompareMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            })
          )
        );
      }
    });

    // Build phase & unconfigured env fail open on degraded flags and transient throws
    for (const env of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(env, async () => {
        resetMockHandlers();
        merchantItemSlugsResultFn = async () => ({
          slugs: null,
          degraded: true,
        });
        populatedCategorySlugsStrictFn = async () => [];
        assert.ok(
          React.isValidElement(
            await CompareMod.default({
              params: Promise.resolve({ locale: 'en' }),
            })
          )
        );
      });
    }
  });

  it('Deals: fails closed on runtime catalog, grouping, deal-radar, and populated-category outages, fails open on build/unconfigured/missing-schema (DOS/Rate#7075)', async () => {
    const strictOutage = () =>
      new RateDataUnavailableError(
        'populated category slugs',
        RUNTIME_TIMEOUT_ERR
      );

    await withEnv(RUNTIME_ENV, async () => {
      // Healthy render succeeds
      resetMockHandlers();
      assert.ok(
        React.isValidElement(
          await DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) })
        )
      );

      // Primary/supplementary catalog DB outage -> fails closed
      resetMockHandlers();
      homeMasterProductsFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Item grouping degraded status -> fails closed
      resetMockHandlers();
      homeGroupWithStatusFn = async (rows) => ({
        rows,
        itemModelActive: true,
        degraded: true,
      });
      await assert.rejects(
        () => DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Item grouping runtime throw -> fails closed
      resetMockHandlers();
      homeGroupWithStatusFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Deal radar degraded flags -> fail closed
      for (const patch of [
        { degraded: true },
        { categoryMapDegraded: true },
        { itemLinksDegraded: true },
      ]) {
        resetMockHandlers();
        merchantDealRadarWithStatusFn = async () => ({
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: false,
          itemLinksDegraded: false,
          degraded: false,
          ...patch,
        });
        await assert.rejects(
          () => DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
          isRateUnavailable
        );
      }

      // Deal radar runtime throw -> fails closed
      resetMockHandlers();
      merchantDealRadarWithStatusFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () => DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Populated category slugs strict outage -> fails closed
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () => DealsMod.default({ params: Promise.resolve({ locale: 'vi' }) }),
        isRateUnavailable
      );

      // Live coupons degraded -> survives without HTTP 500 and keeps last-good snapshot (DOS/Rate#7081)
      resetMockHandlers();
      const findSuspenseChild = (
        node: React.ReactNode
      ): React.ReactElement | null => {
        if (!React.isValidElement(node)) return null;
        if (node.type === React.Suspense) {
          const child = (node.props as { children?: React.ReactNode }).children;
          return React.isValidElement(child) ? child : null;
        }
        const children = (node.props as { children?: React.ReactNode })
          .children;
        for (const child of React.Children.toArray(children)) {
          const found = findSuspenseChild(child);
          if (found) return found;
        }
        return null;
      };
      const dealsTree = await DealsMod.default({
        params: Promise.resolve({ locale: 'vi' }),
      });
      const couponsEl = findSuspenseChild(dealsTree);
      assert.ok(couponsEl && typeof couponsEl.type === 'function');
      const runCouponsSection =
        couponsEl.type as () => Promise<React.ReactElement>;
      // Healthy non-empty response seeds last-good snapshot
      const sampleCoupon = {
        id: 'c-1',
        storeName: 'Shopee',
        domain: 'shopee.vn',
        code: 'TEST50K',
        description: 'Giam 50K',
        outboundUrl: 'https://shopee.vn',
        expiresDateLabel: '31/12/2099',
      };
      const expiringSoonCoupon = {
        id: 'c-expired',
        storeName: 'Tiki',
        domain: 'tiki.vn',
        code: 'EXPIRED10K',
        description: 'Expired during outage',
        outboundUrl: 'https://tiki.vn',
        expiresDateLabel: '31/12/2099',
      };
      liveCouponsWithStatusFn = async () => ({
        coupons: [sampleCoupon, expiringSoonCoupon],
        degraded: false,
        expiresAtMsById: new Map([['c-expired', Date.now() - 1_000]]),
      });
      const healthyCouponsEl = await runCouponsSection();
      assert.ok(React.isValidElement(healthyCouponsEl));
      // Transient outage does NOT throw, preserves unexpired last-good coupons,
      // and drops coupons whose end timestamp elapsed.
      liveCouponsWithStatusFn = async () => ({ coupons: [], degraded: true });
      const degradedCouponsEl = await runCouponsSection();
      assert.ok(React.isValidElement(degradedCouponsEl));
      const degradedInner = React.Children.toArray(
        (degradedCouponsEl.props as { children?: React.ReactNode }).children
      ).find((child) => React.isValidElement(child)) as
        React.ReactElement<{ coupons?: unknown[] }> | undefined;
      assert.deepEqual(degradedInner?.props.coupons, [sampleCoupon]);
      // Legitimate empty list clears last-good snapshot cleanly
      liveCouponsWithStatusFn = async () => ({ coupons: [], degraded: false });
      assert.ok(React.isValidElement(await runCouponsSection()));

      // Missing schema / item model unavailable -> fails open cleanly
      for (const missingErr of [
        MISSING_PGRST205,
        MISSING_42P01,
        ITEM_MODEL_MISSING,
      ]) {
        resetMockHandlers();
        homeGroupWithStatusFn = async () => {
          throw missingErr;
        };
        merchantDealRadarWithStatusFn = async () => {
          throw missingErr;
        };
        assert.ok(
          React.isValidElement(
            await DealsMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            })
          )
        );
      }
    });

    // Build phase & unconfigured env fail open on degraded flags and transient throws
    for (const env of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(env, async () => {
        resetMockHandlers();
        homeGroupWithStatusFn = async (rows) => ({
          rows,
          itemModelActive: true,
          degraded: true,
        });
        merchantDealRadarWithStatusFn = async () => ({
          radar: EMPTY_DEAL_RADAR,
          categoryMapDegraded: true,
          itemLinksDegraded: true,
          degraded: true,
        });
        populatedCategorySlugsStrictFn = async () => [];
        liveCouponsWithStatusFn = async () => ({ coupons: [], degraded: true });
        assert.ok(
          React.isValidElement(
            await DealsMod.default({
              params: Promise.resolve({ locale: 'en' }),
            })
          )
        );
        const buildTree = await DealsMod.default({
          params: Promise.resolve({ locale: 'en' }),
        });
        const findSuspenseEl = (
          node: React.ReactNode
        ): React.ReactElement | null => {
          if (!React.isValidElement(node)) return null;
          if (node.type === React.Suspense) {
            const child = (node.props as { children?: React.ReactNode })
              .children;
            return React.isValidElement(child) ? child : null;
          }
          const children = (node.props as { children?: React.ReactNode })
            .children;
          for (const child of React.Children.toArray(children)) {
            const found = findSuspenseEl(child);
            if (found) return found;
          }
          return null;
        };
        const buildCouponsEl = findSuspenseEl(buildTree);
        assert.ok(buildCouponsEl && typeof buildCouponsEl.type === 'function');
        assert.ok(
          React.isValidElement(
            await (buildCouponsEl.type as () => Promise<React.ReactElement>)()
          )
        );
      });
    }
  });

  it('All 9 ISR pages calling populated categories use getCachedPopulatedCategorySlugsStrict and fail closed on runtime nav/CTA DB outages', async () => {
    const strictOutage = () =>
      new RateDataUnavailableError(
        'populated category slugs',
        RUNTIME_TIMEOUT_ERR
      );

    await withEnv(RUNTIME_ENV, async () => {
      // 1. businesses/[slug]
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          BusinessMod.default({
            params: Promise.resolve({ locale: 'vi', slug: 'acme-corp' }),
          }),
        isRateUnavailable
      );
      populatedCategorySlugsStrictFn = async () => [];
      assert.ok(
        React.isValidElement(
          await BusinessMod.default({
            params: Promise.resolve({ locale: 'vi', slug: 'acme-corp' }),
          })
        )
      );

      // 2. requests
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          RequestsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          }),
        isRateUnavailable
      );
      resetMockHandlers();
      reviewRequestsWriteAvailabilityResultFn = async () => ({
        enabled: false,
        degraded: true,
      });
      await assert.rejects(
        () =>
          RequestsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          }),
        isRateUnavailable
      );
      reviewRequestsWriteAvailabilityResultFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () =>
          RequestsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          }),
        isRateUnavailable
      );
      reviewRequestsWriteAvailabilityResultFn = async () => ({
        enabled: false,
        degraded: false,
      });
      assert.ok(
        React.isValidElement(
          await RequestsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          })
        )
      );

      // 3. reviewers/[slug]
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          ReviewerMod.default({
            params: Promise.resolve({ locale: 'vi', slug: 'gsmarena' }),
          }),
        isRateUnavailable
      );
      resetMockHandlers();
      expertClaimAvailabilityResultFn = async () => ({
        enabled: false,
        degraded: true,
      });
      await assert.rejects(
        () =>
          ReviewerMod.default({
            params: Promise.resolve({ locale: 'vi', slug: 'gsmarena' }),
          }),
        isRateUnavailable
      );
      expertClaimAvailabilityResultFn = async () => {
        throw RUNTIME_TIMEOUT_ERR;
      };
      await assert.rejects(
        () =>
          ReviewerMod.default({
            params: Promise.resolve({ locale: 'vi', slug: 'gsmarena' }),
          }),
        isRateUnavailable
      );
      expertClaimAvailabilityResultFn = async () => ({
        enabled: false,
        degraded: false,
      });
      assert.ok(
        React.isValidElement(
          await ReviewerMod.default({
            params: Promise.resolve({ locale: 'vi', slug: 'gsmarena' }),
          })
        )
      );

      // 4. rewards
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          RewardsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          }),
        isRateUnavailable
      );
      populatedCategorySlugsStrictFn = async () => [];
      assert.ok(
        React.isValidElement(
          await RewardsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          })
        )
      );

      // 5. merchants/[id]
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          MerchantMod.default({
            params: Promise.resolve({
              locale: 'vi',
              id: '22222222-2222-4222-8222-222222222222',
            }),
          }),
        isRateUnavailable
      );

      // 6. smartphones/[slug] (PDP)
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          PdpMod.ProductDetailView({
            params: Promise.resolve({
              locale: 'vi',
              slug: 'iphone-16-pro-max-256gb',
            }),
            categoryBasePath: '/smartphones',
          }),
        isRateUnavailable
      );

      // 7. merchants directory
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          MerchantsMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          }),
        isRateUnavailable
      );

      // 8. compare/[versus]
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          VersusMod.default({
            params: Promise.resolve({
              locale: 'vi',
              versus:
                'apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
            }),
          }),
        isRateUnavailable
      );

      // 9. watchlist
      resetMockHandlers();
      populatedCategorySlugsStrictFn = async () => {
        throw strictOutage();
      };
      await assert.rejects(
        () =>
          WatchlistMod.default({
            params: Promise.resolve({ locale: 'vi' }),
          }),
        isRateUnavailable
      );
    });

    // Build phase & unconfigured env fail open cleanly across all 4 pages
    for (const env of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(env, async () => {
        resetMockHandlers();
        populatedCategorySlugsStrictFn = async () => [];
        reviewRequestsWriteAvailabilityResultFn = async () => ({
          enabled: false,
          degraded: true,
        });
        expertClaimAvailabilityResultFn = async () => ({
          enabled: false,
          degraded: true,
        });

        assert.ok(
          React.isValidElement(
            await BusinessMod.default({
              params: Promise.resolve({ locale: 'en', slug: 'acme-corp' }),
            })
          )
        );
        assert.ok(
          React.isValidElement(
            await RequestsMod.default({
              params: Promise.resolve({ locale: 'en' }),
            })
          )
        );
        assert.ok(
          React.isValidElement(
            await ReviewerMod.default({
              params: Promise.resolve({ locale: 'en', slug: 'gsmarena' }),
            })
          )
        );
        assert.ok(
          React.isValidElement(
            await RewardsMod.default({
              params: Promise.resolve({ locale: 'en' }),
            })
          )
        );
      });
    }
  });
});
