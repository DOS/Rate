import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { CrossPlatformDealRadarResponse } from '../../../lib/deal-radar';
import DealFinderWorkspace from '../DealFinderWorkspace';

const testDir = dirname(fileURLToPath(import.meta.url));
const dealsDir = join(testDir, '..');
const workspacePath = join(dealsDir, 'DealFinderWorkspace.tsx');
const workspaceCssPath = join(dealsDir, 'DealFinderWorkspace.module.css');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

function buildProducts(
  count: number,
  options: { emptyThumbBeforeIndex?: number } = {}
): MasterProduct[] {
  const { emptyThumbBeforeIndex = 0 } = options;
  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const slug = `deal-phone-${num}`;
    const userScore = Number((4.9 - idx * 0.05).toFixed(2));
    const expertScore10 = Number((9.2 - idx * 0.1).toFixed(1));
    return {
      id: `p-containment-${num}`,
      slug,
      item_slug: slug,
      name: `Alpha Flagship Phone ${num}`,
      brand: num % 2 === 0 ? 'Samsung' : 'Apple',
      model: `Alpha Flagship ${num}`,
      category_id: 'cat-phones',
      metadata: { category_slug: 'smartphones' },
      thumbnail:
        idx < emptyThumbBeforeIndex
          ? ''
          : `https://cdn.example.com/deals/ranked-${num}.webp`,
      rating_score: userScore,
      user_rating_weighted: userScore,
      average_rating: userScore,
      expert_rating: expertScore10,
      total_reviews: 200 - idx * 10,
      authentic_review_count: 150 - idx * 5,
      min_price: 18_000_000 + idx * 1_000_000,
      max_price: 22_000_000 + idx * 1_000_000,
      merchant_count: 6,
    } as unknown as MasterProduct;
  });
}

const sampleDealRadar: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-14T00:00:00Z',
  categoryFilter: 'all',
  totalOffersAnalyzed: 921,
  totalClustersAnalyzed: 100,
  totalMerchantsAnalyzed: 18,
  genuineDeals: [
    {
      id: 'g-contain-1',
      verdict: 'genuine_all_time_low',
      verdictBadgeVi: 'Lowest across 22 stores',
      productSlug: 'deal-phone-1',
      productName: 'Alpha Flagship Phone 1',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/deal-phone-1',
      imageUrl: 'https://cdn.example.com/deals/genuine-1.webp',
      platform: 'shopee',
      merchantId: 'm-1',
      merchantName: 'Apple Flagship Store',
      isOfficialMall: true,
      merchantRiskScore: 5,
      priceCurrent: 18_000_000,
      priceOriginal: 22_000_000,
      marketMedianPrice: 20_500_000,
      marketMinPrice: 18_000_000,
      marketMaxPrice: 22_000_000,
      savingsVsMedianVnd: 2_500_000,
      savingsVsMedianPct: 12.2,
      marketOfferCount: 8,
      claimedDiscountPct: 18.2,
      fakeMarkupPct: 0,
      jreviewsScore10: 9.2,
      offerUrl: 'https://shopee.vn/item-1',
      explanationVi: 'Verified below market median',
    },
    {
      id: 'g-contain-2',
      verdict: 'best_market_deal',
      verdictBadgeVi: 'Below market median',
      productSlug: 'deal-phone-2',
      productName: 'Alpha Flagship Phone 2',
      brand: 'Samsung',
      categorySlug: 'smartphones',
      productHref: '/smartphones/deal-phone-2',
      imageUrl: 'https://cdn.example.com/deals/genuine-2.webp',
      platform: 'cellphones',
      merchantId: 'm-2',
      merchantName: 'CellphoneS',
      isOfficialMall: true,
      merchantRiskScore: 8,
      priceCurrent: 19_000_000,
      priceOriginal: 23_000_000,
      marketMedianPrice: 21_500_000,
      marketMinPrice: 19_000_000,
      marketMaxPrice: 23_000_000,
      savingsVsMedianVnd: 2_500_000,
      savingsVsMedianPct: 11.6,
      marketOfferCount: 6,
      claimedDiscountPct: 17.4,
      fakeMarkupPct: 0,
      jreviewsScore10: 9.0,
      offerUrl: 'https://cellphones.com.vn/item-2',
      explanationVi: 'Verified below market median',
    },
  ],
  fakeSaleTraps: [
    {
      id: 't-contain-1',
      verdict: 'inflated_fake_sale',
      verdictBadgeVi: 'List price above median',
      productSlug: 'deal-phone-3',
      productName: 'Alpha Flagship Phone 3',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/deal-phone-3',
      imageUrl: 'https://cdn.example.com/deals/trap-1.webp',
      platform: 'lazada',
      merchantId: 'm-3',
      merchantName: 'Promo Store',
      isOfficialMall: false,
      merchantRiskScore: 30,
      priceCurrent: 20_000_000,
      priceOriginal: 34_000_000,
      marketMedianPrice: 20_500_000,
      marketMinPrice: 19_800_000,
      marketMaxPrice: 21_500_000,
      savingsVsMedianVnd: 0,
      savingsVsMedianPct: 0,
      marketOfferCount: 5,
      claimedDiscountPct: 41.2,
      fakeMarkupPct: 65.8,
      jreviewsScore10: 8.6,
      offerUrl: 'https://lazada.vn/item-3',
      explanationVi: 'Inflated original price above median',
    },
  ],
  priceSpreadLeaders: [
    {
      id: 's-contain-1',
      productSlug: 'deal-phone-1',
      productName: 'Alpha Flagship Phone 1',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/deal-phone-1',
      imageUrl: 'https://cdn.example.com/deals/spread-1.webp',
      platformCount: 4,
      cheapestPlatform: 'shopee',
      cheapestMerchantName: 'Apple Flagship Store',
      cheapestOfferUrl: 'https://shopee.vn/item-1',
      priciestPlatform: 'cellphones',
      priciestMerchantName: 'CellphoneS',
      minPrice: 18_000_000,
      maxPrice: 22_000_000,
      medianPrice: 20_500_000,
      spreadVnd: 4_000_000,
      spreadPct: 22.2,
      offerCount: 8,
      explanationVi: 'Wide price spread across stores',
    },
  ],
};

