import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import type * as CacheTagsModule from '@/server/rate/cache-tags';
import type * as LeaderboardRouteModule from '../leaderboard/route';
import type * as MerchantsRouteModule from '../merchants/route';
import type * as MyValuesRouteModule from '../reviews/my-values/route';
import type * as VersusRouteModule from '../versus/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../../../..');

const SURROGATE_UNSAFE_KEYS = [
  '__pro\uD800to__',
  '__PRO\uD800TO__',
  'con\uD800structor',
  'proto\uD800type',
  '\uD800',
] as const;

const CACHE_EXTRA_SURROGATE_UNSAFE_KEYS = [
  'to\uD800String',
  'value\uD800Of',
  'hasOwn\uD800Property',
] as const;

const COLLAPSED_UNSAFE_KEYS = [
  '__proto__',
  '__PROTO__',
  'constructor',
  'Constructor',
  'prototype',
  'Prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  '',
] as const;

const TARGET_FILES = [
  'src/app/api/v1/rate/merchants/route.ts',
  'src/app/api/v1/rate/versus/route.ts',
  'src/app/api/v1/rate/reviews/my-values/route.ts',
  'src/app/api/v1/rate/leaderboard/route.ts',
  'src/server/rate/cache-tags.ts',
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

function attachSurrogateUnsafeGetters(
  target: Record<string, unknown>,
  keys: readonly string[],
  accessed: string[]
): void {
  for (const key of keys) {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() {
        accessed.push(key);
        return { polluted: true };
      },
    });
  }
}

function assertNoUnsafeOwnKeys(
  obj: unknown,
  label: string,
  extraForbidden: readonly string[] = []
): void {
  assert.ok(
    obj !== null && typeof obj === 'object',
    `${label}: expected object`
  );
  const forbidden = new Set<string>([
    ...COLLAPSED_UNSAFE_KEYS.map((k) => k.toLowerCase()),
    ...SURROGATE_UNSAFE_KEYS.map((k) => k.toLowerCase()),
    ...extraForbidden.map((k) => k.toLowerCase()),
  ]);
  for (const ownKey of Object.getOwnPropertyNames(obj)) {
    assert.equal(
      forbidden.has(ownKey.toLowerCase()),
      false,
      `${label}: unexpected unsafe own key ${JSON.stringify(ownKey)}`
    );
  }
}

