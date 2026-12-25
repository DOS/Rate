import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MasterProduct } from '@repo/shared-data';

Object.assign(globalThis, { AsyncLocalStorage });

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');
const nodeRequire = createRequire(import.meta.url);

function findElementsInTree(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  found: React.ReactElement<Record<string, unknown>>[] = []
): React.ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) {
      findElementsInTree(item, predicate, found);
    }
    return found;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (predicate(el)) {
      found.push(el);
    }
    const children = el.props?.children;
    if (children !== undefined) {
      findElementsInTree(children, predicate, found);
    }
  }
  return found;
}

interface CapturedCacheEntry {
  readonly invocationKey: string;
  readonly revalidate: unknown;
  readonly tags: unknown;
}

async function withStubIncrementalCache(
  fn: (
    captured: CapturedCacheEntry[],
    store: Map<string, unknown>
  ) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const captured: CapturedCacheEntry[] = [];
  const store = new Map<string, unknown>();

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(
      cacheKey: string,
      ctx: { revalidate?: unknown; tags?: unknown }
    ): Promise<unknown> {
      captured.push({
        invocationKey: cacheKey,
        revalidate: ctx?.revalidate,
        tags: ctx?.tags,
      });
      if (!store.has(cacheKey)) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: JSON.stringify(store.get(cacheKey)),
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.data?.body === 'string'
          ? data.data.body
          : typeof data?.body === 'string'
            ? data.body
            : null;
      if (rawBody !== null) {
        store.set(cacheKey, JSON.parse(rawBody));
      }
    },
  };

  try {
    await fn(captured, store);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

const originalFetch = globalThis.fetch;
const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const prevSupabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (prevSupabaseUrl === undefined) {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  } else {
    process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
  }
  if (prevSupabaseKey === undefined) {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  } else {
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupabaseKey;
  }
  const businessesMod = await import('../businesses');
  businessesMod.resetBusinessesTestOverrides();
});

