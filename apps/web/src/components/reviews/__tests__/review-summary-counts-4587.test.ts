import assert from 'node:assert/strict';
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
import {
  computeAuthenticSummaryState,
  isCountedAuthenticBuyerReview,
  reconcileReviewAuthenticDelta,
  sumAuthenticDeltas,
} from '../review-summary-counts';

type Locale = 'vi' | 'en';
const LOCALES: readonly Locale[] = ['vi', 'en'];

function makeReview(
  index: number,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  const padded = String(index).padStart(4, '0');
  return {
    id: `11111111-1111-4111-8111-11111111${padded}`,
    author_name: `Buyer ${index}`,
    rating_star: 5,
    comment: `Verified review body #${index}`,
    variation: '256GB',
    created_at: `2026-12-01T10:00:${String(index % 60).padStart(2, '0')}Z`,
    reviewer_type: 'user',
    upvotes: 2,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1,
    include_in_rating: true,
    criteria_ratings: {
      display: 5,
      performance: 4.5,
      camera: 4.5,
      battery: 4.5,
    },
    verdict: 'authentic',
    fake_probability: 0.02,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    images: [],
    ...overrides,
  };
}

function makeFakeReview(index: number): ReviewItem {
  return makeReview(index, {
    author_name: `Spammer ${index}`,
    rating_star: 5,
    verdict: 'fake',
    flag_category: 'seeding_fake',
    include_in_rating: false,
    helpfulness_weight: 0,
  });
}

function makeExpertReview(index: number): ReviewItem {
  return makeReview(index, {
    author_name: `Lab Expert ${index}`,
    reviewer_type: 'expert',
    rating_star: 4,
  });
}

