import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { compactReviewsForClient } from '../compact-client-props';
import {
  pickProductDetailClientMessages,
  pruneProductDetailClientMessages,
} from '../ProductDetailClientMessages';
import JReviewsSection, {
  type JReviewsSectionProps,
} from '@/components/reviews/JReviewsSection';
import JReviewsSsrFacade from '@/components/reviews/JReviewsSsrFacade';
import { pickClientMessages } from '@/lib/client-messages';
import {
  evaluateReviewTrustAssessment,
  type ReviewItem,
} from '@/lib/review-scoring';

function makeRealisticCrawledReview(
  index: number,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  const day = String(1 + (index % 28)).padStart(2, '0');
  const hour = String(index % 24).padStart(2, '0');
  const base: ReviewItem = {
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    author_name: `Khach hang ${index + 1}`,
    rating_star: index % 5 === 0 ? 4 : 5,
    rating_exact: null,
    comment:
      'Man hinh AMOLED 120Hz sang ro ngoai troi, pin 5000mAh dung 1.5 ngay thoai mai, camera chup dem it nhieu hat, may mat khi luot web va xem video.',
    variation: index % 3 === 0 ? '256GB / Xanh Navy' : null,
    created_at: `2026-12-${day}T${hour}:30:00.000Z`,
    edited_at: null,
    seller_reply:
      index % 4 === 0
        ? 'Cam on quy khach da tin tuong ung ho cua hang chinh hang.'
        : null,
    seller_reply_at:
      index % 4 === 0 ? `2026-12-${day}T${hour}:45:00.000Z` : null,
    origin: 'crawl',
    reviewer_type: 'user',
    upvotes: index % 7,
    downvotes: index % 11 === 0 ? 1 : 0,
    report_count: 0,
    helpfulness_weight: 1.0,
    include_in_rating: true,
    criteria_ratings: {},
    criteria_version: null,
    verdict: 'authentic',
    fake_probability: 0.03,
    flag_category: 'authentic',
    reason: null,
    signals: {
      model_version: 'seeding-v4',
      token_entropy: 4.81,
    },
    images: [],
    value_tier: null,
    ...overrides,
  };
  base.trust_assessment = evaluateReviewTrustAssessment(base, {
    verdict: base.writer_verdict,
    points: [
      ...(base.writer_pros ?? []),
      ...(base.writer_cons ?? []),
      ...Object.values(base.writer_criterion_points ?? {}).flatMap((entry) => [
        ...(entry.pros ?? []),
        ...(entry.cons ?? []),
      ]),
    ],
  });
  return base;
}