function renderWorkspace(
  locale: Locale,
  props: React.ComponentProps<typeof DealFinderWorkspace>
): string {
  const messages = pickClientMessages(localeCatalogs[locale], 'deals');
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(DealFinderWorkspace, props)
    )
  );
}

function stripCssComments(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    out += css[i];
    i += 1;
  }
  return out;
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
  return stripCssComments(css)
    .replace(/\s+/g, ' ')
    .replace(/\s*([{:;,>])\s*/g, '$1')
    .trim();
}

function extractTags(html: string, tagName: 'img' | 'li' | 'ul'): string[] {
  const re = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  return html.match(re) ?? [];
}

function extractTagContaining(
  html: string,
  marker: string,
  label: string
): string {
  const idx = html.indexOf(marker);
  assert.ok(idx !== -1, `${label}: expected marker ${marker}`);
  const openStart = html.lastIndexOf('<', idx);
  const openEnd = html.indexOf('>', idx);
  assert.ok(
    openStart !== -1 && openEnd !== -1,
    `${label}: expected well-formed opening tag for ${marker}`
  );
  return html.slice(openStart, openEnd + 1);
}

function extractSliceByTestId(
  html: string,
  testId: string,
  nextTestId?: string
): string {
  const marker = `data-testid="${testId}"`;
  const start = html.indexOf(marker);
  assert.ok(start !== -1, `Expected element with ${marker}`);
  const openStart = html.lastIndexOf('<', start);
  assert.ok(openStart !== -1, `Expected opening tag before ${marker}`);
  if (nextTestId) {
    const nextMarker = `data-testid="${nextTestId}"`;
    const nextIdx = html.indexOf(nextMarker, start + marker.length);
    if (nextIdx !== -1) {
      const nextOpen = html.lastIndexOf('<', nextIdx);
      return html.slice(openStart, nextOpen);
    }
  }
  return html.slice(openStart);
}

