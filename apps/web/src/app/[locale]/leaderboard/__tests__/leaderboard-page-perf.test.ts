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
import { resolveHubPreviewItemHref } from '@/lib/leaderboard-hub';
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
});
