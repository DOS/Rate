import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/rate-domain';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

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
  overrides: Partial<JReviewsSectionProps> = {}
): string {
  const full =
    locale === 'en' ? enMessages : locale === 'cs' ? csMessages : viMessages;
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
      React.createElement(JReviewsSection, props)
    )
  );
}

describe('ReHub dual review summary breakdown (#3428)', () => {
  test('renders overall tile, dual Expert vs User score grid, slim criteria bars, and unboxed Pros/Cons across locales', () => {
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
        /class="[^"]*rate-rehub-dual-grid[^"]*md:grid-cols-2[^"]*"[^>]*data-testid="review-dual-score-grid"/,
        `${locale}: renders 2-column review-dual-score-grid when expert data exists`
      );
      assert.match(
        html,
        /data-testid="review-summary-expert"[\s\S]*?rate-rehub-col-head is-expert[\s\S]*?data-testid="jreviews-expert-score"[\s\S]*?data-testid="expert-citations-list"[\s\S]*?data-testid="review-summary-buyer"[\s\S]*?rate-rehub-col-head is-user[\s\S]*?data-testid="jreviews-user-score"/,
        `${locale}: renders Expert column left and User column right with ReHub accent headers`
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
      gridMatch[1]!.includes('md:grid-cols-2'),
      false,
      'does not split into 2 columns when expert data is absent'
    );
    assert.equal(
      html.includes('rate-rv-criteria-grid is-single'),
      false,
      'criteria grid expands to multi-column when buyer column is full width'
    );
  });
});
