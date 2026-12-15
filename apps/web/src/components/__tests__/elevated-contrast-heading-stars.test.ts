import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { pickClientMessages } from '../../lib/client-messages';
import type { ExpertCitationItem } from '../../lib/expert-citations';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type OfferDiscountAnalysis,
  type ReviewItem,
  type UrlInspectionResult,
} from '../../lib/rate-domain';
import {
  expertScore10ToStars5,
  formatRatingAttr,
} from '../../lib/rating-display';
import type { JReviewsSectionProps } from '../reviews/JReviewsSection';
import type { WatchlistItem } from '../watchlist/watchlist-store';

// Stub CSS/SCSS module imports when rendering client/SSR components under node:test.
const extMap = (
  Module as unknown as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
  }
)._extensions;
if (extMap && !extMap['.css']) {
  extMap['.css'] = (mod) => {
    mod.exports = {};
  };
}

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_SRC_ROOT = join(TEST_DIR, '..', '..');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-elevated-contrast-heading-stars',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const LOCALE_CATALOGS: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

function readSrc(relPath: string): string {
  return readFileSync(join(WEB_SRC_ROOT, relPath), 'utf8');
}

function renderWithProviders(
  locale: Locale,
  routeKey: 'home' | 'inspect' | 'watchlist' | 'productDetail',
  node: React.ReactElement
): string {
  const scopedMessages = pickClientMessages(LOCALE_CATALOGS[locale], routeKey);
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: scopedMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        node
      )
    )
  );
}

/**
 * Matches any `text-fg-muted` / `text-fg-muted!` token (including variant
 * prefixes like `dark:` or `sm:`) while allowing only `placeholder:text-fg-muted!`
 * on surface inputs.
 */
const STANDALONE_TEXT_FG_MUTED_RE =
  /(?<!placeholder:)(?<![\w-])text-fg-muted!?(?![\w-])/;

/**
 * Extracts balanced `<div>...</div>` blocks whose opening tag matches
 * `openTagRe`, so assertions inspect text classes inside each specific elevated
 * container rather than matching across closing `</div>` boundaries.
 */
function extractDivBlocks(html: string, openTagRe: RegExp): string[] {
  const blocks: string[] = [];
  const flags = openTagRe.flags.includes('g')
    ? openTagRe.flags
    : `${openTagRe.flags}g`;
  const scanner = new RegExp(openTagRe.source, flags);
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(html)) !== null) {
    const start = match.index;
    let depth = 1;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = start + match[0].length;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRe.exec(html)) !== null) {
      if (tagMatch[0].startsWith('</')) {
        depth -= 1;
        if (depth === 0) {
          blocks.push(html.slice(start, tagMatch.index + tagMatch[0].length));
          break;
        }
      } else if (!tagMatch[0].endsWith('/>')) {
        depth += 1;
      }
    }
  }
  return blocks;
}