describe('/deals Suspense streaming & deals.ts parallelization (DOS/Rate#4506)', () => {
  it('moves getCachedLiveCoupons out of DealsPage top-level Promise.all into a Suspense boundary with a theme-safe skeleton', () => {
    const dealsPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/deals/page.tsx'),
      'utf8'
    );

    assert.match(dealsPageSrc, /import\s+\{\s*Suspense\s*\}\s+from\s+'react';/);
    assert.match(
      dealsPageSrc,
      /<Suspense\s+fallback=\{<LiveCouponsSkeleton\s*\/>\}\s*>\s*<DealsLiveCouponsSection\s*\/>\s*<\/Suspense>/
    );
    assert.match(
      dealsPageSrc,
      /async function DealsLiveCouponsSection\s*\(\)\s*\{[\s\S]*?getCachedLiveCoupons\(\{\s*limit:\s*18\s*\}\)/
    );

    const dealsPageBody = dealsPageSrc.slice(
      dealsPageSrc.indexOf('export default async function DealsPage')
    );
    assert.doesNotMatch(
      dealsPageBody,
      /getCachedLiveCoupons\(/,
      'DealsPage top-level Promise.all must not block on getCachedLiveCoupons'
    );

    // Skeleton preserves stable below-the-fold height and semantic theme tokens.
    assert.match(dealsPageSrc, /data-testid="live-coupons-skeleton"/);
    assert.match(dealsPageSrc, /min-h-\[520px\]/);
    assert.match(dealsPageSrc, /border-border-subtle/);
    assert.match(dealsPageSrc, /bg-elevated/);
    assert.match(dealsPageSrc, /bg-surface/);
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(dealsPageSrc),
      false,
      'deals/page.tsx must contain zero em/en-dashes'
    );
  });

  it('resolves DealsPage immediately at runtime without waiting on slow getCachedLiveCoupons and renders Suspense fallback skeleton', async () => {
    const Module = nodeRequire('node:module') as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;
    let couponCalls = 0;

    Module._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) => key,
        };
      }
      if (req === '@/server/rate/accesstrade-coupons') {
        return {
          getCachedLiveCoupons: () => {
            couponCalls += 1;
            return new Promise<never>(() => {
              // Intentionally never resolves to prove DealsPage TTFB never blocks on Accesstrade.
            });
          },
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => [],
          getCachedPopulatedCategorySlugs: async () => [],
          getCrossPlatformDealRadar: async () => ({
            generatedAt: '2026-12-20T00:00:00.000Z',
            categoryFilter: 'all',
            totalClustersAnalyzed: 0,
            totalOffersAnalyzed: 0,
            totalMerchantsAnalyzed: 0,
            genuineDeals: [],
            fakeSaleTraps: [],
            priceSpreadLeaders: [],
          }),
          getMasterProductCategorySlug: () => 'smartphones',
          getMasterProductHref: () => '/smartphones/sample',
          groupCatalogRowsByItem: async (rows: unknown[]) => rows,
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          __esModule: true,
          IntentLink: ({
            href,
            children,
          }: {
            href: string;
            children?: React.ReactNode;
          }) => React.createElement('a', { href }, children),
        };
      }
      if (
        req === '../components/page-shell' ||
        req === '@/components/providers/ClientMessages'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) => children,
        };
      }
      if (
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/deals/DealFinderSsrFacade' ||
        req === '@/components/deals/LazyDealFinderWorkspace' ||
        req === '@/components/deals/LazyLiveCouponsSection' ||
        req === '@/components/deals/LiveCouponsSsrFacade'
      ) {
        return {
          __esModule: true,
          default: () => null,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const dealsPageModulePath =
        '../../../app/[locale]/deals/page?wave63b_runtime=1';
      const dealsMod = (await import(dealsPageModulePath)) as {
        default: (props: {
          params: Promise<{ locale: string }>;
          searchParams?: Promise<Record<string, string | string[] | undefined>>;
        }) => Promise<React.ReactElement>;
      };

      const tree = await Promise.race([
        dealsMod.default({ params: Promise.resolve({ locale: 'en' }) }),
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () =>
              reject(new Error('DealsPage blocked on getCachedLiveCoupons')),
            500
          )
        ),
      ]);

      assert.equal(
        couponCalls,
        0,
        'DealsPage shell must finish before DealsLiveCouponsSection inside Suspense executes'
      );

      const suspenseNodes = findElementsInTree(
        tree,
        (el) => el.type === React.Suspense
      );
      assert.ok(
        suspenseNodes.length >= 1,
        'DealsPage must wrap below-the-fold coupons in React.Suspense'
      );
      const fallbackHtml = renderToStaticMarkup(
        suspenseNodes[0]!.props.fallback as React.ReactElement
      );
      assert.ok(fallbackHtml.includes('id="live-coupons"'));
      assert.ok(fallbackHtml.includes('data-testid="live-coupons-skeleton"'));
      assert.ok(fallbackHtml.includes('min-h-[520px]'));
    } finally {
      Module._load = origLoad;
    }
  });

  it('parallelizes categorySlugById and getMasterProducts via Promise.all in getCrossPlatformDealRadar', async () => {
    const { getCrossPlatformDealRadar } = await import('../deals');

    let mastersStarted = false;
    let releaseCategories!: () => void;
    const categoriesWaitForMasters = new Promise<void>((resolve) => {
      releaseCategories = resolve;
    });

    const sampleMaster: MasterProduct = {
      id: '11111111-1111-4111-8111-111111114506',
      slug: 'parallel-phone-4506',
      name: 'Parallel Phone 4506',
      brand: 'RateLab',
      model: '4506',
      model_key: 'ratelab:4506',
      category_id: '22222222-2222-4222-8222-222222224506',
      status: 'published',
      min_price: 10_000_000,
      max_price: 12_000_000,
      merchant_count: 3,
      rating_score: 4.6,
      user_rating_weighted: 4.6,
      average_rating: 4.6,
      total_reviews: 20,
      authentic_review_count: 18,
      expert_rating: null,
      thumbnail: null,
      images: [],
      has_5g: true,
      specifications: {},
      key_specs: {},
      colors: [],
      metadata: { category_slug: 'smartphones' },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    };

    // If categorySlugById and getMasterProducts were awaited sequentially,
    // categoriesWaitForMasters would never resolve because getMasterProducts
    // would never start until categorySlugById resolved.
    const radar = await Promise.race([
      getCrossPlatformDealRadar(
        { categorySlug: 'all', limit: 10 },
        {
          getCategorySlugById: async () => {
            await categoriesWaitForMasters;
            assert.equal(
              mastersStarted,
              true,
              'getMasterProducts must start concurrently before categorySlugById finishes'
            );
            return new Map([
              ['22222222-2222-4222-8222-222222224506', 'smartphones'],
            ]);
          },
          getMasterProducts: async () => {
            mastersStarted = true;
            releaseCategories();
            return [sampleMaster];
          },
          getMasterProductOffersBatch: async () => new Map(),
          getItemLinksForMasters: async () => new Map(),
        }
      ),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                'Deadlock: categorySlugById and getMasterProducts did not run in parallel'
              )
            ),
          1_000
        )
      ),
    ]);

    assert.equal(mastersStarted, true);
    assert.equal(radar.categoryFilter, 'all');
  });
});

