import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { buildKeySpecLine } from '../../../lib/product-competitors';
import type { ReviewItem } from '../../../lib/review-scoring';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';
import JReviewsSsrFacade from '../JReviewsSsrFacade';

const WEB_ROOT = resolve(import.meta.dirname, '../../../../');

function makeReview(
  id: string,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id,
    author_name: 'Nguyen Van A',
    rating_star: 5,
    comment: 'Nhân viên giao hàng chậm nhưng đóng gói kỹ và hàng chuẩn.',
    variation: '256GB',
    created_at: '2026-12-20T08:00:00Z',
    reviewer_type: 'user',
    upvotes: 3,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.2,
    include_in_rating: true,
    criteria_ratings: {},
    verdict: 'authentic',
    fake_probability: 0.02,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    images: [],
    ...overrides,
  };
}

function renderReviews(
  Component: typeof JReviewsSection | typeof JReviewsSsrFacade,
  locale: 'vi' | 'en',
  reviews: ReviewItem[]
): string {
  const full = locale === 'vi' ? viMessages : enMessages;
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
    masterProductId: '22222222-2222-4222-8222-222222226921',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'test-phone-6921',
    productName: 'Test Phone 6921',
    averageRating: 4.5,
    userRatingWeighted: 4.5,
    ratingScore: 4.5,
    expertRating: null,
    authenticReviewCount: reviews.length,
    ignoredReviewCount: 0,
    reviews,
    summary: {
      total_analyzed: reviews.length,
      authentic_pct: 100,
      suspicious_pct: 0,
      fake_pct: 0,
      ai_summary: '',
      pros: [],
      cons: [],
    },
  };

  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(Component, props)
    )
  );
}

describe('PDP review header alignment and offer merchant dedup (#6921)', () => {
  test('locks review header row to nowrap with flex-1 author cluster and overflow-wrap', () => {
    const css = readFileSync(
      resolve(WEB_ROOT, 'src/components/reviews/JReviewsSection.module.css'),
      'utf8'
    );
    assert.match(
      css,
      /\.chd\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*align-items:\s*flex-start;/
    );
    assert.match(
      css,
      /\.cau\s*\{[^}]*flex:\s*1\s+1\s+0%;[^}]*overflow-wrap:\s*anywhere;/
    );
  });

  test('moves routedToMerchantBadge and sponsorship badges below row 1 in both JReviewsSection and JReviewsSsrFacade', () => {
    const merchantRoutedReview = makeReview('rev-merchant-routed', {
      comment: 'Đóng gói đẹp, giao hàng nhanh',
    });
    const sponsoredReview = makeReview('rev-sponsored-balanced', {
      comment:
        'Máy được tài trợ, dùng tốt nhưng pin hơi tiếc một chút khi chơi game',
    });

    for (const locale of ['vi', 'en'] as const) {
      const msgs = (locale === 'vi' ? viMessages : enMessages).reviews;
      const expectedMerchantBadge = msgs.routedToMerchantBadge;
      const expectedSponsoredBadge = msgs.sponsorshipBadgeSponsoredBalanced;

      for (const Component of [JReviewsSection, JReviewsSsrFacade]) {
        const html = renderReviews(Component, locale, [merchantRoutedReview]);
        const cardIdx = html.indexOf('data-testid="review-card"');
        assert.ok(cardIdx >= 0, `${locale}: renders review card`);
        const cardHtml = html.slice(cardIdx);

        const starIdx = cardHtml.indexOf('rate-stars');
        const badgeRowIdx = cardHtml.indexOf(
          'flex flex-wrap items-center gap-2'
        );
        const badgeIdx = cardHtml.indexOf(expectedMerchantBadge);
        assert.ok(starIdx > 0, `${locale}: renders star rating`);
        assert.ok(
          cardHtml.includes('shrink-0'),
          `${locale}: keeps shrink-0 on star rating`
        );
        assert.ok(
          starIdx < badgeRowIdx,
          `${locale}: stars render inside header row before badge row`
        );
        assert.ok(
          badgeIdx > badgeRowIdx,
          `${locale}: routedToMerchantBadge must actually render below row 1`
        );

        const sponsoredHtml = renderReviews(Component, locale, [
          sponsoredReview,
        ]);
        const spCardIdx = sponsoredHtml.indexOf('data-testid="review-card"');
        assert.ok(spCardIdx >= 0, `${locale}: renders sponsored review card`);
        const spCardHtml = sponsoredHtml.slice(spCardIdx);
        const spStarIdx = spCardHtml.indexOf('rate-stars');
        const spBadgeRowIdx = spCardHtml.indexOf(
          'flex flex-wrap items-center gap-2'
        );
        const spBadgeIdx = spCardHtml.indexOf(expectedSponsoredBadge);
        assert.ok(spStarIdx > 0, `${locale}: renders sponsored star rating`);
        assert.ok(
          spStarIdx < spBadgeRowIdx,
          `${locale}: stars stay above badge row on sponsored card`
        );
        assert.ok(
          spBadgeIdx > spBadgeRowIdx,
          `${locale}: sponsorship badge must render below row 1`
        );
      }
    }
  });

  test('wires resolveOfferMerchantDisplay into PDP sidebar cheapest offers without duplicating merchant names', () => {
    const pageSrc = readFileSync(
      resolve(WEB_ROOT, 'src/app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    const sellersStart = pageSrc.indexOf('data-testid="pdv-sidebar-sellers"');
    const sellersEnd = pageSrc.indexOf('{/* Card 4:', sellersStart);
    assert.ok(sellersStart >= 0, 'pdv-sidebar-sellers exists');
    assert.ok(sellersEnd > sellersStart, 'Card 4 follows pdv-sidebar-sellers');
    const sellersSlice = pageSrc.slice(sellersStart, sellersEnd);
    assert.ok(
      sellersSlice.includes('resolveOfferMerchantDisplay('),
      'sidebar cheapest offers uses resolveOfferMerchantDisplay'
    );
    assert.ok(
      sellersSlice.includes('!showStoreBadgeOnSecondLine'),
      'renders inline StoreLogoIcon on line 1 when merchant matches store label'
    );
    assert.match(
      sellersSlice,
      /\{showStoreBadgeOnSecondLine && \(/,
      'renders second-line store badge only when merchant differs from store label'
    );
    assert.doesNotMatch(
      sellersSlice,
      /\/10\b/,
      'keeps sidebar ratings strictly on 5-star scale'
    );
  });

  test('truncates long multi-word hardware spec strings at word boundaries in buildKeySpecLine', () => {
    const line = buildKeySpecLine(
      {
        key_specs: {
          chip: 'Snapdragon 8 Elite Gen 5 Octa-core Mobile Platform with Adreno 830 GPU and Hardware Ray Tracing Support',
        },
        specifications: {},
        ram_gb: 16,
        storage_gb: 512,
        battery_mah: 5500,
      },
      'smartphones'
    );
    const chipSegment = line.split(' • ')[0]!;
    assert.ok(chipSegment.length <= 80, 'chip segment stays <= 80 chars');
    assert.equal(
      chipSegment,
      'Snapdragon 8 Elite Gen 5 Octa-core Mobile Platform with Adreno 830 GPU and',
      'does not clip mid-word ("Hardware" / "Ray" / "Tracing")'
    );
  });
});
