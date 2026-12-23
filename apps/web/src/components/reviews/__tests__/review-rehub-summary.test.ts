import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/rate-domain';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';
import JReviewsSsrFacade from '../JReviewsSsrFacade';

type Locale = 'vi' | 'en';
const LOCALES: readonly Locale[] = ['vi', 'en'];

function makeReview(
  id: string,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id,
    author_name: 'Reviewer',
    rating_star: 5,
    comment: 'Great display quality, solid battery life, and smooth daily use.',
    variation: '256GB',
    created_at: '2026-11-20T10:00:00Z',
    reviewer_type: 'user',
    upvotes: 3,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.5,
    include_in_rating: true,
    criteria_ratings: {
      display: 4.8,
      battery: 4.0,
      camera: 3.2,
    },
    verdict: 'authentic',
    fake_probability: 0.04,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    images: [],
    ...overrides,
  };
}

function renderSummary(
  locale: Locale,
  overrides: Partial<JReviewsSectionProps> = {},
  Component: React.ComponentType<JReviewsSectionProps> = JReviewsSection
): string {
  const full = locale === 'en' ? enMessages : viMessages;
  const messages = pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  );
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: typeof messages;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const props: JReviewsSectionProps = {
    masterProductId: '22222222-2222-4222-8222-222222223428',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'iphone-16-pro-max-256gb',
    productName: 'iPhone 16 Pro Max 256GB',
    averageRating: 4.6,
    userRatingWeighted: 4.6,
    ratingScore: 4.6,
    expertRating: 4.1, // 8.2 / 10 stored
    expertReviewSummary: 'Lab testing confirms strong OLED brightness.',
    expertCitations: [
      {
        id: 'cit-rtings',
        sourceSlug: 'rtings',
        sourceName: 'RTINGS.com',
        sourceDomain: 'rtings.com',
        sourceKind: 'lab_benchmark',
        sourceUrl: 'https://www.rtings.com/phone/reviews/apple/iphone-16-pro',
        rawScore: 8.2,
        rawScaleMax: 10,
        normalizedScore5: 4.1,
        normalizedScore10: 8.2,
        testedVariantNote: '256GB',
        publishedAt: '2026-08-15T00:00:00Z',
      },
    ],
    authenticReviewCount: 3,
    ignoredReviewCount: 1,
    reviews: [
      makeReview('11111111-1111-4111-8111-111111111101'),
      makeReview('11111111-1111-4111-8111-111111111102', { rating_star: 4 }),
      makeReview('11111111-1111-4111-8111-111111111103'),
    ],
    summary: {
      total_analyzed: 4,
      authentic_pct: 75,
      suspicious_pct: 15,
      fake_pct: 10,
      pros: ['Bright OLED display', 'All-day battery'],
      cons: ['Premium pricing'],
      ai_summary: 'Buyers praise the screen and endurance.',
    },
    ...overrides,
  };

  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(Component, props)
    )
  );
}

