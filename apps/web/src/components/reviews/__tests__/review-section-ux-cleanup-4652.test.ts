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
    helpfulness_weight: 1.0,
    include_in_rating: true,
    criteria_ratings: {
      display: 5,
      performance: 4.5,
      camera: 4.5,
      battery: 4,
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

function makeProps(
  overrides: Partial<JReviewsSectionProps> = {}
): JReviewsSectionProps {
  return {
    masterProductId: '22222222-2222-4222-8222-222222224652',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'iphone-16-pro-max-256gb',
    productName: 'iPhone 16 Pro Max 256GB',
    averageRating: 4.6,
    userRatingWeighted: 4.6,
    storedUserRatingWeighted: 4.6,
    ratingScore: 4.6,
    expertRating: 4.2,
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
      {
        id: 'cit-notebookcheck',
        sourceSlug: 'notebookcheck',
        sourceName: 'Notebookcheck',
        sourceDomain: 'notebookcheck.net',
        sourceKind: 'editorial_publication',
        sourceUrl:
          'https://www.notebookcheck.net/Apple-iPhone-16-Pro-Review.123.0.html',
        rawScore: 8.6,
        rawScaleMax: 10,
        normalizedScore5: 4.3,
        normalizedScore10: 8.6,
        testedVariantNote: null,
        publishedAt: '2026-08-10T00:00:00Z',
      },
    ],
    authenticReviewCount: 8,
    ignoredReviewCount: 2,
    reviews: [
      makeReview('11111111-1111-4111-8111-111111114601'),
      makeReview('11111111-1111-4111-8111-111111114602', {
        author_name: 'Buyer Two',
        rating_star: 4,
        reason: 'Valid buyer review with pros and cons.',
      }),
    ],
    summary: {
      total_analyzed: 10,
      authentic_pct: 79,
      suspicious_pct: 13,
      fake_pct: 9,
      pros: ['Bright OLED display'],
      cons: ['Premium price'],
      ai_summary: 'Buyers praise display brightness and battery life.',
    },
    ...overrides,
  };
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

describe('Review section UX cleanup (#4652)', () => {
  test('keeps symmetrical 2-column score header, moves expert citations below filter bar, unifies trust summary, and strips AI debug jargon with SSR/client parity', () => {
    const props = makeProps();

    for (const locale of LOCALES) {
      const dict = MESSAGES_BY_LOCALE[locale].reviews;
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
        // 1. Symmetrical 2-column score header: expert citations are NOT inside review-summary-expert.
        const idxSummary = html.indexOf('data-testid="review-summary"');
        const idxSummaryEnd = html.indexOf('</section>', idxSummary);
        assert.ok(idxSummary >= 0 && idxSummaryEnd > idxSummary);
        const summaryHtml = html.slice(idxSummary, idxSummaryEnd);
        assert.equal(
          summaryHtml.includes('data-testid="expert-citations-list"'),
          false,
          `${locale} ${label}: expert-citations-list must not render inside review-summary header`
        );
        assert.equal(
          summaryHtml.includes('data-testid="expert-citation-row-rtings"'),
          false,
          `${locale} ${label}: expert citation rows must not render inside review-summary header`
        );

        // 2. Expert citations render below reviews-filter-bar and before buyer review cards.
        const idxFilterBar = html.indexOf('data-testid="reviews-filter-bar"');
        const idxCitations = html.indexOf(
          'data-testid="expert-citations-list"'
        );
        const idxFirstCard = html.indexOf('data-testid="review-card"');
        assert.ok(
          idxFilterBar > idxSummaryEnd,
          `${locale} ${label}: filter bar follows summary`
        );
        assert.ok(
          idxCitations > idxFilterBar,
          `${locale} ${label}: expert citations render below filter bar`
        );
        assert.ok(
          idxFirstCard > idxCitations,
          `${locale} ${label}: buyer review cards follow expert citations`
        );
        assert.ok(
          html.includes('data-testid="expert-citation-row-rtings"') &&
            html.includes('data-testid="expert-citation-row-notebookcheck"'),
          `${locale} ${label}: renders RTINGS and Notebookcheck citation cards`
        );

        // 3. Single unified trust summary bar only: no authenticityCompactHeading or bar.
        assert.equal(
          html.includes(dict.authenticityCompactHeading),
          false,
          `${locale} ${label}: omits redundant authenticityCompactHeading`
        );
        assert.equal(
          html.includes('data-testid="review-authenticity-bar"'),
          false,
          `${locale} ${label}: omits redundant review-authenticity-bar`
        );
        assert.ok(
          html.includes('data-testid="review-summary-meta-bar"'),
          `${locale} ${label}: keeps unified review-summary-meta-bar`
        );
        assert.ok(
          html.includes('data-testid="review-filtered-spam-badge"'),
          `${locale} ${label}: keeps filtered spam count badge`
        );

        // 4. Strip AI debug jargon from normal authentic review cards.
        assert.equal(
          html.includes('data-testid="review-6axis-breakdown"'),
          false,
          `${locale} ${label}: omits review-6axis-breakdown`
        );
        assert.equal(
          html.includes(dict.weightWhySummary),
          false,
          `${locale} ${label}: omits weightWhySummary`
        );
        assert.equal(
          html.includes('data-testid="review-rating-weight"'),
          false,
          `${locale} ${label}: omits review-rating-weight pill`
        );
        assert.equal(
          html.includes(dict.aiReasonPrefix),
          false,
          `${locale} ${label}: omits aiReasonPrefix on authentic reviews`
        );
        assert.equal(
          html.includes('data-testid="review-filter-reason"'),
          false,
          `${locale} ${label}: omits review-filter-reason on normal authentic reviews`
        );
        assert.equal(
          html.includes('Detailed review from a verified real buyer.'),
          false,
          `${locale} ${label}: does not print AI reason text on authentic reviews`
        );

        // 5. Strict 5-star rule preserved (no /10 leakage).
        assert.doesNotMatch(
          html,
          /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/,
          `${locale} ${label}: no /10 score leakage`
        );
      }
    }
  });

  test('renders concise localized filter reason ONLY on flagged or excluded reviews with localized title across client and SSR facade', () => {
    const excludedId = '11111111-1111-4111-8111-111111114699';
    const flaggedVisibleId = '11111111-1111-4111-8111-111111114698';
    const storedSabotageReasonVi =
      'Phát hiện dấu hiệu đối thủ cạnh tranh không lành mạnh / điều hướng sang nơi bán khác.';
    const storedAuthenticReasonVi =
      'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.';

    // 1. Excluded review owned by current user in JReviewsSection
    const ownerExcludedProps = makeProps({
      initialMyReviewIds: [excludedId],
      reviews: [
        makeReview('11111111-1111-4111-8111-111111114601', {
          reason: storedAuthenticReasonVi,
        }),
        makeReview(excludedId, {
          author_name: 'Flagged Author',
          include_in_rating: false,
          helpfulness_weight: 0,
          flag_category: 'competitor_sabotage',
          verdict: 'suspicious',
          reason: storedSabotageReasonVi,
        }),
      ],
    });

    // 2. Flagged review visible in both JReviewsSection and JReviewsSsrFacade
    const flaggedVisibleProps = makeProps({
      reviews: [
        makeReview('11111111-1111-4111-8111-111111114601', {
          reason: storedAuthenticReasonVi,
        }),
        makeReview(flaggedVisibleId, {
          author_name: 'Flagged Visible Author',
          include_in_rating: true,
          helpfulness_weight: 0.5,
          flag_category: 'competitor_sabotage',
          verdict: 'suspicious',
          reason: storedSabotageReasonVi,
        }),
      ],
    });

    for (const locale of LOCALES) {
      const dict = MESSAGES_BY_LOCALE[locale].reviews;
      const expectedReason =
        MESSAGES_BY_LOCALE[locale].analyzerCopy.reasonSabotage;

      const cases: ReadonlyArray<readonly [string, string]> = [
        [
          'JReviewsSection (owner excluded)',
          renderWithIntl(
            locale,
            React.createElement(JReviewsSection, ownerExcludedProps)
          ),
        ],
        [
          'JReviewsSection (flagged visible)',
          renderWithIntl(
            locale,
            React.createElement(JReviewsSection, flaggedVisibleProps)
          ),
        ],
        [
          'JReviewsSsrFacade (flagged visible)',
          renderWithIntl(
            locale,
            React.createElement(JReviewsSsrFacade, flaggedVisibleProps)
          ),
        ],
      ];

      for (const [label, html] of cases) {
        assert.equal(
          (html.match(/data-testid="review-filter-reason"/g) ?? []).length,
          1,
          `${locale} ${label}: renders exactly one review-filter-reason for the flagged/excluded review`
        );
        assert.ok(
          html.includes(expectedReason),
          `${locale} ${label}: renders localized filter reason`
        );
        assert.ok(
          html.includes(`title="${expectedReason}"`),
          `${locale} ${label}: localizes the title tooltip instead of leaking raw Vietnamese`
        );
        assert.equal(
          html.includes(dict.aiReasonPrefix),
          false,
          `${locale} ${label}: omits aiReasonPrefix label even on flagged reviews`
        );
        if (locale === 'en') {
          assert.equal(
            html.includes(storedSabotageReasonVi),
            false,
            `${locale} ${label}: does not leak raw Vietnamese sabotage template in English`
          );
          assert.equal(
            html.includes(storedAuthenticReasonVi),
            false,
            `${locale} ${label}: does not leak authentic reason text`
          );
        }
      }
    }
  });
});