describe('DOS/Rate#4100 source guards (contrast, heading order, 5-star rounding)', () => {
  test('DeepInspectSsrFacade, DeepInspectWorkspace, and WatchlistWorkspace contain zero text-fg-muted tokens', () => {
    for (const relPath of [
      'components/inspect/DeepInspectSsrFacade.tsx',
      'components/inspect/DeepInspectWorkspace.tsx',
      'components/watchlist/WatchlistWorkspace.tsx',
    ] as const) {
      const src = readSrc(relPath);
      assert.equal(
        src.includes('text-fg-muted'),
        false,
        `${relPath} must use text-fg-secondary instead of text-fg-muted for WCAG AA contrast`
      );
    }
  });

  test('HeroInspectPanel contains zero non-placeholder text-fg-muted and uses semantic h2 instead of skipped h5', () => {
    const src = readSrc('components/home/HeroInspectPanel.tsx');
    assert.equal(
      STANDALONE_TEXT_FG_MUTED_RE.test(src),
      false,
      'HeroInspectPanel.tsx must not use standalone text-fg-muted outside input placeholder'
    );
    assert.equal(
      /<h5\b/i.test(src),
      false,
      'HeroInspectPanel.tsx must not render a skipped <h5> heading'
    );
    assert.match(
      src,
      /<h2\b[^>]*text-\[18px\]!\s+leading-\[1\.35\]!\s+font-bold!\s+text-fg-primary!/,
      'HeroInspectPanel.tsx unmatchedHeading must render semantic <h2> matching sibling branches with preserved visual typography'
    );
  });

  test('JReviewsSection uses expertScore10ToStars5 for expert citations matching JReviewsSsrFacade', () => {
    const sectionSrc = readSrc('components/reviews/JReviewsSection.tsx');
    const facadeSrc = readSrc('components/reviews/JReviewsSsrFacade.tsx');
    assert.equal(
      /citation\.normalizedScore10\s*\/\s*2\b/.test(sectionSrc),
      false,
      'JReviewsSection.tsx must not divide citation.normalizedScore10 directly by 2'
    );
    assert.match(
      sectionSrc,
      /value=\{expertScore10ToStars5\(\s*citation\.normalizedScore10\s*\)\}/,
      'JReviewsSection.tsx must pass expertScore10ToStars5(citation.normalizedScore10) to StarRating'
    );
    assert.match(
      facadeSrc,
      /value=\{expertScore10ToStars5\(\s*citation\.normalizedScore10\s*\)\}/,
      'JReviewsSsrFacade.tsx must stay aligned on expertScore10ToStars5(citation.normalizedScore10)'
    );
  });
});

