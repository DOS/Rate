import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/review-scoring';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';
import JReviewsSsrFacade from '../JReviewsSsrFacade';
import { isReviewEligibleForHistogram } from '../review-summary-counts';

type Locale = 'vi' | 'en';
const LOCALES: readonly Locale[] = ['vi', 'en'];

const MESSAGES_BY_LOCALE = {
  vi: viMessages,
  en: enMessages,
} as const;

function makeReview(
  id: string,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id,
    author_name: 'Buyer One',
    rating_star: 5,
    comment: 'Sharp display, great battery endurance, and solid build.',
    variation: '256GB',
    created_at: '2026-11-20T10:00:00Z',
    reviewer_type: 'user',
    upvotes: 4,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.2,
    include_in_rating: true,
    criteria_ratings: {
      display: 5,
      performance: 4.5,
    },
    verdict: 'authentic',
    fake_probability: 0.03,
    flag_category: 'authentic',
    reason: 'Detailed review from a verified real buyer.',
    signals: null,
    images: [],
    ...overrides,
  };
}

function makeFakeReview(id: string, star = 5): ReviewItem {
  return makeReview(id, {
    author_name: 'Fake Seeder',
    rating_star: star,
    comment: 'Shop giao nhanh 5 sao',
    upvotes: 0,
    helpfulness_weight: 0,
    include_in_rating: false,
    verdict: 'fake',
    fake_probability: 0.96,
    flag_category: 'seeding_fake',
    reason: 'Short promotional seeding review.',
  });
}

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  const full = MESSAGES_BY_LOCALE[locale];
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
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      element
    )
  );
}