describe('Public businesses withRateDataCache & SEO noindex hygiene (DOS/Rate#4506)', () => {
  it('caches listPublicBusinesses, getPublicBusinessDetailResult, and getPublicBusinessOrganizationRating with RATE_CACHE_TAGS.BUSINESSES and never caches degraded DB errors', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://biz-cache.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-biz-cache-key';

    const { RATE_CACHE_TAGS, businessCacheTag } = await import('../cache-tags');
    const {
      MAX_PUBLIC_BUSINESS_CACHE_OFFSET,
      MAX_PUBLIC_BUSINESS_OFFSET,
      getPublicBusinessDetailResult,
      getPublicBusinessOrganizationRating,
      listPublicBusinesses,
      resetBusinessesTestOverrides,
      setBusinessesTestOverrides,
    } = await import('../businesses');

    resetBusinessesTestOverrides();

    const bizId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa4506';
    const itemId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb4506';
    const catId = 'cccccccc-cccc-4ccc-8ccc-cccccccc4506';
    const bizRow = {
      id: bizId,
      slug: 'cached-biz-vn',
      name: 'Cached Biz VN',
      legal_name: 'Cached Biz JSC',
      primary_type: 'seller',
      business_roles: ['seller', 'brand'],
      country_code: 'VN',
      website_url: 'https://cached-biz.vn',
      primary_domain: 'cached-biz.vn',
      additional_domains: [],
      logo_url: null,
      description: 'Verified test business for Data Cache coverage.',
      verification_status: 'verified',
      domain_verified_at: '2026-12-01T00:00:00.000Z',
      verified_at: '2026-12-01T00:00:00.000Z',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    };
    const orgListingRow = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddd4506',
      business_id: bizId,
      item_id: itemId,
      master_product_id: null,
      merchant_id: null,
      listing_kind: 'organization',
      relationship_role: 'owner',
      title: 'Cached Biz VN',
      category_slug: 'smartphones',
      summary: 'Official organization entry',
      website_url: 'https://cached-biz.vn',
      address: null,
      province: null,
      price_vnd: null,
      status: 'approved',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    };

    let failDb = false;
    let dbHits = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      if (url.origin !== 'https://biz-cache.supabase.test') {
        return originalFetch(input);
      }
      dbHits += 1;
      if (failDb) {
        return new Response(
          JSON.stringify({ message: 'Transient database error' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname.endsWith('/rest/v1/businesses')) {
        const slugParam = url.searchParams.get('slug');
        const domainParam = url.searchParams.get('primary_domain');
        if (slugParam === 'eq.missing-biz-4506') {
          return new Response(JSON.stringify(null), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const isSingle =
          slugParam === 'eq.cached-biz-vn' ||
          domainParam === 'eq.cached-biz.vn';
        return new Response(JSON.stringify(isSingle ? bizRow : [bizRow]), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range': '0-0/1',
          },
        });
      }
      if (url.pathname.endsWith('/rest/v1/business_listings')) {
        return new Response(JSON.stringify([orgListingRow]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname.endsWith('/rest/v1/items')) {
        return new Response(
          JSON.stringify([
            {
              id: itemId,
              slug: 'cached-biz-vn',
              name: 'Cached Biz VN',
              entity_type: 'organization',
              category_id: catId,
              thumbnail: null,
              average_rating: 4.5,
              user_rating_weighted: 4.5,
              authentic_review_count: 25,
              total_reviews: 25,
              min_price: null,
            },
          ]),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      if (url.pathname.endsWith('/rest/v1/categories')) {
        return new Response(
          JSON.stringify([{ id: catId, slug: 'smartphones' }]),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await withStubIncrementalCache(async (captured, store) => {
      // 1. Degraded DB error must NOT be cached (fail-closed cache, fail-open return).
      failDb = true;
      const degradedList = await listPublicBusinesses({ limit: 12 });
      assert.equal(degradedList.degraded, true);
      assert.deepEqual(degradedList.businesses, []);
      assert.equal(store.size, 0, 'degraded list must never be cached');

      const degradedDetail =
        await getPublicBusinessDetailResult('cached-biz-vn');
      assert.equal(degradedDetail.status, 'degraded');
      assert.equal(store.size, 0, 'degraded detail must never be cached');

      const degradedRating = await getPublicBusinessOrganizationRating({
        id: bizId,
        slug: 'cached-biz-vn',
        name: 'Cached Biz VN',
        legal_name: 'Cached Biz JSC',
      });
      assert.equal(degradedRating, null);
      assert.equal(store.size, 0, 'degraded org rating must never be cached');

      // 1b. Negative `not_found` lookups must NOT be cached (newly verified businesses appear immediately).
      failDb = false;
      const missingDetail =
        await getPublicBusinessDetailResult('missing-biz-4506');
      assert.equal(missingDetail.status, 'not_found');
      assert.equal(
        store.size,
        0,
        'not_found business detail must never be cached'
      );

      // 2. Healthy DB reads are cached with revalidate=300 and RATE_CACHE_TAGS.BUSINESSES.
      failDb = false;
      captured.length = 0;
      dbHits = 0;

      const list1 = await listPublicBusinesses({ limit: 12 });
      assert.equal(list1.businesses.length, 1);
      assert.equal(list1.businesses[0]?.slug, 'cached-biz-vn');
      const hitsAfterList1 = dbHits;
      assert.ok(hitsAfterList1 >= 1);

      const list2 = await listPublicBusinesses({ limit: 12 });
      assert.equal(list2.businesses.length, 1);
      assert.equal(
        dbHits,
        hitsAfterList1,
        'second listPublicBusinesses call must be served from Data Cache'
      );
      assert.equal(captured[0]?.revalidate, 1800);
      assert.deepEqual(captured[0]?.tags, [RATE_CACHE_TAGS.BUSINESSES]);

      const detail1 = await getPublicBusinessDetailResult('cached-biz-vn');
      assert.equal(detail1.status, 'ok');
      const hitsAfterDetail1 = dbHits;
      const detail2 = await getPublicBusinessDetailResult('cached-biz-vn');
      assert.equal(detail2.status, 'ok');
      assert.equal(
        dbHits,
        hitsAfterDetail1,
        'second getPublicBusinessDetailResult call must be served from Data Cache'
      );
      const detailCacheEntry = captured.find((c) =>
        c.invocationKey.includes('rate-public-business-detail-v1')
      );
      assert.equal(detailCacheEntry?.revalidate, 1800);
      assert.deepEqual(detailCacheEntry?.tags, [
        RATE_CACHE_TAGS.BUSINESSES,
        businessCacheTag('cached-biz-vn'),
      ]);

      const rating1 = await getPublicBusinessOrganizationRating({
        id: bizId,
        slug: 'cached-biz-vn',
        name: 'Cached Biz VN',
        legal_name: 'Cached Biz JSC',
      });
      assert.ok(rating1 !== null, 'expected valid AggregateRating');
      const hitsAfterRating1 = dbHits;
      const rating2 = await getPublicBusinessOrganizationRating({
        id: bizId,
        slug: 'cached-biz-vn',
        name: 'Cached Biz VN',
        legal_name: 'Cached Biz JSC',
      });
      assert.deepEqual(rating2, rating1);
      assert.equal(
        dbHits,
        hitsAfterRating1,
        'second getPublicBusinessOrganizationRating call must be served from Data Cache'
      );
      const ratingCacheEntry = captured.find((c) =>
        c.invocationKey.includes('rate-public-business-org-rating-v1')
      );
      assert.equal(ratingCacheEntry?.revalidate, 1800);
      assert.deepEqual(ratingCacheEntry?.tags, [
        RATE_CACHE_TAGS.BUSINESSES,
        businessCacheTag('cached-biz-vn'),
      ]);

      // 2b. Free-text `q` searches must bypass Data Cache so unbounded search queries cannot fill it.
      const capturedBeforeSearch = captured.length;
      const storeBeforeSearch = store.size;
      const searchResult = await listPublicBusinesses({ q: 'cached-biz' });
      assert.equal(searchResult.businesses.length, 1);
      assert.equal(
        captured.length,
        capturedBeforeSearch,
        'free-text search query must bypass Data Cache'
      );
      assert.equal(store.size, storeBeforeSearch);

      // 2c. Pagination offset <= 480 is cached, 480 < offset <= 10_000 bypasses Data Cache,
      // and offset > 10_000 short-circuits without hitting Postgres or Data Cache (DOS/Rate#4514, DOS/Rate#4520).
      assert.equal(MAX_PUBLIC_BUSINESS_CACHE_OFFSET, 480);
      assert.equal(MAX_PUBLIC_BUSINESS_OFFSET, 10_000);

      const capturedBeforeOffset480 = captured.length;
      const offset480Res = await listPublicBusinesses({
        limit: 24,
        offset: 480,
      });
      assert.equal(offset480Res.businesses.length, 1);
      assert.ok(
        captured.length > capturedBeforeOffset480,
        'offset=480 must still use Data Cache'
      );

      const capturedBeforeDeepOffset = captured.length;
      const storeBeforeDeepOffset = store.size;
      const dbHitsBeforeDeepOffset = dbHits;
      const deepOffsetRes = await listPublicBusinesses({
        limit: 24,
        offset: 481,
      });
      assert.equal(deepOffsetRes.businesses.length, 1);
      assert.ok(
        dbHits > dbHitsBeforeDeepOffset,
        'offset=481 must still query Postgres uncached'
      );
      assert.equal(
        captured.length,
        capturedBeforeDeepOffset,
        'offset > 480 must bypass Data Cache'
      );
      assert.equal(store.size, storeBeforeDeepOffset);

      const dbHitsBeforeMaxCap = dbHits;
      const maxCapOffsetRes = await listPublicBusinesses({
        limit: 24,
        offset: MAX_PUBLIC_BUSINESS_OFFSET,
      });
      assert.equal(maxCapOffsetRes.businesses.length, 1);
      assert.ok(
        dbHits > dbHitsBeforeMaxCap,
        'offset at hard cap (10_000) must query Postgres uncached'
      );
      assert.equal(captured.length, capturedBeforeDeepOffset);
      assert.equal(store.size, storeBeforeDeepOffset);

      const dbHitsBeforeOverCap = dbHits;
      const justOverCapRes = await listPublicBusinesses({
        limit: 24,
        offset: MAX_PUBLIC_BUSINESS_OFFSET + 1,
      });
      assert.deepEqual(justOverCapRes, { businesses: [], total: 0 });
      assert.equal(
        dbHits,
        dbHitsBeforeOverCap,
        'offset > MAX_PUBLIC_BUSINESS_OFFSET must not hit Postgres'
      );
      assert.equal(captured.length, capturedBeforeDeepOffset);
      assert.equal(store.size, storeBeforeDeepOffset);

      const extremeOffsetRes = await listPublicBusinesses({
        q: 'cached-biz',
        limit: 24,
        offset: 99_999_999,
      });
      assert.deepEqual(extremeOffsetRes, { businesses: [], total: 0 });
      assert.equal(
        dbHits,
        dbHitsBeforeOverCap,
        'extreme offset=99_999_999 must not issue an unbounded DB OFFSET scan'
      );
      assert.equal(captured.length, capturedBeforeDeepOffset);
      assert.equal(store.size, storeBeforeDeepOffset);

      // 2d. Domain lookups canonicalize via normalizeBusinessDomain so www./https:// variants share one cache entry (DOS/Rate#4514).
      const capturedBeforeDomain = captured.length;
      const domainFirst = await getPublicBusinessDetailResult(
        'https://www.CACHED-BIZ.VN/about?ref=test'
      );
      assert.equal(domainFirst.status, 'ok');
      const hitsAfterDomainFirst = dbHits;
      const domainCacheEntry = captured
        .slice(capturedBeforeDomain)
        .find((c) =>
          c.invocationKey.includes('rate-public-business-detail-v1')
        );
      assert.ok(
        domainCacheEntry?.invocationKey.includes('cached-biz.vn'),
        'domain lookup cache key must use canonical normalized domain'
      );
      assert.equal(
        domainCacheEntry?.invocationKey.includes('www.'),
        false,
        'domain lookup cache key must strip www.'
      );
      assert.equal(
        domainCacheEntry?.invocationKey.includes('https://'),
        false,
        'domain lookup cache key must strip scheme'
      );

      for (const variant of [
        'www.cached-biz.vn',
        'CACHED-BIZ.VN',
        'cached-biz.vn',
        'http://www.cached-biz.vn/',
      ]) {
        const variantRes = await getPublicBusinessDetailResult(variant);
        assert.equal(variantRes.status, 'ok');
        assert.equal(
          dbHits,
          hitsAfterDomainFirst,
          `domain variant "${variant}" must hit the shared canonical Data Cache entry`
        );
      }

      // Malformed non-slug/non-domain lookup bypasses Data Cache cleanly.
      const capturedBeforeGarbage = captured.length;
      const garbageRes = await getPublicBusinessDetailResult(
        'not a valid domain!'
      );
      assert.equal(garbageRes.status, 'not_found');
      assert.equal(
        captured.length,
        capturedBeforeGarbage,
        'non-slug/non-domain input must bypass Data Cache'
      );

      // 3. Test overrides must bypass Data Cache cleanly.
      const capturedBeforeOverride = captured.length;
      setBusinessesTestOverrides({ readClient: null });
      const overrideList = await listPublicBusinesses({ limit: 12 });
      assert.equal(overrideList.degraded, true);
      assert.equal(
        captured.length,
        capturedBeforeOverride,
        'test override must bypass Data Cache'
      );
      resetBusinessesTestOverrides();
    });

    // 3b. Moderation and owner mutations invalidate RATE_CACHE_TAGS.BUSINESSES and per-slug tag.
    {
      const {
        moderateAdminBusiness,
        moderateAdminBusinessListing,
        updateOwnerBusiness,
      } = await import('../businesses');
      const invalidated: Array<{
        tag: string;
        profile: string | { expire?: number };
      }> = [];
      setBusinessesTestOverrides({
        revalidateTag: (tag, profile) => {
          invalidated.push({ tag, profile });
        },
      });

      const makeMutationClient = (tableRow: Record<string, unknown>) =>
        ({
          schema() {
            return {
              from(table: string) {
                const builder: Record<string, unknown> = {
                  select() {
                    return builder;
                  },
                  update() {
                    return builder;
                  },
                  eq() {
                    return builder;
                  },
                  maybeSingle() {
                    if (table === 'business_members') {
                      return Promise.resolve({
                        data: { role: 'owner', status: 'active' },
                        error: null,
                      });
                    }
                    return Promise.resolve({ data: tableRow, error: null });
                  },
                  single() {
                    return Promise.resolve({ data: tableRow, error: null });
                  },
                };
                return builder;
              },
            };
          },
        }) as unknown as import('../businesses').BusinessesClient;

      const modBizRes = await moderateAdminBusiness(
        makeMutationClient({
          ...bizRow,
          verification_status: 'suspended',
        }),
        { businessId: bizId, status: 'suspended' }
      );
      assert.equal(modBizRes.ok, true);
      assert.deepEqual(invalidated, [
        { tag: RATE_CACHE_TAGS.BUSINESSES, profile: { expire: 0 } },
        { tag: businessCacheTag('cached-biz-vn'), profile: { expire: 0 } },
      ]);

      invalidated.length = 0;
      const modListRes = await moderateAdminBusinessListing(
        makeMutationClient(orgListingRow),
        {
          listingId: orgListingRow.id,
          status: 'rejected',
        }
      );
      assert.equal(modListRes.ok, true);
      assert.deepEqual(invalidated, [
        { tag: RATE_CACHE_TAGS.BUSINESSES, profile: { expire: 0 } },
      ]);

      invalidated.length = 0;
      const updBizRes = await updateOwnerBusiness(
        makeMutationClient(bizRow),
        'eeeeeeee-eeee-4eee-8eee-eeeeeeee4506',
        { business_id: bizId, description: 'Updated verified description' }
      );
      assert.equal(updBizRes.ok, true);
      assert.deepEqual(invalidated, [
        { tag: RATE_CACHE_TAGS.BUSINESSES, profile: { expire: 0 } },
        { tag: businessCacheTag('cached-biz-vn'), profile: { expire: 0 } },
      ]);

      resetBusinessesTestOverrides();
    }

    // 4. Owner and admin functions must NEVER invoke withRateDataCache.
    const businessesSrc = readFileSync(
      join(webSrcDir, 'server/rate/businesses.ts'),
      'utf8'
    );
    const ownerSectionStart = businessesSrc.indexOf(
      '// 2. Authenticated Owner Workspace Functions'
    );
    assert.ok(ownerSectionStart > 0);
    const privateSection = businessesSrc.slice(ownerSectionStart);
    assert.doesNotMatch(
      privateSection,
      /withRateDataCache/,
      'owner/admin functions must never use withRateDataCache'
    );
  });

  it('suppresses CollectionPage/ItemList JsonLd on filtered noindex /businesses views and removes dead revalidate export', () => {
    const pageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/businesses/page.tsx'),
      'utf8'
    );

    assert.match(pageSrc, /export const dynamic\s*=\s*'force-dynamic';/);
    assert.doesNotMatch(
      pageSrc,
      /export const revalidate\b/,
      'dead revalidate export must be removed alongside force-dynamic'
    );
    assert.match(
      pageSrc,
      /const isNoIndexView = hasNonIndexableQueryParams\(resolvedSearch, \[\]\);/
    );
    assert.match(
      pageSrc,
      /if \(!isNoIndexView\)\s*\{[\s\S]*?businessesStructuredData\s*=/
    );
    assert.match(
      pageSrc,
      /\{businessesStructuredData && <JsonLd data=\{businessesStructuredData\} \/>\}/
    );
  });

  it('emits JsonLd on clean /businesses and suppresses JsonLd at runtime on filtered noindex queries', async () => {
    const Module = nodeRequire('node:module') as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;

    const JsonLdMarker = ({ data }: { data: Record<string, unknown> }) =>
      React.createElement('script', {
        type: 'application/ld+json',
        'data-jsonld-marker': 'true',
        dangerouslySetInnerHTML: { __html: JSON.stringify(data) },
      });

    Module._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) => key,
        };
      }
      if (req === '@/components/seo/JsonLd') {
        return { __esModule: true, default: JsonLdMarker };
      }
      if (req === '../components/page-shell') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('div', null, children),
        };
      }
      if (
        req === '@/components/business/BusinessDirectorySsrFacade' ||
        req === '@/components/business/LazyBusinessDirectoryView'
      ) {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/businesses') {
        return {
          listPublicBusinesses: async () => ({
            businesses: [
              {
                id: '11111111-1111-4111-8111-111111114506',
                slug: 'fptshop-com-vn',
                name: 'FPT Shop',
              },
            ],
            total: 1,
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const bizPageModulePath =
        '../../../app/[locale]/businesses/page?wave63b_runtime=1';
      const bizPageMod = (await import(bizPageModulePath)) as {
        default: (props: {
          params: Promise<{ locale: string }>;
          searchParams?: Promise<Record<string, string | string[] | undefined>>;
        }) => Promise<React.ReactElement>;
      };

      const cleanTree = await bizPageMod.default({
        params: Promise.resolve({ locale: 'en' }),
      });
      const cleanHtml = renderToStaticMarkup(cleanTree);
      assert.ok(
        cleanHtml.includes('data-jsonld-marker="true"'),
        'unfiltered /businesses must emit CollectionPage/ItemList JsonLd'
      );
      assert.ok(cleanHtml.includes('CollectionPage'));
      assert.ok(
        cleanHtml.includes('https://rate.vn/businesses/fptshop-com-vn')
      );

      for (const filteredSearch of [
        { q: 'fpt' },
        { role: 'manufacturer_brand' },
        { page: '2' },
      ]) {
        const filteredTree = await bizPageMod.default({
          params: Promise.resolve({ locale: 'en' }),
          searchParams: Promise.resolve(filteredSearch),
        });
        const filteredHtml = renderToStaticMarkup(filteredTree);
        assert.equal(
          filteredHtml.includes('data-jsonld-marker="true"'),
          false,
          `filtered noindex /businesses (${JSON.stringify(filteredSearch)}) must suppress JsonLd`
        );
      }
    } finally {
      Module._load = origLoad;
    }
  });

  it('emits Dataset, SpeakableSpecification, and dateModified JSON-LD on clean /deals and suppresses on noindex filter views (DOS/Rate#4514)', async () => {
    const Module = nodeRequire('node:module') as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = Module._load;

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const JsonLdCapture = ({ data }: { data: Record<string, unknown> }) => {
      capturedPayloads.push(data);
      return React.createElement('script', {
        type: 'application/ld+json',
        'data-deals-jsonld': 'true',
        dangerouslySetInnerHTML: { __html: JSON.stringify(data) },
      });
    };

    const dealProduct: MasterProduct = {
      id: '33333333-3333-4333-8333-333333334514',
      slug: 'deal-phone-4514',
      name: 'Deal Phone 4514',
      brand: 'RateLab',
      model: '4514',
      model_key: 'ratelab:4514',
      category_id: '22222222-2222-4222-8222-222222224514',
      status: 'published',
      min_price: 9_990_000,
      max_price: 12_990_000,
      merchant_count: 4,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      average_rating: 4.7,
      total_reviews: 40,
      authentic_review_count: 36,
      expert_rating: 8.8,
      thumbnail: null,
      images: [],
      has_5g: true,
      specifications: {},
      key_specs: {},
      colors: [],
      metadata: { category_slug: 'smartphones' },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-19T10:30:00.000Z',
    };

    Module._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async () => (key: string) =>
            key === 'metaTitle'
              ? 'Genuine Deals Today'
              : key === 'metaDescription'
                ? 'Cross-platform verified genuine deals in Vietnam.'
                : key === 'pageTitle'
                  ? 'Deals Radar'
                  : key === 'pageSubtitle'
                    ? 'Audited real price drops with zero fake discounts.'
                    : key,
        };
      }
      if (req === '@/components/seo/JsonLd') {
        return { __esModule: true, default: JsonLdCapture };
      }
      if (req === '@/server/rate/accesstrade-coupons') {
        return { getCachedLiveCoupons: async () => [] };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => [dealProduct],
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getCrossPlatformDealRadar: async () => ({
            generatedAt: '2026-12-20T00:00:00.000Z',
            categoryFilter: 'all',
            totalClustersAnalyzed: 1,
            totalOffersAnalyzed: 4,
            totalMerchantsAnalyzed: 4,
            genuineDeals: [
              {
                id: dealProduct.id,
                productSlug: dealProduct.slug,
                itemSlug: dealProduct.slug,
                categorySlug: 'smartphones',
                productName: dealProduct.name,
                brand: dealProduct.brand,
                currentPrice: 9_990_000,
                medianPrice: 11_990_000,
                savingsPct: 17,
              },
            ],
            fakeSaleTraps: [],
            priceSpreadLeaders: [],
          }),
          getMasterProductCategorySlug: () => 'smartphones',
          getMasterProductHref: () => '/smartphones/deal-phone-4514',
          groupCatalogRowsByItem: async (rows: unknown[]) => rows,
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          __esModule: true,
          IntentLink: ({
            href,
            children,
          }: {
            href: string;
            children?: React.ReactNode;
          }) => React.createElement('a', { href }, children),
        };
      }
      if (
        req === '../components/page-shell' ||
        req === '@/components/providers/ClientMessages'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('div', null, children),
        };
      }
      if (
        req === '@/components/compare/CompareTrayBar' ||
        req === '@/components/deals/DealFinderSsrFacade' ||
        req === '@/components/deals/LazyDealFinderWorkspace' ||
        req === '@/components/deals/LazyLiveCouponsSection' ||
        req === '@/components/deals/LiveCouponsSsrFacade'
      ) {
        return { __esModule: true, default: () => null };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const dealsJsonLdModulePath =
        '../../../app/[locale]/deals/page?wave63c_4514=1';
      const dealsMod = (await import(dealsJsonLdModulePath)) as {
        default: (props: {
          params: Promise<{ locale: string }>;
          searchParams?: Promise<Record<string, string | string[] | undefined>>;
        }) => Promise<React.ReactElement>;
      };

      const cleanTree = await dealsMod.default({
        params: Promise.resolve({ locale: 'en' }),
      });
      const cleanHtml = renderToStaticMarkup(cleanTree);
      assert.ok(
        cleanHtml.includes('data-testid="deals-hero-subtitle"'),
        '/deals hero subtitle must expose data-testid="deals-hero-subtitle" for SpeakableSpecification'
      );
      assert.equal(capturedPayloads.length, 1);

      const graph = capturedPayloads[0]?.['@graph'] as Array<
        Record<string, unknown>
      >;
      assert.ok(Array.isArray(graph));

      const collectionPage = graph.find(
        (node) => node['@type'] === 'CollectionPage'
      );
      assert.ok(collectionPage, 'expected CollectionPage node');
      assert.equal(collectionPage.dateModified, '2026-12-19T10:30:00.000Z');
      assert.deepEqual(collectionPage.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '[data-testid="deals-hero-subtitle"]'],
      });

      const dataset = graph.find((node) => node['@type'] === 'Dataset');
      assert.ok(dataset, 'expected Dataset node on indexable /deals');
      assert.equal(dataset['@id'], 'https://rate.vn/deals#dataset');
      assert.equal(dataset.url, 'https://rate.vn/deals');
      assert.equal(dataset.dateModified, '2026-12-19T10:30:00.000Z');
      assert.equal(dataset.inLanguage, 'en');
      assert.deepEqual(dataset.creator, {
        '@type': 'Organization',
        '@id': 'https://rate.vn/#organization',
        name: 'Rate',
        url: 'https://rate.vn',
      });
      assert.deepEqual(dataset.publisher, {
        '@type': 'Organization',
        '@id': 'https://rate.vn/#organization',
        name: 'Rate',
        url: 'https://rate.vn',
      });
      const distribution = dataset.distribution as Array<
        Record<string, unknown>
      >;
      assert.equal(
        distribution[0]?.contentUrl,
        'https://rate.vn/api/v1/rate/deals'
      );

      // Noindex filtered /deals views suppress JSON-LD completely.
      capturedPayloads.length = 0;
      const filteredTree = await dealsMod.default({
        params: Promise.resolve({ locale: 'en' }),
        searchParams: Promise.resolve({ cat: 'smartphones' }),
      });
      const filteredHtml = renderToStaticMarkup(filteredTree);
      assert.equal(filteredHtml.includes('data-deals-jsonld="true"'), false);
      assert.equal(capturedPayloads.length, 0);
    } finally {
      Module._load = origLoad;
    }
  });
});
