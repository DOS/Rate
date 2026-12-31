import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import { pickClientMessages } from '@/lib/client-messages';
import {
  LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT,
  compactHubViewCounts,
  mapWithConcurrency,
  resolveHubPreviewItemHref,
  trimHubPreviewForClient,
} from '@/lib/leaderboard-hub';
import { buildLeaderboardHubPreviews } from '@/server/rate/leaderboard-rows';
import { VALID_LEADERBOARD_CATEGORIES } from '@/lib/leaderboard-engine';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';

const here = dirname(fileURLToPath(import.meta.url));
const localesDir = join(here, '../../../../../locales');
const pagePath = join(here, '..', 'page.tsx');

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

function makeMockProduct(
  categorySlug: CanonicalCategorySlug,
  idx: number
): MasterProduct {
  return {
    id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
    slug: `${categorySlug}-model-${idx}`,
    name: `Sample ${categorySlug} Model ${idx}`,
    brand: idx % 2 === 0 ? 'Acme' : 'Nova',
    model: `Model ${idx}`,
    model_key: `acme:${categorySlug}-${idx}:standard`,
    entity_type: 'product',
    images: idx < 5 ? [`/img/${categorySlug}-${idx}.webp`] : [],
    thumbnail: idx < 5 ? `/img/${categorySlug}-${idx}.webp` : '',
    min_price: 12_990_000,
    max_price: 14_990_000,
    merchant_count: 3,
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    average_rating: 4.7,
    authentic_review_count: 15 + (idx % 20),
    total_reviews: 15 + (idx % 20),
    expert_rating: idx < 3 ? 9.0 : null,
    metadata: { category_slug: categorySlug },
    specifications: {},
    key_specs: {},
    status: 'published',
    updated_at: '2026-12-20T00:00:00.000Z',
  } as unknown as MasterProduct;
}

