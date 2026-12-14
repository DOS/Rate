import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/rate-domain';
import ReverseRelatedItemsSection from '../../item/ReverseRelatedItemsSection';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';

// DOS/Rate#3865: Whenever User/Buyer rating and Expert/Lab rating appear
// together on any Rate.vn surface, User rating must always render first
// (left/top) and Expert rating second (right/bottom).

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_SRC_ROOT = join(TEST_DIR, '..', '..', '..');

interface PairedRatingGuardSpec {
  readonly file: string;
  readonly blockAnchor: string;
  readonly userToken: string;
  readonly expertToken: string;
  readonly description: string;
}

/**
 * Verifies that `userToken` appears before `expertToken` within the slice of
 * `source` starting at `blockAnchor`.
 */
export function assertUserBeforeExpertInSource(
  source: string,
  spec: PairedRatingGuardSpec
): void {
  const anchorIdx = source.indexOf(spec.blockAnchor);
  assert.ok(
    anchorIdx >= 0,
    `${spec.file}: anchor ${JSON.stringify(spec.blockAnchor)} not found (${spec.description})`
  );

  const slice = source.slice(anchorIdx);
  const userIdx = slice.indexOf(spec.userToken);
  const expertIdx = slice.indexOf(spec.expertToken);

  assert.ok(
    userIdx >= 0,
    `${spec.file}: user token ${JSON.stringify(spec.userToken)} not found after ${JSON.stringify(spec.blockAnchor)} (${spec.description})`
  );
  assert.ok(
    expertIdx >= 0,
    `${spec.file}: expert token ${JSON.stringify(spec.expertToken)} not found after ${JSON.stringify(spec.blockAnchor)} (${spec.description})`
  );
  assert.ok(
    userIdx < expertIdx,
    `${spec.file}: expected User rating (${spec.userToken}) before Expert rating (${spec.expertToken}) in ${spec.description}`
  );
}

const PAIRED_USER_EXPERT_SURFACES: readonly PairedRatingGuardSpec[] = [
  {
    file: 'components/reviews/JReviewsSection.tsx',
    blockAnchor: 'data-testid="review-dual-score-grid"',
    userToken: 'data-testid="review-summary-buyer"',
    expertToken: 'data-testid="review-summary-expert"',
    description: 'review dual score grid columns',
  },
  {
    file: 'components/reviews/JReviewsSection.tsx',
    blockAnchor: 'data-testid="review-dual-score-grid"',
    userToken: 'testId="jreviews-user-score"',
    expertToken: 'testId="jreviews-expert-score"',
    description: 'review dual score grid StarRating elements',
  },
  {
    file: 'components/item/ReverseRelatedItemsSection.tsx',
    blockAnchor: '{/* Track Record KPI strip */}',
    userToken: "t('relatedKpiAvgUserLabel')",
    expertToken: "t('relatedKpiAvgExpertLabel')",
    description: 'reverse-related track record KPI cards',
  },
  {
    file: 'components/item/ReverseRelatedItemsSection.tsx',
    blockAnchor: '{/* Track Record KPI strip */}',
    userToken: '<StarRating value={avgUserStars}',
    expertToken: '<ExpertStarRating score10={avgExpertScore10}',
    description: 'reverse-related track record KPI star widgets',
  },
  {
    file: 'components/item/ReverseRelatedItemsSection.tsx',
    blockAnchor: 'visibleItems.map((rel)',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'reverse-related linked item cards',
  },
  {
    file: 'components/product/ProductCard.tsx',
    blockAnchor: 'className="rate-product-card-scores"',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'product catalog card scores',
  },
  {
    file: 'components/deals/DealFinderWorkspace.tsx',
    blockAnchor: '<span className="rate-spec-pill">{deal.brand}</span>',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'deal finder card scores',
  },
  {
    file: 'components/leaderboard/LeaderboardExplorer.tsx',
    blockAnchor: 'data-testid="leaderboard-dual-badges"',
    userToken: 'data-testid="dual-badge-user"',
    expertToken: 'data-testid="dual-badge-expert"',
    description: 'leaderboard dual badge block',
  },
  {
    file: 'components/leaderboard/LeaderboardExplorer.tsx',
    blockAnchor: 'className={styles.hubItemMeta}',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'leaderboard list item ratings',
  },
  {
    file: 'components/compare/CompareStickyHeader.tsx',
    blockAnchor: 'className={styles.floatingColMeta}',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'compare sticky header ratings',
  },
  {
    file: 'components/business/BusinessListingsExplorer.tsx',
    blockAnchor: 'effectiveRating !== null ||',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'business directory listing ratings',
  },
  {
    file: 'components/item/ChainBranchesSection.tsx',
    blockAnchor: '{priceRange}',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'chain branch card ratings',
  },
  {
    file: 'components/item/RelatedItemsFields.tsx',
    blockAnchor: 'data-testid={`related-item-link-${rel.relation_type}`}',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'forward related item ratings',
  },
  {
    file: 'components/watchlist/WatchlistWorkspace.tsx',
    blockAnchor: 'data-testid="watchlist-quick-card-ratings"',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'watchlist quick card ratings',
  },
  {
    file: 'components/watchlist/WatchlistWorkspace.tsx',
    blockAnchor: 'data-testid="watchlist-item-ratings"',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'watchlist detail card ratings',
  },
  {
    file: 'components/inspect/DeepInspectWorkspace.tsx',
    blockAnchor: '<SpecText text={batterySpec} locale={locale} />',
    userToken: '<StarRating',
    expertToken: '<ExpertStarRating',
    description: 'deep inspect master card ratings',
  },
];