describe('ProductDetailView review payload compaction (DOS/Rate#4633)', () => {
  test('strips client-derivable trust_assessment and empty optional fields while preserving exact trust parity', () => {
    const crawled = makeRealisticCrawledReview(0);
    const formV2 = makeRealisticCrawledReview(1, {
      origin: 'community',
      comment: 'Dung on.',
      writer_verdict:
        'Dang mua trong phan khuc tam trung nho pin ben va man dep.',
      writer_pros: ['Pin 5000mAh dung tron 2 ngay', 'Man hinh 120Hz muot'],
      writer_cons: ['Sac 45W hoi lau so voi doi thu'],
      writer_criterion_points: {
        camera: { pros: ['Chup thieu sang giu chi tiet tot'], cons: [] },
      },
      criteria_ratings: { display: 5, battery: 5, camera: 4 },
      criteria_version: 8,
      value_tier: 'excellent',
    });

    const compacted = compactReviewsForClient([crawled, formV2]);
    assert.equal(compacted.length, 2);

    const [compactCrawled, compactV2] = compacted;
    assert.ok(compactCrawled && compactV2);

    assert.equal(Object.hasOwn(compactCrawled, 'trust_assessment'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'signals'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'fake_probability'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'edited_at'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'reason'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'criteria_ratings'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'images'), false);
    assert.equal(Object.hasOwn(compactCrawled, 'value_tier'), false);

    assert.deepEqual(
      evaluateReviewTrustAssessment(compactCrawled),
      crawled.trust_assessment,
      'crawled review client derivation must match server trust_assessment'
    );

    assert.equal(Object.hasOwn(compactV2, 'trust_assessment'), false);
    assert.deepEqual(
      evaluateReviewTrustAssessment(compactV2),
      formV2.trust_assessment,
      'Form v2 review client derivation must read writer_verdict and writer_* points'
    );
  });

  test('reduces serialized 50-review payload by > 50% (> 28 KB) without dropping any reviews', () => {
    const fiftyReviews = Array.from({ length: 50 }, (_, i) =>
      makeRealisticCrawledReview(i)
    );
    const beforeBytes = Buffer.byteLength(JSON.stringify(fiftyReviews), 'utf8');
    const compacted = compactReviewsForClient(fiftyReviews);
    const afterBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    const savedBytes = beforeBytes - afterBytes;
    const reductionRatio = savedBytes / beforeBytes;

    assert.equal(compacted.length, 50);
    assert.ok(
      beforeBytes >= 50_000,
      `expected realistic 50-review fixture >= 50 KB, got ${beforeBytes} B`
    );
    assert.ok(
      savedBytes >= 28_000 && reductionRatio >= 0.5,
      `expected >= 28 KB and >= 50% savings on 50 reviews, got saved=${savedBytes} B (${(reductionRatio * 100).toFixed(1)}%)`
    );
  });

  test('JReviewsSsrFacade and JReviewsSection render identical HTML for full vs compacted reviews', () => {
    const viPath = path.resolve(__dirname, '../../../../locales/vi.json');
    const viMessages = JSON.parse(fs.readFileSync(viPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const clientMessages = pickClientMessages(viMessages, 'productDetail');
    const IntlProvider =
      NextIntlClientProvider as unknown as React.ComponentType<{
        readonly locale: string;
        readonly timeZone: string;
        readonly messages: Record<string, unknown>;
        readonly children?: React.ReactNode;
      }>;
    const renderHtml = (el: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale: 'vi',
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: clientMessages,
          },
          el
        )
      );

    const reviews = [
      makeRealisticCrawledReview(0),
      makeRealisticCrawledReview(1, {
        origin: 'community',
        comment: 'Dung on.',
        writer_verdict: 'Pin ben, man dep, dang tien.',
        writer_pros: ['Pin 5000mAh dung tron 2 ngay'],
        writer_cons: ['Sac chua nhanh nhat'],
        criteria_ratings: { display: 5, battery: 5, camera: 4 },
        criteria_version: 8,
        value_tier: 'excellent',
      }),
      makeRealisticCrawledReview(2, {
        reviewer_type: 'expert',
        rating_star: 4,
        helpfulness_weight: 2.0,
      }),
    ];

    const baseProps: JReviewsSectionProps = {
      masterProductId: 'master-test-4633',
      categorySlug: 'smartphones',
      reviewCategorySlug: 'smartphones',
      productSlug: 'test-phone',
      productName: 'Test Phone',
      averageRating: 4.5,
      userRatingWeighted: 4.5,
      storedUserRatingWeighted: 4.5,
      ratingScore: 4.5,
      expertRating: null,
      authenticReviewCount: 2,
      authenticReviewCountIsStored: true,
      ignoredReviewCount: 0,
      reviews,
      initialNextCursor: null,
      totalReviewCount: 3,
      summary: {
        total_analyzed: 3,
        authentic_pct: 100,
        fake_pct: 0,
        suspicious_pct: 0,
        ai_summary: null,
        pros: [],
        cons: [],
      },
    };

    const compactedProps: JReviewsSectionProps = {
      ...baseProps,
      reviews: compactReviewsForClient(reviews),
    };

    assert.equal(
      renderHtml(React.createElement(JReviewsSsrFacade, compactedProps)),
      renderHtml(React.createElement(JReviewsSsrFacade, baseProps)),
      'JReviewsSsrFacade HTML must be byte-for-byte identical after review compaction'
    );
    assert.equal(
      renderHtml(React.createElement(JReviewsSection, compactedProps)),
      renderHtml(React.createElement(JReviewsSection, baseProps)),
      'JReviewsSection HTML must be byte-for-byte identical after review compaction'
    );
  });

  test('pruneProductDetailClientMessages omits proven-unused legacy and Wave 86 productDetail and reviews keys', () => {
    const viPath = path.resolve(__dirname, '../../../../locales/vi.json');
    const enPath = path.resolve(__dirname, '../../../../locales/en.json');
    const viMessages = JSON.parse(fs.readFileSync(viPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const enMessages = JSON.parse(fs.readFileSync(enPath, 'utf8')) as Record<
      string,
      unknown
    >;

    const unusedPdKeys = [
      'priceHistoryCurrentPriceLabel',
      'priceHistoryStrikethroughLabel',
      'priceHistoryMedianLabel',
      'priceHistoryMinLabel',
      'priceHistoryMaxLabel',
    ] as const;

    const unusedRevKeys = [
      'overallScoreTitle',
      'defaultExpertSummary',
      'updatingLabTestsTitle',
      'expertReviewsCountNote',
      'expertSourceRawLabel',
      'criteriaMatrixHeading',
      'normalizedByHelpfulnessBadge',
      'aiAuthenticityHeading',
      'tabIgnored',
      'starHistogramTotal',
      // Wave 86 (#4652) dead review debug/breakdown keys (#4658)
      'authenticPctBadge',
      'suspiciousPctBadge',
      'fakePctBadge',
      'authenticityCompactHeading',
      'ratingWeightBadge',
      'ratingWeightTitle',
      'trustModelBadge',
      'weightWhySummary',
      'aiReasonPrefix',
      'weightExplanationShippingOnly',
      'weightExplanationFiller',
      'weightExplanationSabotage',
      'weightExplanationBombing',
      'weightExplanationSeeding',
      'weightExplanationStarsOnly',
      'weightExplanationPlatformLabel',
      'weightExplanationLowEffort',
    ] as const;

    const fullOptions = {
      categorySlug: 'smartphones',
      hasOffersOrHistory: true,
      showValueCalculator: true,
      showPriceWatch: true,
      showSocialSignals: true,
      useReviewFormV2: true,
    } as const;

    for (const [locale, messages] of [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const) {
      const picked = pickClientMessages(messages, 'productDetail');
      const pruned = pruneProductDetailClientMessages(picked, fullOptions);
      const delta = pickProductDetailClientMessages(
        messages,
        'productDetail',
        fullOptions
      );

      for (const [bagName, bag] of [
        ['pruned', pruned],
        ['delta', delta],
      ] as const) {
        const pd = bag.productDetail as Record<string, unknown>;
        const rev = bag.reviews as Record<string, unknown>;
        for (const unusedPdKey of unusedPdKeys) {
          assert.equal(
            Object.hasOwn(pd, unusedPdKey),
            false,
            `${locale} (${bagName}): expected unused productDetail.${unusedPdKey} to be pruned`
          );
        }
        for (const unusedRevKey of unusedRevKeys) {
          assert.equal(
            Object.hasOwn(rev, unusedRevKey),
            false,
            `${locale} (${bagName}): expected unused reviews.${unusedRevKey} to be pruned`
          );
        }
        // Live keys remain intact
        assert.ok(Object.hasOwn(pd, 'offersTitle'));
        assert.ok(Object.hasOwn(rev, 'loadMoreReviewsBtn'));
        assert.ok(Object.hasOwn(rev, 'flagAuthenticLabel'));
        assert.ok(Object.hasOwn(rev, 'notAvailableShort'));
        assert.ok(Object.hasOwn(rev, 'blendNoteInsufficientData'));
      }

      // Zero-reference Wave 86 keys are removed from locale catalogs too
      const rawReviews = messages.reviews as Record<string, unknown>;
      const rawProductCard = messages.productCard as Record<string, unknown>;
      for (const deadCatalogKey of [
        'authenticPctBadge',
        'suspiciousPctBadge',
        'fakePctBadge',
      ]) {
        assert.equal(
          Object.hasOwn(rawReviews, deadCatalogKey),
          false,
          `${locale}: zero-ref reviews.${deadCatalogKey} should be removed from locale catalog`
        );
      }
      assert.equal(
        Object.hasOwn(rawProductCard, 'sources'),
        false,
        `${locale}: zero-ref productCard.sources should be removed from locale catalog`
      );
    }

    // Strict key parity across vi.json and en.json for reviews and productCard
    for (const ns of ['reviews', 'productCard'] as const) {
      const viKeys = Object.keys(
        viMessages[ns] as Record<string, unknown>
      ).sort();
      const enKeys = Object.keys(
        enMessages[ns] as Record<string, unknown>
      ).sort();
      assert.deepEqual(
        viKeys,
        enKeys,
        `vi.json and en.json must stay in 100% key parity for ${ns}`
      );
    }
  });
});
