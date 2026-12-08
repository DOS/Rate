import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import JReviewsSection, {
  normalizeReviewCriteriaRatings,
  type JReviewsSectionProps,
} from '../../components/reviews/JReviewsSection';
import { pickClientMessages } from '../client-messages';
import type { ReviewItem } from '../rate-domain';

// Compact review summary (DOS/Rate#2064): one card like the JReviews and
// Trustpilot boxes, one muted line when nothing is rated, and every rating as
// stars (JOY, 2026-12-01), the expert one included.

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: Locale[] = ['vi', 'en', 'cs'];

function makeReview(id: string, overrides: Partial<ReviewItem> = {}) {
  const review: ReviewItem = {
    id,
    author_name: 'Minh',
    rating_star: 5,
    comment: 'Solid display, long battery life, and smooth daily performance.',
    variation: '256GB',
    created_at: '2026-11-20T10:00:00Z',
    reviewer_type: 'user',
    upvotes: 2,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.5,
    include_in_rating: true,
    criteria_ratings: { display: 5, battery: 4 },
    verdict: 'authentic',
    fake_probability: 0.05,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    images: [],
    ...overrides,
  };
  return review;
}

function render(locale: Locale, overrides: Partial<JReviewsSectionProps>) {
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
    masterProductId: '22222222-2222-4222-8222-222222221727',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'iphone-16-pro-max-256gb',
    productName: 'iPhone 16 Pro Max 256GB',
    averageRating: 0,
    userRatingWeighted: null,
    ratingScore: null,
    expertRating: null,
    authenticReviewCount: 0,
    ignoredReviewCount: 0,
    reviews: [],
    summary: {
      total_analyzed: 0,
      authentic_pct: 100,
      suspicious_pct: 0,
      fake_pct: 0,
      pros: [],
      cons: [],
      ai_summary: null,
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

function count(html: string, needle: string | RegExp): number {
  if (typeof needle === 'string') return html.split(needle).length - 1;
  return (html.match(new RegExp(needle, 'g')) ?? []).length;
}

/** The summary card or the empty line, without what follows it. */
function summaryOf(html: string): string {
  const start = html.indexOf('data-testid="review-summary');
  assert.ok(start >= 0, 'summary or empty line is rendered');
  const end = html.indexOf('</section>', start);
  return end > start ? html.slice(start, end) : html.slice(start, start + 600);
}

/** What a visitor reads: no markup, no icon paths, no attribute values. */
function visibleText(html: string): string {
  return html
    .replace(/<svg[\s\S]*?<\/svg>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
}

function main() {
  console.warn('🧪 Review summary suite (#2064)');

  for (const loc of LOCALES) {
    const dict = (
      (loc === 'en' ? enMessages : loc === 'cs' ? csMessages : viMessages) as {
        reviews: Record<string, string>;
      }
    ).reviews;
    const comma = loc === 'cs';

    // With data: ONE summary card, no legacy scoreboard, no boxed cards.
    const data = render(loc, {
      averageRating: 4.5,
      userRatingWeighted: 4.5,
      ratingScore: 4.5,
      expertRating: 3.1, // stored 0-10 as 6.2
      authenticReviewCount: 3,
      reviews: [
        makeReview('s-1'),
        makeReview('s-2', { rating_star: 4 }),
        makeReview('s-3'),
      ],
    });
    assert.equal(count(data, 'data-testid="review-summary"'), 1, loc);
    assert.equal(count(data, 'data-testid="review-summary-empty"'), 0, loc);
    assert.equal(
      count(data, 'rate-scoreboard-dark'),
      0,
      `${loc}: no scoreboard`
    );
    assert.equal(
      count(data, 'data-testid="review-star-histogram"'),
      1,
      `${loc}: one histogram`
    );
    for (const star of [1, 2, 3, 4, 5]) {
      assert.equal(
        count(data, `data-testid="review-star-histogram-btn-${star}"`),
        1,
        `${loc}: histogram row ${star}`
      );
    }
    const btn5Start = data.indexOf('data-testid="review-star-histogram-btn-5"');
    const btn5End = data.indexOf('</button>', btn5Start);
    const btn5Html = data.slice(btn5Start, btn5End);
    assert.ok(
      !btn5Html.slice(0, btn5Html.indexOf('>')).includes('aria-label='),
      `${loc}: histogram button relies on DOM text + sr-only context (WCAG 2.5.3 Label in Name)`
    );
    assert.ok(
      btn5Html.includes('class="sr-only"'),
      `${loc}: histogram rows have sr-only text alternative`
    );
    assert.match(data, /rate-rv-big-num/, `${loc}: big overall number`);
    assert.match(data, /rate-rv-big-den">\/ 5</, `${loc}: on a 5-star scale`);
    assert.match(
      data,
      /data-testid="jreviews-overall-score"/,
      `${loc}: overall stars`
    );
    assert.match(
      data,
      /data-testid="review-summary-expert"[\s\S]*?data-testid="review-summary-buyer"/,
      `${loc}: expert and buyer are two columns inside the ReHub dual grid`
    );
    // The expert 0-10 score 6.2 is 3.1 stars, never "6.2" or "6.2/10".
    const expertStars = comma ? '3,1' : '3.1';
    assert.match(
      data,
      new RegExp(
        `data-testid="jreviews-expert-score" data-rating="${expertStars}"`
      ),
      `${loc}: expert shows as ${expertStars} stars`
    );
    const summary = summaryOf(data);
    const summaryText = visibleText(summary);
    assert.doesNotMatch(summaryText, /6[.,]2/, `${loc}: no 6.2 expert number`);
    assert.doesNotMatch(
      summaryText,
      /\d\s*\/\s*10\b/,
      `${loc}: no x/10 rating in the summary`
    );
    // Criteria are in columns below a divider, thin bars, only those with data.
    assert.match(summary, /rate-rv-criteria-grid/, `${loc}: criteria grid`);
    assert.match(summary, /data-criterion-card="display"/, loc);
    assert.match(summary, /rate-rv-bar is-thin/, `${loc}: thin criteria bars`);
    assert.equal(
      count(summary, 'data-criterion-card="camera"'),
      0,
      `${loc}: criteria without data are not rendered`
    );
    assert.equal(
      count(summary, new RegExp(`>${dict.notAvailableShort!}<`)),
      0,
      `${loc}: no grid of empty "N/A" cells`
    );
    // Review cards: stars in the header, criteria inline.
    assert.match(data, /rate-rv-inline-crit/, `${loc}: inline review criteria`);

    // No data at all: one muted line, no card, no empty grids.
    const empty = render(loc, {});
    assert.equal(count(empty, 'data-testid="review-summary-empty"'), 1, loc);
    assert.ok(empty.includes(dict.summaryEmpty!), `${loc}: one empty line`);
    assert.equal(count(empty, 'data-testid="review-summary"'), 0, loc);
    assert.equal(count(empty, 'data-testid="review-star-histogram"'), 0, loc);
    assert.equal(count(empty, 'data-criterion-card='), 0, loc);
    assert.equal(count(empty, 'data-testid="expert-citations-list"'), 0, loc);
    assert.ok(
      empty.includes(dict.sectionSubtitle!),
      `${loc}: the compact header row keeps the subtitle`
    );
    assert.ok(
      empty.includes('data-testid="download-reviews-csv-btn"') &&
        empty.includes(dict.openWriteFormBtn!),
      `${loc}: the header keeps export and write review`
    );
    assert.ok(
      empty.length < data.length,
      `${loc}: the empty state is smaller than the data state`
    );

    // A rating but no per-criterion data hides the criteria block.
    const noCriteria = render(loc, {
      averageRating: 4,
      userRatingWeighted: 4,
      ratingScore: 4,
      authenticReviewCount: 1,
      reviews: [makeReview('s-4', { criteria_ratings: {} })],
    });
    assert.equal(count(noCriteria, 'data-testid="review-summary"'), 1, loc);
    assert.equal(count(noCriteria, 'data-testid="review-criteria"'), 0, loc);
    assert.equal(count(noCriteria, 'rate-rv-criteria-grid'), 0, loc);

    // #3391: expert indigo stars + citation count fallback, color-coded
    // histogram tiers, inline meta bar badges, and RTINGS-style pros/cons.
    const polished = render(loc, {
      averageRating: 4.5,
      userRatingWeighted: 4.5,
      ratingScore: 4.5,
      expertRating: 4.2,
      authenticReviewCount: 3,
      ignoredReviewCount: 2,
      reviews: [
        makeReview('p-1'),
        makeReview('p-2', { rating_star: 4 }),
        makeReview('p-3'),
      ],
      expertCitations: [
        {
          id: 'cit-1',
          sourceSlug: 'gsmarena',
          sourceName: 'GSMArena',
          sourceDomain: 'gsmarena.com',
          sourceKind: 'editorial_publication',
          sourceUrl:
            'https://www.gsmarena.com/apple_iphone_16_pro_max-review-2752.php',
          rawScore: 4.2,
          rawScaleMax: 5,
          normalizedScore5: 4.2,
          normalizedScore10: 8.4,
          testedVariantNote: null,
          publishedAt: '2026-10-01T00:00:00Z',
        },
      ],
      summary: {
        total_analyzed: 5,
        authentic_pct: 60,
        suspicious_pct: 20,
        fake_pct: 20,
        pros: ['Bright OLED panel', 'Reliable battery endurance'],
        cons: ['Heavy chassis'],
        ai_summary: 'Buyers praise the screen and battery life.',
      },
    });
    const expertScoreMatch = polished.match(
      /<span[^>]*data-testid="jreviews-expert-score"[\s\S]*?<\/span>\s*<\/div>/
    );
    assert.ok(expertScoreMatch, `${loc}: expert score block is rendered`);
    assert.ok(
      expertScoreMatch[0].includes('rate-stars-expert'),
      `${loc}: jreviews-expert-score carries rate-stars-expert`
    );
    assert.match(
      expertScoreMatch[0],
      /rate-stars-count"[^>]*>\(1\)/,
      `${loc}: jreviews-expert-score renders (1) from expertCitations when counts.expert is 0`
    );

    const citationRowStart = polished.indexOf(
      'data-testid="expert-citation-row-gsmarena"'
    );
    assert.ok(citationRowStart >= 0, `${loc}: expert citation row is rendered`);
    const citationRowEnd = polished.indexOf('</li>', citationRowStart);
    const citationRowHtml = polished.slice(citationRowStart, citationRowEnd);
    assert.ok(
      citationRowHtml.includes('rate-stars-expert'),
      `${loc}: expert citation StarRating carries rate-stars-expert`
    );

    for (const star of [5, 4, 3, 2, 1]) {
      assert.ok(
        polished.includes(`rate-rv-hist-star is-star-${star}`),
        `${loc}: histogram star carries is-star-${star}`
      );
      assert.ok(
        polished.includes(`rate-rv-bar-fill is-star-${star}`),
        `${loc}: histogram bar fill carries is-star-${star}`
      );
    }

    const metaBarStart = polished.indexOf(
      'data-testid="review-summary-meta-bar"'
    );
    assert.ok(metaBarStart >= 0, `${loc}: review-summary-meta-bar is rendered`);
    const metaBarEnd = polished.indexOf('</section>', metaBarStart);
    const metaBarHtml = polished.slice(metaBarStart, metaBarEnd);
    assert.equal(
      count(metaBarHtml, 'data-slot="badge"'),
      2,
      `${loc}: meta bar contains both confidence and filtered-spam badges`
    );

    assert.match(
      polished,
      /class="rate-verdict-sign is-pro"[^>]*>\+<\/span>/,
      `${loc}: AI synthesis renders RTINGS-style pro sign`
    );
    assert.match(
      polished,
      /class="rate-verdict-sign is-con"[^>]*>\u2212<\/span>/,
      `${loc}: AI synthesis renders RTINGS-style con sign`
    );
  }

  // A review's criteria resolve through its own criteria_version (#2071 adds
  // v7); until getRatingCriteria takes a version the output is unchanged.
  const ratings = { display: 4, battery: 5 };
  assert.deepEqual(
    normalizeReviewCriteriaRatings('smartphones', ratings, 6),
    normalizeReviewCriteriaRatings('smartphones', ratings)
  );
  assert.deepEqual(
    normalizeReviewCriteriaRatings('smartphones', ratings, null),
    normalizeReviewCriteriaRatings('smartphones', ratings, undefined)
  );

  console.warn('✅ Review summary suite passed');
}

main();
