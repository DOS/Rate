import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import {
  COMPARE_WORKSPACE_PRODUCT_STRIPPED_KEYS,
  toCompareWorkspaceProductDto,
  toVersusScoreboardProductDto,
  withCompactVersusScoreProduct,
  withCompareWorkspaceProductDto,
} from '@/lib/compare-candidate-dto';
import { pickClientMessages } from '@/lib/client-messages';
import { scoreMasterProductForLeaderboard } from '@/lib/leaderboard-engine';
import { SITE_URL, buildCompareVersusWebPageNode } from '@/lib/seo';
import CompareHubSsrFacade from '../CompareHubSsrFacade';
import CompareWorkspace from '../CompareWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const RAW_MESSAGES: Record<Locale, Record<string, unknown>> = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-compare-4759',
};

function makeHeavyPhone(
  slug: string,
  name: string,
  brand: string,
  price: number,
  userRating: number,
  expertRating10: number,
  overrides: Partial<Record<string, unknown>> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    item_slug: slug.replace(/-\d+gb$/, ''),
    name,
    brand,
    model: name,
    model_key: `${brand.toLowerCase()}:${slug}`,
    category_id: 'cat-smartphones',
    entity_type: 'product',
    thumbnail: `https://cdn.rate.vn/products/${slug}-thumb.webp`,
    images: [
      `https://cdn.rate.vn/products/${slug}-1.webp`,
      `https://cdn.rate.vn/products/${slug}-2.webp`,
      `https://cdn.rate.vn/products/${slug}-3.webp`,
      `https://cdn.rate.vn/products/${slug}-4.webp`,
      `https://cdn.rate.vn/products/${slug}-5.webp`,
    ],
    colors: ['Titanium Black', 'Titanium Silver', 'Titanium Blue'],
    min_price: price,
    max_price: price + 3_000_000,
    merchant_count: 9,
    rating_score: userRating,
    user_rating_weighted: userRating,
    average_rating: userRating,
    total_reviews: 92,
    authentic_review_count: 84,
    expert_rating: expertRating10,
    expert_review_count: 4,
    expert_score_origin: 'external_expert',
    expert_criteria_scores: {
      performance: 4.8,
      display: 4.9,
      camera: 4.7,
      battery: 4.6,
      value: 4.2,
    },
    criteria_scores: {
      performance: { score: 4.7, writers: 30 },
      display: { score: 4.8, writers: 28 },
      camera: { score: 4.6, writers: 25 },
      battery: { score: 4.5, writers: 24 },
      value: { score: 4.3, writers: 22 },
    },
    description:
      'Extensive multi-paragraph editorial marketing description '.repeat(12),
    expert_review_summary:
      'Long detailed expert lab review summary reserved for product detail pages. '.repeat(
        10
      ),
    spec_provenance: {
      display: {
        source: 'gsmarena',
        verified_at: '2026-10-12',
        url: 'https://example.com/1',
      },
      hardware: {
        source: 'official',
        verified_at: '2026-10-13',
        url: 'https://example.com/2',
      },
      camera: {
        source: 'dxomark',
        verified_at: '2026-10-14',
        url: 'https://example.com/3',
      },
    },
    item_variants: [
      { id: 'v1', variant_key: '256gb', storage_gb: 256, min_price: price },
      {
        id: 'v2',
        variant_key: '512gb',
        storage_gb: 512,
        min_price: price + 4_000_000,
      },
      {
        id: 'v3',
        variant_key: '1tb',
        storage_gb: 1024,
        min_price: price + 8_000_000,
      },
    ],
    key_specs: {
      screen: '6.8 inch LTPO OLED 120Hz',
      chip: 'Flagship 3nm SoC',
      ram: '12 GB',
      storage: '256 GB',
      battery: '5000 mAh',
      camera: '200 MP OIS',
    },
    specifications: {
      display: { size_inch: 6.8, type: 'LTPO OLED 120Hz' },
      hardware: { chipset: 'Flagship 3nm SoC', ram_gb: 12, storage_gb: 256 },
      camera: { main_camera: '200 MP OIS', front_camera: '12 MP' },
      battery: { capacity_mah: 5000, fast_charging_w: 45 },
      cellular: { has_5g: true },
    },
    screen_size_inch: 6.8,
    ram_gb: 12,
    storage_gb: 256,
    battery_mah: 5000,
    has_5g: true,
    metadata: {
      category_slug: 'smartphones',
      custom_fields: {
        editorial_notes: 'Heavy unused custom field text '.repeat(8),
      },
    },
    created_at: '2026-01-10T00:00:00Z',
    updated_at: '2026-12-20T08:00:00Z',
    ...overrides,
  } as unknown as MasterProduct;
}