function withPatchedModules<T>(
  relPath: string,
  mocks: Record<string, unknown>,
  fn: (mod: T) => Promise<void> | void
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const resolvedPath = require.resolve(relPath);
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

let ipSeq = 1;
function nextTestIp(): string {
  ipSeq += 1;
  return `198.51.103.${(ipSeq % 240) + 10}`;
}

describe('Re-check cleaned keys after sanitizeLoneSurrogates (DOS/Rate#6258)', () => {
  it('checks sanitized keys with a case-insensitive unsafe-key guard across all 5 target files', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      assert.equal(
        /setOwnProperty\(\s*[^,]+,\s*sanitizeLoneSurrogates\s*\(\s*key\s*\)/.test(
          source
        ),
        false,
        `${relPath}: must not call setOwnProperty with unchecked sanitizeLoneSurrogates(key)`
      );
      assert.equal(
        /appendItem\(\s*[^,]+,\s*sanitizeLoneSurrogates\s*\(\s*key\s*\)/.test(
          source
        ),
        false,
        `${relPath}: must not call appendItem with unchecked sanitizeLoneSurrogates(key)`
      );
      assert.equal(
        /entries\.push\(\s*\[\s*sanitizeLoneSurrogates\s*\(\s*key\s*\)/.test(
          source
        ),
        false,
        `${relPath}: must not call entries.push with unchecked sanitizeLoneSurrogates(key)`
      );
    }

    const myValuesSource = fs.readFileSync(
      path.join(webRoot, 'src/app/api/v1/rate/reviews/my-values/route.ts'),
      'utf8'
    );
    assert.match(
      myValuesSource,
      /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*return\s+UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\);\s*\}/
    );
    assert.equal(
      [...myValuesSource.matchAll(/UNSAFE_KEYS\.has\(/g)].length,
      1,
      'reviews/my-values/route.ts: expected exactly 1 UNSAFE_KEYS.has(...) inside isUnsafeKey'
    );
  });

  it('merchants/route fails closed on top-level merchant with lone-surrogate unsafe own keys without invoking getters', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-28T10:00:00.000Z';
    const accessed: string[] = [];

    const merchant = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006258'],
      ['name', 'Hostile Merchant 6258'],
      ['slug', 'hostile-merchant-6258'],
      ['platform', 'shopee'],
      ['shop_url', 'https://shopee.vn/hostile-merchant-6258'],
      ['is_official', true],
      ['trust_score', 90],
      ['seeding_risk_score', 5],
      ['dosafe_risk_score', 0],
      ['dosafe_risk_known', false],
      ['review_risk_score', 12],
      ['review_risk_breakdown', defineOwnProps([['total_reviews', 4]])],
      ['review_count', 10],
      ['rating_star', 4.8],
      ['follower_count', 500],
      ['product_count', 8],
      ['updated_at', observedAt],
    ]);
    attachSurrogateUnsafeGetters(merchant, SURROGATE_UNSAFE_KEYS, accessed);

    await withPatchedModules<typeof MerchantsRouteModule>(
      '../merchants/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantsList: async () => [merchant],
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/merchants?platform=shopee',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 500, await res.clone().text());
        assert.deepEqual(
          accessed,
          [],
          'merchants/route validateMerchantsEnvelope should reject surrogate-unsafe top-level keys without invoking getters'
        );
        const body = (await res.json()) as { ok: boolean; error: string };
        assert.equal(body.ok, false);
        assert.equal(body.error, 'Failed to fetch merchants list');
      }
    );
  });

  it('merchants/route skips lone-surrogate unsafe keys in nested review_risk_breakdown before reading or setting own properties', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const observedAt = '2026-12-28T10:00:00.000Z';

    const breakdownAccessed: string[] = [];
    const breakdown = defineOwnProps([['total_reviews', 4]]);
    attachSurrogateUnsafeGetters(
      breakdown,
      SURROGATE_UNSAFE_KEYS,
      breakdownAccessed
    );

    const merchant = defineOwnProps([
      ['id', '11111111-1111-4111-8111-000000006258'],
      ['name', 'Safe Merchant 6258'],
      ['slug', 'safe-merchant-6258'],
      ['platform', 'shopee'],
      ['shop_url', 'https://shopee.vn/safe-merchant-6258'],
      ['is_official', true],
      ['trust_score', 90],
      ['seeding_risk_score', 5],
      ['dosafe_risk_score', 0],
      ['dosafe_risk_known', false],
      ['review_risk_score', 12],
      ['review_risk_breakdown', breakdown],
      ['review_count', 10],
      ['rating_star', 4.8],
      ['follower_count', 500],
      ['product_count', 8],
      ['updated_at', observedAt],
    ]);

    await withPatchedModules<typeof MerchantsRouteModule>(
      '../merchants/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMerchantsList: async () => [merchant],
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/merchants?platform=shopee',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(
          breakdownAccessed,
          [],
          'merchants/route sanitizeJsonValue should skip surrogate-unsafe keys without invoking getters'
        );
        const body = (await res.json()) as {
          ok: boolean;
          data: Array<Record<string, unknown>>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.data.length, 1);
        assertNoUnsafeOwnKeys(body.data[0], 'merchants data[0]');
        assertNoUnsafeOwnKeys(
          body.data[0]?.review_risk_breakdown,
          'merchants review_risk_breakdown'
        );
      }
    );
  });

  it('versus/route skips lone-surrogate unsafe keys in key_specs and specifications', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realItemCompare = require('@/server/rate/item-compare') as Record<
      string,
      unknown
    >;
    const realItemDirectory = require('@/server/rate/item-directory') as Record<
      string,
      unknown
    >;
    const observedAt = '2026-12-28T10:00:00.000Z';
    const idA = '11111111-1111-4111-8111-000000062581';
    const idB = '11111111-1111-4111-8111-000000062582';
    const specsAccessed: string[] = [];

    const makePhone = (id: string, slug: string, name: string) => {
      const keySpecs = defineOwnProps([
        ['chip', 'Snapdragon 8 Elite'],
        ...SURROGATE_UNSAFE_KEYS.map(
          (key) => [key, { polluted: true }] as readonly [string, unknown]
        ),
      ]);
      const specs = defineOwnProps([
        ['category_slug', 'smartphones'],
        ['safe_spec', 'ok'],
      ]);
      attachSurrogateUnsafeGetters(specs, SURROGATE_UNSAFE_KEYS, specsAccessed);

      return defineOwnProps([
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
        ['key_specs', keySpecs],
        ['specifications', specs],
      ]);
    };

    const realRules = require('@repo/shared-data/rules') as Record<
      string,
      unknown
    >;
    await withPatchedModules<typeof VersusRouteModule>(
      '../versus/route',
      {
        '@repo/shared-data/rules': {
          ...realRules,
          applyCategorySpecTemplate: (_cat: unknown, prod: unknown) => prod,
        },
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
        '@/server/rate': {
          ...realServerRate,
          computeProductRadarSignal: () =>
            (require('@/lib/deal-radar') as { EMPTY_RADAR_SIGNAL: unknown })
              .EMPTY_RADAR_SIGNAL,
          getCachedCompareMasterProducts: async () => [
            makePhone(idA, 'wave6258-versus-a', 'Wave6258 Versus A'),
            makePhone(idB, 'wave6258-versus-b', 'Wave6258 Versus B'),
          ],
          getCachedFilteredReviewCountsByMaster: async () => ({
            [idA]: 3,
            [idB]: 1,
          }),
          getMasterProductOffersBatch: async () => new Map(),
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/versus?pair=wave6258-versus-a-vs-wave6258-versus-b',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(
          specsAccessed,
          [],
          'versus/route sanitizeSpecRecord should skip surrogate-unsafe specification keys without invoking getters'
        );
        const body = (await res.json()) as {
          ok: boolean;
          product_a: {
            key_specs: Record<string, unknown>;
            specifications: Record<string, unknown>;
          };
          product_b: {
            key_specs: Record<string, unknown>;
            specifications: Record<string, unknown>;
          };
        };
        assert.equal(body.ok, true);
        assertNoUnsafeOwnKeys(body.product_a.key_specs, 'product_a.key_specs');
        assertNoUnsafeOwnKeys(
          body.product_a.specifications,
          'product_a.specifications'
        );
        assertNoUnsafeOwnKeys(body.product_b.key_specs, 'product_b.key_specs');
        assertNoUnsafeOwnKeys(
          body.product_b.specifications,
          'product_b.specifications'
        );
        assert.equal(body.product_a.key_specs.chip, 'Snapdragon 8 Elite');
        assert.equal(body.product_a.specifications.safe_spec, 'ok');
      }
    );
  });

  it('reviews/my-values/route skips lone-surrogate and mixed-case unsafe keys before reading or setting own properties', async () => {
    const reviewId = 'aaaaaaaa-1111-4111-8111-000000006258';
    const realAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    const realValueDisplay = require('@/lib/review-value-display') as Record<
      string,
      unknown
    >;
    const accessed: string[] = [];

    const nested = defineOwnProps([['safe_nested', 'ok']]);
    attachSurrogateUnsafeGetters(
      nested,
      [...SURROGATE_UNSAFE_KEYS, '__PROTO__'],
      accessed
    );

    const pollutedValue = defineOwnProps([
      ['score', 80],
      ['nested', nested],
    ]);
    attachSurrogateUnsafeGetters(
      pollutedValue,
      [...SURROGATE_UNSAFE_KEYS, '__PROTO__'],
      accessed
    );

    await withPatchedModules<typeof MyValuesRouteModule>(
      '../reviews/my-values/route',
      {
        '@/server/rate/request-auth': {
          ...realAuth,
          authenticateRateRequest: async () => ({
            ok: true,
            rateClient: {
              rpc: async () => ({
                data: [
                  {
                    review_id: reviewId,
                    value_score: 80,
                    value_breakdown: {},
                  },
                ],
                error: null,
              }),
            },
          }),
        },
        '@/lib/review-value-display': {
          ...realValueDisplay,
          parseMyReviewValue: () => pollutedValue,
        },
      },
      async (route) => {
        const req = new Request(
          'https://rate.vn/api/v1/rate/reviews/my-values',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids: [reviewId] }),
          }
        );
        const res = await route.POST(req);
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(
          accessed,
          [],
          'reviews/my-values/route should skip surrogate-unsafe and mixed-case unsafe keys without invoking getters'
        );
        const body = (await res.json()) as {
          ok: boolean;
          values: Array<{
            id: string;
            score: number;
            nested: Record<string, unknown>;
          }>;
        };
        assert.equal(body.ok, true);
        assert.equal(body.values.length, 1);
        assertNoUnsafeOwnKeys(body.values[0], 'my-values values[0]');
        assertNoUnsafeOwnKeys(
          body.values[0]?.nested,
          'my-values values[0].nested'
        );
        assert.equal(body.values[0]?.score, 80);
        assert.equal(body.values[0]?.nested.safe_nested, 'ok');
      }
    );
  });

  it('leaderboard/route drops lone-surrogate unsafe keys from category_criteria_keys', async () => {
    const realServerRate = require('@/server/rate') as Record<string, unknown>;
    const realLeaderboardEngine = require('@/lib/leaderboard-engine') as Record<
      string,
      unknown
    >;
    const observedAt = '2026-12-28T10:00:00.000Z';
    const product = {
      id: '11111111-1111-4111-8111-000000006258',
      slug: 'wave6258-phone',
      name: 'Wave6258 Phone',
      brand: 'TestBrand',
      model: 'Wave6258',
      category_slug: 'smartphones',
      entity_type: 'product',
      status: 'published',
      rating_score: 4.7,
      average_rating: 4.7,
      review_count: 25,
      authentic_review_count: 25,
      min_price: 20_000_000,
      max_price: 24_000_000,
      merchant_count: 2,
      updated_at: observedAt,
      key_specs: { chip: 'Snapdragon 8 Elite' },
    };

    await withPatchedModules<typeof LeaderboardRouteModule>(
      '../leaderboard/route',
      {
        '@/server/rate': {
          ...realServerRate,
          getCachedMasterProducts: async () => [product],
          getCachedFilteredReviewCountsByMaster: async () => ({}),
          getMasterProductOffersBatch: async () => new Map(),
        },
        '@/lib/leaderboard-engine': {
          ...realLeaderboardEngine,
          categoryCriteriaForSlug: () => [
            'price_value',
            ...SURROGATE_UNSAFE_KEYS,
          ],
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/v1/rate/leaderboard?category=smartphones&limit=5',
          { headers: { 'x-forwarded-for': nextTestIp() } }
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200, await res.clone().text());
        const body = (await res.json()) as {
          ok: boolean;
          category_criteria_keys: string[] | null;
          items: Array<{ category_criteria_keys: string[] }>;
        };
        assert.equal(body.ok, true);
        assert.deepEqual(body.category_criteria_keys, ['price_value']);
        assert.equal(body.items.length, 1);
        assert.deepEqual(body.items[0]?.category_criteria_keys, [
          'price_value',
        ]);
      }
    );
  });

  it('cache-tags canonicalizeCacheParams drops lone-surrogate unsafe keys without invoking getters', async () => {
    const accessed: string[] = [];
    const input = defineOwnProps([['safe_key', 'ok']]);
    attachSurrogateUnsafeGetters(
      input,
      [...SURROGATE_UNSAFE_KEYS, ...CACHE_EXTRA_SURROGATE_UNSAFE_KEYS],
      accessed
    );

    await withPatchedModules<typeof CacheTagsModule>(
      '../../../../../server/rate/cache-tags',
      {
        'server-only': {},
      },
      (cacheTags) => {
        const serialized = cacheTags.canonicalizeCacheParams(input);
        assert.equal(serialized, '{"safe_key":"ok"}');
        assert.deepEqual(
          accessed,
          [],
          'canonicalizeCacheParams should skip surrogate-unsafe keys without invoking getters'
        );
      }
    );
  });
});
