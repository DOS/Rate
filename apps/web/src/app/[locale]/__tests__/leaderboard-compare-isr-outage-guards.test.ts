/**
 * Regression suite for DOS/Rate#4925:
 * Protects the final two unguarded high-traffic ISR routes (`/leaderboard` and
 * `/compare/[versus]`) against silent runtime DB outage cache poisoning while
 * keeping build-phase, unconfigured-env, and pre-rollout missing-schema/RPC
 * renders fail-open and preserving backwards compatibility for legacy helpers.
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, before, describe, it } from 'node:test';
import React from 'react';
import type { MasterProduct } from '@repo/shared-data';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  resetRateClientForTests,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import {
  getLeaderboardCategoryViewCounts,
  getLeaderboardCategoryViewCountsWithStatus,
  getLeaderboardFilteredCounts,
  getLeaderboardFilteredCountsWithStatus,
} from '@/server/rate/leaderboard-rows';
import {
  whenItemModel,
  whenItemModelResult,
} from '@/server/rate/item-directory';
import {
  resolveVersusPlan,
  resolveVersusPlanResult,
} from '@/server/rate/item-compare';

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
  NEXT_PUBLIC_SUPABASE_URL: 'https://isr-4925.supabase.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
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

const BUILD_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: 'phase-production-build',
  NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder-anon-key',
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

const isRateUnavailable = (err: unknown): boolean =>
  err instanceof RateDataUnavailableError ||
  (typeof err === 'object' &&
    err !== null &&
    Object.prototype.hasOwnProperty.call(err, 'name') &&
    (err as { name?: unknown }).name === 'RateDataUnavailableError');

const MISSING_42883 = Object.assign(
  new Error(
    'function rate.get_most_viewed_categories(integer, integer) does not exist'
  ),
  { code: '42883' }
);
const MISSING_PGRST202 = Object.assign(
  new Error(
    'Could not find the function rate.get_most_viewed_categories in the schema cache'
  ),
  { code: 'PGRST202' }
);
const MISSING_PGRST205 = Object.assign(
  new Error('Could not find the table in schema cache'),
  { code: 'PGRST205' }
);
const MISSING_42P01 = Object.assign(
  new Error('relation "rate.items" does not exist'),
  { code: '42P01' }
);
const MISSING_42501 = Object.assign(
  new Error('permission denied for function get_most_viewed_categories'),
  { code: '42501' }
);
const ITEM_MODEL_MISSING = new ItemModelUnavailableError('items', {
  code: 'PGRST205',
  message: 'table missing',
});
const RUNTIME_TIMEOUT_ERR = Object.assign(
  new Error('canceling statement due to statement timeout'),
  { code: '57014' }
);
const RUNTIME_PGRST002_ERR = Object.assign(
  new Error('Could not query the database for the schema cache. Retrying.'),
  { code: 'PGRST002', status: 503 }
);
const RUNTIME_PREPARED_STMT_ERR = Object.assign(
  new Error('prepared statement "pgrst_1" does not exist'),
  { code: '26000' }
);

function makeProduct(overrides: Partial<MasterProduct> = {}): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-111111114925',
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
    updated_at: '2026-12-25T00:00:00.000Z',
    ...overrides,
  } as unknown as MasterProduct;
}

function makeItem(id: string, slug: string, name: string): RateItem {
  return {
    id,
    item_key: `brand:${slug}`,
    slug,
    name,
    brand: 'Brand',
    model: name,
    category_id: 'c0000000-0000-4000-8000-000000000001',
    default_variant_id: null,
    min_price: 20_000_000,
    max_price: 25_000_000,
    price_variant_count: 1,
    merchant_count: 3,
    listing_count: 3,
    unknown_variant_listing_count: 0,
    updated_at: '2026-12-25T00:00:00.000Z',
  };
}

function makeVariant(
  id: string,
  itemId: string,
  slug: string,
  variantKey = '256gb'
): RateItemVariant {
  return {
    id,
    item_id: itemId,
    slug,
    name: slug,
    variant_key: variantKey,
    variant_name: variantKey.toUpperCase(),
    sort_order: 1,
    storage_gb: 256,
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 2,
  };
}

describe('DOS/Rate#4925: server helpers status & backwards compatibility', () => {
  it('getLeaderboardCategoryViewCountsWithStatus distinguishes missing RPC/schema from transient outages and keeps getLeaderboardCategoryViewCounts backwards-compatible', async () => {
    const healthyClient = {
      rpc: async () => ({
        data: [
          { category_slug: 'smartphones', total_views: '4820' },
          { category_slug: 'laptops', total_views: 1200 },
        ],
        error: null,
      }),
    };

    const healthy = await getLeaderboardCategoryViewCountsWithStatus({
      client: healthyClient,
    });
    assert.deepEqual(healthy, {
      counts: { smartphones: 4820, laptops: 1200 },
      degraded: false,
    });
    assert.deepEqual(
      await getLeaderboardCategoryViewCounts({ client: healthyClient }),
      { smartphones: 4820, laptops: 1200 }
    );

    // Pre-rollout missing RPC / missing table -> degraded: false (fail open)
    for (const missingErr of [
      {
        code: '42883',
        message: 'function rate.get_most_viewed_categories does not exist',
      },
      {
        code: 'PGRST202',
        message: 'Could not find the function in schema cache',
      },
      { code: 'PGRST205', message: 'Could not find the table in schema cache' },
      {
        code: '42P01',
        message: 'relation "rate.item_view_daily" does not exist',
      },
      {
        code: '42501',
        message: 'permission denied for function get_most_viewed_categories',
      },
      { status: 404, message: 'Not Found' },
      {
        message: 'Could not find the function rate.get_most_viewed_categories',
      },
    ]) {
      const warnCalls: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        warnCalls.push(args.map((arg) => String(arg)).join(' '));
      };
      try {
        const resolvedMissing =
          await getLeaderboardCategoryViewCountsWithStatus({
            client: {
              rpc: async () => ({ data: null, error: missingErr }),
            },
          });
        assert.deepEqual(
          resolvedMissing,
          { counts: {}, degraded: false },
          `expected degraded: false for resolved missing RPC error ${JSON.stringify(missingErr)}`
        );

        const rejectedMissing =
          await getLeaderboardCategoryViewCountsWithStatus({
            client: {
              rpc: async () => {
                throw missingErr;
              },
            },
          });
        assert.deepEqual(
          rejectedMissing,
          { counts: {}, degraded: false },
          `expected degraded: false for rejected missing RPC error ${JSON.stringify(missingErr)}`
        );
      } finally {
        console.error = origError;
      }
      if ('code' in missingErr && missingErr.code === '42501') {
        assert.equal(
          warnCalls.filter(
            (line) => line.includes('"level":"warn"') && line.includes('42501')
          ).length,
          2,
          'expected exactly one warning log per resolved/rejected 42501 error'
        );
      }
    }

    // Top-level Supabase envelope HTTP status (DOS/Rate#4936):
    // - envelope status 404 with code-less error -> fails open (pre-rollout missing RPC)
    // - envelope status 5xx with code-less error (even misleading missing-RPC/table text) -> fails closed
    const envelope404 = await getLeaderboardCategoryViewCountsWithStatus({
      client: {
        rpc: async () => ({
          data: null,
          status: 404,
          error: { message: 'Not Found' },
        }),
      },
    });
    assert.deepEqual(envelope404, { counts: {}, degraded: false });

    for (const envelope5xx of [
      {
        data: null,
        status: 503,
        error: {
          message:
            'Could not find the function rate.get_most_viewed_categories in the schema cache',
        },
      },
      {
        data: null,
        status: 503,
        error: {
          message: 'Could not find the table in the schema cache',
        },
      },
      {
        data: null,
        status: 500,
        error: { message: 'Internal Server Error' },
      },
      // DOS/Rate#4952: HTTP 5xx must take precedence over misleading missing-RPC codes.
      {
        data: null,
        status: 503,
        error: {
          code: '42883',
          message:
            'function rate.get_most_viewed_categories(integer, integer) does not exist',
        },
      },
      {
        data: null,
        status: 503,
        error: {
          code: 'PGRST202',
          status: 404,
          message: 'Could not find the function in schema cache',
        },
      },
      {
        data: null,
        status: 500,
        error: {
          code: '42501',
          message: 'permission denied for function get_most_viewed_categories',
        },
      },
      {
        data: null,
        status: 502,
        error: {
          code: 'PGRST205',
          message: 'Could not find the table in schema cache',
        },
      },
      // DOS/Rate#4952: error-less HTTP >= 500 envelopes must fail closed instead of caching {}.
      {
        data: [],
        status: 503,
        error: null,
      },
      {
        data: [{ category_slug: 'smartphones', total_views: 100 }],
        status: 503,
        error: null,
      },
      {
        data: null,
        status: 500,
        error: null,
      },
    ]) {
      const warnCalls: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        warnCalls.push(args.map((arg) => String(arg)).join(' '));
      };
      try {
        const degradedEnvelope =
          await getLeaderboardCategoryViewCountsWithStatus({
            client: {
              rpc: async () => envelope5xx,
            },
          });
        assert.deepEqual(
          degradedEnvelope,
          { counts: {}, degraded: true },
          `expected degraded: true for 5xx envelope ${JSON.stringify(envelope5xx)}`
        );
      } finally {
        console.error = origError;
      }
      assert.equal(
        warnCalls.filter((line) => line.includes('42501')).length,
        0,
        '5xx response with misleading 42501 code must fail closed without fail-open warn'
      );
    }

    // Transient runtime DB/RPC outages -> degraded: true (fail closed on ISR), legacy returns {}
    for (const transientErr of [
      {
        code: '57014',
        message: 'canceling statement due to statement timeout',
      },
      {
        code: 'PGRST002',
        status: 503,
        message: 'schema cache temporarily unavailable',
      },
      { code: '26000', message: 'prepared statement "pgrst_1" does not exist' },
      {
        code: '42703',
        message:
          'column "total_views" of relation "item_view_daily" does not exist',
      },
      // DOS/Rate#4952: 5xx on error object takes precedence over missing-RPC/table codes.
      {
        code: '42883',
        status: 503,
        message: 'function rate.get_most_viewed_categories does not exist',
      },
      {
        code: 'PGRST202',
        status: 500,
        message: 'Could not find the function in schema cache',
      },
      {
        code: '42501',
        status: 503,
        message: 'permission denied for function get_most_viewed_categories',
      },
      {
        code: '42P01',
        status: 504,
        message: 'relation "rate.item_view_daily" does not exist',
      },
      Object.assign(
        new RateDataUnavailableError('leaderboard category view counts', {
          message: 'function rate.get_most_viewed_categories does not exist',
        }),
        { code: '42883', status: 404 }
      ),
      {
        status: 500,
        message:
          'Could not find the function rate.get_most_viewed_categories in the schema cache',
      },
      { status: 500, message: 'Internal Server Error' },
      { message: 'connect ETIMEDOUT' },
    ]) {
      const degradedRes = await getLeaderboardCategoryViewCountsWithStatus({
        client: {
          rpc: async () => ({ data: null, error: transientErr }),
        },
      });
      assert.deepEqual(
        degradedRes,
        { counts: {}, degraded: true },
        `expected degraded: true for transient RPC error ${JSON.stringify(transientErr)}`
      );
      const rejectedDegradedRes =
        await getLeaderboardCategoryViewCountsWithStatus({
          client: {
            rpc: async () => {
              throw transientErr;
            },
          },
        });
      assert.deepEqual(
        rejectedDegradedRes,
        { counts: {}, degraded: true },
        `expected degraded: true for rejected transient RPC error ${JSON.stringify(transientErr)}`
      );
      assert.deepEqual(
        await getLeaderboardCategoryViewCounts({
          client: {
            rpc: async () => ({ data: null, error: transientErr }),
          },
        }),
        {}
      );
    }

    // Malformed non-record envelopes, non-array data, and missing/null client -> degraded: true (DOS/Rate#4952)
    for (const malformedEnvelope of [
      null,
      undefined,
      '503 Service Unavailable',
      503,
      [],
      Object.assign([], { data: [] }),
      new Date(),
      { data: { unexpected: true }, error: null },
    ]) {
      assert.deepEqual(
        await getLeaderboardCategoryViewCountsWithStatus({
          client: {
            rpc: async () =>
              malformedEnvelope as unknown as {
                data?: unknown;
                error?: unknown;
              },
          },
        }),
        { counts: {}, degraded: true },
        `expected degraded: true for malformed RPC envelope ${String(malformedEnvelope)}`
      );
    }
    assert.deepEqual(
      await getLeaderboardCategoryViewCountsWithStatus({ client: null }),
      { counts: {}, degraded: true }
    );

    // Prototype pollution must not masquerade a transient error as a missing RPC
    // or inject inherited `error` / `data` / `status` onto RPC results.
    const proto = Object.prototype as Record<string, unknown>;
    proto.code = '42883';
    proto.status = 404;
    proto.error = { code: '42883', message: 'polluted error' };
    proto.data = [{ category_slug: 'smartphones', total_views: 1 }];
    try {
      const pollutedRes = await getLeaderboardCategoryViewCountsWithStatus({
        client: {
          rpc: async () => ({
            data: null,
            error: { message: 'transient backend failure' },
          }),
        },
      });
      assert.deepEqual(pollutedRes, { counts: {}, degraded: true });

      const healthyWithoutOwnError =
        await getLeaderboardCategoryViewCountsWithStatus({
          client: {
            rpc: async () => ({
              data: [{ category_slug: 'laptops', total_views: 55 }],
            }),
          },
        });
      assert.deepEqual(healthyWithoutOwnError, {
        counts: { laptops: 55 },
        degraded: false,
      });

      const malformedWithoutOwnData =
        await getLeaderboardCategoryViewCountsWithStatus({
          client: {
            rpc: async () => ({}),
          },
        });
      assert.deepEqual(malformedWithoutOwnData, { counts: {}, degraded: true });
    } finally {
      delete proto.code;
      delete proto.status;
      delete proto.error;
      delete proto.data;
    }
  });

  it('getLeaderboardCategoryViewCountsWithStatus does not poison Data Cache on transient outage or missing RPC', async () => {
    const mod = Module as unknown as ModuleLoader;
    const origLoad = mod._load;
    const origFetch = globalThis.fetch;

    const dataCache = new Map<string, unknown>();
    let rpcMode: 'timeout' | '503_code' | '503_empty_ok' | 'missing' | 'ok' =
      'timeout';
    let fetchCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/rest/v1/rpc/get_most_viewed_categories')) {
        fetchCalls += 1;
        if (rpcMode === 'timeout') {
          return new Response(
            JSON.stringify({
              code: '57014',
              message: 'canceling statement due to statement timeout',
            }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        if (rpcMode === '503_code') {
          return new Response(
            JSON.stringify({
              code: 'PGRST202',
              message: 'Could not find the function in schema cache',
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          );
        }
        if (rpcMode === '503_empty_ok') {
          return new Response(JSON.stringify([]), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (rpcMode === 'missing') {
          return new Response(
            JSON.stringify({
              code: 'PGRST202',
              message: 'Could not find the function in schema cache',
            }),
            { status: 404, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify([{ category_slug: 'smartphones', total_views: 999 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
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
      if (req === '@/server/rate/cache-tags' || req === './cache-tags') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          withRateDataCache:
            (fn: (...args: unknown[]) => Promise<unknown>, keys: string[]) =>
            async (...args: unknown[]) => {
              const cacheKey = `${keys.join(':')}::${JSON.stringify(args)}`;
              if (dataCache.has(cacheKey)) {
                return dataCache.get(cacheKey);
              }
              const val = await fn(...args);
              dataCache.set(cacheKey, val);
              return val;
            },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const freshRowsMod = await import(
        '../../../server/rate/leaderboard-rows?test4925cache=1' as '@/server/rate/leaderboard-rows'
      );

      await withEnv(CI_PLACEHOLDER_ENV, async () => {
        // 1. Transient outage -> degraded: true and Data Cache stays empty
        rpcMode = 'timeout';
        const res1 =
          await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
            days: 30,
            limit: 20,
          });
        assert.deepEqual(res1, { counts: {}, degraded: true });
        assert.equal(
          dataCache.size,
          0,
          'transient outage must not poison Data Cache'
        );

        // 1b. HTTP 503 with misleading PGRST202 code or empty JSON body -> degraded: true and Data Cache stays empty (DOS/Rate#4952)
        for (const mode of ['503_code', '503_empty_ok'] as const) {
          rpcMode = mode;
          const res503 =
            await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
              days: 30,
              limit: 20,
            });
          assert.deepEqual(
            res503,
            { counts: {}, degraded: true },
            `expected degraded: true for ${mode}`
          );
          assert.equal(dataCache.size, 0, `${mode} must not poison Data Cache`);
        }

        // 2. Missing RPC -> degraded: false and Data Cache stays empty
        rpcMode = 'missing';
        const res2 =
          await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
            days: 30,
            limit: 20,
          });
        assert.deepEqual(res2, { counts: {}, degraded: false });
        assert.equal(
          dataCache.size,
          0,
          'missing RPC must not poison Data Cache'
        );

        // 3. Recovery -> live RPC succeeds and populates Data Cache
        rpcMode = 'ok';
        const res3 =
          await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
            days: 30,
            limit: 20,
          });
        assert.deepEqual(res3, {
          counts: { smartphones: 999 },
          degraded: false,
        });
        assert.equal(dataCache.size, 1);
        const callsAfterOk = fetchCalls;

        // 4. Subsequent read hits Data Cache
        const res4 =
          await freshRowsMod.getLeaderboardCategoryViewCountsWithStatus({
            days: 30,
            limit: 20,
          });
        assert.deepEqual(res4, {
          counts: { smartphones: 999 },
          degraded: false,
        });
        assert.equal(fetchCalls, callsAfterOk);
      });
    } finally {
      mod._load = origLoad;
      globalThis.fetch = origFetch;
    }
  });

  it('getLeaderboardFilteredCountsWithStatus separates missing schema from transient outages', async () => {
    for (const missingErr of [MISSING_PGRST205, MISSING_42P01]) {
      const res = await getLeaderboardFilteredCountsWithStatus({
        getCachedFilteredReviewCountsByMaster: async () => {
          throw missingErr;
        },
      });
      assert.deepEqual(res, { counts: {}, degraded: false });
    }

    const degraded = await getLeaderboardFilteredCountsWithStatus({
      getCachedFilteredReviewCountsByMaster: async () => {
        throw RUNTIME_TIMEOUT_ERR;
      },
    });
    assert.deepEqual(degraded, { counts: {}, degraded: true });
    assert.deepEqual(
      await getLeaderboardFilteredCounts({
        getCachedFilteredReviewCountsByMaster: async () => {
          throw RUNTIME_TIMEOUT_ERR;
        },
      }),
      {}
    );
  });

  it('whenItemModelResult separates Item schema unavailability from transient DB outages while keeping whenItemModel compatible', async () => {
    const ok = await whenItemModelResult('ok', async () => 'ready');
    assert.deepEqual(ok, {
      value: 'ready',
      itemModelActive: true,
      degraded: false,
    });
    assert.equal(await whenItemModel('ok', async () => 'ready'), 'ready');

    for (const missingErr of [
      ITEM_MODEL_MISSING,
      MISSING_PGRST205,
      MISSING_42P01,
    ]) {
      const res = await whenItemModelResult('missing', async () => {
        throw missingErr;
      });
      assert.deepEqual(res, {
        value: null,
        itemModelActive: false,
        degraded: false,
      });
      assert.equal(
        await whenItemModel('missing', async () => {
          throw missingErr;
        }),
        null
      );
    }

    for (const transientErr of [
      RUNTIME_TIMEOUT_ERR,
      RUNTIME_PGRST002_ERR,
      RUNTIME_PREPARED_STMT_ERR,
      new RateDataUnavailableError('items', { message: 'db down' }),
      new Error('socket hang up'),
    ]) {
      const res = await whenItemModelResult('outage', async () => {
        throw transientErr;
      });
      assert.deepEqual(res, {
        value: null,
        itemModelActive: true,
        degraded: true,
      });
      assert.equal(
        await whenItemModel('outage', async () => {
          throw transientErr;
        }),
        null
      );
    }

    // Non-function callback -> degraded: true; whenItemModel -> null
    assert.deepEqual(await whenItemModelResult('bad', null as never), {
      value: null,
      itemModelActive: true,
      degraded: true,
    });
    assert.equal(await whenItemModel('bad', null as never), null);

    // Prototype pollution must not hide transient outages
    const proto = Object.prototype as Record<string, unknown>;
    proto.code = 'PGRST205';
    proto.name = 'ItemModelUnavailableError';
    try {
      const res = await whenItemModelResult('polluted', async () => {
        throw { message: 'db timeout' };
      });
      assert.deepEqual(res, {
        value: null,
        itemModelActive: true,
        degraded: true,
      });
    } finally {
      delete proto.code;
      delete proto.name;
    }
  });

  it('resolveVersusPlanResult separates Item schema unavailability from transient DB outages while keeping resolveVersusPlan compatible', async () => {
    const itemA = makeItem('item-a', 'iphone-16-pro-max', 'iPhone 16 Pro Max');
    const itemB = makeItem(
      'item-b',
      'samsung-galaxy-s25-ultra',
      'Samsung Galaxy S25 Ultra'
    );
    const varA = makeVariant('var-a', 'item-a', 'iphone-16-pro-max-256gb');
    const varB = makeVariant(
      'var-b',
      'item-b',
      'samsung-galaxy-s25-ultra-256gb'
    );

    const healthyDeps = {
      getCatalogSlugResolution: async (
        slug: string
      ): Promise<CatalogSlugResolution | null> => {
        if (slug === 'iphone-16-pro-max') {
          return { kind: 'item', item: itemA, variant: null };
        }
        if (slug === 'samsung-galaxy-s25-ultra') {
          return { kind: 'item', item: itemB, variant: null };
        }
        return null;
      },
      getItemVariants: async (item: RateItem) =>
        item.id === 'item-a' ? [varA] : [varB],
    };

    const healthy = await resolveVersusPlanResult(
      'iphone-16-pro-max',
      'samsung-galaxy-s25-ultra',
      healthyDeps
    );
    assert.equal(healthy.degraded, false);
    assert.equal(healthy.itemModelActive, true);
    assert.equal(healthy.plan?.kind, 'render');
    assert.deepEqual(
      await resolveVersusPlan(
        'iphone-16-pro-max',
        'samsung-galaxy-s25-ultra',
        healthyDeps
      ),
      healthy.plan
    );

    // Pre-rollout missing schema -> itemModelActive: false, degraded: false
    for (const missingErr of [
      ITEM_MODEL_MISSING,
      MISSING_PGRST205,
      MISSING_42P01,
    ]) {
      const missingRes = await resolveVersusPlanResult(
        'iphone-16-pro-max',
        'samsung-galaxy-s25-ultra',
        {
          getCatalogSlugResolution: async () => {
            throw missingErr;
          },
          getItemVariants: async () => [],
        }
      );
      assert.deepEqual(missingRes, {
        plan: null,
        itemModelActive: false,
        degraded: false,
      });
    }

    // Transient runtime DB outage -> itemModelActive: true, degraded: true
    for (const transientErr of [
      RUNTIME_TIMEOUT_ERR,
      RUNTIME_PGRST002_ERR,
      new RateDataUnavailableError('item', { message: 'connection reset' }),
    ]) {
      const outageRes = await resolveVersusPlanResult(
        'iphone-16-pro-max',
        'samsung-galaxy-s25-ultra',
        {
          getCatalogSlugResolution: async () => {
            throw transientErr;
          },
          getItemVariants: async () => [],
        }
      );
      assert.deepEqual(outageRes, {
        plan: null,
        itemModelActive: true,
        degraded: true,
      });
      assert.equal(
        await resolveVersusPlan(
          'iphone-16-pro-max',
          'samsung-galaxy-s25-ultra',
          {
            getCatalogSlugResolution: async () => {
              throw transientErr;
            },
            getItemVariants: async () => [],
          }
        ),
        null
      );
    }

    // Invalid injected client -> degraded: true
    assert.deepEqual(
      await resolveVersusPlanResult('a', 'b', { client: null as never }),
      {
        plan: null,
        itemModelActive: true,
        degraded: true,
      }
    );
  });
});

describe('DOS/Rate#4925: /leaderboard and /compare/[versus] ISR outage guards', () => {
  const mod = Module as unknown as ModuleLoader;
  const origLoad = mod._load;

  const prodA = makeProduct({
    id: '11111111-1111-4111-8111-111111114925',
    slug: 'iphone-16-pro-max-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
  });
  const prodB = makeProduct({
    id: '22222222-2222-4222-8222-222222224925',
    slug: 'samsung-galaxy-s25-ultra-256gb',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    model: 'Galaxy S25 Ultra',
    model_key: 'samsung:galaxy-s25-ultra:256gb',
  });

  // Leaderboard mock state
  let leaderboardCategoryProductsWithStatusFn: (
    slug: string
  ) => Promise<{ rows: MasterProduct[]; degraded: boolean }> = async (
    slug
  ) => ({
    rows: slug === 'smartphones' ? [prodA, prodB] : [],
    degraded: false,
  });
  let leaderboardFilteredCountsWithStatusFn: () => Promise<{
    counts: Record<string, number>;
    degraded: boolean;
  }> = async () => ({ counts: {}, degraded: false });
  let leaderboardViewCountsWithStatusFn: () => Promise<{
    counts: Record<string, number>;
    degraded: boolean;
  }> = async () => ({ counts: { smartphones: 1200 }, degraded: false });

  // Compare versus mock state
  let versusPlanResultFn: (
    slugA: string,
    slugB: string
  ) => Promise<{
    plan: Awaited<ReturnType<typeof resolveVersusPlan>>;
    itemModelActive: boolean;
    degraded: boolean;
  }> = async () => ({
    plan: null,
    itemModelActive: true,
    degraded: false,
  });
  let versusItemSlugsResultFn: (slugs: readonly string[]) => Promise<{
    slugs: Record<string, string> | null;
    degraded: boolean;
  }> = async () => ({
    slugs: {
      'iphone-16-pro-max-256gb': 'iphone-16-pro-max',
      'samsung-galaxy-s25-ultra-256gb': 'samsung-galaxy-s25-ultra',
    },
    degraded: false,
  });
  let versusCompareProductsFn: (
    pair: string
  ) => Promise<MasterProduct[]> = async () => [prodA, prodB];

  function resetPageMocks() {
    leaderboardCategoryProductsWithStatusFn = async (slug) => ({
      rows: slug === 'smartphones' ? [prodA, prodB] : [],
      degraded: false,
    });
    leaderboardFilteredCountsWithStatusFn = async () => ({
      counts: {},
      degraded: false,
    });
    leaderboardViewCountsWithStatusFn = async () => ({
      counts: { smartphones: 1200 },
      degraded: false,
    });
    versusPlanResultFn = async () => ({
      plan: null,
      itemModelActive: true,
      degraded: false,
    });
    versusItemSlugsResultFn = async () => ({
      slugs: {
        'iphone-16-pro-max-256gb': 'iphone-16-pro-max',
        'samsung-galaxy-s25-ultra-256gb': 'samsung-galaxy-s25-ultra',
      },
      degraded: false,
    });
    versusCompareProductsFn = async () => [prodA, prodB];
  }

  let LeaderboardMod: typeof import('../leaderboard/page');
  let VersusMod: typeof import('../compare/[versus]/page');

  const passThrough = {
    __esModule: true,
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };

  before(async () => {
    const cssProxy = new Proxy(
      {},
      { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
    );
    const realRowsMod = await import('@/server/rate/leaderboard-rows');

    mod._load = function patchedLoad(req, parent, isMain) {
      if (req.endsWith('.css')) {
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) => key,
        };
      }
      if (req === 'next/navigation') {
        return {
          notFound: () => {
            const err = new Error('NEXT_NOT_FOUND');
            (err as Error & { digest?: string }).digest =
              'NEXT_HTTP_ERROR_FALLBACK;404';
            throw err;
          },
          permanentRedirect: (to: string) => {
            const err = new Error(`NEXT_REDIRECT:${to}`);
            (err as Error & { digest?: string }).digest =
              `NEXT_REDIRECT;replace;${to};308`;
            throw err;
          },
        };
      }
      if (
        req === '../components/page-shell' ||
        req === '../../components/page-shell' ||
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/compare/CompareMessages' ||
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/compare/LazyCompareWorkspace' ||
        req === '@/components/compare/VersusScoreboardSsrFacade' ||
        req === '@/components/elementary/ScrollReadingProgress' ||
        req === '@/components/leaderboard/LazyLeaderboardHubShell' ||
        req === '@/components/leaderboard/LeaderboardHubSsrFacade' ||
        req === '@/components/seo/JsonLd'
      ) {
        return passThrough;
      }
      if (req === '@/components/compare/LazyVersusInteractiveScoreboard') {
        return { LazyVersusInteractiveScoreboard: () => null };
      }
      if (req === '@/components/compare/LazyVersusMatchupSwitcher') {
        return { LazyVersusMatchupSwitcher: () => null };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          IntentLink: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      if (req === '@/server/rate/leaderboard-rows') {
        return {
          ...realRowsMod,
          getLeaderboardCategoryProducts: async (slug: string) =>
            (await leaderboardCategoryProductsWithStatusFn(slug)).rows,
          getLeaderboardCategoryProductsWithStatus: (slug: string) =>
            leaderboardCategoryProductsWithStatusFn(slug),
          getLeaderboardFilteredCounts: async () =>
            (await leaderboardFilteredCountsWithStatusFn()).counts,
          getLeaderboardFilteredCountsWithStatus: () =>
            leaderboardFilteredCountsWithStatusFn(),
          getLeaderboardCategoryViewCounts: async () =>
            (await leaderboardViewCountsWithStatusFn()).counts,
          getLeaderboardCategoryViewCountsWithStatus: () =>
            leaderboardViewCountsWithStatusFn(),
        };
      }
      if (req === '@/server/rate/item-compare') {
        return {
          resolveVersusPlan: async (slugA: string, slugB: string) =>
            (await versusPlanResultFn(slugA, slugB)).plan,
          resolveVersusPlanResult: (slugA: string, slugB: string) =>
            versusPlanResultFn(slugA, slugB),
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          getItemSlugsFor: async (slugs: readonly string[]) =>
            (await versusItemSlugsResultFn(slugs)).slugs,
          getItemSlugsForResult: (slugs: readonly string[]) =>
            versusItemSlugsResultFn(slugs),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedCompareMasterProducts: (pair: string) =>
            versusCompareProductsFn(pair),
          getCachedMasterProducts: async () => [prodA, prodB],
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getCachedPopulatedCategorySlugsStrict: async () => ['smartphones'],
          getMasterProductCategorySlug: () => 'smartphones',
          getMasterProductHref: (p: { slug: string }) =>
            `/smartphones/${p.slug}`,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    const [lb, vs] = await Promise.all([
      import('../leaderboard/page?test4925=1' as '../leaderboard/page'),
      import(
        '../compare/[versus]/page?test4925=1' as '../compare/[versus]/page'
      ),
    ]);
    LeaderboardMod = lb;
    VersusMod = vs;
  });

  after(() => {
    mod._load = origLoad;
  });

  it('/leaderboard fails closed on runtime degraded/failing category products, filtered counts, and view counts, and fails open on build/unconfigured/missing-schema', async () => {
    for (const runtimeEnv of [RUNTIME_ENV, CI_PLACEHOLDER_ENV]) {
      await withEnv(runtimeEnv, async () => {
        resetPageMocks();
        for (const locale of ['vi', 'en']) {
          assert.ok(
            React.isValidElement(
              await LeaderboardMod.default({
                params: Promise.resolve({ locale }),
              })
            )
          );
        }

        // 1. Degraded category product grouping -> RateDataUnavailableError
        resetPageMocks();
        leaderboardCategoryProductsWithStatusFn = async (slug) => ({
          rows: slug === 'smartphones' ? [prodA] : [],
          degraded: slug === 'smartphones',
        });
        await assert.rejects(
          () =>
            LeaderboardMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            }),
          isRateUnavailable
        );

        // 2. Rejected category products read (runtime timeout) -> RateDataUnavailableError
        resetPageMocks();
        leaderboardCategoryProductsWithStatusFn = async (slug) => {
          if (slug === 'laptops') throw RUNTIME_TIMEOUT_ERR;
          return { rows: [], degraded: false };
        };
        await assert.rejects(
          () =>
            LeaderboardMod.default({
              params: Promise.resolve({ locale: 'en' }),
            }),
          isRateUnavailable
        );

        // 3. Degraded filtered review counts -> RateDataUnavailableError
        resetPageMocks();
        leaderboardFilteredCountsWithStatusFn = async () => ({
          counts: {},
          degraded: true,
        });
        await assert.rejects(
          () =>
            LeaderboardMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            }),
          isRateUnavailable
        );

        // 4. Degraded category view counts RPC -> RateDataUnavailableError
        resetPageMocks();
        leaderboardViewCountsWithStatusFn = async () => ({
          counts: {},
          degraded: true,
        });
        await assert.rejects(
          () =>
            LeaderboardMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            }),
          isRateUnavailable
        );

        // 4b. DOS/Rate#4952: HTTP 5xx or RateDataUnavailableError with misleading missing-RPC/table codes must fail closed
        for (const outageErr of [
          Object.assign(new Error('Service Unavailable'), {
            code: '42883',
            status: 503,
          }),
          Object.assign(new Error('Internal Server Error'), {
            code: 'PGRST202',
            status: 500,
          }),
          Object.assign(new Error('Service Unavailable'), {
            code: '42501',
            status: 503,
          }),
          Object.assign(new Error('Bad Gateway'), {
            code: 'PGRST205',
            status: 502,
          }),
          Object.assign(
            new RateDataUnavailableError('leaderboard category view counts', {
              message:
                'function rate.get_most_viewed_categories does not exist',
            }),
            { code: '42883', status: 404 }
          ),
        ]) {
          resetPageMocks();
          leaderboardViewCountsWithStatusFn = async () => {
            throw outageErr;
          };
          const warnCalls: string[] = [];
          const origError = console.error;
          console.error = (...args: unknown[]) => {
            warnCalls.push(args.map((arg) => String(arg)).join(' '));
          };
          try {
            await assert.rejects(
              () =>
                LeaderboardMod.default({
                  params: Promise.resolve({ locale: 'vi' }),
                }),
              isRateUnavailable,
              'expected /leaderboard to fail closed on 5xx/RateDataUnavailableError even with missing-RPC code'
            );
          } finally {
            console.error = origError;
          }
          assert.equal(
            warnCalls.filter((line) => line.includes('42501')).length,
            0,
            '/leaderboard must not log 42501 fail-open warning on HTTP 5xx'
          );
        }

        // 5xx or RateDataUnavailableError with misleading missing-table code on products/filtered counts must also fail closed
        resetPageMocks();
        leaderboardCategoryProductsWithStatusFn = async (slug) => {
          if (slug === 'smartphones') {
            throw Object.assign(new Error('Service Unavailable'), {
              code: 'PGRST205',
              status: 503,
            });
          }
          return { rows: [], degraded: false };
        };
        await assert.rejects(
          () =>
            LeaderboardMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            }),
          isRateUnavailable
        );

        resetPageMocks();
        leaderboardFilteredCountsWithStatusFn = async () => {
          throw Object.assign(
            new RateDataUnavailableError('leaderboard filtered review counts', {
              message: 'relation "rate.reviews" does not exist',
            }),
            { code: '42P01' }
          );
        };
        await assert.rejects(
          () =>
            LeaderboardMod.default({
              params: Promise.resolve({ locale: 'en' }),
            }),
          isRateUnavailable
        );

        // 5. Pre-rollout missing RPC / missing table / 42501 permission denied -> fail open
        for (const missingErr of [
          MISSING_42883,
          MISSING_PGRST202,
          MISSING_PGRST205,
          MISSING_42P01,
          MISSING_42501,
        ]) {
          resetPageMocks();
          leaderboardViewCountsWithStatusFn = async () => {
            throw missingErr;
          };
          const warnCalls: string[] = [];
          const origError = console.error;
          console.error = (...args: unknown[]) => {
            warnCalls.push(args.map((arg) => String(arg)).join(' '));
          };
          try {
            assert.ok(
              React.isValidElement(
                await LeaderboardMod.default({
                  params: Promise.resolve({ locale: 'vi' }),
                })
              )
            );
          } finally {
            console.error = origError;
          }
          if (missingErr === MISSING_42501) {
            assert.equal(
              warnCalls.filter(
                (line) =>
                  line.includes('"level":"warn"') && line.includes('42501')
              ).length,
              1,
              'expected warning log when /leaderboard fails open on 42501'
            );
          }
        }

        // Missing table on category products / filtered counts -> fail open
        resetPageMocks();
        leaderboardCategoryProductsWithStatusFn = async () => {
          throw MISSING_PGRST205;
        };
        leaderboardFilteredCountsWithStatusFn = async () => {
          throw MISSING_42P01;
        };
        assert.ok(
          React.isValidElement(
            await LeaderboardMod.default({
              params: Promise.resolve({ locale: 'en' }),
            })
          )
        );
      });
    }

    // Build phase & unconfigured env fail open cleanly on all 3 degraded reads
    for (const failOpenEnv of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(failOpenEnv, async () => {
        resetPageMocks();
        leaderboardCategoryProductsWithStatusFn = async (slug) => ({
          rows: slug === 'smartphones' ? [prodA] : [],
          degraded: true,
        });
        leaderboardFilteredCountsWithStatusFn = async () => ({
          counts: {},
          degraded: true,
        });
        leaderboardViewCountsWithStatusFn = async () => ({
          counts: {},
          degraded: true,
        });
        assert.ok(
          React.isValidElement(
            await LeaderboardMod.default({
              params: Promise.resolve({ locale: 'vi' }),
            })
          )
        );
      });
    }
  });

  it('/compare/[versus] fails closed on runtime degraded resolveVersusPlanResult and getItemSlugsForResult (no false 404/noindex caching), and fails open on build/unconfigured/missing-schema', async () => {
    const validParams = (locale = 'vi') =>
      Promise.resolve({
        locale,
        versus: 'iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
      });
    // Item-level URL slugs that would trigger notFound() if resolveVersusPlan silently fell back to null
    const itemSlugParams = (locale = 'vi') =>
      Promise.resolve({
        locale,
        versus: 'iphone-16-pro-max-vs-samsung-galaxy-s25-ultra',
      });

    for (const runtimeEnv of [RUNTIME_ENV, CI_PLACEHOLDER_ENV]) {
      await withEnv(runtimeEnv, async () => {
        resetPageMocks();
        for (const locale of ['vi', 'en']) {
          const meta = await VersusMod.generateMetadata({
            params: validParams(locale),
          });
          assert.ok(meta.alternates?.canonical);
          assert.equal(meta.robots, undefined);
          assert.ok(
            React.isValidElement(
              await VersusMod.default({ params: validParams(locale) })
            )
          );
        }

        // 1. Degraded resolveVersusPlanResult at runtime -> BOTH generateMetadata and Page throw RateDataUnavailableError
        //    (never returning noindex metadata or calling notFound() for Item slugs!)
        resetPageMocks();
        versusPlanResultFn = async () => ({
          plan: null,
          itemModelActive: true,
          degraded: true,
        });
        versusCompareProductsFn = async () => [];
        await assert.rejects(
          () => VersusMod.generateMetadata({ params: itemSlugParams('vi') }),
          isRateUnavailable
        );
        await assert.rejects(
          () => VersusMod.default({ params: itemSlugParams('vi') }),
          isRateUnavailable
        );

        // 2. Degraded getItemSlugsForResult at runtime -> Page throws RateDataUnavailableError
        resetPageMocks();
        versusItemSlugsResultFn = async () => ({
          slugs: null,
          degraded: true,
        });
        await assert.rejects(
          () => VersusMod.default({ params: validParams('en') }),
          isRateUnavailable
        );

        // 3. Pre-rollout missing Item schema (degraded: false) -> BOTH generateMetadata and Page fail open cleanly
        resetPageMocks();
        versusPlanResultFn = async () => ({
          plan: null,
          itemModelActive: false,
          degraded: false,
        });
        versusItemSlugsResultFn = async () => ({
          slugs: null,
          degraded: false,
        });
        const fallbackMeta = await VersusMod.generateMetadata({
          params: validParams('vi'),
        });
        assert.ok(fallbackMeta.alternates?.canonical);
        assert.equal(fallbackMeta.robots, undefined);
        assert.ok(
          React.isValidElement(
            await VersusMod.default({ params: validParams('vi') })
          )
        );
      });
    }

    // Build phase & unconfigured env fail open cleanly even when plan/item slugs degrade
    for (const failOpenEnv of [BUILD_ENV, UNCONFIGURED_ENV]) {
      await withEnv(failOpenEnv, async () => {
        resetPageMocks();
        versusPlanResultFn = async () => ({
          plan: null,
          itemModelActive: true,
          degraded: true,
        });
        versusItemSlugsResultFn = async () => ({
          slugs: null,
          degraded: true,
        });
        const meta = await VersusMod.generateMetadata({
          params: validParams('en'),
        });
        assert.ok(meta.alternates?.canonical);
        assert.ok(
          React.isValidElement(
            await VersusMod.default({ params: validParams('en') })
          )
        );
      });
    }
  });
});
