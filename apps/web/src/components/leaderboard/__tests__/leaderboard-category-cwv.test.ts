import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ItemCatalogRow } from '../../../lib/item-directory';
import type { LeaderboardHubCategoryPreview } from '../../../lib/leaderboard-hub';
import LeaderboardExplorer from '../LeaderboardExplorer';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');
const explorerPath = join(
  webSrcDir,
  'components/leaderboard/LeaderboardExplorer.tsx'
);
const explorerCssPath = join(
  webSrcDir,
  'components/leaderboard/LeaderboardExplorer.module.css'
);

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-leaderboard-category-cwv',
};

function fullMessages(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
}

function buildSmartphoneFixtures(): ItemCatalogRow[] {
  const specs = [
    {
      id: 'sm-1',
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      userScore: 4.9,
      expertScore: 9.4,
      reviews: 120,
      price: 29_990_000,
    },
    {
      id: 'sm-2',
      slug: 'galaxy-s25-ultra-256gb',
      name: 'Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      userScore: 4.8,
      expertScore: 9.2,
      reviews: 95,
      price: 26_490_000,
    },
    {
      id: 'sm-3',
      slug: 'xiaomi-15-ultra-512gb',
      name: 'Xiaomi 15 Ultra 512GB',
      brand: 'Xiaomi',
      userScore: 4.7,
      expertScore: 9.0,
      reviews: 60,
      price: 24_990_000,
    },
    {
      id: 'sm-4',
      slug: 'oppo-find-x8-pro-256gb',
      name: 'OPPO Find X8 Pro 256GB',
      brand: 'OPPO',
      userScore: 4.6,
      expertScore: 8.8,
      reviews: 45,
      price: 21_990_000,
    },
    {
      id: 'sm-5',
      slug: 'google-pixel-9-pro-256gb',
      name: 'Google Pixel 9 Pro 256GB',
      brand: 'Google',
      userScore: 4.5,
      expertScore: 8.6,
      reviews: 35,
      price: 20_490_000,
    },
    {
      id: 'sm-6',
      slug: 'oneplus-13-256gb',
      name: 'OnePlus 13 256GB',
      brand: 'OnePlus',
      userScore: 4.4,
      expertScore: 8.4,
      reviews: 28,
      price: 18_990_000,
    },
  ] as const;

  return specs.map(
    (item) =>
      ({
        id: item.id,
        slug: item.slug,
        item_slug: item.slug,
        name: item.name,
        brand: item.brand,
        category: 'smartphones',
        metadata: { category_slug: 'smartphones' },
        images: [`https://cdn.rate.vn/devices/${item.slug}.webp`],
        thumbnail: `https://cdn.rate.vn/devices/${item.slug}.webp`,
        min_price: item.price,
        max_price: item.price + 2_000_000,
        rating_score: item.userScore,
        user_rating_weighted: item.userScore,
        expert_rating: item.expertScore,
        authentic_review_count: item.reviews,
        total_reviews: item.reviews + 4,
        merchant_count: 5,
        key_specs: { chip: 'Flagship SoC', ram: '12GB', storage: '256GB' },
        criteria_scores: {
          performance: { score: item.userScore, writers: 12 },
          camera: { score: item.userScore, writers: 12 },
          battery: { score: item.userScore - 0.1, writers: 12 },
          display: { score: item.userScore, writers: 12 },
          value: { score: 4.4, writers: 12 },
        },
        expert_criteria_scores: {
          screen: item.userScore,
          performance: item.userScore,
          camera: item.userScore,
          battery: item.userScore - 0.1,
          value: 4.4,
        },
      }) as unknown as ItemCatalogRow
  );
}

function renderExplorer(
  locale: Locale,
  props: React.ComponentProps<typeof LeaderboardExplorer>
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        PathnameContext.Provider,
        { value: '/leaderboard' },
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: pickClientMessages(
              fullMessages(locale) as unknown as Record<string, unknown>,
              'leaderboard'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(LeaderboardExplorer, props)
        )
      )
    )
  );
}