describe('DOS/Rate#4100 SSR rendering parity across vi/en/cs', () => {
  test('DeepInspectSsrFacade and DeepInspectWorkspace render text-fg-secondary on elevated price verdict cards and zero-price cells', async () => {
    const [
      { default: DeepInspectSsrFacade },
      { default: DeepInspectWorkspace },
    ] = await Promise.all([
      import('../inspect/DeepInspectSsrFacade'),
      import('../inspect/DeepInspectWorkspace'),
    ]);

    const zeroPriceOffer = {
      id: 'offer-zero',
      platform: 'shopee',
      title: 'Zero Price Fallback Listing',
      price_current: 0,
      price_original: null,
      stock: 0,
      rating_star: 4.7,
      rating_count: 10,
      url: 'https://shopee.vn/item-i.88201679.10001',
      availability: 'out_of_stock',
      merchant: {
        id: 'merchant-zero',
        name: 'Zero Price Shop',
        platform: 'shopee',
        is_official: true,
        rating_star: 4.7,
        follower_count: 1000,
        location: 'VN',
        risk_score: 10,
        dosafe_risk_score: 10,
        review_risk_score: 12,
        review_risk_breakdown: { total_reviews: 20 },
      },
    } as unknown as MerchantOffer;

    const zeroPriceInspection: UrlInspectionResult = {
      query: 'https://shopee.vn/item-i.88201679.10001',
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery(
        'https://shopee.vn/item-i.88201679.10001'
      ),
      masterProduct: {
        id: 'p-zero',
        slug: 'iphone-16-128gb',
        name: 'iPhone 16 128GB',
        brand: 'Apple',
        model: 'iPhone 16',
        min_price: 0,
        max_price: 0,
        images: [],
        metadata: { category_slug: 'smartphones' },
      } as unknown as UrlInspectionResult['masterProduct'],
      matchedOffer: zeroPriceOffer,
      allOffers: [zeroPriceOffer],
      discountAnalysis: null,
      priceHistory: {
        lowestEverPrice: 0,
        highestEverPrice: 0,
        averagePrice: 0,
        observationCount: 0,
        points: [],
      } as unknown as UrlInspectionResult['priceHistory'],
      reviewSummary: {
        total_analyzed: 0,
        authentic_count: 0,
        suspicious_count: 0,
        authentic_pct: 0,
      } as unknown as UrlInspectionResult['reviewSummary'],
      merchantProfile:
        zeroPriceOffer.merchant as unknown as UrlInspectionResult['merchantProfile'],
      suggestions: [],
    };

    for (const locale of LOCALES) {
      const ssrHtml = renderWithProviders(
        locale,
        'inspect',
        React.createElement(DeepInspectSsrFacade, {
          initialQuery: zeroPriceInspection.query,
          initialInspection: zeroPriceInspection,
          locale,
        })
      );
      const workspaceHtml = renderWithProviders(
        locale,
        'inspect',
        React.createElement(DeepInspectWorkspace, {
          initialQuery: zeroPriceInspection.query,
          initialInspection: zeroPriceInspection,
        })
      );

      for (const [label, html] of [
        ['DeepInspectSsrFacade', ssrHtml],
        ['DeepInspectWorkspace', workspaceHtml],
      ] as const) {
        assert.equal(
          STANDALONE_TEXT_FG_MUTED_RE.test(html),
          false,
          `${locale} ${label} must not emit standalone low-contrast text-fg-muted`
        );
        const verdictCards = extractDivBlocks(
          html,
          /<div\b[^>]*class="[^"]*\bh-full\b[^"]*\bbg-elevated\b[^"]*\bp-\[14px\][^"]*"[^>]*>/
        );
        assert.equal(
          verdictCards.length,
          4,
          `${locale} ${label} must render 4 bg-elevated price verdict cards`
        );
        for (const [idx, cardHtml] of verdictCards.entries()) {
          assert.equal(
            cardHtml.includes('text-fg-muted'),
            false,
            `${locale} ${label} verdict card #${idx + 1} must not contain text-fg-muted`
          );
          assert.match(
            cardHtml,
            /\btext-fg-secondary\b/,
            `${locale} ${label} verdict card #${idx + 1} must render text-fg-secondary`
          );
        }
      }
    }
  });

  test('WatchlistWorkspace renders text-fg-secondary in saved-date metadata and elevated price comparison cards', async () => {
    const { default: WatchlistWorkspace } =
      await import('../watchlist/WatchlistWorkspace');

    const catalogProducts: MasterProduct[] = [
      {
        id: 'p-1',
        slug: 'apple-iphone-16',
        name: 'iPhone 16 128GB',
        brand: 'Apple',
        model: 'iPhone 16',
        min_price: 20_000_000,
        max_price: 20_000_000,
        merchant_count: 3,
        average_rating: 4.8,
        user_rating_weighted: 4.8,
        expert_rating: 8.8,
        total_reviews: 42,
        images: [],
        metadata: { category_slug: 'smartphones' },
      } as unknown as MasterProduct,
    ];

    const watchedItems: WatchlistItem[] = [
      {
        slug: 'apple-iphone-16',
        name: 'iPhone 16 128GB',
        brand: 'Apple',
        categoryPath: '/smartphones',
        thumbnail: null,
        priceWhenAdded: 20_000_000,
        targetPrice: 19_000_000,
        addedAt: '2026-12-01T00:00:00.000Z',
        currency: 'VND',
      },
    ];

    for (const locale of LOCALES) {
      const html = renderWithProviders(
        locale,
        'watchlist',
        React.createElement(WatchlistWorkspace, {
          catalogProducts,
          locale,
          initialItems: watchedItems,
        })
      );

      assert.equal(
        STANDALONE_TEXT_FG_MUTED_RE.test(html),
        false,
        `${locale} WatchlistWorkspace must not emit standalone text-fg-muted on cards or metadata`
      );
      const priceGridCards = extractDivBlocks(
        html,
        /<div\b[^>]*class="[^"]*\bbg-elevated\b[^"]*\btext-center[^"]*"[^>]*>/
      );
      assert.equal(
        priceGridCards.length,
        2,
        `${locale} WatchlistWorkspace must render 2 bg-elevated price comparison cards`
      );
      for (const [idx, cardHtml] of priceGridCards.entries()) {
        assert.equal(
          cardHtml.includes('text-fg-muted'),
          false,
          `${locale} WatchlistWorkspace elevated card #${idx + 1} must not contain text-fg-muted`
        );
        assert.match(
          cardHtml,
          /\btext-fg-secondary\b/,
          `${locale} WatchlistWorkspace elevated card #${idx + 1} must render text-fg-secondary`
        );
      }
    }
  });

  test('HeroInspectPanel renders text-fg-secondary in elevated card/result blocks and semantic h2 for unmatchedHeading', async () => {
    const { default: HeroInspectPanel } =
      await import('../home/HeroInspectPanel');

    const baseResult: UrlInspectionResult = {
      query: 'https://shopee.vn/item-i.88201679.27110898667',
      matchedType: 'product_listing',
      parsedUrl: parseEcommerceUrlOrQuery(
        'https://shopee.vn/item-i.88201679.27110898667'
      ),
      masterProduct: {
        id: 'p-1',
        slug: 'iphone-16-128gb',
        name: 'iPhone 16 128GB',
        brand: 'Apple',
        model: 'iPhone 16',
        min_price: 0,
        images: [],
        metadata: { category_slug: 'smartphones' },
      } as unknown as UrlInspectionResult['masterProduct'],
      matchedOffer: null,
      allOffers: [],
      discountAnalysis: {
        product_id: 'o-1',
        merchant_name: 'Apple Flagship Store',
        platform: 'shopee',
        price_current: 20_990_000,
        price_original: 24_990_000,
        claimed_discount_pct: 16,
        real_discount_vs_median_pct: 10,
        historical_min_price: 19_990_000,
        historical_max_price: 24_990_000,
        historical_median_price: 22_990_000,
        observation_count: 10,
        verdict: 'genuine_deal',
        badge_label: 'Genuine deal',
        explanation: 'Below 60-day median',
      } as OfferDiscountAnalysis,
      priceHistory: {
        lowestEverPrice: 0,
        highestEverPrice: 0,
        averagePrice: 0,
        observationCount: 0,
        points: [],
      } as unknown as UrlInspectionResult['priceHistory'],
      reviewSummary: {
        total_analyzed: 42,
        authentic_count: 39,
        suspicious_count: 3,
        authentic_pct: 92.9,
      } as unknown as UrlInspectionResult['reviewSummary'],
      merchantProfile: {
        id: 'm-1',
        name: 'Apple Flagship Store',
        platform: 'shopee',
        is_official: true,
        trust_score: 94,
        risk_score: 6,
        dosafe_risk_score: 6,
        review_risk_score: 8,
        product_count: 12,
      } as unknown as UrlInspectionResult['merchantProfile'],
      suggestions: [],
    };

    for (const locale of LOCALES) {
      const matchedHtml = renderWithProviders(
        locale,
        'home',
        React.createElement(HeroInspectPanel, {
          initialInspectResult: baseResult,
        })
      );
      const merchantOnlyHtml = renderWithProviders(
        locale,
        'home',
        React.createElement(HeroInspectPanel, {
          initialInspectResult: {
            ...baseResult,
            masterProduct: null,
          },
        })
      );
      const unmatchedHtml = renderWithProviders(
        locale,
        'home',
        React.createElement(HeroInspectPanel, {
          initialInspectResult: {
            ...baseResult,
            masterProduct: null,
            merchantProfile: null,
          },
        })
      );

      for (const [label, html] of [
        ['matched', matchedHtml],
        ['merchantOnly', merchantOnlyHtml],
        ['unmatched', unmatchedHtml],
      ] as const) {
        assert.equal(
          STANDALONE_TEXT_FG_MUTED_RE.test(html),
          false,
          `${locale} HeroInspectPanel(${label}) must not emit standalone text-fg-muted`
        );
      }

      const elevatedCards = extractDivBlocks(
        matchedHtml,
        /<div\b[^>]*data-slot="card"[^>]*class="[^"]*\bbg-elevated\b[^"]*"[^>]*>/
      );
      assert.equal(
        elevatedCards.length,
        1,
        `${locale} HeroInspectPanel(matched) must render the elevated summary Card`
      );
      assert.equal(
        elevatedCards[0]!.includes('text-fg-muted'),
        false,
        `${locale} HeroInspectPanel(matched) elevated Card must not contain text-fg-muted`
      );
      assert.match(
        elevatedCards[0]!,
        /\btext-fg-secondary\b/,
        `${locale} HeroInspectPanel(matched) elevated Card must render text-fg-secondary`
      );
      assert.equal(
        /<h[3-6]\b/i.test(unmatchedHtml),
        false,
        `${locale} HeroInspectPanel(unmatched) must not skip heading levels (no h3-h6)`
      );
      assert.match(
        unmatchedHtml,
        /<h2\b[^>]*text-\[18px\]!\s+leading-\[1\.35\]!\s+font-bold!\s+text-fg-primary!/,
        `${locale} HeroInspectPanel(unmatched) must render semantic <h2> matching sibling branches with preserved visual scale`
      );
    }
  });

  test('JReviewsSection and JReviewsSsrFacade match expertScore10ToStars5 rounding, zero /10 leakage, and user-before-expert order across vi/en/cs', async () => {
    const [{ default: JReviewsSection }, { default: JReviewsSsrFacade }] =
      await Promise.all([
        import('../reviews/JReviewsSection'),
        import('../reviews/JReviewsSsrFacade'),
      ]);

    const citations: ExpertCitationItem[] = [
      {
        id: 'cit-midpoint',
        sourceSlug: 'gsmarena',
        sourceName: 'GSMArena',
        sourceDomain: 'gsmarena.com',
        sourceKind: 'editorial_publication',
        sourceUrl: 'https://www.gsmarena.com/example-review.php',
        rawScore: 8.7,
        rawScaleMax: 10,
        normalizedScore5: 4.35,
        normalizedScore10: 8.7, // 8.7 / 2 = 4.35 -> half-up single rounding to 4.4
        testedVariantNote: '128GB',
        publishedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'cit-high',
        sourceSlug: 'notebookcheck',
        sourceName: 'Notebookcheck',
        sourceDomain: 'notebookcheck.net',
        sourceKind: 'lab_benchmark',
        sourceUrl: 'https://www.notebookcheck.net/example-review.html',
        rawScore: 9.5,
        rawScaleMax: 10,
        normalizedScore5: 4.75,
        normalizedScore10: 9.5, // 9.5 / 2 = 4.75 -> half-up single rounding to 4.8
        testedVariantNote: '128GB',
        publishedAt: '2026-11-01T00:00:00Z',
      },
      {
        id: 'cit-sub-threshold',
        sourceSlug: 'tinhte',
        sourceName: 'TinhTe Lab',
        sourceDomain: 'tinhte.vn',
        sourceKind: 'editorial_publication',
        sourceUrl: 'https://tinhte.vn/thread/example-review.123/',
        rawScore: 0.05,
        rawScaleMax: 10,
        normalizedScore5: 0.025,
        normalizedScore10: 0.05, // expertScore10ToStars5(0.05) -> null (empty state); raw / 2 would render 0.0
        testedVariantNote: '128GB',
        publishedAt: '2026-11-02T00:00:00Z',
      },
    ];

    const reviews: ReviewItem[] = [
      {
        id: 'rev-1',
        author_name: 'Buyer One',
        rating_star: 5,
        comment: 'Battery lasts all day and display is bright.',
        variation: '128GB',
        created_at: '2026-11-15T00:00:00Z',
        reviewer_type: 'user',
        upvotes: 4,
        downvotes: 0,
        report_count: 0,
        helpfulness_weight: 1.2,
        include_in_rating: true,
        criteria_ratings: { display: 4.8, battery: 4.6 },
        verdict: 'authentic',
        fake_probability: 0.02,
        flag_category: 'authentic',
        reason: null,
        signals: null,
        images: [],
      },
    ];

    const sharedProps: JReviewsSectionProps = {
      masterProductId: 'mp-1',
      categorySlug: 'smartphones' as const,
      reviewCategorySlug: 'smartphones',
      productSlug: 'iphone-16-128gb',
      productName: 'iPhone 16 128GB',
      averageRating: 4.8,
      userRatingWeighted: 4.8,
      ratingScore: 4.8,
      expertRating: 4.4,
      expertReviewSummary: 'Strong battery life and reliable main camera.',
      expertCitations: citations,
      authenticReviewCount: 1,
      ignoredReviewCount: 0,
      reviews,
      summary: {
        total_analyzed: 1,
        authentic_pct: 100,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: ['Long battery life'],
        cons: ['Premium price'],
        ai_summary: 'Buyers praise battery life and display clarity.',
      },
    };

    const expectedGsmStars = expertScore10ToStars5(8.7);
    const expectedNbcStars = expertScore10ToStars5(9.5);
    assert.equal(expectedGsmStars, 4.4);
    assert.equal(expectedNbcStars, 4.8);
    assert.equal(expertScore10ToStars5(0.05), null);

    for (const locale of LOCALES) {
      const sectionHtml = renderWithProviders(
        locale,
        'productDetail',
        React.createElement(JReviewsSection, sharedProps)
      );
      const facadeHtml = renderWithProviders(
        locale,
        'productDetail',
        React.createElement(JReviewsSsrFacade, sharedProps)
      );

      const expectedGsmAttr = formatRatingAttr(expectedGsmStars, locale);
      const expectedNbcAttr = formatRatingAttr(expectedNbcStars, locale);

      for (const [label, html] of [
        ['JReviewsSection', sectionHtml],
        ['JReviewsSsrFacade', facadeHtml],
      ] as const) {
        assert.doesNotMatch(
          html,
          /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/,
          `${locale} ${label} must never leak /10 expert scores`
        );

        const buyerIdx = html.indexOf('data-testid="review-summary-buyer"');
        const expertIdx = html.indexOf('data-testid="review-summary-expert"');
        assert.ok(
          buyerIdx >= 0 && expertIdx >= 0,
          `${locale} ${label} must render buyer and expert blocks`
        );
        assert.ok(
          buyerIdx < expertIdx,
          `${locale} ${label} must keep user-before-expert ordering`
        );

        const gsmRowMatch = html.match(
          /data-testid="expert-citation-row-gsmarena"[\s\S]*?<\/li>/
        );
        const nbcRowMatch = html.match(
          /data-testid="expert-citation-row-notebookcheck"[\s\S]*?<\/li>/
        );
        assert.ok(
          gsmRowMatch,
          `${locale} ${label} must render gsmarena citation row`
        );
        assert.ok(
          nbcRowMatch,
          `${locale} ${label} must render notebookcheck citation row`
        );
        assert.ok(
          gsmRowMatch[0].includes(`data-rating="${expectedGsmAttr}"`),
          `${locale} ${label} gsmarena citation must render data-rating="${expectedGsmAttr}"`
        );
        assert.ok(
          nbcRowMatch[0].includes(`data-rating="${expectedNbcAttr}"`),
          `${locale} ${label} notebookcheck citation must render data-rating="${expectedNbcAttr}"`
        );
        const subThresholdRowMatch = html.match(
          /data-testid="expert-citation-row-tinhte"[\s\S]*?<\/li>/
        );
        assert.ok(
          subThresholdRowMatch,
          `${locale} ${label} must render sub-threshold citation row`
        );
        assert.equal(
          subThresholdRowMatch[0].includes('data-rating='),
          false,
          `${locale} ${label} sub-threshold citation (0.05/10) must render empty state via expertScore10ToStars5 instead of 0.0 stars`
        );
      }
    }
  });
});