function renderComponent(
  Component: typeof JReviewsSection | typeof JReviewsSsrFacade,
  locale: Locale,
  overrides: Partial<JReviewsSectionProps> = {}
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
    masterProductId: '22222222-2222-4222-8222-222222224587',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'samsung-galaxy-a57',
    productName: 'Samsung Galaxy A57',
    averageRating: 4.8,
    userRatingWeighted: 4.88,
    storedUserRatingWeighted: 4.92,
    ratingScore: 4.88,
    expertRating: null,
    authenticReviewCount: 66,
    authenticReviewCountIsStored: true,
    ignoredReviewCount: 19,
    reviews: [],
    summary: {
      total_analyzed: 110,
      authentic_pct: 60,
      suspicious_pct: 5,
      fake_pct: 35,
      pros: ['Bright OLED display'],
      cons: ['Plastic frame'],
      ai_summary: 'Buyers praise battery life and display.',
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

function extractBuyerSummarySection(html: string): string {
  const start = html.indexOf('data-testid="review-summary-buyer"');
  assert.ok(start !== -1, 'Expected review-summary-buyer section');
  const end = html.indexOf('data-testid="review-criteria"', start);
  return end !== -1 ? html.slice(start, end) : html.slice(start, start + 3000);
}

function extractUserScoreCount(html: string): string {
  const buyerHead = extractBuyerSummarySection(html);
  const match = buyerHead.match(
    /<span class="rate-stars-count"[^>]*>([^<]+)<\/span>/
  );
  assert.ok(
    match,
    `Expected rate-stars-count inside buyer summary: ${buyerHead}`
  );
  return match[1]!;
}

function extractUserScoreScope(html: string): string {
  const match = html.match(
    /<span[^>]*data-testid="jreviews-user-score-scope"[^>]*>([^<]+)<\/span>/
  );
  assert.ok(
    match,
    'Expected element with data-testid="jreviews-user-score-scope"'
  );
  return match[1]!;
}

function extractUserScoreTitle(html: string): string {
  const match = html.match(
    /data-testid="jreviews-user-score"[^>]*title="([^"]*)"|title="([^"]*)"[^>]*data-testid="jreviews-user-score"/
  );
  assert.ok(match, 'Expected title attribute on jreviews-user-score');
  return match[1] ?? match[2] ?? '';
}

const COMPONENTS = [
  { name: 'JReviewsSsrFacade', Component: JReviewsSsrFacade },
  { name: 'JReviewsSection', Component: JReviewsSection },
] as const;

describe('Review summary counts parity & scope labeling (DOS/Rate#4587)', () => {
  test('uses stored authenticReviewCount (>50 reviews truncated to first 50) in summary box, keeps authenticLoaded for tabs, labels loaded-only filtered count, and quotes stored user_rating_weighted on 5-star scale', () => {
    // 110 total reviews in DB; page 1 loads 50: 31 authentic (all 4-star -> loaded avg 4.00) + 19 filtered.
    const page1Reviews: ReviewItem[] = [
      ...Array.from({ length: 31 }, (_, idx) =>
        makeReview(idx + 1, { rating_star: 4 })
      ),
      ...Array.from({ length: 19 }, (_, idx) => makeFakeReview(idx + 32)),
      makeExpertReview(900),
    ];

    // Full 110 loaded reviews (simulating after "Load more"): 66 authentic + 44 filtered.
    const allLoadedReviews: ReviewItem[] = [
      ...Array.from({ length: 66 }, (_, idx) =>
        makeReview(idx + 1, { rating_star: 4 })
      ),
      ...Array.from({ length: 44 }, (_, idx) => makeFakeReview(idx + 67)),
      makeExpertReview(900),
    ];

    for (const { name, Component } of COMPONENTS) {
      for (const locale of LOCALES) {
        const dict = (locale === 'en' ? enMessages : viMessages).reviews;

        // 1. Page 1 truncated (51 loaded out of 111 total, nextCursor present)
        const htmlPage1 = renderComponent(Component, locale, {
          authenticReviewCount: 66,
          authenticReviewCountIsStored: true,
          ignoredReviewCount: 19,
          totalReviewCount: 111,
          initialNextCursor: 'cursor-page-2',
          userRatingWeighted: 4.88,
          storedUserRatingWeighted: 4.92,
          ratingScore: 4.88,
          hasMultipleVariants: false,
          hasSocialReviews: false,
          reviews: page1Reviews,
        });

        // Summary box buyer score shows stored 66, never 31.
        const userScoreCount = extractUserScoreCount(htmlPage1);
        assert.equal(
          userScoreCount,
          '(66)',
          `${name}/${locale}: summary buyer count must show stored (66), got: ${userScoreCount}`
        );

        // Tooltip uses stored count (66) and stored user_rating_weighted (★ 4,92 / ★ 4.92), not loaded 4.00.
        const title = extractUserScoreTitle(htmlPage1);
        const expectedAvg = locale === 'vi' ? '★ 4,92' : '★ 4.92';
        assert.ok(
          title.includes('66') && title.includes(expectedAvg),
          `${name}/${locale}: tooltip must quote stored count 66 and stored weighted avg ${expectedAvg}, got: ${title}`
        );
        assert.equal(
          title.includes(locale === 'vi' ? '4,00' : '4.00'),
          false,
          `${name}/${locale}: tooltip must not quote truncated loaded-page avg 4.00 when storedUserRatingWeighted is present`
        );

        // Single-variant item with 66 <= 111 total should not claim multi-variant / social scope.
        assert.equal(
          htmlPage1.includes('data-testid="jreviews-user-score-scope"'),
          false,
          `${name}/${locale}: single-variant truncated page must not render multi-variant/social scope note`
        );

        // Filtered badge explicitly notes that 19 is within the 51 loaded reviews.
        const expectedLoadedBadge =
          locale === 'vi'
            ? 'Đã lọc 19 đánh giá ảo hoặc spam (trong 51 đã tải)'
            : 'Filtered 19 fake or spam reviews (in 51 loaded)';
        assert.ok(
          htmlPage1.includes(expectedLoadedBadge),
          `${name}/${locale}: filtered badge must label loaded scope when not all reviews are loaded`
        );

        // List tab strictly uses authenticLoaded (31), matching tabAll (32 = 31 authentic + 1 expert).
        assert.ok(
          htmlPage1.includes(dict.tabAll.replace('{count}', '32')),
          `${name}/${locale}: tabAll reflects loaded visible count (32)`
        );
        assert.ok(
          htmlPage1.includes(dict.tabAuthentic.replace('{count}', '31')),
          `${name}/${locale}: tabAuthentic reflects authenticLoaded (31), not stored (66)`
        );

        // 2. When all 111 reviews are loaded (after Load more), headline count stays 66 and filtered badge drops loaded qualifier.
        const htmlAllLoaded = renderComponent(Component, locale, {
          authenticReviewCount: 66,
          authenticReviewCountIsStored: true,
          ignoredReviewCount: 44,
          totalReviewCount: 111,
          initialNextCursor: null,
          userRatingWeighted: 4.88,
          storedUserRatingWeighted: 4.92,
          ratingScore: 4.88,
          hasMultipleVariants: false,
          hasSocialReviews: false,
          reviews: allLoadedReviews,
        });

        const allLoadedScoreCount = extractUserScoreCount(htmlAllLoaded);
        assert.equal(
          allLoadedScoreCount,
          '(66)',
          `${name}/${locale}: headline buyer count stays (66) after loading all reviews`
        );
        const expectedFullBadge =
          locale === 'vi'
            ? 'Đã lọc 44 đánh giá ảo hoặc spam'
            : 'Filtered 44 fake or spam reviews';
        assert.ok(
          htmlAllLoaded.includes(expectedFullBadge),
          `${name}/${locale}: filtered badge drops loaded qualifier once all reviews are loaded`
        );
        assert.equal(
          htmlAllLoaded.includes(locale === 'vi' ? 'đã tải)' : 'loaded)'),
          false,
          `${name}/${locale}: no loaded-only qualifier when all reviews are loaded`
        );
        assert.ok(
          htmlAllLoaded.includes(dict.tabAuthentic.replace('{count}', '66')),
          `${name}/${locale}: tabAuthentic updates to 66 after loading all reviews`
        );

        // 3. When server-side total is explicitly supplied (ignoredReviewCountIsTotal: true), no loaded qualifier.
        const htmlServerTotalIgnored = renderComponent(Component, locale, {
          authenticReviewCount: 66,
          ignoredReviewCount: 44,
          ignoredReviewCountIsTotal: true,
          totalReviewCount: 111,
          initialNextCursor: 'cursor-page-2',
          reviews: page1Reviews,
        });
        assert.ok(
          htmlServerTotalIgnored.includes(expectedFullBadge),
          `${name}/${locale}: server-side total ignored count renders without loaded qualifier`
        );

        // 4. When storedUserRatingWeighted is null (even if userRatingWeighted holds a Bayesian fallback), tooltip labels loaded-page avg scope with star notation.
        const htmlNoStoredAvg = renderComponent(Component, locale, {
          authenticReviewCount: 66,
          ignoredReviewCount: 19,
          totalReviewCount: 111,
          initialNextCursor: 'cursor-page-2',
          userRatingWeighted: 4.88,
          storedUserRatingWeighted: null,
          ratingScore: 4.88,
          reviews: page1Reviews,
        });
        const noStoredTitle = extractUserScoreTitle(htmlNoStoredAvg);
        const expectedLoadedStarAvg = locale === 'vi' ? '★ 4,00' : '★ 4.00';
        assert.ok(
          noStoredTitle.includes('51') &&
            noStoredTitle.includes(expectedLoadedStarAvg),
          `${name}/${locale}: tooltip labels loaded scope (${expectedLoadedStarAvg}) when storedUserRatingWeighted is null even if Bayesian userRatingWeighted is set, got: ${noStoredTitle}`
        );

        // 5. When authenticReviewCountIsStored is false (first-page fallback), summary follows authenticLoaded (31), not a frozen fallback prop.
        const htmlFallbackCount = renderComponent(Component, locale, {
          authenticReviewCount: 32,
          authenticReviewCountIsStored: false,
          ignoredReviewCount: 19,
          totalReviewCount: 111,
          initialNextCursor: 'cursor-page-2',
          reviews: page1Reviews,
        });
        assert.equal(
          extractUserScoreCount(htmlFallbackCount),
          '(31)',
          `${name}/${locale}: non-stored fallback prop must fall back to authenticLoaded (31)`
        );
      }
    }
  });

  test('renders stored Item-level count and visible scope notes: all-variants on two-variant Item, social-reviews only with positive social evidence, and neutral whole-product otherwise', () => {
    // Two-variant Item (e.g. 512GB vs 1TB): 512GB variant has 2 authentic + 1 fake loaded, Item total is 25 authentic.
    const variantReviews: ReviewItem[] = [
      makeReview(1, { rating_star: 5, variation: '512GB' }),
      makeReview(2, { rating_star: 5, variation: '512GB' }),
      makeFakeReview(3),
      makeExpertReview(4),
    ];

    for (const { name, Component } of COMPONENTS) {
      for (const locale of LOCALES) {
        const dict = (locale === 'en' ? enMessages : viMessages).reviews;

        const twoVariantHtml = renderComponent(Component, locale, {
          productSlug: 'apple-macbook-pro-m5-512gb',
          productName: 'Apple MacBook Pro M5 512GB',
          authenticReviewCount: 25,
          authenticReviewCountIsStored: true,
          ignoredReviewCount: 1,
          totalReviewCount: 4,
          initialNextCursor: null,
          storedUserRatingWeighted: 4.85,
          ratingScore: 4.78,
          hasMultipleVariants: true,
          hasSocialReviews: false,
          reviews: variantReviews,
        });

        const scoreCount = extractUserScoreCount(twoVariantHtml);
        assert.equal(
          scoreCount,
          '(25)',
          `${name}/${locale}: two-variant Item shows stored Item-level count (25), not variant count (2)`
        );
        const scopeText = extractUserScoreScope(twoVariantHtml);
        const expectedAllVariants =
          locale === 'vi' ? 'gồm mọi phiên bản' : 'across all variants';
        assert.ok(
          scopeText.includes(expectedAllVariants),
          `${name}/${locale}: two-variant Item renders visible scope note "${expectedAllVariants}", got: ${scopeText}`
        );
        // Tab still reflects only this variant's loaded authentic reviews (2).
        assert.ok(
          twoVariantHtml.includes(dict.tabAuthentic.replace('{count}', '2')),
          `${name}/${locale}: tabAuthentic reflects variant loaded count (2)`
        );

        // Single-variant Item with positive social evidence (hasSocialReviews: true).
        const socialScopeHtml = renderComponent(Component, locale, {
          productSlug: 'apple-macbook-neo',
          productName: 'Apple MacBook Neo',
          authenticReviewCount: 68,
          authenticReviewCountIsStored: true,
          ignoredReviewCount: 1,
          totalReviewCount: 4,
          initialNextCursor: null,
          storedUserRatingWeighted: 4.76,
          ratingScore: 4.72,
          hasMultipleVariants: false,
          hasSocialReviews: true,
          reviews: variantReviews,
        });
        assert.equal(extractUserScoreCount(socialScopeHtml), '(68)');
        const socialScopeText = extractUserScoreScope(socialScopeHtml);
        const expectedSocial =
          locale === 'vi'
            ? 'gồm đánh giá mạng xã hội'
            : 'includes social reviews';
        assert.ok(
          socialScopeText.includes(expectedSocial),
          `${name}/${locale}: single-variant Item with social evidence renders "${expectedSocial}", got: ${socialScopeText}`
        );

        // Single-variant Item with excess stored count (e.g. unclustered listings) and NO social evidence -> neutral whole-product label.
        const neutralScopeHtml = renderComponent(Component, locale, {
          productSlug: 'apple-macbook-neo',
          productName: 'Apple MacBook Neo',
          authenticReviewCount: 12,
          authenticReviewCountIsStored: true,
          ignoredReviewCount: 1,
          totalReviewCount: 4,
          initialNextCursor: null,
          storedUserRatingWeighted: 4.76,
          ratingScore: 4.72,
          hasMultipleVariants: false,
          hasSocialReviews: false,
          reviews: variantReviews,
        });
        assert.equal(extractUserScoreCount(neutralScopeHtml), '(12)');
        const neutralScopeText = extractUserScoreScope(neutralScopeHtml);
        const expectedNeutral =
          locale === 'vi' ? 'trên toàn sản phẩm' : 'across the whole product';
        assert.ok(
          neutralScopeText.includes(expectedNeutral),
          `${name}/${locale}: excess count without social evidence must render neutral "${expectedNeutral}", got: ${neutralScopeText}`
        );
      }
    }
  });

  test('reconciles stored summary totals idempotently across submit, delete, and optimistic vote confirm/rollback across the zero-weight boundary', () => {
    assert.equal(isCountedAuthenticBuyerReview(makeReview(1)), true);
    assert.equal(isCountedAuthenticBuyerReview(makeFakeReview(2)), false);
    assert.equal(isCountedAuthenticBuyerReview(makeExpertReview(3)), false);

    // 1. Optimistic downvote pushes a suspicious review (baseline weight 0.25 -> counted) to weight 0,
    //    then server confirms weight 0 -> delta must remain -1 (never double-decremented to -2).
    const suspiciousId = 'rev-suspicious-1';
    let deltas = new Map<string, -1 | 1>();
    deltas = reconcileReviewAuthenticDelta(deltas, true, suspiciousId, false);
    assert.equal(sumAuthenticDeltas(deltas), -1);
    deltas = reconcileReviewAuthenticDelta(deltas, true, suspiciousId, false);
    assert.equal(
      sumAuthenticDeltas(deltas),
      -1,
      'Confirming an optimistic zero-weight vote must stay -1, never -2'
    );

    // 2. Rollback after rejected vote (403/429/5xx) restores weight 0.25 -> delta must return to 0.
    deltas = reconcileReviewAuthenticDelta(deltas, true, suspiciousId, true);
    assert.equal(
      sumAuthenticDeltas(deltas),
      0,
      'Rolling back a rejected vote must restore delta to 0'
    );
    assert.equal(deltas.size, 0);

    // 3. Reverse direction: upvote lifts a 0-weight review above 0, confirmed by server -> +1 (never +2).
    const zeroWeightId = 'rev-zero-1';
    deltas = reconcileReviewAuthenticDelta(deltas, false, zeroWeightId, true);
    deltas = reconcileReviewAuthenticDelta(deltas, false, zeroWeightId, true);
    assert.equal(sumAuthenticDeltas(deltas), 1);

    // 4. Deleting a review on a fully loaded single-variant product drops count 5 -> 4 with no false scope label.
    const deleteDeltas = reconcileReviewAuthenticDelta(
      new Map(),
      true,
      'rev-owned-1',
      false
    );
    const afterDelete = computeAuthenticSummaryState({
      safeAuthenticProp: 5,
      authenticReviewCountIsStored: true,
      authenticLoaded: 4,
      sessionAuthenticDelta: sumAuthenticDeltas(deleteDeltas),
      knownTotalReviewCount: 4,
      loadedReviewCount: 4,
      hasNextCursor: false,
      ignoredReviewCountIsTotal: false,
      hasMultipleVariants: false,
      hasSocialReviews: false,
    });
    assert.equal(afterDelete.authenticCount, 4);
    assert.equal(
      afterDelete.scopeKey,
      null,
      'Deleting a review must not produce a false excess-count scope label'
    );

    // 5. Submitting a counted review (+1) and later deleting it in the same session reconciles back to 0.
    let submitDeltas = reconcileReviewAuthenticDelta(
      new Map(),
      false,
      'rev-new-1',
      true
    );
    assert.equal(sumAuthenticDeltas(submitDeltas), 1);
    const afterSubmit = computeAuthenticSummaryState({
      safeAuthenticProp: 66,
      authenticReviewCountIsStored: true,
      authenticLoaded: 32,
      sessionAuthenticDelta: sumAuthenticDeltas(submitDeltas),
      knownTotalReviewCount: 111,
      loadedReviewCount: 51,
      hasNextCursor: true,
      ignoredReviewCountIsTotal: false,
      hasMultipleVariants: false,
      hasSocialReviews: false,
    });
    assert.equal(afterSubmit.authenticCount, 67);
    assert.equal(afterSubmit.hasUnloadedReviews, true);
    assert.equal(afterSubmit.showLoadedScopeForIgnored, true);
    assert.equal(afterSubmit.scopeKey, null);

    submitDeltas = reconcileReviewAuthenticDelta(
      submitDeltas,
      false,
      'rev-new-1',
      false
    );
    assert.equal(sumAuthenticDeltas(submitDeltas), 0);
  });
});