function extractTestIdSlice(
  html: string,
  testId: string,
  nextTestId?: string
): string {
  const startMarker = `data-testid="${testId}"`;
  const start = html.indexOf(startMarker);
  assert.ok(start !== -1, `Expected element with ${startMarker}`);
  const openStart = html.lastIndexOf('<', start);
  assert.ok(openStart !== -1, `Expected opening tag before ${startMarker}`);
  if (nextTestId) {
    const nextMarker = `data-testid="${nextTestId}"`;
    const nextIdx = html.indexOf(nextMarker, start + startMarker.length);
    if (nextIdx !== -1) {
      const nextOpen = html.lastIndexOf('<', nextIdx);
      return html.slice(openStart, nextOpen);
    }
  }
  return html.slice(openStart);
}

function extractFirstImg(slice: string, label: string): string {
  const match = /<img\b[^>]*>/.exec(slice);
  assert.ok(match, `${label}: expected an <img> tag`);
  return match[0];
}

function extractOpeningTag(slice: string, label: string): string {
  const end = slice.indexOf('>');
  assert.ok(end !== -1, `${label}: expected closing '>' on opening tag`);
  return slice.slice(0, end + 1);
}

function extractBalancedBlock(css: string, openBraceIndex: number): string {
  assert.equal(css[openBraceIndex], '{');
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBraceIndex, i + 1);
    }
  }
  assert.fail(`Unbalanced '{' at index ${openBraceIndex}`);
}

function collectMediaBlocks(css: string, mediaPattern: RegExp): string[] {
  const blocks: string[] = [];
  const re = new RegExp(mediaPattern.source, 'g');
  for (const match of css.matchAll(re)) {
    const start = match.index ?? 0;
    const openBrace = css.indexOf('{', start);
    if (openBrace !== -1) {
      blocks.push(extractBalancedBlock(css, openBrace));
    }
  }
  return blocks;
}

function normalizeCssWhitespace(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{:;,>])\s*/g, '$1')
    .trim();
}