describe('/deals screen-only CSS containment regression guards (DOS/Rate#3950)', () => {
  it('scopes all containment rules strictly inside @media screen and calibrates deferred card sizing', () => {
    const rawCss = readFileSync(workspaceCssPath, 'utf8');
    const uncommentedCss = stripCssComments(rawCss);

    assert.match(
      uncommentedCss,
      /@layer\s+components\s*\{/,
      'DealFinderWorkspace.module.css must wrap containment rules in @layer components'
    );

    const baseScreenBlocks = collectMediaBlocks(
      uncommentedCss,
      /@media\s+screen\s*\{/
    );
    const wideScreenBlocks = collectMediaBlocks(
      uncommentedCss,
      /@media\s+screen\s+and\s+\(min-width:\s*640px\)\s*\{/
    );
    assert.ok(
      baseScreenBlocks.length >= 1,
      'DealFinderWorkspace.module.css must declare a base @media screen block'
    );
    assert.ok(
      wideScreenBlocks.length >= 1,
      'DealFinderWorkspace.module.css must declare a @media screen and (min-width: 640px) block'
    );

    // Strip all @media screen blocks and confirm zero containment properties leak outside (keeps @media print intact).
    let nonScreenCss = uncommentedCss;
    for (const block of [...baseScreenBlocks, ...wideScreenBlocks]) {
      nonScreenCss = nonScreenCss.replace(block, '');
    }
    assert.doesNotMatch(
      nonScreenCss,
      /\b(?:contain|content-visibility|contain-intrinsic-block-size|overflow-clip-margin)\s*:/,
      'No CSS containment declaration may leak outside @media screen'
    );

    const normalizedBase = normalizeCssWhitespace(baseScreenBlocks.join('\n'));
    const normalizedWide = normalizeCssWhitespace(wideScreenBlocks.join('\n'));

    assert.match(
      normalizedBase,
      /\.radarList,\.radarItem,\.radarSpreadSection,\.radarSpreadItem,\.rankedGrid,\.rankedCard\{contain:layout style;?\}/,
      'Deal Radar sub-blocks and ranked deal containers must apply contain: layout style inside @media screen'
    );
    const deferredSelectorIdx = normalizedBase.indexOf('.rankedCardDeferred{');
    assert.ok(
      deferredSelectorIdx !== -1,
      'Base @media screen block must declare .rankedCardDeferred'
    );
    const deferredBaseBody = extractBalancedBlock(
      normalizedBase,
      normalizedBase.indexOf('{', deferredSelectorIdx)
    );
    for (const expectedDecl of [
      'content-visibility:auto;',
      'contain-intrinsic-block-size:300px;',
      'contain-intrinsic-block-size:auto 300px;',
      'overflow-clip-margin:6px',
    ]) {
      assert.ok(
        deferredBaseBody.includes(expectedDecl),
        `.rankedCardDeferred must declare ${expectedDecl}`
      );
    }
    const baseWithoutDeferred = normalizedBase.replace(deferredBaseBody, '{}');
    assert.equal(
      baseWithoutDeferred.includes('content-visibility:auto'),
      false,
      'Above-fold containers and Deal Radar sub-blocks must never apply content-visibility: auto'
    );
    assert.match(
      normalizedWide,
      /\.rankedCardDeferred\{contain-intrinsic-block-size:240px;contain-intrinsic-block-size:auto 240px;?\}/,
      '.rankedCardDeferred must calibrate sm/desktop intrinsic block size to 240px inside @media screen and (min-width: 640px)'
    );
  });

  it('wires Deal Radar and ranked card containment classes safely across vi, en, and cs without touching popover ancestors', () => {
    const products = buildProducts(8);

    for (const locale of LOCALES) {
      const html = renderWorkspace(locale, {
        products,
        dealRadar: sampleDealRadar,
      });

      // Popover ancestors (Filter Card & outer Deal Radar Card) must stay free of containment classes.
      const radarCardTag = extractTagContaining(
        html,
        'data-testid="cross-platform-deal-radar"',
        `${locale} outer Deal Radar card`
      );
      assert.doesNotMatch(
        radarCardTag,
        /\b(?:radarList|radarItem|radarSpreadSection|radarSpreadItem|rankedGrid|rankedCard|rankedCardDeferred)\b/,
        `${locale}: outer Deal Radar card (ancestor of radar-export-menu DropdownMenu) must never carry containment classes`
      );

      // Filter card is the first Card before deals-export-menu.
      const exportMenuIdx = html.indexOf('data-testid="deals-export-menu"');
      assert.ok(exportMenuIdx !== -1, `${locale}: expected deals-export-menu`);
      const beforeFilterDropdown = html.slice(0, exportMenuIdx);
      assert.doesNotMatch(
        beforeFilterDropdown,
        /\b(?:radarList|radarItem|radarSpreadSection|radarSpreadItem|rankedGrid|rankedCard|rankedCardDeferred)\b/,
        `${locale}: Filter card ancestor of deals-export-menu must never carry containment classes`
      );

      // Deal Radar sub-blocks receive layout+style containment only.
      const radarLists = extractTags(html, 'ul').filter((tag) =>
        /\brate-radar-list\b/.test(tag)
      );
      assert.equal(
        radarLists.length,
        2,
        `${locale}: expected genuine deals and fake-sale trap radar lists`
      );
      for (const listTag of radarLists) {
        assert.match(
          listTag,
          /\bradarList\b/,
          `${locale}: radar list must apply radarList class`
        );
        assert.doesNotMatch(
          listTag,
          /\brankedCardDeferred\b/,
          `${locale}: radar list must never apply deferred content-visibility`
        );
      }

      const radarItems = extractTags(html, 'li').filter((tag) =>
        /\bradarItem\b/.test(tag)
      );
      assert.equal(
        radarItems.length,
        3,
        `${locale}: expected 2 genuine + 1 trap radar items with radarItem class`
      );

      const spreadSectionTag = extractTagContaining(
        html,
        'data-testid="deals-price-spread-leaders"',
        `${locale} price spread section`
      );
      assert.match(
        spreadSectionTag,
        /\bradarSpreadSection\b/,
        `${locale}: price spread section must apply radarSpreadSection`
      );
      assert.doesNotMatch(
        spreadSectionTag,
        /\brankedCardDeferred\b/,
        `${locale}: price spread section must never apply deferred content-visibility`
      );

      const spreadItemTag = extractTagContaining(
        html,
        'rate-radar-spread-item',
        `${locale} spread item`
      );
      assert.match(
        spreadItemTag,
        /\bradarSpreadItem\b/,
        `${locale}: spread item must apply radarSpreadItem`
      );

      // Ranked deals grid and cards: index < 4 get rankedCard only; index >= 4 get rankedCard + rankedCardDeferred.
      const rankedGridTag = extractTagContaining(
        html,
        'id="rate-ranked-deals"',
        `${locale} ranked deals grid`
      );
      assert.match(
        rankedGridTag,
        /\brankedGrid\b/,
        `${locale}: #rate-ranked-deals must apply rankedGrid`
      );

      for (let rank = 1; rank <= products.length; rank += 1) {
        const cardTag = extractTagContaining(
          html,
          `data-testid="deals-ranked-card-${rank}"`,
          `${locale} ranked card #${rank}`
        );
        assert.match(
          cardTag,
          /\brankedCard\b/,
          `${locale}: ranked card #${rank} must apply rankedCard`
        );
        if (rank <= 4) {
          assert.doesNotMatch(
            cardTag,
            /\brankedCardDeferred\b/,
            `${locale}: above-fold ranked card #${rank} (index < 4) must not apply rankedCardDeferred`
          );
        } else {
          assert.match(
            cardTag,
            /\brankedCardDeferred\b/,
            `${locale}: below-fold ranked card #${rank} (index >= 4) must apply rankedCardDeferred`
          );
        }
      }
    }
  });

  it('never defers a ranked card promoted as the single eager LCP spotlight thumbnail when Deal Radar is absent', () => {
    // Cards 0..3 have empty thumbnails; card index 4 (rank #5) is promoted to eager + fetchPriority="high".
    const products = buildProducts(8, { emptyThumbBeforeIndex: 4 });
    const html = renderWorkspace('vi', {
      products,
      dealRadar: null,
    });

    const highImgs = extractTags(html, 'img').filter((tag) =>
      /\bfetchpriority="high"/i.test(tag)
    );
    assert.equal(
      highImgs.length,
      1,
      'Exactly one spotlight thumbnail must emit fetchPriority="high"'
    );
    assert.match(
      highImgs[0]!,
      /ranked-5\.webp/,
      'Rank #5 must be promoted as the single eager spotlight thumbnail'
    );

    const rank5Tag = extractTagContaining(
      html,
      'data-testid="deals-ranked-card-5"',
      'rank #5 LCP spotlight card'
    );
    assert.match(rank5Tag, /\brankedCard\b/);
    assert.doesNotMatch(
      rank5Tag,
      /\brankedCardDeferred\b/,
      'Ranked card promoted to eager LCP spotlight must not receive content-visibility: auto'
    );

    const rank6Tag = extractTagContaining(
      html,
      'data-testid="deals-ranked-card-6"',
      'rank #6 below-fold card'
    );
    assert.match(rank6Tag, /\brankedCard\b/);
    assert.match(
      rank6Tag,
      /\brankedCardDeferred\b/,
      'Subsequent below-fold ranked cards must still receive rankedCardDeferred'
    );
  });

  it('preserves PR #3936 single-eager spotlight ThumbImage, PR #3913 CLS classes, 5-star ratings, and buyer-before-expert ordering across vi, en, and cs', () => {
    const products = buildProducts(8);

    for (const locale of LOCALES) {
      const html = renderWorkspace(locale, {
        products,
        dealRadar: sampleDealRadar,
      });

      // PR #3936 single eager high-priority spotlight image remains intact.
      const allImgs = extractTags(html, 'img');
      const eagerImgs = allImgs.filter((tag) => /\bloading="eager"/i.test(tag));
      const highImgs = allImgs.filter((tag) =>
        /\bfetchpriority="high"/i.test(tag)
      );
      assert.equal(
        eagerImgs.length,
        1,
        `${locale}: exactly 1 ThumbImage must remain loading="eager"`
      );
      assert.equal(
        highImgs.length,
        1,
        `${locale}: exactly 1 ThumbImage must remain fetchPriority="high"`
      );

      // PR #3913 Linux font-swap CLS 0.000 classes remain intact.
      assert.ok(
        html.includes(
          'grid grid-cols-2 gap-[8px] sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5'
        ),
        `${locale}: radar store filter must preserve responsive fixed-column CSS grid`
      );
      assert.ok(
        html.includes(
          'rate-radar-item-meta mt-[2px] flex flex-col items-start gap-[2px]'
        ),
        `${locale}: radar item meta must preserve stacked column layout`
      );

      // 5-star-only rating rule (AGENTS.md 0.8): zero /10 or 10-point text.
      assert.doesNotMatch(
        html,
        /(?<![\d/.,])\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])|thang 10|out of 10|10-point/i,
        `${locale}: /deals must preserve 5-star-only ratings`
      );

      // Buyer StarRating must appear before ExpertStarRating on both above-fold (#1) and deferred (#5) cards.
      const starRatingMessages = localeCatalogs[locale].starRating as
        Record<string, string> | undefined;
      const expertText = starRatingMessages?.expertLabel ?? 'Expert';
      for (const [cardId, nextId] of [
        ['deals-ranked-card-1', 'deals-ranked-card-2'],
        ['deals-ranked-card-5', 'deals-ranked-card-6'],
      ] as const) {
        const cardSlice = extractSliceByTestId(html, cardId, nextId);
        const allStars = [...cardSlice.matchAll(/class="rate-stars(?:\s|")/g)];
        assert.equal(
          allStars.length,
          2,
          `${locale} ${cardId}: expected buyer and expert StarRating root elements`
        );
        const buyerStarsPos = allStars[0]!.index!;
        const expertStarsPos = allStars[1]!.index!;
        const expertWrapperPos = cardSlice.indexOf('class="rate-expert-stars"');
        assert.ok(
          expertWrapperPos !== -1,
          `${locale} ${cardId}: expected ExpertStarRating wrapper`
        );
        assert.ok(
          buyerStarsPos < expertWrapperPos && expertWrapperPos < expertStarsPos,
          `${locale} ${cardId}: buyer StarRating must render before ExpertStarRating`
        );
        const expertTextIdx = cardSlice.indexOf(expertText, expertWrapperPos);
        assert.ok(
          expertTextIdx > expertWrapperPos && expertTextIdx < expertStarsPos,
          `${locale} ${cardId}: Expert label ("${expertText}") must sit inside ExpertStarRating before expert stars`
        );
      }

      // Zero em-dashes or en-dashes in rendered HTML.
      assert.equal(
        /[\u2013\u2014]/.test(html),
        false,
        `${locale}: rendered HTML must contain zero em-dashes or en-dashes`
      );
    }
  });

  it('contains zero em-dashes, en-dashes, or HTML dash entities across all touched files', () => {
    for (const filePath of [
      workspacePath,
      workspaceCssPath,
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