function normalizeUseIds(html: string): string {
  const seen = new Map<string, string>();
  let nextIdx = 0;
  const replaceId = (rawId: string): string => {
    const existing = seen.get(rawId);
    if (existing) return existing;
    const token = `__ID_${nextIdx}__`;
    nextIdx += 1;
    seen.set(rawId, token);
    return token;
  };
  return html.replace(
    /\b(id|aria-labelledby|aria-controls)="([^"]+)"/g,
    (_m, attr: string, val: string) => `${attr}="${replaceId(val)}"`
  );
}

async function withMockedNextRouting<T>(fn: () => Promise<T>): Promise<T> {
  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next/navigation') {
      return {
        useSearchParams: () => new URLSearchParams(),
        usePathname: () => '/compare/alpha-pro-vs-beta-ultra',
        useRouter: () => stubRouter,
      };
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
          prefetch?: unknown;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        usePathname: () => '/compare/alpha-pro-vs-beta-ultra',
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    return await fn();
  } finally {
    mod._load = origLoad;
  }
}

describe('Compare/Versus RSC Flight compaction, SEO 2026, WCAG & touch targets (DOS/Rate#4759)', () => {
  const phoneA = makeHeavyPhone(
    'alpha-pro-256gb',
    'Alpha Pro 256GB',
    'Alpha',
    29_990_000,
    4.8,
    9.2
  );
  const phoneB = makeHeavyPhone(
    'beta-ultra-256gb',
    'Beta Ultra 256GB',
    'Beta',
    27_990_000,
    4.6,
    8.8
  );

  it('compacts workspace initialProducts and scoreboard score.product with measurable RSC Flight byte savings', () => {
    const workspaceDtoA = toCompareWorkspaceProductDto(phoneA);
    for (const key of COMPARE_WORKSPACE_PRODUCT_STRIPPED_KEYS) {
      assert.equal(
        Object.hasOwn(workspaceDtoA, key),
        false,
        `workspace DTO must strip "${key}"`
      );
    }
    assert.equal(
      Object.hasOwn(workspaceDtoA.metadata, 'custom_fields'),
      false,
      'workspace DTO metadata must strip custom_fields'
    );
    assert.ok(
      workspaceDtoA.specifications,
      'workspace DTO must keep specifications'
    );
    assert.ok(workspaceDtoA.key_specs, 'workspace DTO must keep key_specs');
    assert.equal(workspaceDtoA.thumbnail, phoneA.thumbnail);
    assert.equal(workspaceDtoA.min_price, phoneA.min_price);
    assert.equal(workspaceDtoA.rating_score, phoneA.rating_score);
    assert.equal(workspaceDtoA.expert_rating, phoneA.expert_rating);
    assert.equal(workspaceDtoA.ram_gb, 12);
    assert.equal(workspaceDtoA.storage_gb, 256);
    assert.equal(workspaceDtoA.battery_mah, 5000);
    assert.equal(workspaceDtoA.has_5g, true);
    assert.deepEqual(
      workspaceDtoA.colors,
      ['Titanium Black', 'Titanium Silver', 'Titanium Blue'],
      'workspace DTO must preserve top-level colors when specifications.design.colors is absent'
    );

    const withDesignColors = makeHeavyPhone(
      'gamma-design-colors-256gb',
      'Gamma Design Colors 256GB',
      'Gamma',
      25_990_000,
      4.5,
      8.6,
      {
        specifications: {
          design: { colors: ['Graphite', 'Cream'] },
        },
      }
    );
    const dedupedColorsDto = toCompareWorkspaceProductDto(withDesignColors);
    assert.equal(
      Object.hasOwn(dedupedColorsDto, 'colors'),
      false,
      'workspace DTO must strip duplicate top-level colors when specifications.design.colors is already populated'
    );

    const fullWorkspaceBytes = Buffer.byteLength(
      JSON.stringify([phoneA, phoneB]),
      'utf8'
    );
    const slimWorkspaceBytes = Buffer.byteLength(
      JSON.stringify([
        withCompareWorkspaceProductDto(phoneA),
        withCompareWorkspaceProductDto(phoneB),
      ]),
      'utf8'
    );
    assert.ok(
      slimWorkspaceBytes < fullWorkspaceBytes * 0.65,
      `workspace initialProducts DTO (${slimWorkspaceBytes}B) must save >=35% vs raw rows (${fullWorkspaceBytes}B)`
    );

    // Compact scoreboard score.product saves >60% bytes while keeping price, metadata, and criteria scores.
    const fullScoreA = scoreMasterProductForLeaderboard(phoneA, 'combined');
    const fullScoreB = scoreMasterProductForLeaderboard(phoneB, 'combined');
    const compactScoreA = withCompactVersusScoreProduct(fullScoreA);
    const compactScoreB = withCompactVersusScoreProduct(fullScoreB);

    const scoreboardProdDto = toVersusScoreboardProductDto(phoneA);
    assert.equal(scoreboardProdDto.slug, phoneA.slug);
    assert.equal(scoreboardProdDto.min_price, phoneA.min_price);
    assert.deepEqual(scoreboardProdDto.metadata, {
      category_slug: 'smartphones',
    });
    assert.equal(scoreboardProdDto.expert_score_origin, 'external_expert');
    assert.ok(scoreboardProdDto.criteria_scores);
    assert.ok(scoreboardProdDto.expert_criteria_scores);
    assert.equal(Object.hasOwn(scoreboardProdDto, 'specifications'), false);
    assert.equal(Object.hasOwn(scoreboardProdDto, 'description'), false);
    assert.equal(Object.hasOwn(scoreboardProdDto, 'images'), false);

    const fullScoresBytes = Buffer.byteLength(
      JSON.stringify([fullScoreA, fullScoreB]),
      'utf8'
    );
    const compactScoresBytes = Buffer.byteLength(
      JSON.stringify([compactScoreA, compactScoreB]),
      'utf8'
    );
    assert.ok(
      compactScoresBytes < fullScoresBytes * 0.45,
      `compacted versus scoreboard payload (${compactScoresBytes}B) must save >=55% vs raw scored items (${fullScoresBytes}B)`
    );
  });

  it('maintains byte-for-byte VersusScoreboard SSR/client parity with compacted scoreA/scoreB and 44px mobile touch targets', async () => {
    await withMockedNextRouting(async () => {
      const { default: VersusScoreboardSsrFacade } =
        await import('../VersusScoreboardSsrFacade');
      const { default: VersusInteractiveScoreboard } =
        await import('../VersusInteractiveScoreboard');

      const fullScoreA = scoreMasterProductForLeaderboard(phoneA, 'combined');
      const fullScoreB = scoreMasterProductForLeaderboard(phoneB, 'combined');
      const compactScoreA = withCompactVersusScoreProduct(fullScoreA);
      const compactScoreB = withCompactVersusScoreProduct(fullScoreB);

      for (const locale of LOCALES) {
        const messages = pickClientMessages(RAW_MESSAGES[locale], 'compare');
        const fullFacadeHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusScoreboardSsrFacade, {
              scoreA: fullScoreA,
              scoreB: fullScoreB,
              locale,
            })
          )
        );
        const compactFacadeHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusScoreboardSsrFacade, {
              scoreA: compactScoreA,
              scoreB: compactScoreB,
              locale,
            })
          )
        );
        const compactLiveHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(VersusInteractiveScoreboard, {
              scoreA: compactScoreA,
              scoreB: compactScoreB,
              locale,
            })
          )
        );

        assert.equal(
          normalizeUseIds(compactFacadeHtml),
          normalizeUseIds(fullFacadeHtml),
          `${locale}: compact score.product must render identical SSR facade HTML`
        );
        assert.equal(
          normalizeUseIds(compactFacadeHtml),
          normalizeUseIds(compactLiveHtml),
          `${locale}: compact SSR facade and live VersusInteractiveScoreboard must match byte-for-byte`
        );
        assert.match(
          compactFacadeHtml,
          /min-h-\[44px\][^"]*sm:min-h-9/,
          `${locale}: scoreboard action and weight controls must use min-h-[44px] sm:min-h-9`
        );
      }
    });
  });

  it('wires breadcrumbId in buildCompareVersusWebPageNode, visible breadcrumb and Twitter title/description on /compare/[versus], without hreflang', () => {
    const canonicalPath = '/compare/alpha-pro-vs-beta-ultra';
    const customBreadcrumbId = `${SITE_URL}${canonicalPath}#custom-breadcrumb`;
    const customNode = buildCompareVersusWebPageNode({
      canonicalPath,
      name: 'Alpha Pro vs Beta Ultra',
      description: 'Side-by-side verified comparison',
      locale: 'en',
      breadcrumbId: customBreadcrumbId,
    });
    assert.deepEqual(customNode.breadcrumb, { '@id': customBreadcrumbId });

    const fallbackNode = buildCompareVersusWebPageNode({
      canonicalPath,
      name: 'Alpha Pro vs Beta Ultra',
      locale: 'vi',
      breadcrumbId: 'https://evil.example/compare#breadcrumb',
    });
    assert.deepEqual(fallbackNode.breadcrumb, {
      '@id': `${SITE_URL}${canonicalPath}#breadcrumb`,
    });

    const comparePageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/page.tsx'),
      'utf8'
    );
    const versusPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/[versus]/page.tsx'),
      'utf8'
    );

    assert.match(comparePageSrc, /withCompareWorkspaceProductDto\(/);
    assert.match(versusPageSrc, /withCompareWorkspaceProductDto\(/);
    assert.match(versusPageSrc, /withCompactVersusScoreProduct\(/);
    assert.match(
      versusPageSrc,
      /twitter:\s*\{\s*\.\.\.defaultTwitterCard\(ogImage\),\s*title:\s*fullTitle,\s*description,\s*\}/,
      'compare/[versus]/page.tsx must include title: fullTitle and description on twitter metadata'
    );
    assert.match(
      versusPageSrc,
      /<nav\s+aria-label=\{t\('breadcrumbAriaLabel'\)\}\s+data-testid="breadcrumb"/,
      'compare/[versus]/page.tsx must render visible <nav data-testid="breadcrumb">'
    );
    assert.match(
      versusPageSrc,
      /href="\/"[\s\S]*?\{homeBreadcrumbLabel\}[\s\S]*?href="\/compare"[\s\S]*?\{compareBreadcrumbLabel\}[\s\S]*?aria-current="page"[\s\S]*?\{versusTitle\}/,
      'visible versus breadcrumb must match BreadcrumbList JSON-LD (Home -> Compare -> A vs B)'
    );
    assert.match(
      versusPageSrc,
      /className="min-h-\[44px\] sm:min-h-9"[\s\S]*?href=\{`\/leaderboard\?cat=\$\{catSlug\}`\}/,
      'leaderboard CTA button on /compare/[versus] must use min-h-[44px] sm:min-h-9'
    );
    assert.doesNotMatch(
      comparePageSrc,
      /\blanguages\s*:/,
      'compare/page.tsx must not emit hreflang languages'
    );
    assert.doesNotMatch(
      versusPageSrc,
      /\blanguages\s*:/,
      'compare/[versus]/page.tsx must not emit hreflang languages'
    );
  });

  it('enforces WCAG table semantics, single non-duplicate fetchPriority="high", and mobile touch CSS across CompareHubSsrFacade and CompareWorkspace', () => {
    const slimProducts = [
      withCompareWorkspaceProductDto(phoneA),
      withCompareWorkspaceProductDto(phoneB),
    ];

    for (const locale of LOCALES) {
      const messages = pickClientMessages(RAW_MESSAGES[locale], 'compare');
      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(CompareHubSsrFacade, {
            initialProducts: slimProducts,
            catalogCandidates: slimProducts,
            initialCategory: 'smartphones',
            hasExplicitSlugs: true,
            locale,
          })
        )
      );
      const workspaceHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: stubRouter },
          React.createElement(
            SearchParamsContext.Provider,
            { value: new URLSearchParams() },
            React.createElement(
              IntlProvider,
              { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
              React.createElement(CompareWorkspace, {
                initialProducts: slimProducts,
                catalogCandidates: slimProducts,
                initialCategory: 'smartphones',
                hasExplicitSlugs: true,
                locale,
              })
            )
          )
        )
      );

      const rawWorkspaceHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: stubRouter },
          React.createElement(
            SearchParamsContext.Provider,
            { value: new URLSearchParams() },
            React.createElement(
              IntlProvider,
              { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
              React.createElement(CompareWorkspace, {
                initialProducts: [phoneA, phoneB],
                catalogCandidates: [phoneA, phoneB],
                initialCategory: 'smartphones',
                hasExplicitSlugs: true,
                locale,
              })
            )
          )
        )
      );

      assert.equal(
        normalizeUseIds(workspaceHtml),
        normalizeUseIds(rawWorkspaceHtml),
        `${locale}: CompareWorkspace must render identical HTML (including fallback colors) for raw vs compacted initialProducts`
      );

      for (const [label, html] of [
        ['CompareHubSsrFacade', facadeHtml],
        ['CompareWorkspace', workspaceHtml],
      ] as const) {
        assert.match(
          html,
          /<table[^>]*>\s*<caption class="sr-only">[^<]+<\/caption>/,
          `${locale} ${label}: specMatrix table must include <caption class="sr-only">`
        );

        const theadMatch = /<thead[\s\S]*?<\/thead>/.exec(html);
        assert.ok(theadMatch, `${locale} ${label}: missing <thead>`);
        const theadThs = theadMatch[0].match(/<th\b[^>]*>/g) ?? [];
        assert.equal(theadThs.length, 3);
        for (const th of theadThs) {
          assert.match(
            th,
            /\bscope="col"/,
            `${locale} ${label}: every <thead> <th> must declare scope="col"`
          );
        }

        const tbodyMatch = /<tbody[\s\S]*?<\/tbody>/.exec(html);
        assert.ok(tbodyMatch, `${locale} ${label}: missing <tbody>`);
        const rowThs =
          tbodyMatch[0].match(/<th\b[^>]*scope="row"[^>]*>/g) ?? [];
        assert.ok(
          rowThs.length >= 6,
          `${locale} ${label}: expected >=6 <th scope="row"> row labels in <tbody> (got ${rowThs.length})`
        );

        const highPriorityImgs = (html.match(/<img\b[^>]*>/g) ?? []).filter(
          (img) => /\bfetchpriority="high"/i.test(img)
        );
        assert.equal(
          highPriorityImgs.length,
          2,
          `${locale} ${label}: must emit exactly 2 non-duplicate fetchpriority="high" images`
        );

        assert.doesNotMatch(
          html,
          /\/\s*10\b|thang\s+10/i,
          `${locale} ${label}: must render 5-star ratings only`
        );
      }
    }

    const cssSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.module.css'),
      'utf8'
    );
    assert.match(
      cssSrc,
      /\.compactReplaceBtn\s*\{[^}]*min-height:\s*44px;/s,
      'CompareWorkspace.module.css .compactReplaceBtn must default to min-height: 44px on mobile/touch'
    );
    assert.match(
      cssSrc,
      /\.desktopRemoveBtn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s,
      'CompareWorkspace.module.css .desktopRemoveBtn must enforce 44x44px touch target'
    );
    assert.match(
      cssSrc,
      /\.specMatrix\s+tbody\s+th\[scope='row'\]\s*\{[^}]*display:\s*block;/s,
      'CompareWorkspace.module.css must keep mobile stacked block layout for tbody th[scope="row"]'
    );
  });
});