describe('Leaderboard category CWV image priority and screen containment (DOS/Rate#3939)', () => {
  const products = buildSmartphoneFixtures();
  const categoryCounts = { smartphones: products.length };

  it('prioritizes rank #1 podium thumbnail with eager + fetchPriority=high and explicit 56x56 intrinsic dimensions', () => {
    for (const locale of LOCALES) {
      const html = renderExplorer(locale, {
        products,
        categoryCounts,
        initialView: 'category',
        initialCategory: 'smartphones',
        locale,
      });

      const highPriorityImgs =
        html.match(/<img\b[^>]*\bfetchpriority="high"[^>]*>/gi) ?? [];
      assert.equal(
        highPriorityImgs.length,
        1,
        `${locale}: exactly one <img> (podium rank #1) must emit fetchPriority="high"`
      );

      const imagePreloads =
        html.match(/<link\b[^>]*\brel="preload"[^>]*\bas="image"[^>]*>/gi) ??
        [];
      assert.ok(
        imagePreloads.length <= 1,
        `${locale}: at most one image preload (rank #1) may be emitted on category view`
      );
      for (const preload of imagePreloads) {
        assert.match(
          preload,
          /iphone-16-pro-max-256gb\.webp/,
          `${locale}: category image preload must target only rank #1 thumbnail`
        );
      }

      const podium1 = extractTestIdSlice(
        html,
        'leaderboard-podium-rank-1',
        'leaderboard-podium-rank-2'
      );
      const podium2 = extractTestIdSlice(
        html,
        'leaderboard-podium-rank-2',
        'leaderboard-podium-rank-3'
      );
      const podium3 = extractTestIdSlice(
        html,
        'leaderboard-podium-rank-3',
        'leaderboard-ranked-list'
      );

      const img1 = extractFirstImg(podium1, `${locale} podium #1`);
      assert.match(img1, /\bloading="eager"/, `${locale} podium #1 eager`);
      assert.match(
        img1,
        /\bfetchpriority="high"/i,
        `${locale} podium #1 fetchPriority="high"`
      );
      assert.match(img1, /\bdecoding="async"/, `${locale} podium #1 decoding`);
      assert.match(img1, /\bwidth="56"/, `${locale} podium #1 width=56`);
      assert.match(img1, /\bheight="56"/, `${locale} podium #1 height=56`);
      assert.match(img1, /\bsizes="56px"/, `${locale} podium #1 sizes=56px`);
      assert.match(
        img1,
        /\bh-auto\b.*\bw-auto\b.*\bobject-contain\b/,
        `${locale} podium #1 preserves natural aspect ratio`
      );

      const img2 = extractFirstImg(podium2, `${locale} podium #2`);
      assert.match(img2, /\bloading="lazy"/, `${locale} podium #2 lazy`);
      assert.doesNotMatch(
        img2,
        /\bfetchpriority=/i,
        `${locale} podium #2 must not emit fetchPriority`
      );
      assert.match(img2, /\bwidth="56"/, `${locale} podium #2 width=56`);
      assert.match(img2, /\bheight="56"/, `${locale} podium #2 height=56`);
      assert.match(img2, /\bsizes="56px"/, `${locale} podium #2 sizes=56px`);

      const img3 = extractFirstImg(podium3, `${locale} podium #3`);
      assert.match(img3, /\bloading="lazy"/, `${locale} podium #3 lazy`);
      assert.doesNotMatch(
        img3,
        /\bfetchpriority=/i,
        `${locale} podium #3 must not emit fetchPriority`
      );
      assert.match(img3, /\bwidth="56"/, `${locale} podium #3 width=56`);
      assert.match(img3, /\bheight="56"/, `${locale} podium #3 height=56`);
      assert.match(img3, /\bsizes="56px"/, `${locale} podium #3 sizes=56px`);
    }
  });

  it('keeps ranked list thumbnails lazy with explicit 56x56 dimensions and defers containment only on idx >= 4 rows', () => {
    const html = renderExplorer('vi', {
      products,
      categoryCounts,
      initialView: 'category',
      initialCategory: 'smartphones',
      locale: 'vi',
    });

    const listSlice = extractTestIdSlice(html, 'leaderboard-ranked-list');
    assert.match(
      html,
      /\bclass="[^"]*\bshowdownCard\b[^"]*"/,
      'Showdown cards must apply showdownCard containment class in rendered HTML'
    );
    const listOpenTag = extractOpeningTag(listSlice, 'ranked list container');
    assert.match(
      listOpenTag,
      /\brankedList\b/,
      'Ranked list container must apply rankedList containment class'
    );

    for (let rank = 1; rank <= products.length; rank += 1) {
      const nextId =
        rank < products.length
          ? `leaderboard-ranked-row-${rank + 1}`
          : undefined;
      const rowSlice = extractTestIdSlice(
        html,
        `leaderboard-ranked-row-${rank}`,
        nextId
      );
      const rowOpenTag = extractOpeningTag(rowSlice, `ranked row #${rank}`);
      assert.match(
        rowOpenTag,
        /\brankedRow\b/,
        `Ranked row #${rank} must apply rankedRow class`
      );
      if (rank <= 4) {
        assert.doesNotMatch(
          rowOpenTag,
          /\brankedRowDeferred\b/,
          `Ranked row #${rank} (idx < 4) must not apply rankedRowDeferred`
        );
      } else {
        assert.match(
          rowOpenTag,
          /\brankedRowDeferred\b/,
          `Ranked row #${rank} (idx >= 4) must apply rankedRowDeferred`
        );
      }

      const rowImg = extractFirstImg(rowSlice, `ranked row #${rank}`);
      assert.match(rowImg, /\bloading="lazy"/, `row #${rank} stays lazy`);
      assert.doesNotMatch(
        rowImg,
        /\bfetchpriority=/i,
        `row #${rank} must not emit fetchPriority`
      );
      assert.match(rowImg, /\bwidth="56"/, `row #${rank} width=56`);
      assert.match(rowImg, /\bheight="56"/, `row #${rank} height=56`);
      assert.match(rowImg, /\bsizes="56px"/, `row #${rank} sizes=56px`);
      assert.match(
        rowImg,
        /\bh-auto\b.*\bw-auto\b.*\bobject-contain\b/,
        `row #${rank} preserves natural aspect ratio`
      );
    }
  });

  it('keeps /leaderboard Hub view free of image preloads and fetchPriority=high', () => {
    const hubPreviews: LeaderboardHubCategoryPreview[] = [
      {
        slug: 'smartphones',
        totalCount: products.length,
        viewCount: 1500,
        activityScore: 100,
        items: products.slice(0, 3).map((p) => ({
          id: p.id,
          slug: p.slug,
          name: p.name,
          brand: p.brand,
          productHref: `/smartphones/${p.slug}`,
          thumbnail: `https://cdn.rate.vn/devices/${p.slug}.webp`,
          userScore5: Number(p.user_rating_weighted ?? 4.8),
          authenticCount: Number(p.authentic_review_count ?? 50),
          expertScore10: Number(p.expert_rating ?? 9.0),
          priceText: '29.990.000 ₫',
        })),
      },
    ];

    for (const locale of LOCALES) {
      const hubHtml = renderExplorer(locale, {
        products,
        categoryCounts,
        hubPreviews,
        initialView: 'hub',
        locale,
      });

      assert.doesNotMatch(
        hubHtml,
        /\bfetchpriority=/i,
        `${locale}: Hub view must emit zero fetchPriority attributes`
      );
      assert.doesNotMatch(
        hubHtml,
        /<link[^>]+rel="preload"[^>]+as="image"/i,
        `${locale}: Hub view must emit zero image preload links`
      );
      const imgs = [...hubHtml.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
      assert.ok(imgs.length >= 3, `${locale}: Hub view must render thumbnails`);
      for (const img of imgs) {
        assert.match(
          img,
          /\bloading="lazy"/,
          `${locale}: every Hub thumbnail must remain loading="lazy"`
        );
      }
    }
  });

  it('preserves 5-star-only ratings and User-before-Expert score ordering on category view across all locales', () => {
    for (const locale of LOCALES) {
      const html = renderExplorer(locale, {
        products,
        categoryCounts,
        initialView: 'category',
        initialCategory: 'smartphones',
        locale,
      });

      assert.doesNotMatch(
        html,
        /\d\s*\/\s*10(?![0-9])|thang 10|10-point/i,
        `${locale}: category view must never expose 10-point ratings`
      );

      const userToken = locale === 'en' ? '4.9' : '4,9';
      const expertToken = locale === 'en' ? '4.7' : '4,7';

      for (const [label, slice] of [
        [
          'podium rank #1',
          extractTestIdSlice(
            html,
            'leaderboard-podium-rank-1',
            'leaderboard-podium-rank-2'
          ),
        ],
        [
          'ranked row #1',
          extractTestIdSlice(
            html,
            'leaderboard-ranked-row-1',
            'leaderboard-ranked-row-2'
          ),
        ],
      ] as const) {
        const dualIdx = slice.indexOf('data-testid="leaderboard-dual-badges"');
        assert.ok(dualIdx !== -1, `${locale} ${label}: missing dual badges`);
        const dualSlice = slice.slice(dualIdx, dualIdx + 2500);
        const userIdx = dualSlice.indexOf(userToken);
        const expertIdx = dualSlice.indexOf(expertToken);
        assert.ok(
          userIdx !== -1 && expertIdx !== -1 && userIdx < expertIdx,
          `${locale} ${label}: User score (${userToken}) must appear before Expert score (${expertToken})`
        );
      }
    }
  });

  it('scopes category CSS containment strictly to @media screen while preserving print and popover layers', () => {
    const rawCss = readFileSync(explorerCssPath, 'utf8');
    const uncommentedCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

    const baseScreenBlocks = collectMediaBlocks(
      uncommentedCss,
      /@media\s+screen\s*\{/
    );
    const desktopScreenBlocks = collectMediaBlocks(
      uncommentedCss,
      /@media\s+screen\s+and\s+\(min-width:\s*768px\)\s*\{/
    );
    assert.ok(
      baseScreenBlocks.length >= 1,
      'LeaderboardExplorer.module.css must declare a base @media screen containment block'
    );
    assert.ok(
      desktopScreenBlocks.length >= 1,
      'LeaderboardExplorer.module.css must declare a @media screen and (min-width: 768px) block'
    );

    let nonScreenCss = uncommentedCss;
    for (const block of [...baseScreenBlocks, ...desktopScreenBlocks]) {
      nonScreenCss = nonScreenCss.replace(block, '');
    }

    // Category containment classes must never leak outside @media screen (keeps @media print intact).
    for (const selector of [
      '\\.showdownCard',
      '\\.rankedList',
      '\\.rankedRow',
      '\\.rankedRowDeferred',
    ]) {
      assert.doesNotMatch(
        nonScreenCss,
        new RegExp(`${selector}\\b[^}]*(?:contain:|content-visibility:)`),
        `${selector} containment must be scoped strictly to @media screen`
      );
    }
    assert.doesNotMatch(
      nonScreenCss,
      /\.podiumCard\b[^}]*(?:contain:|content-visibility:)/,
      '.podiumCard containment must be scoped strictly to @media screen'
    );

    const normalizedBaseScreenCss = normalizeCssWhitespace(
      baseScreenBlocks.join('\n')
    );
    const normalizedDesktopScreenCss = normalizeCssWhitespace(
      desktopScreenBlocks.join('\n')
    );

    assert.match(
      normalizedBaseScreenCss,
      /\.podiumCard,\.showdownCard,\.rankedList,\.rankedRow\{contain:layout style;?\}/,
      'Podium, showdown, rankedList, and rankedRow must apply contain: layout style inside @media screen'
    );
    assert.doesNotMatch(
      normalizedBaseScreenCss,
      /\.(?:podiumCard|showdownCard|rankedList|rankedRow)\{[^}]*content-visibility:auto/,
      'Above-the-fold podium/showdown/rankedRow containers must never apply content-visibility: auto'
    );
    assert.match(
      normalizedBaseScreenCss,
      /\.rankedRowDeferred\{[^}]*content-visibility:auto;[^}]*contain-intrinsic-block-size:420px;[^}]*contain-intrinsic-block-size:auto 420px;[^}]*overflow-clip-margin:6px;?/,
      '.rankedRowDeferred must declare content-visibility: auto with mobile calibrated 420px intrinsic block size and 6px clip margin'
    );
    assert.match(
      normalizedDesktopScreenCss,
      /\.rankedRowDeferred\{contain-intrinsic-block-size:220px;contain-intrinsic-block-size:auto 220px;?\}/,
      '.rankedRowDeferred must calibrate desktop intrinsic block size to 220px inside @media screen and (min-width: 768px)'
    );

    // Popover/header ancestors remain free of layout containment.
    assert.doesNotMatch(
      uncommentedCss,
      /\.(?:hubToolbar|detailBackBar)\b[^}]*(?:contain:|content-visibility:)/,
      'Toolbar and back-bar popover ancestors must never receive contain or content-visibility'
    );
  });

  it('contains zero em-dashes, en-dashes, or HTML dash entities across all touched files', () => {
    for (const filePath of [
      explorerPath,
      explorerCssPath,
      fileURLToPath(import.meta.url),
    ]) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${filePath} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