describe('Review star histogram excludes fake/filtered reviews (#4708)', () => {
  test('isReviewEligibleForHistogram matches rating eligibility strictly', () => {
    assert.equal(isReviewEligibleForHistogram(null), false);
    assert.equal(isReviewEligibleForHistogram(undefined), false);
    assert.equal(
      isReviewEligibleForHistogram({
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: 1.1,
      }),
      true
    );
    assert.equal(
      isReviewEligibleForHistogram({
        reviewer_type: 'expert',
        include_in_rating: true,
        helpfulness_weight: 2.0,
      }),
      true
    );
    assert.equal(
      isReviewEligibleForHistogram({
        reviewer_type: 'user',
        include_in_rating: false,
        helpfulness_weight: 1.1,
      }),
      false
    );
    assert.equal(
      isReviewEligibleForHistogram({
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: 0,
      }),
      false
    );
    assert.equal(
      isReviewEligibleForHistogram({
        reviewer_type: 'user',
        include_in_rating: true,
        helpfulness_weight: Number.NaN,
      }),
      false
    );
  });

  test('JReviewsSection and JReviewsSsrFacade exclude include_in_rating=false rows from histogram, headline count, and starAnomaly while keeping filtered badge', () => {
    // 3 authentic reviews (2x 5-star, 1x 4-star) + 6 excluded fake 5-star reviews.
    // Raw 5-star ratio is 8/9 (89%) with 6 seeding fakes (would trigger anomaly if raw);
    // eligible-only is 2/3 (67%, 0 fakes -> no anomaly, headline count = 3).
    const reviews: ReviewItem[] = [
      makeReview('11111111-1111-4111-8111-111111114701', { rating_star: 5 }),
      makeReview('11111111-1111-4111-8111-111111114702', { rating_star: 5 }),
      makeReview('11111111-1111-4111-8111-111111114703', { rating_star: 4 }),
      makeFakeReview('11111111-1111-4111-8111-111111114704', 5),
      makeFakeReview('11111111-1111-4111-8111-111111114705', 5),
      makeFakeReview('11111111-1111-4111-8111-111111114706', 5),
      makeFakeReview('11111111-1111-4111-8111-111111114707', 5),
      makeFakeReview('11111111-1111-4111-8111-111111114708', 5),
      makeFakeReview('11111111-1111-4111-8111-111111114709', 5),
    ];

    const props: JReviewsSectionProps = {
      masterProductId: '22222222-2222-4222-8222-222222224708',
      categorySlug: 'tablets',
      reviewCategorySlug: 'tablets',
      productSlug: 'apple-ipad-pro-m4-11-inch',
      productName: 'Apple iPad Pro M4 11-inch',
      averageRating: 4.7,
      userRatingWeighted: 4.7,
      storedUserRatingWeighted: 4.7,
      ratingScore: 4.7,
      expertRating: null,
      authenticReviewCount: 3,
      ignoredReviewCount: 6,
      reviews,
      summary: {
        total_analyzed: 9,
        authentic_pct: 33,
        suspicious_pct: 0,
        fake_pct: 67,
        pros: [],
        cons: [],
        ai_summary: '',
      },
      // Intentionally omit starCounts to test fallback computation from `reviews`.
    };

    for (const locale of LOCALES) {
      const clientHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSection, props)
      );
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSsrFacade, props)
      );

      for (const [label, html] of [
        ['JReviewsSection', clientHtml],
        ['JReviewsSsrFacade', facadeHtml],
      ] as const) {
        const expectedHeadline = locale === 'vi' ? '3 đánh giá' : '3 reviews';
        const wrongRawHeadline = locale === 'vi' ? '9 đánh giá' : '9 reviews';
        assert.ok(
          html.includes(expectedHeadline),
          `${locale} ${label}: headline count must show eligible total (${expectedHeadline})`
        );
        assert.equal(
          html.includes(wrongRawHeadline),
          false,
          `${locale} ${label}: headline count must not include excluded fake reviews (${wrongRawHeadline})`
        );

        // Filtered spam badge remains visible as a separate labelled figure.
        assert.ok(
          html.includes('data-testid="review-filtered-spam-badge"'),
          `${locale} ${label}: renders separately labelled filtered spam badge`
        );

        // Star anomaly warning must not fire from already-excluded fake rows.
        assert.equal(
          html.includes('data-testid="star-distribution-anomaly-alert"'),
          false,
          `${locale} ${label}: star anomaly warning must not trigger from excluded fake reviews`
        );
      }
    }
  });

  test('renders summary footer filtered badge without fake histogram when all reviews are excluded', () => {
    const props: JReviewsSectionProps = {
      masterProductId: '22222222-2222-4222-8222-222222224709',
      categorySlug: 'tablets',
      reviewCategorySlug: 'tablets',
      productSlug: 'all-filtered-tablet',
      productName: 'All Filtered Tablet',
      averageRating: 0,
      userRatingWeighted: null,
      storedUserRatingWeighted: null,
      ratingScore: null,
      expertRating: null,
      authenticReviewCount: 0,
      ignoredReviewCount: 4,
      summary: {
        total_analyzed: 4,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 100,
        pros: [],
        cons: [],
        ai_summary: '',
      },
      reviews: [
        makeFakeReview('11111111-1111-4111-8111-111111114711', 5),
        makeFakeReview('11111111-1111-4111-8111-111111114712', 5),
        makeFakeReview('11111111-1111-4111-8111-111111114713', 5),
        makeFakeReview('11111111-1111-4111-8111-111111114714', 5),
      ],
    };

    for (const locale of LOCALES) {
      const clientHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSection, props)
      );
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSsrFacade, props)
      );

      for (const [label, html] of [
        ['JReviewsSection', clientHtml],
        ['JReviewsSsrFacade', facadeHtml],
      ] as const) {
        assert.ok(
          html.includes('data-testid="review-summary"'),
          `${locale} ${label}: summary section renders when all reviews are excluded`
        );
        assert.ok(
          html.includes('data-testid="review-filtered-spam-badge"'),
          `${locale} ${label}: filtered spam badge renders when all reviews are excluded`
        );
        assert.equal(
          html.includes('data-testid="review-star-histogram"'),
          false,
          `${locale} ${label}: no histogram renders when eligible total is 0`
        );
      }
    }
  });
});