describe('ReHub dual review summary breakdown (#3428)', () => {
  test('renders overall tile, dual User vs Expert score grid, slim criteria bars, and unboxed Pros/Cons across locales', () => {
    for (const locale of LOCALES) {
      const html = renderSummary(locale);

      assert.ok(
        html.includes('rate-rehub-total-tile'),
        `${locale}: renders compact overall score tile`
      );
      assert.ok(
        html.includes('data-testid="review-summary-meta-bar"'),
        `${locale}: preserves inline review-summary-meta-bar`
      );
      assert.match(
        html,
        /class="[^"]*rate-rehub-dual-grid[^"]*is-dual[^"]*"[^>]*data-testid="review-dual-score-grid"/,
        `${locale}: renders 2-column review-dual-score-grid when expert data exists`
      );
      assert.match(
        html,
        /data-testid="review-summary-buyer"[\s\S]*?rate-rehub-col-head is-user[\s\S]*?data-testid="jreviews-user-score"[\s\S]*?data-testid="review-summary-expert"[\s\S]*?rate-rehub-col-head is-expert[\s\S]*?data-testid="jreviews-expert-score"[\s\S]*?data-testid="reviews-filter-bar"[\s\S]*?data-testid="expert-citations-list"/,
        `${locale}: renders User column left and Expert column right symmetrically, with expert citations below the filter bar`
      );

      // Slim 5px criteria bars with score-based tone classes and 5-star StarRating values.
      assert.ok(
        html.includes('rate-rehub-crit-bar'),
        `${locale}: renders slim criteria track bars`
      );
      assert.ok(
        html.includes('rate-rv-bar-fill is-high'),
        `${locale}: criterion >= 4.5 uses high tone`
      );
      assert.ok(
        html.includes('rate-rv-bar-fill is-mid'),
        `${locale}: criterion >= 3.8 uses mid tone`
      );
      assert.ok(
        html.includes('rate-rv-bar-fill is-low'),
        `${locale}: criterion < 3.8 uses low tone`
      );
      assert.match(
        html,
        /data-criterion-card="display"[\s\S]*?rate-stars rate-stars-sm/,
        `${locale}: criteria render StarRating on 5-star scale`
      );

      // AI verdict and unboxed 2-column Pros/Cons.
      assert.ok(
        html.includes('data-testid="review-ai-verdict"'),
        `${locale}: renders review-ai-verdict`
      );
      assert.ok(
        html.includes('class="rate-verdict-sign is-pro"'),
        `${locale}: renders pro circular marker`
      );
      assert.ok(
        html.includes('class="rate-verdict-sign is-con"'),
        `${locale}: renders con circular marker`
      );

      // Strict 5-star compliance: no /10 or 8.2 raw expert score.
      const visible = html
        .replace(/<svg[\s\S]*?<\/svg>/g, ' ')
        .replace(/<[^>]+>/g, ' ');
      assert.doesNotMatch(visible, /\d\s*\/\s*10\b/, `${locale}: no /10 scale`);
      assert.doesNotMatch(
        visible,
        /8[.,]2/,
        `${locale}: no raw 0-10 expert score`
      );
    }
  });

  test('expands User Score column full width when no expert data exists', () => {
    const html = renderSummary('en', {
      expertRating: null,
      expertReviewSummary: null,
      expertCitations: [],
    });

    assert.ok(
      html.includes('data-testid="review-dual-score-grid"'),
      'renders review-dual-score-grid'
    );
    assert.equal(
      html.includes('data-testid="review-summary-expert"'),
      false,
      'omits expert column when no expert data exists'
    );
    assert.ok(
      html.includes('data-testid="review-summary-buyer"'),
      'keeps buyer column when no expert data exists'
    );

    const gridMatch = html.match(
      /<div class="([^"]*rate-rehub-dual-grid[^"]*)" data-testid="review-dual-score-grid">/
    );
    assert.ok(gridMatch, 'dual grid wrapper exists');
    assert.equal(
      gridMatch[1]!.includes('is-dual'),
      false,
      'does not split into 2 columns when expert data is absent'
    );
    assert.equal(
      html.includes('rate-rv-criteria-grid is-single'),
      false,
      'criteria grid expands to multi-column when buyer column is full width'
    );
  });

  test('enforces zero-overlap CSS guards and stacked column headers in _product.scss (#4674)', () => {
    const productScss = readFileSync(
      new URL('../../../app/style/scss/_product.scss', import.meta.url),
      'utf8'
    );

    assert.match(
      productScss,
      /\.rate-rehub-col-head\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;[\s\S]*?align-items:\s*flex-start;[\s\S]*?gap:\s*0\.375rem;[\s\S]*?padding-bottom:\s*0\.625rem;/,
      '_product.scss stacks .rate-rehub-col-head consistently so buyer and expert underlines align horizontally'
    );

    assert.match(
      productScss,
      /\.rate-rv-crit-head\s*\{[\s\S]*?display:\s*flex;[\s\S]*?align-items:\s*center;[\s\S]*?justify-content:\s*space-between;[\s\S]*?gap:\s*0\.75rem;[\s\S]*?min-width:\s*0;[\s\S]*?>\s*:not\(\.rate-rv-crit-label\)\s*\{[\s\S]*?flex-shrink:\s*0;[\s\S]*?white-space:\s*nowrap;/,
      '_product.scss hardens .rate-rv-crit-head so label and right-hand star/value never overlap'
    );

    assert.match(
      productScss,
      /\.rate-rv-crit-label\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?flex:\s*1 1 auto;[\s\S]*?overflow-wrap:\s*break-word;/,
      '_product.scss allows .rate-rv-crit-label to wrap cleanly inside narrow containers'
    );
  });

  test('omits sm:grid-cols-2 inside split criteria columns and uses short "-" emptyLabel in SSR/client parity (#4674)', () => {
    for (const locale of LOCALES) {
      const overrides: Partial<JReviewsSectionProps> = {
        categorySlug: 'cafes',
        reviewCategorySlug: 'cafes',
        isAutomatedBenchmarkOnly: true,
        expertRating: 4.0,
        expertReviewSummary: null,
        expertCitations: [
          {
            id: 'cit-auto',
            sourceSlug: 'rate-automated-benchmark',
            sourceName: 'Rate Automated Benchmark',
            sourceDomain: 'rate.vn',
            sourceKind: 'public_telemetry',
            sourceUrl: 'https://rate.vn/methodology',
            rawScore: 8.0,
            rawScaleMax: 10,
            normalizedScore5: 4.0,
            normalizedScore10: 8.0,
            testedVariantNote: null,
            publishedAt: '2026-12-01T00:00:00Z',
          },
        ],
        expertCriteriaScores: { location: 8.4 },
        authenticReviewCount: 1,
        reviews: [
          makeReview('11111111-1111-4111-8111-111111111199', {
            criteria_ratings: { service_attitude: 5 },
          }),
        ],
      };

      for (const [surface, Component] of [
        ['JReviewsSection', JReviewsSection],
        ['JReviewsSsrFacade', JReviewsSsrFacade],
      ] as const) {
        const html = renderSummary(locale, overrides, Component);
        const criteriaGrids = [
          ...html.matchAll(/class="([^"]*rate-rv-criteria-grid[^"]*)"/g),
        ].map((m) => m[1]!);

        assert.equal(
          criteriaGrids.length,
          2,
          `${locale} ${surface}: renders both buyer and automated-benchmark criteria grids`
        );
        for (const cls of criteriaGrids) {
          assert.equal(
            cls.includes('sm:grid-cols-2'),
            false,
            `${locale} ${surface}: split criteria grid must not use sm:grid-cols-2 (${cls})`
          );
          assert.ok(
            cls.includes('grid-cols-1') && cls.includes('gap-y-[8px]'),
            `${locale} ${surface}: split criteria grid uses single-column stack (${cls})`
          );
        }

        // Individual unrated criteria rows use short "-" instead of verbose "Chưa có đánh giá" / "Not rated yet"
        const buyerCritMatch = html.match(
          /data-testid="review-criteria"[\s\S]*?(?=data-testid="review-summary-expert")/
        );
        assert.ok(
          buyerCritMatch,
          `${locale} ${surface}: renders buyer criteria`
        );
        assert.ok(
          buyerCritMatch[0].includes('is-empty">-</span>'),
          `${locale} ${surface}: unrated criterion row renders short "-"`
        );
        assert.equal(
          buyerCritMatch[0].includes('Chưa có đánh giá') ||
            buyerCritMatch[0].includes('Not rated yet'),
          false,
          `${locale} ${surface}: unrated criterion row must not repeat verbose empty label`
        );
      }
    }
  });

  test('hides empty ghost criteria bars when 0 user reviews while keeping objective automated-benchmark criteria intact (#4674)', () => {
    const expectedEmpty: Record<Locale, string> = {
      vi: viMessages.reviews.summaryEmpty,
      en: enMessages.reviews.summaryEmpty,
    };

    for (const locale of LOCALES) {
      const overrides: Partial<JReviewsSectionProps> = {
        categorySlug: 'cafes',
        reviewCategorySlug: 'cafes',
        averageRating: 0,
        userRatingWeighted: null,
        ratingScore: null,
        isAutomatedBenchmarkOnly: true,
        expertRating: 4.0,
        expertReviewSummary: null,
        expertCitations: [
          {
            id: 'cit-auto-empty',
            sourceSlug: 'rate-automated-benchmark',
            sourceName: 'Rate Automated Benchmark',
            sourceDomain: 'rate.vn',
            sourceKind: 'public_telemetry',
            sourceUrl: 'https://rate.vn/methodology',
            rawScore: 8.0,
            rawScaleMax: 10,
            normalizedScore5: 4.0,
            normalizedScore10: 8.0,
            testedVariantNote: null,
            publishedAt: '2026-12-01T00:00:00Z',
          },
        ],
        expertCriteriaScores: { location: 8.4 },
        authenticReviewCount: 0,
        ignoredReviewCount: 0,
        reviews: [],
        starCounts: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0, total: 0 },
      };

      for (const [surface, Component] of [
        ['JReviewsSection', JReviewsSection],
        ['JReviewsSsrFacade', JReviewsSsrFacade],
      ] as const) {
        const html = renderSummary(locale, overrides, Component);

        assert.equal(
          html.includes('data-testid="review-criteria"'),
          false,
          `${locale} ${surface}: hides empty ghost buyer criteria bars when all scores are null`
        );
        assert.ok(
          html.includes('data-testid="review-buyer-criteria-empty"'),
          `${locale} ${surface}: renders clean muted empty-state message in buyer column`
        );
        assert.ok(
          html.includes(expectedEmpty[locale]),
          `${locale} ${surface}: renders localized summaryEmpty copy`
        );
        assert.ok(
          html.includes('data-testid="automated-benchmark-objective-criteria"'),
          `${locale} ${surface}: keeps automated-benchmark objective criteria in right column intact`
        );
        assert.equal(
          html.includes('data-testid="review-star-histogram"'),
          false,
          `${locale} ${surface}: omits star histogram when 0 user reviews`
        );
      }
    }
  });

  test('preserves interactive product-points criteria filter buttons when reviews lack per-criterion scores (#4674)', () => {
    for (const [surface, Component] of [
      ['JReviewsSection', JReviewsSection],
      ['JReviewsSsrFacade', JReviewsSsrFacade],
    ] as const) {
      const html = renderSummary(
        'en',
        {
          averageRating: 0,
          userRatingWeighted: null,
          ratingScore: null,
          authenticReviewCount: 0,
          ignoredReviewCount: 0,
          reviews: [],
          starCounts: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0, total: 0 },
          productPoints: [
            {
              id: 'pt-cam-1',
              criterion_key: 'camera',
              kind: 'pro',
              label: 'Sharp telephoto zoom',
              support: 4,
              reviewer_count: 12,
              has_expert: false,
              method: 'ai',
              updated_at: '2026-12-01T00:00:00Z',
            },
          ],
          productPointsReviewCount: 12,
        },
        Component
      );

      assert.ok(
        html.includes('data-testid="jreviews-criterion-camera"'),
        `${surface}: keeps product-points criterion filter button even when criterion score is null`
      );
      assert.equal(
        html.includes('data-testid="review-buyer-criteria-empty"'),
        false,
        `${surface}: does not replace product-points filter buttons with empty state`
      );
    }
  });

  test('omits ghost criteria bars without printing summaryEmpty when buyer star reviews exist without criteria_ratings (#4674)', () => {
    for (const locale of LOCALES) {
      const overrides: Partial<JReviewsSectionProps> = {
        categorySlug: 'cafes',
        reviewCategorySlug: 'cafes',
        averageRating: 4.5,
        userRatingWeighted: 4.5,
        ratingScore: 4.5,
        isAutomatedBenchmarkOnly: true,
        expertRating: 4.0,
        expertReviewSummary: null,
        expertCitations: [
          {
            id: 'cit-auto-stars-only',
            sourceSlug: 'rate-automated-benchmark',
            sourceName: 'Rate Automated Benchmark',
            sourceDomain: 'rate.vn',
            sourceKind: 'public_telemetry',
            sourceUrl: 'https://rate.vn/methodology',
            rawScore: 8.0,
            rawScaleMax: 10,
            normalizedScore5: 4.0,
            normalizedScore10: 8.0,
            testedVariantNote: null,
            publishedAt: '2026-12-01T00:00:00Z',
          },
        ],
        expertCriteriaScores: { location: 8.4 },
        authenticReviewCount: 1,
        ignoredReviewCount: 0,
        reviews: [
          makeReview('11111111-1111-4111-8111-111111111188', {
            rating_star: 5,
            criteria_ratings: {},
          }),
        ],
        starCounts: { 5: 1, 4: 0, 3: 0, 2: 0, 1: 0, total: 1 },
      };

      for (const [surface, Component] of [
        ['JReviewsSection', JReviewsSection],
        ['JReviewsSsrFacade', JReviewsSsrFacade],
      ] as const) {
        const html = renderSummary(locale, overrides, Component);

        assert.equal(
          html.includes('data-testid="review-criteria"'),
          false,
          `${locale} ${surface}: hides empty ghost criteria bars when reviews have no criteria_ratings`
        );
        assert.equal(
          html.includes('data-testid="review-buyer-criteria-empty"'),
          false,
          `${locale} ${surface}: must not claim "No reviews yet." under a real buyer rating`
        );
        assert.ok(
          html.includes('data-testid="automated-benchmark-objective-criteria"'),
          `${locale} ${surface}: keeps objective automated-benchmark criteria intact`
        );
      }
    }
  });
});
