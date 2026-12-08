import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { StoredProductPointRow } from '../../../lib/product-points-display';
import type { ReviewItem } from '../../../lib/rate-domain';
import JReviewsSection, {
  REVIEWS_PER_PAGE,
  buildMostMentionedChips,
  buildPaginationItems,
  extractReviewProsCons,
  type JReviewsSectionProps,
} from '../JReviewsSection';

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

function makeReview(
  id: string,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id,
    author_name: 'Buyer One',
    rating_star: 5,
    comment: 'Sharp anti-reflective OLED screen and reliable battery life.',
    variation: '256GB',
    created_at: '2026-11-20T10:00:00Z',
    reviewer_type: 'user',
    upvotes: 4,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.5,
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
    reason: null,
    signals: null,
    images: [],
    ...overrides,
  };
}

function renderSection(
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
    masterProductId: '22222222-2222-4222-8222-222222223438',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'iphone-18-pro-max-256gb',
    productName: 'iPhone 18 Pro Max 256GB',
    averageRating: 4.6,
    userRatingWeighted: 4.6,
    ratingScore: 4.6,
    expertRating: 4.4,
    authenticReviewCount: 8,
    ignoredReviewCount: 1,
    reviews: [
      makeReview('11111111-1111-4111-8111-111111113401', {
        writer_pros: [
          'Anti-reflective display outdoors',
          'Full 1.5 day battery life',
        ],
        writer_cons: ['Heavy 249g body', 'No 60W charger in box'],
        writer_criterion_points: {
          camera: {
            pros: ['Crisp 4x telephoto portraits'],
            cons: ['Heavy 249g body'],
          },
        },
      }),
    ],
    summary: {
      total_analyzed: 9,
      authentic_pct: 74,
      suspicious_pct: 2,
      fake_pct: 24,
      pros: ['Bright anti-reflective screen', 'Cool A20 Pro thermals'],
      cons: ['Heavy 249g weight', 'Charger sold separately'],
      ai_summary: 'Buyers praise the screen brightness and multi-day battery.',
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

describe('extractReviewProsCons (#3438)', () => {
  test('collects trimmed, non-empty, case-insensitive-deduped pros and cons from writer_pros/cons and writer_criterion_points', () => {
    const rev = makeReview('rev-1', {
      writer_pros: [
        '  Bright OLED display  ',
        '',
        'All-day battery\u0007',
        'bright oled display',
      ],
      writer_cons: ['  Heavy body ', 'No charger included'],
      writer_criterion_points: {
        camera: {
          pros: ['Sharp 4x telephoto', 'ALL-DAY BATTERY'],
          cons: ['No charger included  ', 'Slight night flare'],
        },
        battery: {
          pros: ['Fast 60W charging'],
          cons: ['   '],
        },
      },
    });

    assert.deepEqual(extractReviewProsCons(rev), {
      pros: [
        'Bright OLED display',
        'All-day battery',
        'Sharp 4x telephoto',
        'Fast 60W charging',
      ],
      cons: ['Heavy body', 'No charger included', 'Slight night flare'],
    });
  });

  test('returns empty arrays when pros and cons are absent or malformed', () => {
    const emptyRev = makeReview('rev-empty');
    assert.deepEqual(extractReviewProsCons(emptyRev), { pros: [], cons: [] });

    const hostile = {
      ...emptyRev,
      writer_criterion_points: Object.assign(Object.create(null), {
        __proto__: { pros: ['Polluted'], cons: ['Polluted'] },
        display: { pros: [null, 123, 'Clean pro'], cons: ['Clean con'] },
      }),
    } as unknown as ReviewItem;

    assert.deepEqual(extractReviewProsCons(hostile), {
      pros: ['Clean pro'],
      cons: ['Clean con'],
    });
  });
});

describe('buildMostMentionedChips and buildPaginationItems (#3438)', () => {
  test('derives top chips from productPoints counts and falls back to criteria labels', () => {
    const points: StoredProductPointRow[] = [
      {
        id: 'p1',
        criterion_key: 'battery',
        kind: 'pro',
        label: 'Long battery',
        support: 5,
        reviewer_count: 38,
        has_expert: false,
        method: 'ai',
        updated_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'p2',
        criterion_key: 'display',
        kind: 'pro',
        label: 'Bright screen',
        support: 6,
        reviewer_count: 42,
        has_expert: false,
        method: 'ai',
        updated_at: '2026-12-01T00:00:00Z',
      },
    ];
    const chips = buildMostMentionedChips({
      productPoints: points,
      criteriaLabels: [
        { key: 'display', label: 'Display' },
        { key: 'battery', label: 'Battery' },
        { key: 'camera', label: 'Camera' },
      ],
      maxChips: 6,
    });

    assert.deepEqual(chips, [
      { keyword: 'Display', label: 'Display', count: 42 },
      { keyword: 'Battery', label: 'Battery', count: 38 },
      { keyword: 'Camera', label: 'Camera' },
    ]);
  });

  test('builds compact pagination sequences with ellipsis', () => {
    assert.deepEqual(buildPaginationItems(1, 1), [1]);
    assert.deepEqual(buildPaginationItems(2, 4), [1, 2, 3, 4]);
    assert.deepEqual(buildPaginationItems(1, 10), [1, 2, 'ellipsis', 10]);
    assert.deepEqual(buildPaginationItems(5, 10), [
      1,
      'ellipsis',
      4,
      5,
      6,
      'ellipsis',
      10,
    ]);
    assert.deepEqual(buildPaginationItems(10, 10), [1, 'ellipsis', 9, 10]);
  });
});

describe('Mockup v5 Reviews section layout (#3438)', () => {
  test('renders multi-line review-card-pros-cons, filter bar after AI summary and before review cards, and single-box star criteria badges', () => {
    for (const locale of LOCALES) {
      const html = renderSection(locale);

      // Part 1 & Part 2 & Part 3 & Part 4 strict vertical ordering:
      const idxSummary = html.indexOf('data-testid="review-summary"');
      const idxAuthBar = html.indexOf('data-testid="review-authenticity-bar"');
      const idxAiVerdict = html.indexOf('data-testid="review-ai-verdict"');
      const idxFilterBar = html.indexOf('data-testid="reviews-filter-bar"');
      const idxMostMentioned = html.indexOf(
        'data-testid="reviews-most-mentioned"'
      );
      const idxFirstCard = html.indexOf('data-testid="review-card"');

      assert.ok(idxSummary > 0, `${locale}: summary rendered`);
      assert.ok(
        idxAuthBar > idxSummary,
        `${locale}: authenticity bar in summary`
      );
      assert.ok(
        idxAiVerdict > idxAuthBar,
        `${locale}: AI summary after score overview`
      );
      assert.ok(
        idxFilterBar > idxAiVerdict,
        `${locale}: filter bar positioned after AI summary`
      );
      assert.ok(
        idxMostMentioned > idxFilterBar,
        `${locale}: most mentioned chips inside filter bar`
      );
      assert.ok(
        idxFirstCard > idxFilterBar,
        `${locale}: filter bar positioned directly before review cards`
      );

      // Multi-line Pros & Cons 2-column block with <ul><li> items:
      const pcStart = html.indexOf('data-testid="review-card-pros-cons"');
      assert.ok(
        pcStart > idxFirstCard,
        `${locale}: renders review-card-pros-cons`
      );
      const pcSnippet = html.slice(pcStart, pcStart + 1800);
      assert.ok(
        pcSnippet.includes('Anti-reflective display outdoors'),
        `${locale}: includes first pro line`
      );
      assert.ok(
        pcSnippet.includes('Full 1.5 day battery life'),
        `${locale}: includes second pro line`
      );
      assert.ok(
        pcSnippet.includes('Crisp 4x telephoto portraits'),
        `${locale}: includes flattened criterion pro line`
      );
      assert.ok(
        pcSnippet.includes('Heavy 249g body'),
        `${locale}: includes con line`
      );
      assert.ok(
        pcSnippet.includes('No 60W charger in box'),
        `${locale}: includes second con line`
      );
      assert.equal(
        (pcSnippet.match(/<li\b/g) ?? []).length,
        5,
        `${locale}: renders 3 deduped pros + 2 deduped cons as separate <li> lines`
      );

      // Single-box star criteria badges on review cards:
      assert.match(
        html,
        /data-testid="review-criterion-badge-display"[\s\S]*?rate-stars-icons is-single/,
        `${locale}: renders single-box StarRating for review criterion badge`
      );
    }
  });

  test('omits review-card-pros-cons when a review has no pros or cons', () => {
    const html = renderSection('en', {
      reviews: [makeReview('rev-no-pc')],
    });
    assert.equal(
      html.includes('data-testid="review-card-pros-cons"'),
      false,
      'does not render empty review-card-pros-cons block'
    );
  });

  test('paginates reviews cleanly to REVIEWS_PER_PAGE and renders reviews-pagination controls', () => {
    const tenReviews = Array.from({ length: 10 }, (_, idx) =>
      makeReview(
        `66666666-6666-4666-8666-6666666666${String(idx).padStart(2, '0')}`,
        {
          author_name: `Reviewer ${idx + 1}`,
        }
      )
    );
    const html = renderSection('vi', { reviews: tenReviews });
    assert.equal(
      (html.match(/data-testid="review-card"/g) ?? []).length,
      REVIEWS_PER_PAGE,
      `renders ${REVIEWS_PER_PAGE} cards on page 1`
    );
    assert.ok(
      html.includes('data-testid="reviews-pagination"'),
      'renders pagination bar when totalPages > 1'
    );
    assert.match(html, /aria-current="page"[^>]*>1<\/button>/);
    assert.match(html, />2<\/button>/);
  });
});
