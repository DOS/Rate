import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  RateItem,
  RateItemVariant,
} from '@/lib/rate-api';
import { SITE_URL } from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Emulate React Server Components `React.cache()` with strict `Object.is`
 * per-argument tuple matching inside a single simulated request scope.
 */
function createObjectIsRequestCache() {
  type CacheNode = {
    hasValue: boolean;
    value: unknown;
    children: Array<{ arg: unknown; node: CacheNode }>;
  };
  const makeNode = (): CacheNode => ({
    hasValue: false,
    value: undefined,
    children: [],
  });

  let stores = new WeakMap<(...args: never[]) => unknown, CacheNode>();

  const cache = <T extends (...args: never[]) => unknown>(fn: T): T => {
    const wrapped = ((...args: unknown[]) => {
      let root = stores.get(wrapped);
      if (!root) {
        root = makeNode();
        stores.set(wrapped, root);
      }
      let cursor = root;
      for (const arg of args) {
        let next = cursor.children.find((entry) => Object.is(entry.arg, arg));
        if (!next) {
          next = { arg, node: makeNode() };
          cursor.children.push(next);
        }
        cursor = next.node;
      }
      if (!cursor.hasValue) {
        cursor.hasValue = true;
        cursor.value = (fn as unknown as (...a: unknown[]) => unknown)(...args);
      }
      return cursor.value;
    }) as unknown as T;
    return wrapped;
  };

  const resetRequest = () => {
    stores = new WeakMap<(...args: never[]) => unknown, CacheNode>();
  };

  return { cache, resetRequest };
}

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const scripts: Record<string, unknown>[] = [];
  const re =
    /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    scripts.push(JSON.parse(match[1]!) as Record<string, unknown>);
  }
  return scripts;
}

function assertNoNestedContext(node: unknown, label: string): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertNoNestedContext(node[i], `${label}[${i}]`);
    }
    return;
  }
  const record = node as Record<string, unknown>;
  assert.equal(
    '@context' in record,
    false,
    `${label} must not include nested @context`
  );
  for (const [k, v] of Object.entries(record)) {
    assertNoNestedContext(v, `${label}.${k}`);
  }
}