describe('/leaderboard TTFB, ISR revalidate, RSC payload budget, and hero counter (DOS/Rate#4596)', () => {
  it('sets revalidate = 600, formats hero product count via formatNumber, and avoids double display-name formatting', () => {
    const pageSrc = readFileSync(pagePath, 'utf8');
    assert.match(
      pageSrc,
      /export\s+const\s+revalidate\s*=\s*600\s*;/,
      'leaderboard/page.tsx must export revalidate = 600'
    );
    assert.match(
      pageSrc,
      /formatNumber\(\s*products\.length\s*,\s*resolvedLocale\s*\)/,
      'leaderboard/page.tsx must format hero product count via formatNumber(products.length, resolvedLocale)'
    );
    assert.match(
      pageSrc,
      /\{\s*namesFormatted\s*:\s*true\s*\}/,
      'leaderboard/page.tsx must pass { namesFormatted: true } to buildLeaderboardHubPreviews to avoid double formatting'
    );
    assert.doesNotMatch(
      pageSrc,
      /[\u2013\u2014]|&[mn]dash;/i,
      'leaderboard/page.tsx must contain zero em-dashes or en-dashes'
    );
  });

  it('renders locale-formatted hero count (vi: 1.234, en: 1,234), preserves JSON-LD, 5-star UI, and slimmed hubPreviews budget', async () => {
    const mod = Module as unknown as {
      _extensions?: Record<string, (m: { exports: unknown }) => void>;
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const cssProxy = new Proxy(
      {},
      { get: (_target, prop) => (typeof prop === 'string' ? prop : '') }
    );
    const origLoad = mod._load;
    const origCssExt = mod._extensions?.['.css'];
    if (mod._extensions && !mod._extensions['.css']) {
      mod._extensions['.css'] = (m) => {
        m.exports = cssProxy;
      };
    }

    const realRowsMod = await import('@/server/rate/leaderboard-rows');
    const smartphonesBatch = Array.from({ length: 1_000 }, (_, i) =>
      makeMockProduct('smartphones', i + 1)
    );
    const laptopsBatch = Array.from({ length: 234 }, (_, i) =>
      makeMockProduct('laptops', i + 1001)
    );

    let capturedHubPreviews: unknown = null;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) {
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: 'vi' | 'en';
            namespace: string;
          }) => {
            const ns = (
              RAW_MESSAGES[locale] as Record<string, Record<string, string>>
            )[namespace];
            return (key: string) => ns?.[key] ?? key;
          },
        };
      }
      if (req === '@/server/rate/leaderboard-rows') {
        const readProducts = async (slug: string) => {
          if (slug === 'smartphones') return smartphonesBatch;
          if (slug === 'laptops') return laptopsBatch;
          return [];
        };
        return {
          ...realRowsMod,
          getLeaderboardCategoryProducts: readProducts,
          getLeaderboardCategoryProductsWithStatus: async (slug: string) => ({
            rows: await readProducts(slug),
            degraded: false,
          }),
          getLeaderboardFilteredCounts: async () => ({}),
          getLeaderboardFilteredCountsWithStatus: async () => ({
            counts: {},
            degraded: false,
          }),
          getLeaderboardCategoryViewCounts: async () => ({
            smartphones: 4_200,
          }),
          getLeaderboardCategoryViewCountsWithStatus: async () => ({
            counts: { smartphones: 4_200 },
            degraded: false,
          }),
          buildLeaderboardHubPreviews: (
            ...args: Parameters<typeof realRowsMod.buildLeaderboardHubPreviews>
          ) => {
            const result = realRowsMod.buildLeaderboardHubPreviews(...args);
            capturedHubPreviews = result;
            return result;
          },
        };
      }
      if (req === '@/components/providers/ClientMessages') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement(React.Fragment, null, children),
        };
      }
      if (req === '../components/page-shell') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/components/compare/CompareTrayBar') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            prefetch: _prefetch,
            children,
            ...rest
          }: {
            href: string;
            prefetch?: boolean | null;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const pageMod = await import('../page');
      assert.equal(pageMod.revalidate, 600);

      for (const [locale, expectedFormatted] of [
        ['vi', '1.234'],
        ['en', '1,234'],
      ] as const) {
        capturedHubPreviews = null;
        const element = await pageMod.default({
          params: Promise.resolve({ locale }),
        });
        const messages = pickClientMessages(
          RAW_MESSAGES[locale],
          'leaderboard'
        );
        const html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            element
          )
        );

        const statsMatch = html.match(
          /data-testid="leaderboard-hero-stats"[\s\S]*?<\/section>/
        );
        assert.ok(statsMatch, `${locale}: hero stats strip must render`);
        assert.ok(
          statsMatch[0].includes(`>${expectedFormatted}<`),
          `${locale}: hero product counter must be formatted as ${expectedFormatted}`
        );
        assert.equal(
          statsMatch[0].includes('>1234<'),
          false,
          `${locale}: hero product counter must not render unformatted 1234`
        );

        // JSON-LD preserves CollectionPage, ItemList, Dataset, BreadcrumbList.
        assert.match(html, /"@type":"CollectionPage"/);
        assert.match(html, /"@type":"ItemList"/);
        assert.match(html, /"@type":"Dataset"/);
        assert.match(html, /"@type":"BreadcrumbList"/);

        // 5-star rule preserved in rendered HTML.
        assert.doesNotMatch(html, /\/\s*10\b|thang 10/i);

        // Hub SSR facade preserves data-testid hooks and default href resolution.
        assert.match(html, /data-testid="leaderboard-hub-view"/);
        assert.match(html, /data-testid="hub-card-smartphones"/);
        assert.match(html, /data-testid="hub-card-laptops"/);
        assert.match(html, /href="\/smartphones\/smartphones-model-\d+"/);

        // Slimmed hubPreviews omits internal activityScore, zero viewCount, and default productHref.
        assert.ok(Array.isArray(capturedHubPreviews));
        const previews = capturedHubPreviews as Array<{
          slug: CanonicalCategorySlug;
          viewCount?: number;
          activityScore?: number;
          items: Array<{ slug: string; productHref?: string }>;
        }>;
        assert.equal(previews.length, 2);
        const phonePreview = previews.find((p) => p.slug === 'smartphones')!;
        const laptopPreview = previews.find((p) => p.slug === 'laptops')!;
        assert.equal(phonePreview.viewCount, 4_200);
        assert.equal(Object.hasOwn(phonePreview, 'activityScore'), false);
        assert.equal(Object.hasOwn(laptopPreview, 'viewCount'), false);
        assert.equal(Object.hasOwn(laptopPreview, 'activityScore'), false);
        for (const item of phonePreview.items) {
          assert.equal(
            Object.hasOwn(item, 'productHref'),
            false,
            'default canonical productHref must be omitted from serialized hubPreviews'
          );
          assert.equal(
            resolveHubPreviewItemHref('smartphones', item),
            `/smartphones/${item.slug}`
          );
        }
      }
    } finally {
      mod._load = origLoad;
      if (mod._extensions && !origCssExt) {
        delete mod._extensions['.css'];
      }
    }
  });

  it('caps RSC hubPreviews to 8 trimmed boards, strips redundant fields, and measures byte savings (DOS/Rate#7082)', () => {
    const rawBatch: MasterProduct[][] = VALID_LEADERBOARD_CATEGORIES.map(
      (slug, catIdx) =>
        Array.from({ length: 5 }, (_, itemIdx) => {
          const id = `00000000-0000-4000-8000-${String(catIdx * 10 + itemIdx).padStart(12, '0')}`;
          return {
            id,
            slug: `${slug}-model-${itemIdx}`,
            name: `Acme ${slug} Model ${itemIdx}`,
            brand: itemIdx === 0 ? 'Acme' : 'SeparateBrand',
            entity_type: catIdx < 12 ? 'product' : 'organization',
            images: [`https://cdn.rate.vn/img/${slug}-${itemIdx}.webp`],
            thumbnail: `https://cdn.rate.vn/img/${slug}-${itemIdx}.webp`,
            min_price: catIdx < 12 ? 12_990_000 : 0,
            rating_score: 4.7,
            user_rating_weighted: 4.7,
            average_rating: 4.7,
            authentic_review_count: 15 + itemIdx,
            total_reviews: 15 + itemIdx,
            expert_rating: 8.8,
            expert_score_origin:
              itemIdx === 0 ? 'automated_benchmark' : 'external_expert',
            metadata: { category_slug: slug },
          } as unknown as MasterProduct;
        })
    );
    const viewCounts: Record<string, number> = {
      smartphones: 4_800,
      laptops: 3_200,
      earbuds: 2_100,
      cafes: 1_500,
    };

    const allPreviews = buildLeaderboardHubPreviews(
      rawBatch,
      'vi',
      {},
      viewCounts
    );
    assert.equal(allPreviews.length, VALID_LEADERBOARD_CATEGORIES.length);

    // Non-benchmark expertScoreOrigin is stripped at preview build time.
    for (const preview of allPreviews) {
      for (const item of preview.items) {
        if (item.slug.endsWith('-model-0')) {
          assert.equal(item.expertScoreOrigin, 'automated_benchmark');
        } else {
          assert.equal(
            Object.hasOwn(item, 'expertScoreOrigin'),
            false,
            'non-benchmark expertScoreOrigin must be omitted from hub preview items'
          );
        }
      }
    }

    const rscPreviews = allPreviews
      .slice(0, LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT)
      .map(trimHubPreviewForClient);
    const rscMeta = {
      hubTotalCount: allPreviews.length,
      hubViewCounts: compactHubViewCounts(allPreviews),
    };

    // trimHubPreviewForClient drops redundant id (when no defaultVariantId) and brand (when inside name).
    const model0 = rscPreviews[0]!.items.find((i) =>
      i.slug.endsWith('-model-0')
    )!;
    const model1 = rscPreviews[0]!.items.find((i) =>
      i.slug.endsWith('-model-1')
    )!;
    assert.ok(model0);
    assert.ok(model1);
    assert.equal(Object.hasOwn(model0, 'id'), false);
    assert.equal(Object.hasOwn(model0, 'brand'), false);
    assert.equal(model1.brand, 'SeparateBrand');

    // Pinning defaultVariantId keeps id so compare-pin parity is preserved.
    const pinnedTrimmed = trimHubPreviewForClient({
      slug: 'smartphones',
      totalCount: 1,
      items: [
        {
          id: 'var-non-default',
          slug: 'phone-512gb',
          itemSlug: 'phone',
          variantKey: '512gb',
          defaultVariantId: 'var-default',
          name: 'Phone 512GB',
        },
      ],
    });
    assert.equal(pinnedTrimmed.items[0]!.id, 'var-non-default');
    assert.equal(pinnedTrimmed.items[0]!.defaultVariantId, 'var-default');

    const beforeBytes = Buffer.byteLength(JSON.stringify(allPreviews), 'utf8');
    const afterBytes = Buffer.byteLength(
      JSON.stringify({ previews: rscPreviews, ...rscMeta }),
      'utf8'
    );
    const savedPct = Math.round(
      ((beforeBytes - afterBytes) / beforeBytes) * 100
    );
    console.info(
      `[7082] hubPreviews RSC payload: before=${beforeBytes}B after=${afterBytes}B saved=${beforeBytes - afterBytes}B (${savedPct}%)`
    );
    assert.ok(
      afterBytes < beforeBytes * 0.25,
      `Expected >= 75% RSC payload reduction (before=${beforeBytes}B, after=${afterBytes}B)`
    );
  });

  it('bounds cold-render category concurrency while preserving index order and error propagation (DOS/Rate#7082)', async () => {
    let active = 0;
    let maxActive = 0;
    const input = Array.from({ length: 24 }, (_, i) => i);
    const results = await mapWithConcurrency(input, 4, async (n) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, n % 3));
      active -= 1;
      return n * 2;
    });
    assert.equal(maxActive <= 4, true, `maxActive=${maxActive} must be <= 4`);
    assert.deepEqual(
      results,
      input.map((n) => n * 2)
    );

    await assert.rejects(
      () =>
        mapWithConcurrency(input, 4, async (n) => {
          if (n === 5) throw new Error('boom-5');
          await new Promise((resolve) => setTimeout(resolve, 1));
          return n;
        }),
      /boom-5/
    );
  });

  it('serves GET /api/leaderboard-rows?view=hub with s-maxage when healthy and no-store when degraded (DOS/Rate#7082)', async () => {
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    const realRowsMod = await import('@/server/rate/leaderboard-rows');
    const { NextRequest } = await import('next/server');

    let catDegraded = false;
    let countsDegraded = false;
    let viewsDegraded = false;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === '@/server/rate/leaderboard-rows') {
        return {
          ...realRowsMod,
          getLeaderboardCategoryProductsWithStatus: async (slug: string) => ({
            rows:
              slug === 'smartphones' ? [makeMockProduct('smartphones', 1)] : [],
            degraded: slug === 'smartphones' && catDegraded,
          }),
          getLeaderboardFilteredCountsWithStatus: async () => ({
            counts: {},
            degraded: countsDegraded,
          }),
          getLeaderboardCategoryViewCountsWithStatus: async () => ({
            counts: { smartphones: 4_200 },
            degraded: viewsDegraded,
          }),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const routeMod = await import(
        '../../../api/leaderboard-rows/route?test7082=1' as '../../../api/leaderboard-rows/route'
      );

      // Reject unsupported locale strings on ?view=hub to avoid CDN cache busting.
      const badLocaleRes = await routeMod.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?view=hub&locale=xx123'
        )
      );
      assert.equal(badLocaleRes.status, 400);
      assert.equal(badLocaleRes.headers.get('cache-control'), 'no-store');

      // Healthy
      const okRes = await routeMod.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?view=hub&locale=en'
        )
      );
      assert.equal(okRes.status, 200);
      assert.match(okRes.headers.get('cache-control') ?? '', /s-maxage=300/);
      const okBody = (await okRes.json()) as {
        previews: Array<{
          slug: string;
          viewCount?: number;
          items: Array<{ slug: string; id?: string }>;
        }>;
      };
      assert.equal(okBody.previews.length, 1);
      assert.equal(okBody.previews[0]!.slug, 'smartphones');
      assert.equal(okBody.previews[0]!.viewCount, 4_200);
      assert.equal(Object.hasOwn(okBody.previews[0]!.items[0]!, 'id'), false);

      // Degraded category
      catDegraded = true;
      const degCatRes = await routeMod.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?view=hub&locale=en'
        )
      );
      assert.equal(degCatRes.headers.get('cache-control'), 'no-store');
      catDegraded = false;

      // Degraded filtered counts
      countsDegraded = true;
      const degCountsRes = await routeMod.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?view=hub&locale=en'
        )
      );
      assert.equal(degCountsRes.headers.get('cache-control'), 'no-store');
      countsDegraded = false;

      // Degraded view counts
      viewsDegraded = true;
      const degViewsRes = await routeMod.GET(
        new NextRequest(
          'https://rate.vn/api/leaderboard-rows?view=hub&locale=en'
        )
      );
      assert.equal(degViewsRes.headers.get('cache-control'), 'no-store');
    } finally {
      mod._load = origLoad;
    }
  });

  it('keeps SSR facade and client shell byte-identical when given 8 trimmed previews + hubTotalCount (DOS/Rate#7082)', async () => {
    const mod = Module as unknown as {
      _extensions?: Record<string, (m: { exports: unknown }) => void>;
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    const origCssExt = mod._extensions?.['.css'];
    const cssProxy = new Proxy(
      {},
      { get: (_t, p) => (typeof p === 'string' ? p : '') }
    );
    if (mod._extensions && !mod._extensions['.css']) {
      mod._extensions['.css'] = (m) => {
        m.exports = cssProxy;
      };
    }
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css')) {
        return { __esModule: true, default: cssProxy };
      }
      if (req === 'next/navigation') {
        return { useSearchParams: () => new URLSearchParams() };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            prefetch: _p,
            children,
            ...rest
          }: {
            href: string;
            prefetch?: boolean | null;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [
        { default: LeaderboardHubSsrFacade },
        { default: LeaderboardHubShell },
      ] = await Promise.all([
        import('@/components/leaderboard/LeaderboardHubSsrFacade'),
        import('@/components/leaderboard/LeaderboardHubShell'),
      ]);
      const previews8 = VALID_LEADERBOARD_CATEGORIES.slice(0, 8).map(
        (slug, i) =>
          trimHubPreviewForClient({
            slug,
            totalCount: 20 - i,
            viewCount: 1000 - i * 50,
            items: [
              {
                id: `id-${slug}`,
                slug: `${slug}-top-1`,
                name: `Acme ${slug} Top 1`,
                brand: 'Acme',
                userScore5: 4.8,
                authenticCount: 12,
                expertScore10: 9.0,
                expertScoreOrigin: 'external_expert',
              },
            ],
          })
      );
      const props = {
        categoryCounts: Object.fromEntries(
          VALID_LEADERBOARD_CATEGORIES.slice(0, 36).map((s) => [s, 10])
        ),
        hubPreviews: previews8,
        hubTotalCount: 36,
        hubViewCounts: { smartphones: 1000, cafes: 500 },
        initialView: 'hub' as const,
      };
      const normalize = (html: string) =>
        html
          .replace(/\s+data-leaderboard-hub-facade="true"/g, '')
          .replace(/\baria-controls="[^"]*"/g, 'aria-controls="POPOVER_ID"')
          .replace(
            /\bid="[^"]*"(?=[^>]*data-testid="category-picker-popover")/g,
            'id="POPOVER_ID"'
          );

      for (const [locale, expectedBtn] of [
        ['vi', 'Xem tất cả 36 bảng xếp hạng'],
        ['en', 'Show all 36 leaderboards'],
      ] as const) {
        const messages = pickClientMessages(
          RAW_MESSAGES[locale],
          'leaderboard'
        );
        const facadeHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubSsrFacade, { ...props, locale })
          )
        );
        const shellHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(LeaderboardHubShell, { ...props, locale })
          )
        );
        assert.equal(normalize(facadeHtml), normalize(shellHtml));
        assert.ok(facadeHtml.includes(expectedBtn));
        assert.equal(
          facadeHtml.match(/data-testid="hub-card-[^"]+"/g)?.length,
          8
        );
      }
    } finally {
      mod._load = origLoad;
      if (mod._extensions && !origCssExt) {
        delete mod._extensions['.css'];
      }
    }
  });

  it('memoizes default leaderboard category reads without nested unstable_cache, strips unused fields, and never caches degraded results (DOS/Rate#7082)', async () => {
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    const realCacheTags = await import('@/server/rate/cache-tags');
    const realRate = await import('@/server/rate');
    const realItemDir = await import('@/server/rate/item-directory');

    let nestedDataCacheCalls = 0;
    let isDegraded = true;
    let fetchCalls = 0;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'react') {
        return {
          ...React,
          cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        };
      }
      if (req === '@/server/rate/cache-tags') {
        return {
          ...realCacheTags,
          withRateDataCache: <TArgs extends unknown[], TResult>(
            fn: (...args: TArgs) => Promise<TResult>,
            keyParts: readonly string[],
            options: { revalidate: number; tags: readonly string[] }
          ) => {
            if (keyParts[0] === 'rate-leaderboard-category-rows') {
              nestedDataCacheCalls += 1;
            }
            return realCacheTags.withRateDataCache(fn, keyParts, options);
          },
        };
      }
      if (req === '@/server/rate') {
        return {
          ...realRate,
          getCachedMasterProducts: async () => [
            {
              ...makeMockProduct('smartphones', 1),
              description: 'Long prose description',
              expert_review_summary: 'Long expert text',
              spec_provenance: { screen: { source: 'lab' } },
              key_specs: {
                ram: '12GB',
                price_spread_audit: { verdict: 'ok' },
              },
            },
          ],
        };
      }
      if (req === '@/server/rate/item-directory') {
        return {
          ...realItemDir,
          getItemCatalogPageWithStatus: async (
            readBatch: (
              offset: number,
              limit: number
            ) => Promise<MasterProduct[]>
          ) => {
            fetchCalls += 1;
            const rows = await readBatch(0, 100);
            return { rows, itemModelActive: true, degraded: isDegraded };
          },
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const freshRowsMod = await import(
        '@/server/rate/leaderboard-rows?test7082cache=2' as '@/server/rate/leaderboard-rows'
      );

      // 1. Must NOT wrap getCachedMasterProducts/getCachedItemLinks in a nested unstable_cache.
      assert.equal(nestedDataCacheCalls, 0);

      // 2. Degraded call returns degraded: true and MUST NOT be memoized.
      const degradedRes =
        await freshRowsMod.getLeaderboardCategoryProductsWithStatus(
          'smartphones'
        );
      assert.equal(degradedRes.degraded, true);
      assert.equal(degradedRes.rows.length, 1);
      assert.equal(fetchCalls, 1);

      // 3. Subsequent healthy call returns slimmed rows without caching stale/degraded state.
      isDegraded = false;
      const healthyRes =
        await freshRowsMod.getLeaderboardCategoryProductsWithStatus(
          'smartphones'
        );
      assert.equal(healthyRes.degraded, false);
      assert.equal(fetchCalls, 2);
      const row = healthyRes.rows[0] as unknown as Record<string, unknown>;
      assert.equal(Object.hasOwn(row, 'description'), false);
      assert.equal(Object.hasOwn(row, 'expert_review_summary'), false);
      assert.equal(Object.hasOwn(row, 'spec_provenance'), false);
      assert.equal(
        Object.hasOwn(
          row.key_specs as Record<string, unknown>,
          'price_spread_audit'
        ),
        false
      );
      assert.equal((row.key_specs as Record<string, unknown>).ram, '12GB');
      assert.equal(row.updated_at, '2026-12-20T00:00:00.000Z');

      // 4. Next call runs fresh (no outer React.cache or shared in-flight map holding stale rows).
      isDegraded = true;
      const degradedAgain =
        await freshRowsMod.getLeaderboardCategoryProductsWithStatus(
          'smartphones'
        );
      assert.equal(degradedAgain.degraded, true);
      assert.equal(fetchCalls, 3);
      assert.equal(nestedDataCacheCalls, 0);
    } finally {
      mod._load = origLoad;
    }
  });

  it('guards hub search loading, partial-match error retry, cancel reset, and single-flag effect deps in both client shells (DOS/Rate#7082)', () => {
    for (const relPath of [
      '../../../../components/leaderboard/LeaderboardHubShell.tsx',
      '../../../../components/leaderboard/LeaderboardExplorer.tsx',
    ] as const) {
      const src = readFileSync(join(here, relPath), 'utf8');
      assert.match(
        src,
        /const shouldLoadAllHub = showAllHub \|\| isHubQueryActive;/
      );
      assert.match(
        src,
        /if\s*\([^)]*!needsMoreHubPreviews\s*\|\|\s*!shouldLoadAllHub\)\s*\{\s*setLoadingAllHub\(false\);\s*return;\s*\}/
      );
      assert.doesNotMatch(
        src,
        /controller\.abort\(\);\s*setLoadingAllHub\(false\);/,
        'must not call setState inside effect cleanup on unmount'
      );
      assert.match(
        src,
        /isHubFiltering\s*&&\s*needsMoreHubPreviews\s*&&\s*loadingAllHub/
      );
      assert.match(
        src,
        /isHubFiltering\s*&&\s*needsMoreHubPreviews\s*&&\s*!loadingAllHub\s*&&\s*hubLoadError/
      );
      assert.match(src, /data-testid="leaderboard-hub-loading-more"/);
      assert.match(src, /data-testid="leaderboard-hub-load-error"/);
      assert.match(src, /data-testid="leaderboard-hub-retry-btn"/);
      assert.match(src, /setHubLoadError\(true\);\s*setShowAllHub\(false\);/);
      assert.match(
        src,
        /needsMoreHubPreviews\s*&&\s*loadingAllHub\s*\?[\s\S]*?needsMoreHubPreviews\s*&&\s*hubLoadError\s*\?[\s\S]*?hubEmptyFilter/
      );
      assert.doesNotMatch(
        src,
        /needsMoreHubPreviews,\s*showAllHub,\s*isHubQueryActive/,
        'fetch effect must depend on derived shouldLoadAllHub to avoid double refetch when setShowAllHub(false) runs'
      );
    }
  });
});