function getMessages(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
}

function makeReview(id: string): ReviewItem {
  return {
    id,
    author_name: 'Buyer',
    rating_star: 5,
    comment: 'Reliable battery life and bright OLED panel for daily use.',
    variation: '256GB',
    created_at: '2026-12-01T10:00:00Z',
    reviewer_type: 'user',
    upvotes: 2,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.5,
    include_in_rating: true,
    criteria_ratings: { display: 4.8, battery: 4.5 },
    verdict: 'authentic',
    fake_probability: 0.03,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    images: [],
  };
}

describe('User rating before Expert rating regression guard (#3865)', () => {
  test('JReviewsSection renders User/Buyer rating before Expert rating across locales', () => {
    const Provider = NextIntlClientProvider as React.ComponentType<{
      locale: string;
      messages: Record<string, unknown>;
      timeZone: string;
      children?: React.ReactNode;
    }>;

    for (const locale of LOCALES) {
      const messages = pickClientMessages(
        getMessages(locale) as unknown as Record<string, unknown>,
        'productDetail'
      );
      const props: JReviewsSectionProps = {
        masterProductId: '22222222-2222-4222-8222-222222223865',
        categorySlug: 'smartphones',
        reviewCategorySlug: 'smartphones',
        productSlug: 'iphone-16-pro-max-256gb',
        productName: 'iPhone 16 Pro Max 256GB',
        averageRating: 4.6,
        userRatingWeighted: 4.6,
        ratingScore: 4.6,
        expertRating: 4.2,
        expertReviewSummary: 'Lab benchmark confirms strong display accuracy.',
        expertCitations: [
          {
            id: 'cit-3865',
            sourceSlug: 'rtings',
            sourceName: 'RTINGS.com',
            sourceDomain: 'rtings.com',
            sourceKind: 'lab_benchmark',
            sourceUrl:
              'https://www.rtings.com/phone/reviews/apple/iphone-16-pro',
            rawScore: 8.4,
            rawScaleMax: 10,
            normalizedScore5: 4.2,
            normalizedScore10: 8.4,
            testedVariantNote: '256GB',
            publishedAt: '2026-09-10T00:00:00Z',
          },
        ],
        authenticReviewCount: 2,
        ignoredReviewCount: 0,
        reviews: [makeReview('r-1'), makeReview('r-2')],
        summary: {
          total_analyzed: 2,
          authentic_pct: 100,
          suspicious_pct: 0,
          fake_pct: 0,
          pros: ['Bright screen'],
          cons: ['High price'],
          ai_summary: 'Buyers appreciate display quality.',
        },
      };

      const html = renderToStaticMarkup(
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(JReviewsSection, props)
        )
      );

      const buyerIdx = html.indexOf('data-testid="review-summary-buyer"');
      const expertIdx = html.indexOf('data-testid="review-summary-expert"');
      const userScoreIdx = html.indexOf('data-testid="jreviews-user-score"');
      const expertScoreIdx = html.indexOf(
        'data-testid="jreviews-expert-score"'
      );

      assert.ok(buyerIdx >= 0, `${locale}: renders review-summary-buyer`);
      assert.ok(expertIdx >= 0, `${locale}: renders review-summary-expert`);
      assert.ok(
        buyerIdx < expertIdx,
        `${locale}: review-summary-buyer must render before review-summary-expert`
      );
      assert.ok(
        userScoreIdx >= 0 &&
          expertScoreIdx >= 0 &&
          userScoreIdx < expertScoreIdx,
        `${locale}: jreviews-user-score must render before jreviews-expert-score`
      );
    }
  });

  test('ReverseRelatedItemsSection renders User KPI card before Expert KPI card across locales', () => {
    const Provider = NextIntlClientProvider as React.ComponentType<{
      locale: string;
      messages: Record<string, unknown>;
      timeZone: string;
      children?: React.ReactNode;
    }>;

    for (const locale of LOCALES) {
      const full = getMessages(locale) as unknown as {
        productDetail: Record<string, string>;
      };
      const messages = pickClientMessages(
        full as unknown as Record<string, unknown>,
        'productDetail'
      );

      const html = renderToStaticMarkup(
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ReverseRelatedItemsSection, {
            locale,
            entityName: 'Vinhomes',
            reverse: [
              {
                id: 'rev-3865',
                relation_type: 'developed_by',
                reverse_label_vi: 'Dự án đã phát triển',
                reverse_label_en: 'Developed Projects',
                display_order: 1,
                role_label: null,
                phase_or_scope: null,
                is_primary: true,
                sort_order: 0,
                confidence: 1,
                source_url: null,
                item: {
                  id: '11111111-1111-4111-8111-111111113865',
                  item_key: 'real-estate-projects:vinhomes-grand-park',
                  slug: 'vinhomes-grand-park',
                  name: 'Vinhomes Grand Park',
                  brand: 'Vinhomes',
                  category_slug: 'real-estate-projects',
                  category_name: 'Real Estate Projects',
                  entity_type: 'place',
                  thumbnail: null,
                  expert_rating: 4.4,
                  user_rating_weighted: 4.2,
                  rating_score: 4.2,
                  authentic_review_count: 18,
                  min_price: 2_400_000_000,
                  max_price: 6_500_000_000,
                },
              },
            ],
            reverseStats: [
              {
                relation_type: 'developed_by',
                reverse_label_vi: 'Dự án đã phát triển',
                reverse_label_en: 'Developed Projects',
                display_order: 1,
                item_count: 1,
                relation_count: 1,
                avg_expert_rating: 4.4,
                avg_user_rating: 4.2,
                total_authentic_reviews: 18,
              },
            ],
          })
        )
      );

      const userLabel = full.productDetail.relatedKpiAvgUserLabel!;
      const expertLabel = full.productDetail.relatedKpiAvgExpertLabel!;
      const reviewsLabel = full.productDetail.relatedKpiReviewsLabel!;
      const userLabelIdx = html.indexOf(userLabel);
      const expertLabelIdx = html.indexOf(expertLabel);
      const reviewsLabelIdx = html.indexOf(reviewsLabel);

      assert.ok(userLabelIdx >= 0, `${locale}: renders relatedKpiAvgUserLabel`);
      assert.ok(
        expertLabelIdx >= 0,
        `${locale}: renders relatedKpiAvgExpertLabel`
      );
      assert.ok(
        reviewsLabelIdx > expertLabelIdx,
        `${locale}: renders relatedKpiReviewsLabel after Expert KPI card`
      );
      assert.ok(
        userLabelIdx < expertLabelIdx,
        `${locale}: relatedKpiAvgUserLabel must render before relatedKpiAvgExpertLabel`
      );

      // Verify the buyer StarRating sits inside the User KPI card and ExpertStarRating inside the Expert KPI card.
      const userKpiCard = html.slice(userLabelIdx, expertLabelIdx);
      assert.ok(
        userKpiCard.includes('rate-stars') &&
          !userKpiCard.includes('rate-expert-stars'),
        `${locale}: buyer StarRating renders inside the User KPI card before Expert KPI card`
      );
      const expertKpiCard = html.slice(expertLabelIdx, reviewsLabelIdx);
      assert.ok(
        expertKpiCard.includes('rate-expert-stars'),
        `${locale}: ExpertStarRating renders inside the Expert KPI card`
      );
    }
  });

  test('static source-order guard enforces User before Expert across all paired UI surfaces', () => {
    const fileCache = new Map<string, string>();
    for (const spec of PAIRED_USER_EXPERT_SURFACES) {
      let source = fileCache.get(spec.file);
      if (source === undefined) {
        source = readFileSync(join(WEB_SRC_ROOT, spec.file), 'utf8');
        fileCache.set(spec.file, source);
      }
      assertUserBeforeExpertInSource(source, spec);
    }

    // Ensure all 11 paired UI components are covered by this guard.
    assert.equal(
      fileCache.size,
      11,
      'static guard must cover all 11 paired User+Expert UI components'
    );
  });

  test('static guard catches a deliberately reversed Expert-before-User fixture', () => {
    const reversedFixture = `
      <div data-testid="review-dual-score-grid">
        <div data-testid="review-summary-expert"><ExpertStarRating /></div>
        <div data-testid="review-summary-buyer"><StarRating /></div>
      </div>
    `;
    assert.throws(
      () =>
        assertUserBeforeExpertInSource(reversedFixture, {
          file: 'fixture.tsx',
          blockAnchor: 'data-testid="review-dual-score-grid"',
          userToken: 'data-testid="review-summary-buyer"',
          expertToken: 'data-testid="review-summary-expert"',
          description: 'reversed fixture',
        }),
      /expected User rating/
    );
  });
});