function makeItem(overrides: Partial<RateItem> = {}): RateItem {
  return {
    id: '11111111-1111-4111-8111-111111114513',
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    model: 'iPhone 16',
    category_id: '55555555-5555-4555-8555-555555554513',
    default_variant_id: '22222222-2222-4222-8222-222222220128',
    min_price: 21_990_000,
    max_price: 25_990_000,
    price_variant_count: 2,
    merchant_count: 3,
    listing_count: 4,
    unknown_variant_listing_count: 1,
    updated_at: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeVariant(
  id: string,
  storageGb: number,
  overrides: Partial<RateItemVariant> = {}
): RateItemVariant {
  const key = `${storageGb}gb`;
  return {
    id,
    item_id: '11111111-1111-4111-8111-111111114513',
    slug: `apple-iphone-16-${key}`,
    name: `Apple iPhone 16 ${storageGb}GB`,
    variant_key: key,
    variant_name: `${storageGb}GB`,
    sort_order: storageGb,
    storage_gb: storageGb,
    min_price: storageGb === 128 ? 21_990_000 : 24_990_000,
    max_price: storageGb === 128 ? 22_990_000 : 25_990_000,
    merchant_count: 2,
    ...overrides,
  };
}

function makeMasterProduct(
  id: string,
  slug: string,
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id,
    slug,
    name: 'Apple iPhone 16 128GB',
    brand: 'Apple',
    model: 'iPhone 16',
    model_key: 'apple:iphone-16:128gb',
    category_id: '55555555-5555-4555-8555-555555554513',
    min_price: 21_990_000,
    max_price: 22_990_000,
    merchant_count: 2,
    authentic_review_count: 12,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    expert_rating: null,
    thumbnail: null,
    images: [],
    metadata: {},
    specifications: {},
    key_specs: {},
    updated_at: '2026-12-19T00:00:00.000Z',
    ...overrides,
  } as MasterProduct;
}

const FRESH_OFFER_OBSERVED_AT = new Date(
  Date.now() - 2 * 60 * 60 * 1000
).toISOString();

function makeOffer(id: string): MerchantOffer {
  return {
    id,
    platform: 'shopee',
    title: 'Apple iPhone 16',
    price_current: 21_990_000,
    price_original: 23_990_000,
    currency: 'VND',
    stock: 10,
    rating_star: 4.8,
    rating_count: 50,
    url: 'https://shopee.vn/item-1',
    availability: 'in_stock',
    observed_at: FRESH_OFFER_OBSERVED_AT,
    merchant: {
      id: 'merchant-1',
      name: 'Apple Flagship',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 10000,
      location: 'Ho Chi Minh',
      risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: null,
    },
  };
}

function emptyPriceHistory(): MasterProductPriceHistorySummary {
  return {
    points: [],
    byOffer: {},
    lowestEverPrice: null,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: null,
    currentMinPrice: null,
    fakeDiscountCount: 0,
    genuineDealCount: 0,
  };
}

describe('DOS/Rate#4513: React.cache() deduplication & waterfall elimination', () => {
  it('deduplicates loadItemPageContext across fresh object references via React.cache() and chains unknownOffers -> unknownByOffer in parallel with slow variants', async () => {
    const reqCache = createObjectIsRequestCache();
    let productReads = 0;
    let unknownOfferReads = 0;
    let unknownHistoryReads = 0;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'react') {
        return { ...React, cache: reqCache.cache };
      }
      if (req === '@/server/rate') {
        return {
          computeProductRadarSignal: () => ({
            verdict: 'none',
            savingsPct: 0,
            fakeMarkupPct: 0,
            spreadPct: 0,
            genuineDeal: null,
            fakeSaleTrap: null,
            priceSpread: null,
          }),
          getCachedMasterProductBySlug: async (slug: string) => {
            productReads += 1;
            return makeMasterProduct(`prod-${slug}`, slug);
          },
          getCachedMasterProductOffers: async () => [makeOffer('offer-1')],
          getCachedMasterProductPriceHistory: async () => emptyPriceHistory(),
        };
      }
      if (req.endsWith('/lib/rate-api') || req === '../../lib/rate-api') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getItemUnknownVariantOffers: async () => {
            unknownOfferReads += 1;
            return [makeOffer('unknown-offer-1')];
          },
          getMasterProductPriceHistory: async () => {
            unknownHistoryReads += 1;
            return {
              ...emptyPriceHistory(),
              byOffer: {
                'unknown-offer-1': {
                  verdict: 'genuine_discount',
                  medianPrice: 23_000_000,
                },
              },
            };
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const itemPageSpec = '../item-page?test4513=1';
      const { loadItemPageContext } = (await import(
        itemPageSpec
      )) as typeof import('../item-page');
      const v128 = makeVariant('22222222-2222-4222-8222-222222220128', 128);
      const v256 = makeVariant('22222222-2222-4222-8222-222222220256', 256);

      // Call 1 (simulating generateMetadata) and Call 2 (simulating ProductDetailView)
      // pass freshly constructed distinct object/array references with identical values.
      const first = await loadItemPageContext(makeItem(), [v128, v256]);
      const second = await loadItemPageContext(makeItem(), [
        makeVariant('22222222-2222-4222-8222-222222220128', 128),
        makeVariant('22222222-2222-4222-8222-222222220256', 256),
      ]);

      assert.equal(
        first,
        second,
        'second call must return deduplicated promise result'
      );
      assert.equal(
        productReads,
        2,
        'variant products must be read once per variant across both calls'
      );
      assert.equal(unknownOfferReads, 1);
      assert.equal(unknownHistoryReads, 1);

      // Different variant set must miss the request cache and fetch again.
      await loadItemPageContext(makeItem(), [v128]);
      assert.equal(productReads, 3);

      // Injected custom deps bypass the default React.cache() cleanly.
      let customCalls = 0;
      const customResult = await loadItemPageContext(makeItem(), [v128], {
        getMasterProductBySlug: async (slug) => {
          customCalls += 1;
          return makeMasterProduct(`custom-${slug}`, slug);
        },
        getMasterProductOffers: async () => [],
        getMasterProductPriceHistory: async () => emptyPriceHistory(),
        getItemUnknownVariantOffers: async () => [],
      });
      assert.equal(customCalls, 1);
      assert.equal(customResult.variants[0]?.product.id, `custom-${v128.slug}`);

      // Verify unknownOffers -> unknownByOffer chaining runs in parallel with a
      // blocked variant read (unknownByOffer resolves before the slow variant unblocks).
      const slowVariantGate = createDeferred<MasterProduct | null>();
      let unknownHistoryStartedBeforeVariantDone = false;
      let variantResolved = false;

      const chainedPromise = loadItemPageContext(makeItem(), [v128], {
        getMasterProductBySlug: async () => {
          const result = await slowVariantGate.promise;
          variantResolved = true;
          return result;
        },
        getMasterProductOffers: async () => [],
        getMasterProductPriceHistory: async () => emptyPriceHistory(),
        getItemUnknownVariantOffers: async () => [makeOffer('u-offer-1')],
        getUnknownPriceHistory: async () => {
          unknownHistoryStartedBeforeVariantDone = !variantResolved;
          return {
            'u-offer-1': {
              verdict: 'genuine_discount',
            } as unknown as MasterProductPriceHistorySummary['byOffer'][string],
          };
        },
      });

      // Wait a few microtasks so unknownOffers -> unknownByOffer completes while
      // slowVariantGate is still pending.
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      assert.equal(
        unknownHistoryStartedBeforeVariantDone,
        true,
        'unknownByOffer must start immediately after unknownOffers without waiting for slow variants'
      );
      slowVariantGate.resolve(makeMasterProduct('slow-1', v128.slug));
      const chained = await chainedPromise;
      assert.equal(chained.unknownOffers.length, 1);
      assert.ok('u-offer-1' in chained.unknownByOffer);
    } finally {
      mod._load = origLoad;
    }
  });

  it('deduplicates getCachedItemLinks via React.cache() across reordered/duplicate masterId arrays while isolating returned Map mutations and custom deps', async () => {
    const reqCache = createObjectIsRequestCache();
    let underlyingReads = 0;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'react') {
        return { ...React, cache: reqCache.cache };
      }
      if (req.endsWith('/lib/rate-api') || req === '../../lib/rate-api') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getItemLinksForMasters: async (ids: readonly string[]) => {
            underlyingReads += 1;
            const out = new Map();
            for (const id of ids) {
              out.set(id, {
                item: makeItem({ id: `item-${id}`, slug: `slug-${id}` }),
                variants: [
                  makeVariant(id, 128, {
                    item_id: `item-${id}`,
                    slug: `slug-${id}-128gb`,
                  }),
                ],
              });
            }
            return out;
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const itemDirSpec = '../item-directory?test4513=1';
      const { getCachedItemLinksForMasters } = (await import(
        itemDirSpec
      )) as typeof import('../item-directory');

      const m1 = await getCachedItemLinksForMasters(['id-b', 'id-a', 'id-a']);
      m1.get('id-a')!.item.name = 'MUTATED';
      m1.get('id-a')!.variants.length = 0;
      m1.clear(); // Mutating caller's Map or nested link objects must not corrupt cached entries.
      const m2 = await getCachedItemLinksForMasters(['id-a', 'id-b']);

      assert.equal(
        underlyingReads,
        1,
        'identical normalized masterIds must deduplicate via React.cache()'
      );
      assert.equal(m2.size, 2);
      assert.equal(m2.get('id-a')?.item.slug, 'slug-id-a');
      assert.equal(m2.get('id-a')?.item.name, 'Apple iPhone 16');
      assert.equal(m2.get('id-a')?.variants.length, 1);

      // Different masterId set misses cache.
      await getCachedItemLinksForMasters(['id-a', 'id-c']);
      assert.equal(underlyingReads, 2);

      // Custom deps override bypasses default cache cleanly.
      let customCalls = 0;
      const m3 = await getCachedItemLinksForMasters(['id-a'], {
        getItemLinksForMasters: async () => {
          customCalls += 1;
          return new Map();
        },
      });
      assert.equal(customCalls, 1);
      assert.equal(m3.size, 0);
    } finally {
      mod._load = origLoad;
    }
  });

  it('decouples getCachedPopulatedCategorySlugs from getRatePlatformStats heavy queries with focused cache tags and React.cache() dedup', async () => {
    const reqCache = createObjectIsRequestCache();
    const fetchedUrls: string[] = [];
    const capturedCacheOptions: Array<{
      keyParts: unknown;
      revalidate: unknown;
      tags: unknown;
    }> = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchedUrls.push(url);
      if (url.includes('/rest/v1/categories')) {
        return new Response(
          JSON.stringify([
            { id: 'cat-1', slug: 'smartphones', display_order: 1 },
            { id: 'cat-2', slug: 'laptops', display_order: 2 },
            { id: 'cat-3', slug: 'empty-cat', display_order: 3 },
            { id: 'cat-4', slug: 'tablets', display_order: 4 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (
        url.includes('/rest/v1/master_products') &&
        url.includes('category_id=is.null')
      ) {
        return new Response(
          JSON.stringify([
            {
              id: 'm-null',
              slug: 'ipad-legacy',
              category_id: null,
              metadata: { category_slug: 'tablets' },
              specifications: null,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (
        url.includes('/rest/v1/master_products') &&
        url.includes('category_id=eq.cat-1')
      ) {
        return new Response(JSON.stringify([{ id: 'm-1' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/master_products')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected heavy table query: ${url}`);
    }) as typeof fetch;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'react') {
        return { ...React, cache: reqCache.cache };
      }
      if (req === './cache-tags') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          withRateDataCache: (
            fn: (...args: never[]) => Promise<unknown>,
            keyParts: string[],
            opts: { revalidate?: number; tags?: string[] }
          ) => {
            capturedCacheOptions.push({
              keyParts,
              revalidate: opts?.revalidate,
              tags: opts?.tags,
            });
            return fn;
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const rateIndexSpec = '../index?test4513=1';
      const { getCachedPopulatedCategorySlugs, RATE_CACHE_TAGS } =
        (await import(rateIndexSpec)) as typeof import('../index');

      const first = await getCachedPopulatedCategorySlugs();
      const second = await getCachedPopulatedCategorySlugs();

      assert.deepEqual(first, ['smartphones', 'tablets']);
      assert.deepEqual(second, ['smartphones', 'tablets']);
      assert.notEqual(
        first,
        second,
        'returned array must be a defensive copy so caller mutation cannot taint cache'
      );
      // 1 categories query + 4 parallel LIMIT 1 per-category probes + 1 null-cat query = 6,
      // executed only once across both calls due to React.cache().
      assert.equal(fetchedUrls.length, 6);
      assert.equal(
        fetchedUrls.some((u) =>
          /\/rest\/v1\/(reviews|review_flags|price_history|products|merchants|items)\b/.test(
            u
          )
        ),
        false,
        'getCachedPopulatedCategorySlugs must never touch heavy stats tables'
      );

      const cacheEntry = capturedCacheOptions.find(
        (c) =>
          Array.isArray(c.keyParts) &&
          c.keyParts[0] === 'rate-populated-category-slugs'
      );
      assert.ok(
        cacheEntry,
        'must register dedicated rate-populated-category-slugs Data Cache key'
      );
      assert.equal(cacheEntry.revalidate, 3600);
      assert.deepEqual(cacheEntry.tags, [
        RATE_CACHE_TAGS.STATS,
        RATE_CACHE_TAGS.CATEGORIES,
        RATE_CACHE_TAGS.PRODUCTS,
      ]);
    } finally {
      globalThis.fetch = origFetch;
      mod._load = origLoad;
    }
  });

  it('dispatches firstNullCatRead eagerly in parallel with category probes and avoids unhandledRejection on early probe failure (DOS/Rate#4520)', async () => {
    const reqCache = createObjectIsRequestCache();
    const probeGate = createDeferred<void>();
    let probesResolved = false;
    let nullCatStartedWhileProbesPending = false;
    let mode: 'concurrent' | 'early_probe_failure' = 'concurrent';

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.includes('/rest/v1/categories')) {
        return new Response(
          JSON.stringify([
            { id: 'cat-1', slug: 'smartphones', display_order: 1 },
            { id: 'cat-2', slug: 'tablets', display_order: 2 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (
        url.includes('/rest/v1/master_products') &&
        url.includes('category_id=is.null')
      ) {
        if (mode === 'early_probe_failure') {
          await Promise.resolve();
          throw new Error('simulated null-category network failure');
        }
        nullCatStartedWhileProbesPending = !probesResolved;
        probeGate.resolve();
        return new Response(
          JSON.stringify([
            {
              id: 'm-null',
              slug: 'ipad-legacy',
              category_id: null,
              metadata: { category_slug: 'tablets' },
              specifications: null,
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (
        url.includes('/rest/v1/master_products') &&
        url.includes('category_id=eq.cat-1')
      ) {
        if (mode === 'early_probe_failure') {
          return new Response(
            JSON.stringify({ message: 'probe query failed' }),
            { status: 500, headers: { 'content-type': 'application/json' } }
          );
        }
        // Only resolves once firstNullCatRead has already started, proving
        // firstNullCatRead does not wait for category probes to finish.
        await probeGate.promise;
        probesResolved = true;
        return new Response(JSON.stringify([{ id: 'm-1' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('/rest/v1/master_products')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'react') {
        return { ...React, cache: reqCache.cache };
      }
      if (req === './cache-tags') {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          withRateDataCache: (fn: (...args: never[]) => Promise<unknown>) => fn,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const rateIndexSpec = '../index?test4520=1';
      const {
        getCachedPopulatedCategorySlugs,
        getCachedPopulatedCategorySlugsStrict,
      } = (await import(rateIndexSpec)) as typeof import('../index');

      const slugs = await Promise.race([
        getCachedPopulatedCategorySlugs(),
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  'Deadlock: firstNullCatRead did not start concurrently with category probes'
                )
              ),
            1_000
          )
        ),
      ]);

      assert.equal(
        nullCatStartedWhileProbesPending,
        true,
        'firstNullCatRead must start before category LIMIT 1 probes resolve'
      );
      assert.deepEqual(slugs, ['smartphones', 'tablets']);

      // Early category probe failure while firstNullCatRead rejects must
      // stay fail-open on getCachedPopulatedCategorySlugs() for force-dynamic
      // routes (DOS/Rate#4918), propagate RateDataUnavailableError on
      // getCachedPopulatedCategorySlugsStrict() for ISR pages (including when
      // sharing the same React.cache request), and never surface an
      // unhandledRejection (DOS/Rate#4520).
      reqCache.resetRequest();
      mode = 'early_probe_failure';
      assert.deepEqual(await getCachedPopulatedCategorySlugs(), []);
      await assert.rejects(
        () => getCachedPopulatedCategorySlugsStrict(),
        (err: unknown) =>
          err instanceof Error && err.name === 'RateDataUnavailableError'
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(
        unhandledRejections.length,
        0,
        'early probe failure must not leave firstNullCatRead as an unhandledRejection'
      );

      reqCache.resetRequest();
      await assert.rejects(
        () => getCachedPopulatedCategorySlugsStrict(),
        (err: unknown) =>
          err instanceof Error && err.name === 'RateDataUnavailableError'
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(
        unhandledRejections.length,
        0,
        'strict early probe failure must not leave firstNullCatRead as an unhandledRejection'
      );

      // During static production build prerendering, both variants fail open to [] cleanly.
      const prevNextPhase = process.env.NEXT_PHASE;
      process.env.NEXT_PHASE = 'phase-production-build';
      try {
        reqCache.resetRequest();
        const buildFallbackSlugs = await getCachedPopulatedCategorySlugs();
        assert.deepEqual(buildFallbackSlugs, []);
        reqCache.resetRequest();
        const strictBuildFallbackSlugs =
          await getCachedPopulatedCategorySlugsStrict();
        assert.deepEqual(strictBuildFallbackSlugs, []);
      } finally {
        if (prevNextPhase === undefined) delete process.env.NEXT_PHASE;
        else process.env.NEXT_PHASE = prevNextPhase;
      }
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      globalThis.fetch = origFetch;
      mod._load = origLoad;
    }
  });
});

describe('DOS/Rate#4513: Parallel SSR awaits on Home, PDV, and /inspect + WebApplication JSON-LD', () => {
  it('runs Home i18n concurrently with data fetches and chains resolveHomeGroupedCatalog onto products without waiting for slow merchants/stats/radar', async () => {
    const i18nGate = createDeferred<void>();
    const slowMerchantsGate = createDeferred<unknown[]>();
    let productsStartedWhileI18nPending = false;
    let groupingStartedWhileMerchantsPending = false;
    let i18nResolved = false;
    let merchantsResolved = false;

    const enMessages = JSON.parse(
      readFileSync(
        new URL('../../../../locales/en.json', import.meta.url),
        'utf8'
      )
    ) as Record<string, unknown>;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => {
            await i18nGate.promise;
            i18nResolved = true;
            return (key: string) => key;
          },
          getMessages: async () => {
            await i18nGate.promise;
            return enMessages;
          },
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => {
            productsStartedWhileI18nPending = !i18nResolved;
            return [makeMasterProduct('p1', 'iphone-16-128gb')];
          },
          getCachedHomeExpertMasterProducts: async () => [],
          getCachedMerchantsList: async () => {
            const rows = await slowMerchantsGate.promise;
            merchantsResolved = true;
            return rows;
          },
          getCachedRatePlatformStats: async () => ({
            masterProductsCount: 1,
            listingsCount: 1,
            merchantsCount: 1,
            priceObservationsCount: 1,
            totalReviewsCount: 1,
            authenticReviewsCount: 1,
            filteredSeedingCount: 0,
            authenticRatioPct: 100,
            categoriesWithCounts: [],
            recentReviewsSample: [],
          }),
          getCrossPlatformDealRadar: async () => null,
          getCachedMasterPlaceDetailsBatch: async () => new Map(),
          groupCatalogRowsByItem: async (rows: MasterProduct[]) => {
            groupingStartedWhileMerchantsPending = !merchantsResolved;
            return rows;
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const homePageSpec = '../../../app/[locale]/page?test4513=1';
      const { default: Home } = (await import(
        homePageSpec
      )) as typeof import('../../../app/[locale]/page');
      const renderPromise = Home({ params: Promise.resolve({ locale: 'en' }) });

      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
      assert.equal(
        productsStartedWhileI18nPending,
        true,
        'Home data fetches must start concurrently with getTranslations/getMessages'
      );
      assert.equal(
        groupingStartedWhileMerchantsPending,
        true,
        'resolveHomeGroupedCatalog must chain directly off products without waiting for slow merchants/stats/radar'
      );

      i18nGate.resolve();
      slowMerchantsGate.resolve([]);
      const el = await renderPromise;
      assert.ok(el);
    } finally {
      mod._load = origLoad;
    }
  });

  it('hoists PDV i18n + populatedCategorySlugs and folds reviewCategory + socialSummary into stage Promise.all', async () => {
    const pdvSource = readFileSync(
      new URL(
        '../../../app/[locale]/smartphones/[slug]/page.tsx',
        import.meta.url
      ),
      'utf8'
    );

    // generateCategoryProductMetadata parallelizes getTranslations + resolveItemRoute.
    assert.match(
      pdvSource,
      /const \[t, itemRoute\] = await Promise\.all\(\[\s*getTranslations\(\{ locale: lang, namespace: 'productDetail' \}\),\s*resolveItemRoute\(\{ slug, categoryBasePath \}\),\s*\]\);/
    );

    // ProductDetailView hoists translationsRead and populatedCategorySlugsRead before loadItemPageContext.
    const translationsReadPos = pdvSource.indexOf(
      'const translationsRead = Promise.all(['
    );
    const populatedReadPos = pdvSource.indexOf(
      'const populatedCategorySlugsRead = timing.time('
    );
    const itemPagePos = pdvSource.indexOf(
      'loadItemPageContext(itemRoute.item, itemRoute.variants)',
      translationsReadPos
    );
    assert.ok(translationsReadPos > 0);
    assert.ok(populatedReadPos > 0);
    assert.ok(
      translationsReadPos < itemPagePos && populatedReadPos < itemPagePos,
      'PDV must hoist translations and populatedCategorySlugs before awaiting loadItemPageContext'
    );

    // reviewCategoryRead and socialSummaryRead are started in the product-id stage
    // and awaited inside the unified Promise.all (zero trailing awaits after timing.done()
    // or inline inside JSX).
    assert.ok(pdvSource.includes('const reviewCategoryRead = timing.time('));
    assert.ok(pdvSource.includes('const socialSummaryRead = timing.time('));
    assert.equal(
      pdvSource.includes('await fetchProductSocialSummary('),
      false,
      'PDV must not sequentially await fetchProductSocialSummary inline in JSX'
    );
    const timingDonePos = pdvSource.indexOf(
      'timing.done();\n  const variantLinks'
    );
    assert.ok(timingDonePos > 0);
    assert.equal(
      pdvSource
        .slice(timingDonePos)
        .includes('await getCachedPublishedMasterProductCategory'),
      false,
      'reviewCategory must be awaited inside stage Promise.all, not after timing.done()'
    );
  });

  it('emits unified WebApplication + SpeakableSpecification + dateModified JSON-LD on /inspect and runs server awaits concurrently', async () => {
    const enMessages = JSON.parse(
      readFileSync(
        new URL('../../../../locales/en.json', import.meta.url),
        'utf8'
      )
    ) as Record<string, unknown>;
    const viMessages = JSON.parse(
      readFileSync(
        new URL('../../../../locales/vi.json', import.meta.url),
        'utf8'
      )
    ) as Record<string, unknown>;

    const i18nGate = createDeferred<void>();
    let inspectLookupStartedWhileI18nPending = false;
    let populatedStartedWhileI18nPending = false;
    let i18nResolved = false;

    const makeTranslator =
      (messages: Record<string, unknown>, namespace: string) =>
      (key: string): string => {
        const parts = namespace.split('.');
        let cur: unknown = messages;
        for (const p of parts) {
          cur =
            cur && typeof cur === 'object'
              ? (cur as Record<string, unknown>)[p]
              : undefined;
        }
        const val =
          cur && typeof cur === 'object'
            ? (cur as Record<string, unknown>)[key]
            : undefined;
        return typeof val === 'string' ? val : key;
      };

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    let gateEnabled = false;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) => {
            if (gateEnabled) {
              await i18nGate.promise;
              i18nResolved = true;
            }
            const msgs = locale === 'en' ? enMessages : viMessages;
            return makeTranslator(msgs, namespace);
          },
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedInspectProductOrShopUrl: async () => {
            if (gateEnabled && !i18nResolved) {
              inspectLookupStartedWhileI18nPending = true;
            }
            return null;
          },
          getCachedPopulatedCategorySlugs: async () => {
            if (gateEnabled && !i18nResolved) {
              populatedStartedWhileI18nPending = true;
            }
            return ['smartphones'];
          },
        };
      }
      if (req === '../components/page-shell') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('div', { 'data-mock-shell': 'true' }, children),
        };
      }
      if (
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/inspect/InspectMessages' ||
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/inspect/LazyDeepInspectWorkspace' ||
        req === '@/components/inspect/DeepInspectSsrFacade'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement(React.Fragment, null, children),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const staticJsonLdSpec =
        '../../../components/seo/StaticPageJsonLd?test4513=1';
      const inspectPageSpec = '../../../app/[locale]/inspect/page?test4513=1';
      const [
        { default: StaticPageJsonLd },
        { default: InspectPage, generateMetadata },
      ] = await Promise.all([
        import(staticJsonLdSpec) as Promise<
          typeof import('../../../components/seo/StaticPageJsonLd')
        >,
        import(inspectPageSpec) as Promise<
          typeof import('../../../app/[locale]/inspect/page')
        >,
      ]);

      const resolveAsyncChildren = async (
        node: React.ReactNode
      ): Promise<React.ReactNode> => {
        if (Array.isArray(node)) {
          return Promise.all(node.map((c) => resolveAsyncChildren(c)));
        }
        if (!React.isValidElement(node)) return node;
        if (
          typeof node.type === 'function' &&
          node.type.name === 'StaticPageJsonLd'
        ) {
          return (node.type as typeof StaticPageJsonLd)(
            node.props as Parameters<typeof StaticPageJsonLd>[0]
          );
        }
        const props = node.props as { children?: React.ReactNode };
        if (props.children !== undefined) {
          const resolved = await resolveAsyncChildren(props.children);
          return Array.isArray(resolved)
            ? React.cloneElement(node, undefined, ...resolved)
            : React.cloneElement(node, undefined, resolved);
        }
        return node;
      };

      // 1. Verify concurrency: inspect lookup + populatedCategorySlugs start while i18n is pending.
      gateEnabled = true;
      const pendingPage = InspectPage({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({}),
      });
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      assert.equal(inspectLookupStartedWhileI18nPending, true);
      assert.equal(populatedStartedWhileI18nPending, true);
      i18nGate.resolve();
      await pendingPage;
      gateEnabled = false;

      // 2. Verify unified @graph JSON-LD across both vi and en locales.
      const expectedDateModified = `${STATIC_PAGE_LAST_MODIFIED['/inspect']}T00:00:00.000Z`;
      for (const locale of ['vi', 'en'] as const) {
        const html = renderToStaticMarkup(
          await resolveAsyncChildren(
            await InspectPage({
              params: Promise.resolve({ locale }),
              searchParams: Promise.resolve({}),
            })
          )
        );
        const scripts = extractJsonLdScripts(html);
        assert.equal(
          scripts.length,
          1,
          `${locale} /inspect must emit 1 unified JSON-LD script`
        );
        const doc = scripts[0]!;
        assert.equal(doc['@context'], 'https://schema.org');
        const graph = doc['@graph'] as Record<string, unknown>[];
        assert.ok(Array.isArray(graph));
        assert.equal(graph.length, 3);
        for (let i = 0; i < graph.length; i += 1) {
          assertNoNestedContext(graph[i], `${locale} /inspect @graph[${i}]`);
        }

        const [breadcrumb, webPage, webApp] = graph;
        assert.equal(breadcrumb!['@type'], 'BreadcrumbList');
        assert.equal(webPage!['@type'], 'WebPage');
        assert.equal(webPage!['@id'], `${SITE_URL}/inspect#webpage`);
        assert.equal(webPage!.url, `${SITE_URL}/inspect`);
        assert.equal(webPage!.dateModified, expectedDateModified);
        assert.deepEqual(webPage!.mainEntity, {
          '@id': `${SITE_URL}/inspect#webapp`,
        });
        assert.deepEqual(webPage!.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1', '.rate-scoreboard-dark p'],
        });

        assert.equal(webApp!['@type'], 'WebApplication');
        assert.equal(webApp!['@id'], `${SITE_URL}/inspect#webapp`);
        assert.equal(webApp!.url, `${SITE_URL}/inspect`);
        assert.equal(webApp!.name, 'Rate Deep Inspect');
        assert.equal(webApp!.applicationCategory, 'ShoppingApplication');
        assert.equal(webApp!.operatingSystem, 'Any');
        assert.equal(webApp!.isAccessibleForFree, true);
        assert.equal(webApp!.inLanguage, locale);
        assert.deepEqual(webApp!.offers, {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'VND',
        });
        assert.deepEqual(webApp!.provider, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(webApp!.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.equal(webApp!.dateModified, expectedDateModified);
        assert.ok(
          Array.isArray(webApp!.featureList) && webApp!.featureList.length >= 3,
          'WebApplication must list key inspection features'
        );
      }

      // 3. With ?q=, JSON-LD is omitted and generateMetadata sets noindex, follow.
      const queryHtml = renderToStaticMarkup(
        await resolveAsyncChildren(
          await InspectPage({
            params: Promise.resolve({ locale: 'en' }),
            searchParams: Promise.resolve({ q: 'https://shopee.vn/item' }),
          })
        )
      );
      assert.equal(extractJsonLdScripts(queryHtml).length, 0);

      const queryMeta = await generateMetadata({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({ q: 'https://shopee.vn/item' }),
      });
      assert.deepEqual(queryMeta.robots, { index: false, follow: true });

      // 4. StaticPageJsonLd strips nested @context and unsafe keys from extraNodes.
      const sanitizedHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'WebPage',
          path: '/inspect',
          namespace: 'inspect',
          titleKey: 'metaTitle',
          descriptionKey: 'metaDescription',
          extraNodes: [
            {
              '@context': 'https://evil.example',
              '@type': 'WebApplication',
              name: 'Clean App',
            },
            { name: 'Missing type must be skipped' },
          ],
        })
      );
      const sanitizedScripts = extractJsonLdScripts(sanitizedHtml);
      assert.equal(sanitizedScripts.length, 1);
      const sanitizedGraph = sanitizedScripts[0]!['@graph'] as Record<
        string,
        unknown
      >[];
      assert.equal(sanitizedGraph.length, 2);
      assert.equal(sanitizedGraph[1]!['@type'], 'WebApplication');
      assert.equal('@context' in sanitizedGraph[1]!, false);
    } finally {
      mod._load = origLoad;
    }
  });
});
