import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import {
  RATING_CRITERIA_CATEGORIES,
  getRatingCriteria,
} from '@repo/shared-data/rules';
import JReviewsSection, {
  buildJReviewsMarkdown,
  normalizeReviewCriteriaRatings,
  type JReviewsSectionProps,
} from '../../components/reviews/JReviewsSection';
import ReviewFormV2 from '../../components/reviews/ReviewFormV2';
import { pickClientMessages } from '../client-messages';
import { EMPTY_RADAR_SIGNAL, type RadarSignal } from '../deal-radar';
import {
  isFilteredOutReview,
  isPendingReview,
  reviewBadgeKind,
  blendNoteKey,
  sponsorshipBadgeKey,
  submitErrorKey,
  weightExplanationCopy,
} from '../review-display';
import {
  computeCombinedDualScore,
  detectStarDistributionAnomaly,
  evaluateReviewTrustAssessment,
  type ReviewItem,
} from '../rate-api';

function renderReviewsSection(
  locale: 'vi' | 'en' | 'cs',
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
  const baseProps: JReviewsSectionProps = {
    masterProductId: '22222222-2222-4222-8222-222222221727',
    categorySlug: 'smartphones',
    reviewCategorySlug:
      'reviewCategorySlug' in overrides
        ? overrides.reviewCategorySlug
        : (overrides.categorySlug ?? 'smartphones'),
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
      React.createElement(JReviewsSection, baseProps)
    )
  );
}

function main() {
  console.warn('🧪 Review display suite');

  // A community review is stored unanalyzed with a NULL flag category, which
  // the read path turns into 'authentic'. It must show as pending, not authentic.
  const pending = {
    verdict: 'unanalyzed' as const,
    flag_category: 'authentic' as const,
    include_in_rating: false,
    helpfulness_weight: 0,
  };
  assert.equal(isPendingReview(pending), true);
  assert.equal(reviewBadgeKind(pending), 'pending');
  assert.equal(isFilteredOutReview(pending), false);

  const flagged = {
    verdict: 'suspicious' as const,
    flag_category: 'low_value_coin_spam' as const,
    include_in_rating: false,
    helpfulness_weight: 0,
  };
  assert.equal(reviewBadgeKind(flagged), 'low_value_coin_spam');
  assert.equal(isFilteredOutReview(flagged), true);

  const counted = {
    verdict: 'authentic' as const,
    flag_category: 'authentic' as const,
    include_in_rating: true,
    helpfulness_weight: 1.2,
  };
  assert.equal(reviewBadgeKind(counted), 'authentic');
  assert.equal(isFilteredOutReview(counted), false);
  // A crawled review with no verdict yet keeps its category badge.
  assert.equal(
    reviewBadgeKind({ verdict: null, flag_category: 'seeding_fake' }),
    'seeding_fake'
  );
  assert.equal(
    isFilteredOutReview({ ...counted, helpfulness_weight: 0 }),
    true
  );

  // Every error code the route returns maps to a localized key; unknown or
  // missing codes fall back to the generic message.
  assert.equal(submitErrorKey('AUTH_REQUIRED'), 'errLoginRequired');
  assert.equal(submitErrorKey('AUTH_INVALID'), 'errLoginRequired');
  assert.equal(submitErrorKey('FORBIDDEN'), 'errRealAccountRequired');
  assert.equal(submitErrorKey('DUPLICATE_REVIEW'), 'errDuplicateReview');
  assert.equal(submitErrorKey('RATE_LIMITED'), 'errRateLimited');
  assert.equal(submitErrorKey('RATE_LIMIT_EXCEEDED'), 'errRateLimited');
  assert.equal(submitErrorKey('REJECTED'), 'errInvalidReview');
  assert.equal(submitErrorKey('INVALID_BODY'), 'errInvalidReview');
  assert.equal(submitErrorKey('NO_LINKED_LISTING'), 'errNoLinkedListing');
  assert.equal(submitErrorKey('INVALID_REVIEW'), 'v2ErrInvalid');
  assert.equal(submitErrorKey('PERSIST_FAILED'), 'errSubmitFailed');
  assert.equal(submitErrorKey('constructor'), 'errSubmitFailed');
  assert.equal(submitErrorKey(undefined), 'errSubmitFailed');

  // Disclosure badges follow the independence axis, organic reviews get none.
  assert.equal(
    sponsorshipBadgeKey('sponsored_balanced'),
    'sponsorshipBadgeSponsoredBalanced'
  );
  assert.equal(
    sponsorshipBadgeKey('sponsored_promo'),
    'sponsorshipBadgeSponsoredPromo'
  );
  assert.equal(
    sponsorshipBadgeKey('incentivized'),
    'sponsorshipBadgeIncentivized'
  );
  assert.equal(sponsorshipBadgeKey('affiliate'), 'sponsorshipBadgeAffiliate');
  assert.equal(sponsorshipBadgeKey('organic'), null);
  assert.equal(sponsorshipBadgeKey('undisclosed_paid'), null);

  // The Vietnamese copy matches the server-built strings it replaces, so vi
  // pages render exactly as before.
  const vi = JSON.parse(
    readFileSync(new URL('../../../locales/vi.json', import.meta.url), 'utf8')
  ) as { reviews: Record<string, string> };
  const disclosures = [
    'Máy được tài trợ, dùng tốt nhưng pin hơi tiếc một chút khi chơi game',
    'Máy được tài trợ, tuyệt vời, mua ngay đi mọi người',
    'Đánh giá 5 sao để nhận voucher, máy dùng ổn định',
    'Mua qua link affiliate bên dưới để có giá tốt nhất nhé',
  ];
  let badges = 0;
  for (const comment of disclosures) {
    const assessment = evaluateReviewTrustAssessment({
      id: comment,
      rating_star: 5,
      comment,
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
      helpfulness_weight: 1,
    } as ReviewItem);
    const key = sponsorshipBadgeKey(assessment.independence);
    assert.equal(
      key ? vi.reviews[key] : null,
      assessment.sponsorshipBadgeVi,
      comment
    );
    if (key) badges += 1;
  }
  assert.equal(
    badges,
    disclosures.length,
    'every disclosure sample gets a badge'
  );

  const anomaly = detectStarDistributionAnomaly(
    Array.from({ length: 6 }, () => ({
      rating_star: 5,
      comment: 'Tốt',
      flag_category: 'authentic' as const,
    }))
  );
  assert.equal(anomaly.isAnomalous, true);
  assert.equal(
    String(vi.reviews.starAnomalyWarning)
      .replace('{fiveStarPct}', String(anomaly.fiveStarRatioPct))
      .replace('{lowEffortPct}', String(anomaly.lowEffortOrSeedingRatioPct)),
    anomaly.warningLabelVi
  );

  // Every weight explanation case rebuilds the Vietnamese server text; the
  // formula case and assessments cached without a kind keep the server text.
  const fill = (template: string, values: Record<string, string>) =>
    template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '');
  const weightSamples: Array<[string, Partial<ReviewItem>]> = [
    ['shipping_only', { comment: 'Giao hàng nhanh, đóng gói cẩn thận' }],
    [
      'filler',
      {
        comment: 'Nhận xét cho đủ chữ để nhận xu thôi',
        flag_category: 'low_value_coin_spam',
      },
    ],
    [
      'sabotage',
      {
        comment: 'Máy dùng rất mượt, pin trâu suốt cả ngày',
        flag_category: 'competitor_sabotage',
      },
    ],
    [
      'bombing',
      {
        comment: 'Máy dùng rất mượt, pin trâu suốt cả ngày',
        flag_category: 'review_bombing',
      },
    ],
    [
      'seeding',
      {
        comment: 'Máy dùng rất mượt, pin trâu suốt cả ngày',
        flag_category: 'seeding_fake',
      },
    ],
    ['stars_only', { comment: '' }],
    ['platform_label', { comment: 'Hài lòng' }],
    ['low_effort', { comment: 'Ổn áp nha mọi người' }],
    ['formula', { comment: 'Máy dùng rất mượt, pin trâu suốt cả ngày nha' }],
  ];
  for (const [kind, overrides] of weightSamples) {
    const { breakdown } = evaluateReviewTrustAssessment({
      id: kind,
      rating_star: 5,
      comment: '',
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
      helpfulness_weight: 1,
      ...overrides,
    } as ReviewItem);
    assert.equal(breakdown.explanationKind, kind, `sample for ${kind}`);
    const copy = weightExplanationCopy(breakdown);
    const text =
      'key' in copy ? fill(vi.reviews[copy.key]!, copy.values) : copy.text;
    // The UI calls this the trust level, apart from the rating weight on
    // the badge (DOS/Rate#1215); the rest is the server's text.
    assert.equal(
      text,
      'key' in copy
        ? // The server text writes 0.25x; the UI message uses the vi comma (#2413).
          breakdown.explanationVi
            .replace(/^Trọng số /, 'Ước tính ')
            .replace(/(\d)\.(\d)/g, '$1,$2')
        : breakdown.explanationVi,
      kind
    );
    assert.ok(!text.startsWith('Trọng số'), `${kind} says Trọng số`);
    assert.equal('key' in copy, kind !== 'formula', `${kind} is localized`);
  }
  // Reviews that cover the product as well as delivery are not shipping-only
  // (DOS/Rate#596): Shopee's structured product fields and any product word
  // count, matched as whole words.
  const assess = (comment: string) =>
    evaluateReviewTrustAssessment({
      id: comment,
      rating_star: 5,
      comment,
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
      helpfulness_weight: 1,
    } as ReviewItem);
  for (const comment of [
    'Chất lượng sản phẩm:tốt\nĐúng với mô tả:đúng mô tả\nTính năng nổi bật:dep\n\nĐóng gói cẩn thận. Giao hàng nhanh chóng.',
    'Lần đầu tiên mình đặt điện thoại qua Ecommerce. Khá run. Nhưng giao hàng khá nhanh.',
    'Giao hàng nhanh, máy đẹp, đóng gói kỹ',
    'Sản phẩm rất tốt, giao hàng nhanh',
    'Chất lượng tốt, giao hàng nhanh chóng',
    'Hàng đẹp, ship nhanh',
    'Đẹp lắm, giao hàng nhanh',
    'Giao hàng nhanh, sản phẩm tuyệt vời',
    'Hàng chất lượng, giao hàng nhanh',
    'Sản phẩm chuẩn, giao nhanh',
    'Hàng đúng mô tả, giao nhanh',
    'sản phẩm tốt giao hàng nhanh',
    'Đúng như mô tả, giao hàng nhanh',
    'Hàng tuyệt vời, giao hàng nhanh',
    'Hàng nhận được tốt, giao nhanh',
  ]) {
    const a = assess(comment);
    assert.notEqual(a.breakdown.explanationKind, 'shipping_only', comment);
    assert.equal(a.routesTo, 'product', comment);
  }
  for (const comment of [
    'Giao hàng nhanh, đóng gói cẩn thận',
    'Giao hàng nhanh như chớp, shipper thân thiện',
    'Shopping vui, giao hàng nhanh',
    'Đóng gói đẹp, giao hàng nhanh',
    'Sản phẩm được đóng gói cẩn thận, giao nhanh',
    'Shipper chạy nhanh, giao hàng đúng giờ',
    'Shop cam kết giao hàng đúng hẹn',
    'Giao hàng rất tốt, đóng gói cẩn thận',
    'Hộp đẹp, giao nhanh',
    'Đóng gói hàng đẹp, giao nhanh',
    'Hộp đựng đẹp, giao nhanh',
    'Giao hàng nhanh, đóng gói rất đẹp',
    'Nhận hàng tốt, giao nhanh',
    'Chất lượng đóng gói tốt, giao nhanh',
  ]) {
    const a = assess(comment);
    assert.equal(a.breakdown.explanationKind, 'shipping_only', comment);
    assert.equal(a.routesTo, 'merchant', comment);
  }

  const cached = { weight: 0.25, explanationVi: 'Trọng số 0.25x: cũ' };
  assert.deepEqual(weightExplanationCopy(cached), {
    text: cached.explanationVi,
  });
  assert.deepEqual(
    weightExplanationCopy({
      ...cached,
      explanationKind: 'constructor' as never,
    }),
    { text: cached.explanationVi }
  );
  // DOS/Rate#850: NaN weight, prototype keys, and control chars in explanationVi
  assert.equal(
    isFilteredOutReview({ ...counted, helpfulness_weight: Number.NaN }),
    true
  );
  assert.equal(sponsorshipBadgeKey('constructor' as never), null);
  assert.equal(
    blendNoteKey('constructor' as never),
    'blendNoteInsufficientData'
  );
  assert.deepEqual(
    weightExplanationCopy({
      weight: Number.NaN,
      explanationVi: '  Trọng số\u0000\r\n0.00x  ',
      explanationKind: 'seeding',
    }),
    { key: 'weightExplanationSeeding', values: { weight: '0,00' } }
  );
  assert.deepEqual(
    weightExplanationCopy({
      weight: 1,
      explanationVi: '  A=1\u0000\r\nB=1  ',
      explanationKind: 'formula',
    }),
    { text: 'A=1 B=1' }
  );

  const blendCases: Array<
    [string, Parameters<typeof computeCombinedDualScore>[0]]
  > = [
    ['blended', { userScore: 8, expertScore: 9, userConfidence: 0.7 }],
    [
      'separate_low_confidence',
      { userScore: 8, expertScore: 9, userConfidence: 0.3 },
    ],
    ['user_only', { userScore: 8, expertScore: null, userConfidence: 0.3 }],
    ['expert_only', { userScore: null, expertScore: 9, userConfidence: 0 }],
    [
      'insufficient_data',
      { userScore: null, expertScore: null, userConfidence: 0 },
    ],
  ];
  for (const [mode, params] of blendCases) {
    const result = computeCombinedDualScore(params);
    assert.equal(result.blendMode, mode);
    assert.equal(
      vi.reviews[blendNoteKey(result.blendMode)],
      result.blendFormulaNoteVi,
      mode
    );
  }

  // The keys exist in every locale.
  const keys = [
    'ratingWeightBadge',
    'ratingWeightTitle',
    'trustModelBadge',
    'weightWhySummary',
    'weightExplanationShippingOnly',
    'weightExplanationFiller',
    'weightExplanationSabotage',
    'weightExplanationBombing',
    'weightExplanationSeeding',
    'weightExplanationStarsOnly',
    'weightExplanationPlatformLabel',
    'weightExplanationLowEffort',
    'blendNoteBlended',
    'blendNoteSeparateLowConfidence',
    'blendNoteUserOnly',
    'blendNoteExpertOnly',
    'blendNoteInsufficientData',
    'sponsorshipBadgeSponsoredBalanced',
    'sponsorshipBadgeSponsoredPromo',
    'sponsorshipBadgeIncentivized',
    'sponsorshipBadgeAffiliate',
    'starAnomalyWarning',
    'flagPendingLabel',
    'flagPendingDesc',
    'errLoginRequired',
    'errRealAccountRequired',
    'errDuplicateReview',
    'errRateLimited',
    'errInvalidReview',
    'errSubmitFailed',
  ];
  for (const locale of ['vi', 'en', 'cs']) {
    const messages = JSON.parse(
      readFileSync(
        new URL(`../../../locales/${locale}.json`, import.meta.url),
        'utf8'
      )
    ) as Record<string, Record<string, string>>;
    for (const key of keys) {
      assert.ok(messages.reviews?.[key], `${locale}.reviews.${key} is missing`);
    }
    assert.ok(
      messages.homePage?.pendingAnalysisBadge,
      `${locale}.homePage.pendingAnalysisBadge is missing`
    );
    assert.ok(
      messages.merchants?.flagPendingAnalysis,
      `${locale}.merchants.flagPendingAnalysis is missing`
    );
  }

  // Czech pages write the formula's decimals with a comma; vi and en keep
  // the dot, and Vietnamese free text is left alone (DOS/Rate#1411).
  const formula = 'A=1 · B=1 · C=1.2 · D=1 · E=1 · F=1 -> 1.20x';
  assert.deepEqual(
    weightExplanationCopy(
      { weight: 1.2, explanationVi: formula, explanationKind: 'formula' },
      'cs'
    ),
    { text: 'A=1 · B=1 · C=1,2 · D=1 · E=1 · F=1 -> 1,20x' }
  );
  assert.deepEqual(
    weightExplanationCopy({ weight: 1.2, explanationVi: formula }, 'cs'),
    { text: 'A=1 · B=1 · C=1,2 · D=1 · E=1 · F=1 -> 1,20x' },
    'a cached row without a kind'
  );
  assert.deepEqual(
    weightExplanationCopy(
      { weight: 1.2, explanationVi: formula, explanationKind: 'formula' },
      'en'
    ),
    { text: formula }
  );
  assert.deepEqual(weightExplanationCopy(cached, 'cs'), {
    text: cached.explanationVi,
  });
  const cs = JSON.parse(
    readFileSync(new URL('../../../locales/cs.json', import.meta.url), 'utf8')
  );
  // No dot decimal anywhere in the review section's Czech messages.
  for (const [key, text] of Object.entries(cs.reviews)) {
    if (typeof text !== 'string') continue;
    assert.doesNotMatch(text, /\d\.\d/, `cs reviews.${key}`);
  }

  // DOS/Rate#1727 (1): Zero-review products suppress 100% green badge/bar and
  // show neutral muted insufficient-data copy; positive total_analyzed keeps it.
  const localeDicts = {
    vi: viMessages.reviews,
    en: enMessages.reviews,
    cs: csMessages.reviews,
  } as const;
  for (const loc of ['vi', 'en', 'cs'] as const) {
    const dict = localeDicts[loc];
    for (const emptyTotal of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null as unknown as number,
      undefined as unknown as number,
    ]) {
      const zeroHtml = renderReviewsSection(loc, {
        summary: {
          total_analyzed: emptyTotal,
          authentic_pct: 100,
          suspicious_pct: 20,
          fake_pct: 10,
          pros: [],
          cons: [],
          ai_summary: null,
        },
      });
      assert.match(zeroHtml, /data-testid="jreviews-authenticity-empty-badge"/);
      assert.match(zeroHtml, /data-testid="jreviews-authenticity-empty-note"/);
      assert.ok(zeroHtml.includes(dict.notAvailableShort));
      assert.ok(zeroHtml.includes(dict.blendNoteInsufficientData));
      assert.doesNotMatch(zeroHtml, /<div[^>]*bg-status-(?:good|warn|bad)-fg/);
      assert.doesNotMatch(zeroHtml, /(?:Thực chất|Authentic|Skutečné):\s*100/);
      assert.doesNotMatch(zeroHtml, /(?:Nghi vấn|suspicious|Podezřelé):\s*20/i);
      assert.doesNotMatch(
        zeroHtml,
        /(?:Đánh giá ảo|Fake reviews|Falešné recenze):\s*10/
      );
    }

    const positiveHtml = renderReviewsSection(loc, {
      summary: {
        total_analyzed: 6,
        authentic_pct: 90,
        suspicious_pct: 5,
        fake_pct: 5,
        pros: [],
        cons: [],
        ai_summary: null,
      },
    });
    assert.doesNotMatch(
      positiveHtml,
      /data-testid="jreviews-authenticity-empty-badge"/
    );
    assert.doesNotMatch(
      positiveHtml,
      /data-testid="jreviews-authenticity-empty-note"/
    );
    assert.match(positiveHtml, /bg-status-good-fg"[^>]*width:90%/);
    assert.match(positiveHtml, /(?:Thực chất|Authentic|Skutečné):\s*90/);
  }

  // DOS/Rate#1727 (2): Copied Reviews Markdown localizes Deal Radar strings.
  const mdSampleReview = {
    id: 'rev-md-1',
    author_name: 'Buyer One',
    reviewer_type: 'user',
    rating_star: 5,
    helpfulness_weight: 1.25,
    include_in_rating: true,
    flag_category: 'authentic',
    verdict: 'authentic',
    upvotes: 3,
    downvotes: 0,
    report_count: 0,
    comment: 'Solid battery life and clean display.',
    created_at: '2026-11-01T00:00:00Z',
  } as ReviewItem;
  const genuineRadar: RadarSignal = {
    ...EMPTY_RADAR_SIGNAL,
    verdict: 'genuine_deal',
    savingsPct: 12.5,
  };
  const trapRadar: RadarSignal = {
    ...EMPTY_RADAR_SIGNAL,
    verdict: 'fake_sale_trap',
    fakeMarkupPct: 18,
  };
  assert.match(
    buildJReviewsMarkdown({
      productName: 'iPhone 16 Pro',
      reviews: [mdSampleReview],
      radarSignal: genuineRadar,
      locale: 'vi',
    }),
    /- \*\*Price signal:\*\* ✅ Dưới giá trung vị \(-12,5%\)/
  );
  const enMd = buildJReviewsMarkdown({
    productName: 'iPhone 16 Pro',
    reviews: [mdSampleReview],
    radarSignal: genuineRadar,
    locale: 'en',
  });
  assert.match(enMd, /- \*\*Price signal:\*\* ✅ Below median \(-12\.5%\)/);
  assert.doesNotMatch(enMd, /Dưới giá trung vị|Đáy giá đa sàn|Cảnh báo/);
  const csMd = buildJReviewsMarkdown({
    productName: 'iPhone 16 Pro',
    reviews: [mdSampleReview],
    radarSignal: trapRadar,
    locale: 'cs',
  });
  assert.match(
    csMd,
    /- \*\*Price signal:\*\* 🚨 Upozornění na falešnou slevu \(\+18,0\s*%\)/
  );
  assert.doesNotMatch(csMd, /Dưới giá trung vị|Đáy giá đa sàn|Cảnh báo/);
  const jreviewsSrc = readFileSync(
    new URL('../../components/reviews/JReviewsSection.tsx', import.meta.url),
    'utf8'
  );
  assert.match(jreviewsSrc, /radarMarkdownCell\(radarSignal,\s*locale\)/);
  assert.doesNotMatch(jreviewsSrc, /radarMarkdownCell\(radarSignal\)/);

  // DOS/Rate#1727 (3): Star filter pills, write-review disclosure, and
  // 5x5 criterion star controls expose WCAG states and 2.5.3 names.
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prevV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  try {
    process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
    for (const loc of ['vi', 'en', 'cs'] as const) {
      const dict = localeDicts[loc];
      const closedHtml = renderReviewsSection(loc);
      assert.match(
        closedHtml,
        new RegExp(
          `role="group"[^>]*aria-label="${escapeRe(dict.starFilterAll)}"`
        )
      );
      assert.match(
        closedHtml,
        new RegExp(
          `aria-pressed="true"[^>]*>${escapeRe(dict.starFilterAll)}</button>`
        )
      );
      for (const tierLabel of ['5 ★', '4 ★', '3 ★', '2 ★', '1 ★']) {
        assert.match(
          closedHtml,
          new RegExp(
            `aria-pressed="false"[^>]*>${escapeRe(tierLabel)}</button>`
          )
        );
      }
      assert.match(
        closedHtml,
        new RegExp(
          `<button[^>]*aria-expanded="false"(?![^>]*aria-controls)[^>]*>${escapeRe(dict.openWriteFormBtn)}</button>`
        )
      );

      const openHtml = renderReviewsSection(loc, {
        defaultWriteFormOpen: true,
      });
      const toggleMatch = openHtml.match(
        new RegExp(
          `<button[^>]*aria-expanded="true"[^>]*aria-controls="([^"]+)"[^>]*>${escapeRe(dict.closeFormBtn)}</button>`
        )
      );
      assert.ok(toggleMatch?.[1], `${loc}: open toggle exposes aria-controls`);
      assert.match(
        openHtml,
        new RegExp(`<form id="${escapeRe(toggleMatch[1])}"`)
      );

      for (const cKey of [
        'criteriaScreen',
        'criteriaPerformance',
        'criteriaCamera',
        'criteriaBattery',
        'criteriaValue',
      ] as const) {
        const label = dict[cKey].replace(/&/g, '&amp;');
        assert.match(
          openHtml,
          new RegExp(`role="group"[^>]*aria-label="${escapeRe(label)}"`)
        );
        for (const star of [1, 2, 3, 4, 5]) {
          const pressed = star === 5 ? 'true' : 'false';
          assert.match(
            openHtml,
            new RegExp(
              `aria-pressed="${pressed}"[^>]*aria-label="${escapeRe(label)}: ${star}/5 ★"[^>]*>★</button>`
            )
          );
        }
      }
    }

    const ineligibleHtml = renderReviewsSection('en', {
      masterProductId: undefined,
      defaultWriteFormOpen: true,
    });
    assert.doesNotMatch(ineligibleHtml, /<form\b/);
    assert.doesNotMatch(ineligibleHtml, /Write a review|✕ Close form/);

    delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    const v2OpenHtml = renderReviewsSection('en', {
      defaultWriteFormOpen: true,
    });
    const v2Match = v2OpenHtml.match(
      /<button[^>]*aria-expanded="true"[^>]*aria-controls="([^"]+)"[^>]*>✕ Close form<\/button>/
    );
    assert.ok(v2Match?.[1], 'v2 open toggle exposes aria-controls');
    assert.match(
      v2OpenHtml,
      new RegExp(
        `<div id="${escapeRe(v2Match[1])}">(?:<!--[^>]*-->)*<div[^>]*aria-busy="true"[^>]*></div>`
      ),
      'v2 open container renders accessible Suspense loading fallback on sync SSR (#3938)'
    );

    // DOS/Rate#3938: ReviewFormV2 must stay code-split via React.lazy inside
    // JReviewsSection.tsx so read-only PDV visitors never download authoring JS.
    assert.doesNotMatch(
      jreviewsSrc,
      /^\s*import\s+(?!type\b)[^;]*?from\s+['"](?:\.\/|@\/components\/reviews\/)ReviewFormV2(?:\.tsx)?['"]/m,
      'JReviewsSection.tsx must not statically value-import ReviewFormV2 (#3938)'
    );
    assert.doesNotMatch(
      jreviewsSrc,
      /^\s*import\s+['"](?:\.\/|@\/components\/reviews\/)ReviewFormV2(?:\.tsx)?['"]/m,
      'JReviewsSection.tsx must not side-effect import ReviewFormV2 (#3938)'
    );
    assert.doesNotMatch(
      jreviewsSrc,
      /<ReviewFormV2\b/,
      'JReviewsSection.tsx must render LazyReviewFormV2 instead of eager ReviewFormV2 (#3938)'
    );
    assert.match(
      jreviewsSrc,
      /React\.lazy\(\(\)\s*=>\s*import\(['"]\.\/ReviewFormV2['"]\)\)/,
      'JReviewsSection.tsx must code-split ReviewFormV2 via React.lazy (#3938)'
    );

    // DOS/Rate#1837: ReviewFormV2 renders Czech criterion labels on /cs across
    // every category instead of falling back to English, and JReviewsSection
    // drives criteriaAverages + review card badges from getRatingCriteria with
    // legacy mapping, zero double-counting, extra valid keys, and cs comma scores.
    const renderFormV2 = (
      loc: 'vi' | 'en' | 'cs',
      categorySlug?: string
    ): string => {
      const full =
        loc === 'en' ? enMessages : loc === 'cs' ? csMessages : viMessages;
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
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ReviewFormV2, {
            masterProductId: '22222222-2222-4222-8222-222222221837',
            productName: 'Test Product',
            categorySlug,
            defaultAuthorName: 'Tester',
            onStored: () => {},
          })
        )
      );
    };

    for (const cat of RATING_CRITERIA_CATEGORIES) {
      const expectedCriteria = getRatingCriteria(cat);
      const csFormHtml = renderFormV2('cs', cat).replaceAll('&amp;', '&');
      const enFormHtml = renderFormV2('en', cat).replaceAll('&amp;', '&');
      const viFormHtml = renderFormV2('vi', cat).replaceAll('&amp;', '&');
      for (const crit of expectedCriteria) {
        assert.ok(
          csFormHtml.includes(crit.label.cs),
          `cs ReviewFormV2 (${cat}) must render ${crit.label.cs}`
        );
        assert.match(
          csFormHtml,
          new RegExp(
            `role="radiogroup"[^>]*aria-label="${escapeRe(crit.label.cs)}"`
          ),
          `cs ReviewFormV2 (${cat}) radiogroup aria-label must be Czech`
        );
        assert.match(
          csFormHtml,
          new RegExp(`aria-label="${escapeRe(crit.label.cs)}: 4,5 hvězdiček"`),
          `cs ReviewFormV2 (${cat}) half-star radio aria-label must use Czech label and comma`
        );
        if (crit.label.cs !== crit.label.en) {
          assert.ok(
            !csFormHtml.includes(`>${crit.label.en}<`),
            `cs ReviewFormV2 (${cat}) must not fall back to English ${crit.label.en}`
          );
        }
        assert.ok(
          enFormHtml.includes(crit.label.en),
          `en ReviewFormV2 (${cat}) must render ${crit.label.en}`
        );
        assert.ok(
          viFormHtml.includes(crit.label.vi),
          `vi ReviewFormV2 (${cat}) must render ${crit.label.vi}`
        );
      }
    }

    // DOS/Rate#2065: editing a laptop review written with criteria v1 keeps
    // the stars of keys the newest list still has and lists the `thermals`
    // star (no key in v7) in a visible notice instead of dropping it silently.
    const renderEditForm = (
      loc: 'vi' | 'en' | 'cs',
      criteriaVersion: number | null,
      ratings: Record<string, number>
    ): string => {
      const full =
        loc === 'en' ? enMessages : loc === 'cs' ? csMessages : viMessages;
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
          { locale: loc, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ReviewFormV2, {
            masterProductId: '22222222-2222-4222-8222-222222222065',
            productName: 'Test Laptop',
            categorySlug: 'laptops',
            defaultAuthorName: 'Tester',
            onStored: () => {},
            editingReview: {
              id: 'edit-2065',
              author_name: 'Tester',
              reviewer_type: 'user',
              rating_star: 4,
              criteria_ratings: ratings,
              criteria_version: criteriaVersion,
              writer_verdict: 'Hợp văn phòng, quạt hơi ồn khi tải nặng.',
              writer_pros: ['Pin dùng cả ngày'],
              writer_cons: ['Quạt ồn khi tải nặng'],
              writer_criterion_points:
                ratings.thermals != null
                  ? {
                      thermals: {
                        pros: [],
                        cons: ['Quạt ồn khi tải nặng'],
                      },
                    }
                  : {},
            } as unknown as ReviewItem,
          })
        )
      );
    };
    for (const loc of ['vi', 'en', 'cs'] as const) {
      const oldLabel = getRatingCriteria('laptops', 1).find(
        (c) => c.key === 'thermals'
      )!.label[loc];
      const oldHtml = renderEditForm(loc, 1, {
        performance: 5,
        thermals: 3,
        keyboard: 4,
        value: 4,
      });
      assert.match(
        oldHtml,
        /data-testid="review-v2-dropped-criteria"/,
        `${loc}: notice shown for the dropped star`
      );
      assert.match(
        oldHtml,
        /data-testid="review-v2-dropped-thermals"[^>]*><strong>[^<]+<\/strong>/
      );
      assert.ok(oldHtml.includes(oldLabel), `${loc}: old label ${oldLabel}`);
      assert.ok(oldHtml.includes('Quạt ồn khi tải nặng'));
      assert.ok(!/review-v2-dropped-keyboard/.test(oldHtml));
      const currentHtml = renderEditForm(loc, 7, {
        performance: 5,
        keyboard: 4,
        value: 4,
      });
      assert.ok(
        !currentHtml.includes('review-v2-dropped-criteria'),
        `${loc}: no notice when nothing is dropped`
      );
    }
  } finally {
    if (prevV2 === undefined)
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    else process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = prevV2;
  }

  // DOS/Rate#1837: normalizeReviewCriteriaRatings unit coverage.
  assert.deepEqual(normalizeReviewCriteriaRatings('smartphones', null), {});
  assert.deepEqual(normalizeReviewCriteriaRatings('smartphones', [1, 2]), {});
  assert.deepEqual(
    normalizeReviewCriteriaRatings('smartphones', {
      screen: 4,
      performance: 4.5,
      camera: 5,
      battery: 4,
      value: 5,
    }),
    {
      display: 4,
      performance: 4.5,
      camera: 5,
      battery: 4,
      value: 5,
    }
  );
  // Canonical key wins over legacy key on the same review (no double-counting).
  assert.deepEqual(
    normalizeReviewCriteriaRatings('smartphones', {
      display: 4.5,
      screen: 2,
      value: 5,
    }),
    { display: 4.5, value: 5 }
  );
  assert.deepEqual(
    normalizeReviewCriteriaRatings('earbuds', {
      sound: 4.5,
      screen: 1.5,
      anc: 4,
      camera: 2,
      performance: 5,
      value: 5,
    }),
    { sound: 4.5, anc: 4, value: 5 }
  );
  // Legacy earbud/watch/tablet/laptop mappings drop unmapped legacy keys.
  assert.deepEqual(
    normalizeReviewCriteriaRatings('earbuds', {
      screen: 4.5,
      performance: 5,
      camera: 4,
      battery: 3.5,
      value: 5,
    }),
    { sound: 4.5, anc: 4, battery: 3.5, value: 5 }
  );
  assert.deepEqual(
    normalizeReviewCriteriaRatings('smartwatches', {
      screen: 4,
      performance: 5,
      camera: 5,
      battery: 4.5,
      value: 5,
    }),
    { display: 4, battery: 4.5, value: 5 }
  );
  assert.deepEqual(
    normalizeReviewCriteriaRatings('laptops', {
      screen: 4,
      performance: 4.5,
      camera: 5,
      battery: 4,
      value: 5,
    }),
    { display: 4, performance: 4.5, battery: 4, value: 5 }
  );
  // Extra valid RatingCriterionKeys on a review are retained; bad keys/stars dropped.
  const protoCarrier = Object.assign(Object.create({ display: 5 }), {
    display: 4.5,
    value: 5,
    sound: 4.5,
    anc: 4,
    unknown_key: 5,
    battery: 0,
    camera: 6,
    design: Number.NaN,
  });
  assert.deepEqual(
    normalizeReviewCriteriaRatings('smartphones', protoCarrier),
    { display: 4.5, value: 5, sound: 4.5, anc: 4 }
  );

  // DOS/Rate#1837: JReviewsSection SSR across earbuds, smartwatches, laptops,
  // tablets, and smartphones in vi/en/cs.
  const makeReview = (
    id: string,
    criteria_ratings: Record<string, number>,
    helpfulness_weight = 1
  ): ReviewItem =>
    ({
      id,
      author_name: `Buyer ${id}`,
      reviewer_type: 'user',
      rating_star: 4.5,
      helpfulness_weight,
      include_in_rating: true,
      flag_category: 'authentic',
      verdict: 'authentic',
      upvotes: 1,
      downvotes: 0,
      report_count: 0,
      comment: 'Detailed buyer experience over several weeks of daily usage.',
      created_at: '2026-11-20T00:00:00Z',
      criteria_ratings,
    }) as ReviewItem;

  // 1) Earbuds v2 + legacy v1 review on /cs, /en, /vi: shows sound, anc,
  //    comfort, calls, battery, value; never camera or screen; comma decimals on /cs.
  const earbudReviews = [
    makeReview('eb-v2', {
      sound: 4.5,
      anc: 4,
      comfort: 4.5,
      calls: 3.5,
      value: 5,
    }),
    makeReview('eb-v1', {
      screen: 3.5,
      performance: 5,
      camera: 5,
      battery: 4.5,
      value: 4,
    }),
  ];
  const csEarbudsHtml = renderReviewsSection('cs', {
    categorySlug: 'earbuds',
    reviewCategorySlug: null,
    reviews: earbudReviews,
  });
  for (const key of ['sound', 'anc', 'battery', 'comfort', 'calls', 'value']) {
    assert.match(csEarbudsHtml, new RegExp(`data-criterion-card="${key}"`));
  }
  for (const forbidden of ['camera', 'screen', 'performance']) {
    assert.doesNotMatch(
      csEarbudsHtml,
      new RegExp(`data-criterion-card="${forbidden}"`)
    );
    assert.doesNotMatch(
      csEarbudsHtml,
      new RegExp(`data-testid="review-criterion-badge-${forbidden}"`)
    );
  }
  // sound average = (4.5 + 3.5) / 2 = 4,0; anc average = (4 + 5) / 2 = 4,5.
  assert.match(
    csEarbudsHtml,
    /data-criterion-card="sound"[\s\S]*?Kvalita zvuku[\s\S]*?data-rating="4,0"/
  );
  assert.match(
    csEarbudsHtml,
    /data-criterion-card="anc"[\s\S]*?Potlačení hluku[\s\S]*?data-rating="4,5"/
  );
  assert.match(
    csEarbudsHtml,
    /data-testid="review-criterion-badge-sound"[^>]*>\s*<span class="rate-rv-inline-label">Kvalita zvuku<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,5</
  );
  assert.match(
    csEarbudsHtml,
    /data-testid="review-criterion-badge-comfort"[^>]*>\s*<span class="rate-rv-inline-label">Pohodlí při nošení<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,5</
  );
  assert.match(
    csEarbudsHtml,
    /data-testid="review-criterion-badge-calls"[^>]*>\s*<span class="rate-rv-inline-label">Mikrofon a hovory<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>3,5</
  );
  assert.doesNotMatch(csEarbudsHtml, /Fotoaparát/);
  assert.doesNotMatch(csEarbudsHtml, /\d\.\d\/5/);

  const enEarbudsHtml = renderReviewsSection('en', {
    categorySlug: 'earbuds',
    reviewCategorySlug: 'earbuds',
    reviews: earbudReviews,
  });
  assert.match(
    enEarbudsHtml,
    /data-testid="review-criterion-badge-sound"[^>]*>\s*<span class="rate-rv-inline-label">Sound quality<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4\.5</
  );
  assert.match(
    enEarbudsHtml,
    /data-testid="review-criterion-badge-anc"[^>]*>\s*<span class="rate-rv-inline-label">Noise cancelling<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4\.0</
  );
  assert.doesNotMatch(enEarbudsHtml, /Camera/);

  // 2) Smartwatches, laptops, and tablets render their category v2 criteria and
  //    map legacy { screen: 4 } cleanly without showing camera on watches/tablets/laptops.
  const csWatchHtml = renderReviewsSection('cs', {
    categorySlug: 'smartwatches',
    reviewCategorySlug: null,
    reviews: [
      makeReview('sw-v2', { health: 4.5, apps: 4, display: 5, value: 4.5 }),
      makeReview('sw-v1', {
        screen: 4,
        performance: 5,
        camera: 5,
        battery: 4,
        value: 4.5,
      }),
    ],
  });
  assert.match(
    csWatchHtml,
    /data-criterion-card="health"[\s\S]*?Sledování zdraví[\s\S]*?data-rating="4,5"/
  );
  assert.match(
    csWatchHtml,
    /data-criterion-card="display"[\s\S]*?Displej[\s\S]*?data-rating="4,5"/
  );
  assert.doesNotMatch(csWatchHtml, /data-criterion-card="camera"/);
  assert.doesNotMatch(csWatchHtml, /Fotoaparát/);

  const viLaptopHtml = renderReviewsSection('vi', {
    categorySlug: 'laptops',
    reviews: [
      makeReview('lt-v2', {
        performance: 5,
        keyboard: 4.5,
        thermals: 4,
        design: 4.5,
        value: 4.5,
      }),
      makeReview('lt-v1', { screen: 4, battery: 4.5, value: 4.5 }),
    ],
  });
  assert.match(
    viLaptopHtml,
    /data-testid="review-criterion-badge-keyboard"[^>]*>\s*<span class="rate-rv-inline-label">Bàn phím và touchpad<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,5</
  );
  assert.match(
    viLaptopHtml,
    /data-testid="review-criterion-badge-thermals"[^>]*>\s*<span class="rate-rv-inline-label">Tản nhiệt và độ ồn<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,0</
  );
  assert.match(
    viLaptopHtml,
    /data-testid="review-criterion-badge-display"[^>]*>\s*<span class="rate-rv-inline-label">Màn hình<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,0</
  );
  assert.doesNotMatch(viLaptopHtml, /data-criterion-card="camera"/);

  // A tablet review written before criteria v7 keeps its `sound` star: the v7
  // list has no `sound`, so the badge uses the generic criterion label.
  const csTabletHtml = renderReviewsSection('cs', {
    categorySlug: 'tablets',
    reviews: [
      makeReview('tb-v2', {
        display: 4.5,
        sound: 4.5,
        software: 4,
        value: 5,
      }),
    ],
  });
  assert.match(
    csTabletHtml,
    /data-testid="review-criterion-badge-sound"[^>]*>\s*<span class="rate-rv-inline-label">Kvalita zvuku<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,5</
  );
  assert.match(
    csTabletHtml,
    /data-testid="review-criterion-badge-software"[^>]*>\s*<span class="rate-rv-inline-label">Software a příslušenství<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,0</
  );

  // 3) Smartphones: no double-counting when both legacy `screen` and canonical
  //    `display` appear on the same review, plus extra valid RatingCriterionKey
  //    rendered on the individual review card.
  const csPhoneMixedHtml = renderReviewsSection('cs', {
    categorySlug: 'smartphones',
    reviews: [
      makeReview('ph-both', {
        display: 4.5,
        screen: 1.5,
        design: 4,
        value: 5,
        sound: 4.5,
      }),
      makeReview('ph-legacy', {
        screen: 3.5,
        value: 5,
      }),
    ],
  });
  // display average must be (4.5 + 3.5) / 2 = 4,0 (never counting screen=1.5).
  assert.match(
    csPhoneMixedHtml,
    /data-criterion-card="display"[\s\S]*?Displej[\s\S]*?data-rating="4,0"/
  );
  assert.equal(
    [
      ...csPhoneMixedHtml.matchAll(
        /data-testid="review-criterion-badge-display"/g
      ),
    ].length,
    2,
    'each review renders at most one display badge even when both display and screen exist'
  );
  assert.match(
    csPhoneMixedHtml,
    /data-testid="review-criterion-badge-sound"[^>]*class="[^"]*\brate-rv-inline-item\b[^"]*"[^>]*>\s*<span class="rate-rv-inline-label">Kvalita zvuku<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,5</
  );

  // 4) Services & non-canonical DB categories (`reviewCategorySlug` precedence
  //    over fallback route `categorySlug="smartphones"`).
  const csServicesViaReviewCatHtml = renderReviewsSection('cs', {
    categorySlug: 'smartphones',
    reviewCategorySlug: '  SERVICES\u0000 ',
    reviews: [
      makeReview('svc-1', {
        service_quality: 4.5,
        price: 4,
        attitude: 5,
        speed: 3.5,
      }),
    ],
  });
  for (const key of ['service_quality', 'price', 'attitude', 'speed']) {
    assert.match(
      csServicesViaReviewCatHtml,
      new RegExp(`data-criterion-card="${key}"`)
    );
  }
  assert.doesNotMatch(
    csServicesViaReviewCatHtml,
    /data-criterion-card="camera"/
  );
  assert.match(
    csServicesViaReviewCatHtml,
    /data-testid="review-criterion-badge-service_quality"[^>]*>\s*<span class="rate-rv-inline-label">Kvalita služeb<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4,5</
  );
  assert.match(
    csServicesViaReviewCatHtml,
    /data-testid="review-criterion-badge-attitude"[^>]*>\s*<span class="rate-rv-inline-label">Přístup personálu<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>5,0</
  );

  const enServicesDirectHtml = renderReviewsSection('en', {
    categorySlug: 'services',
    reviewCategorySlug: null,
    reviews: [
      makeReview('svc-2', {
        service_quality: 4.5,
        price: 5,
      }),
    ],
  });
  assert.match(
    enServicesDirectHtml,
    /data-testid="review-criterion-badge-service_quality"[^>]*>\s*<span class="rate-rv-inline-label">Service quality<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>4\.5</
  );
  assert.match(
    enServicesDirectHtml,
    /data-testid="review-criterion-badge-price"[^>]*>\s*<span class="rate-rv-inline-label">Pricing &amp; transparency<\/span>[\s\S]*?rate-stars-icons is-single[\s\S]*?rate-stars-value"[^>]*>5\.0</
  );

  try {
    delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    const printersHtml = renderReviewsSection('en', {
      categorySlug: 'smartphones',
      reviewCategorySlug: 'printers',
      defaultWriteFormOpen: true,
    });
    assert.doesNotMatch(
      printersHtml,
      /review-form-v2|aria-busy="true"|aria-controls=|Write a review|✕ Close form/,
      'non-criteria DB category printers must not render v2 review form or toggle'
    );
  } finally {
    if (prevV2 === undefined)
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    else process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = prevV2;
  }

  // DOS/Rate#2009: Simplified review & score copy across vi/en/cs, zero Rate Lab
  // branding, hidden (0) count on user score card, no duplicate header badge,
  // and concise 1-line empty expert card with secondary shadcn Badge.
  for (const [loc, raw] of [
    ['vi', viMessages],
    ['en', enMessages],
    ['cs', csMessages],
  ] as const) {
    const serialized = JSON.stringify(raw);
    assert.equal(
      /Rate Lab|lab expert/i.test(serialized),
      false,
      `${loc}.json must not contain fabricated "Rate Lab" or "lab expert" branding (#2009)`
    );
    assert.equal(
      /[\u2013\u2014]/.test(JSON.stringify(raw.reviews)),
      false,
      `${loc}.reviews must not contain en-dash or em-dash (#2009)`
    );
    const reviewRecord = raw.reviews as Record<string, string>;
    for (const removedKey of [
      'dualRatingStandardBadge',
      'updatingLabTestsDesc',
      'zeroAdDilutionNote',
    ]) {
      assert.equal(
        removedKey in reviewRecord,
        false,
        `${loc}.reviews must drop unused dead key ${removedKey} (#2009)`
      );
    }

    const emptyExpertZeroAuthHtml = renderReviewsSection(loc, {
      ratingScore: 4.8,
      averageRating: 4.8,
      userRatingWeighted: 4.8,
      expertRating: null,
      authenticReviewCount: 0,
      reviews: [],
    });
    const dict = raw.reviews;
    assert.ok(
      emptyExpertZeroAuthHtml.includes(dict.sectionHeading),
      `${loc}: renders concise sectionHeading`
    );
    assert.ok(
      emptyExpertZeroAuthHtml.includes(dict.sectionSubtitle),
      `${loc}: renders concise sectionSubtitle`
    );
    assert.equal(
      emptyExpertZeroAuthHtml.includes('rate-score-badge-expert'),
      false,
      `${loc}: replaces legacy .rate-score-badge-expert pill with shadcn secondary Badge`
    );
    assert.equal(
      emptyExpertZeroAuthHtml.includes('data-testid="review-summary-expert"'),
      false,
      `${loc}: omits expert column when no expert score or citations exist (#3428)`
    );
    const userScoreZeroMatch = emptyExpertZeroAuthHtml.match(
      /data-testid="jreviews-user-score"[\s\S]*?<\/div>/
    );
    assert.ok(
      userScoreZeroMatch,
      `${loc}: renders jreviews-user-score container`
    );
    assert.ok(
      userScoreZeroMatch[0].includes('rate-stars-value'),
      `${loc}: renders star score value when ratingScore is present`
    );
    assert.equal(
      userScoreZeroMatch[0].includes('rate-stars-count'),
      false,
      `${loc}: hides (0) review count beside score when authenticReviewCount === 0`
    );
    assert.equal(
      userScoreZeroMatch[0].includes('visually-hidden'),
      false,
      `${loc}: omits 0-review visually-hidden tooltip when authenticReviewCount === 0`
    );

    // Positive control: authenticReviewCount > 0 renders both score and count.
    const positiveAuthHtml = renderReviewsSection(loc, {
      ratingScore: 4.8,
      averageRating: 4.8,
      userRatingWeighted: 4.8,
      expertRating: null,
      authenticReviewCount: 3,
      reviews: [
        makeReview('pos-1', {}),
        makeReview('pos-2', {}),
        makeReview('pos-3', {}),
      ],
    });
    const userScorePositiveMatch = positiveAuthHtml.match(
      /data-testid="jreviews-user-score"[\s\S]*?<\/div>/
    );
    assert.ok(
      userScorePositiveMatch,
      `${loc}: renders jreviews-user-score container (positive control)`
    );
    assert.ok(
      userScorePositiveMatch[0].includes('rate-stars-value'),
      `${loc}: renders star score value (positive control)`
    );
    assert.ok(
      userScorePositiveMatch[0].includes('rate-stars-count') &&
        userScorePositiveMatch[0].includes('(3)'),
      `${loc}: renders (3) review count when authenticReviewCount === 3`
    );

    // DOS/Rate#2021: JReviewsSection normalizes incoming expertRating onto the
    // 0..5 internal scale, so both 4.6 (DB 0..5) and 9.2 (defensive 0..10 guard)
    // render 4.6 stars, produce identical dual-score output, and never
    // double-scale to 18.4. The expert rating is stars only (DOS/Rate#2064,
    // JOY 2026-12-01): no "9.2/10" anywhere.
    const expectedExpertStars = loc === 'cs' ? '4,6' : '4.6';
    const forbiddenDoubleScaled = loc === 'cs' ? '18,4' : '18.4';
    const sharedDualProps = {
      ratingScore: 4.5,
      averageRating: 4.5,
      userRatingWeighted: 4.5,
      authenticReviewCount: 3,
      reviews: [
        makeReview('exp-scale-1', {}),
        makeReview('exp-scale-2', {}),
        makeReview('exp-scale-3', {}),
      ],
    };
    const htmlFromScale5 = renderReviewsSection(loc, {
      ...sharedDualProps,
      expertRating: 4.6,
    });
    const htmlFromScale10 = renderReviewsSection(loc, {
      ...sharedDualProps,
      expertRating: 9.2,
    });
    const scorePattern = new RegExp(
      `data-testid="jreviews-expert-score" data-rating="${escapeRe(expectedExpertStars)}"`
    );
    assert.match(
      htmlFromScale5,
      scorePattern,
      `${loc}: expertRating=4.6 must render ${expectedExpertStars} stars`
    );
    assert.match(
      htmlFromScale10,
      scorePattern,
      `${loc}: expertRating=9.2 must normalize to 4.6 and render ${expectedExpertStars} stars`
    );
    assert.equal(
      htmlFromScale5.includes(forbiddenDoubleScaled) ||
        htmlFromScale10.includes(forbiddenDoubleScaled),
      false,
      `${loc}: JReviewsSection must never double-scale expert score to ${forbiddenDoubleScaled} /10`
    );
    for (const html of [htmlFromScale5, htmlFromScale10]) {
      assert.doesNotMatch(
        html,
        /\d\s*\/\s*10\b/,
        `${loc}: the expert rating is never shown out of 10`
      );
    }
    assert.equal(
      htmlFromScale10,
      htmlFromScale5,
      `${loc}: expertRating=9.2 and expertRating=4.6 must render identical dual-score output`
    );

    for (const invalidExpert of [0, -1, Number.NaN]) {
      const invalidExpertHtml = renderReviewsSection(loc, {
        expertRating: invalidExpert,
      });
      assert.ok(
        invalidExpertHtml.includes(dict.summaryEmpty),
        `${loc}: non-positive/NaN expertRating (${String(invalidExpert)}) must fall back to the one-line empty state`
      );
      assert.doesNotMatch(
        invalidExpertHtml,
        /data-testid="jreviews-expert-score"/,
        `${loc}: non-positive/NaN expertRating must not render an expert rating`
      );
    }

    // DOS/Rate#2031: Cited Expert Review sources render count badge, source
    // names, localized raw scores, normalized /10 scores, safe outbound links,
    // zero "Rate Lab" branding, and drop unsafe javascript: URLs.
    const citationFixtures = [
      {
        id: 'cit-rtings-1',
        sourceSlug: 'rtings',
        sourceName: 'RTINGS.com',
        sourceDomain: 'rtings.com',
        sourceKind: 'lab_benchmark' as const,
        sourceUrl: 'https://www.rtings.com/phone/reviews/apple/iphone-16-pro',
        rawScore: 8.2,
        rawScaleMax: 10,
        normalizedScore5: 4.1,
        normalizedScore10: 8.2,
        testedVariantNote: '256GB',
        publishedAt: '2026-08-15T00:00:00Z',
      },
      {
        id: 'cit-nbc-2',
        sourceSlug: 'notebookcheck',
        sourceName: 'Notebookcheck',
        sourceDomain: 'notebookcheck.net',
        sourceKind: 'lab_benchmark' as const,
        sourceUrl:
          'https://www.notebookcheck.net/Apple-iPhone-16-Pro-Review.123.0.html',
        rawScore: 86,
        rawScaleMax: 100,
        normalizedScore5: 4.3,
        normalizedScore10: 8.6,
        testedVariantNote: null,
        publishedAt: '2026-08-10T00:00:00Z',
      },
    ];
    const citedHtml = renderReviewsSection(loc, {
      ...sharedDualProps,
      expertRating: 4.2,
      expertCitations: citationFixtures,
    });
    const expectedCountBadge =
      loc === 'vi' ? '2 nguồn' : loc === 'en' ? '2 sources' : '2 zdroje';
    const expectedRtingsRaw = loc === 'cs' ? '8,2/10' : '8.2/10';
    const expectedRtingsStars = loc === 'cs' ? '4,1' : '4.1';
    const expectedNbcStars = loc === 'cs' ? '4,3' : '4.3';
    assert.match(
      citedHtml,
      new RegExp(
        `data-testid="expert-sources-count-badge"[^>]*>${escapeRe(expectedCountBadge)}<`
      ),
      `${loc}: renders concise source count badge (${expectedCountBadge})`
    );
    const rtingsHeadingRe = new RegExp(
      `>${escapeRe(citationFixtures[0]!.sourceName)}<`
    );
    const nbcHeadingRe = new RegExp(
      `>${escapeRe(citationFixtures[1]!.sourceName)}<`
    );
    assert.match(
      citedHtml,
      rtingsHeadingRe,
      `${loc}: renders cited RTINGS publication name`
    );
    assert.match(
      citedHtml,
      nbcHeadingRe,
      `${loc}: renders cited Notebookcheck publication name`
    );
    // Each source shows as stars (score/2), never as a raw or /10 number.
    assert.ok(
      citedHtml.includes(`data-rating="${expectedRtingsStars}"`) &&
        citedHtml.includes(`data-rating="${expectedNbcStars}"`),
      `${loc}: renders each source rating as stars (${expectedRtingsStars}, ${expectedNbcStars})`
    );
    assert.ok(
      !citedHtml.includes(expectedRtingsRaw) &&
        !/\d\s*\/\s*10\b/.test(citedHtml),
      `${loc}: no raw or /10 number for a source rating`
    );
    assert.ok(
      citedHtml.includes('08/2026'),
      `${loc}: renders publication month/year`
    );
    assert.ok(
      citedHtml.includes(
        'href="https://www.rtings.com/phone/reviews/apple/iphone-16-pro" target="_blank" rel="noopener noreferrer"'
      ) &&
        citedHtml.includes(
          'href="https://www.notebookcheck.net/Apple-iPhone-16-Pro-Review.123.0.html" target="_blank" rel="noopener noreferrer"'
        ),
      `${loc}: renders external citation links with target="_blank" and rel="noopener noreferrer"`
    );
    assert.ok(
      citedHtml.includes(dict.expertSourceLinkLabel),
      `${loc}: renders localized outbound link label`
    );
    assert.equal(
      /Rate Lab|lab expert/i.test(citedHtml),
      false,
      `${loc}: cited expert card must never render Rate Lab or lab expert`
    );

    // Unsafe javascript: URL is never rendered as an href.
    const unsafeCitationHtml = renderReviewsSection(loc, {
      ...sharedDualProps,
      expertRating: 4.2,
      expertCitations: [
        ...citationFixtures,
        {
          id: 'cit-unsafe-xss',
          sourceSlug: 'xss-source',
          sourceName: 'XSS Source',
          sourceDomain: 'xss.example',
          sourceKind: 'editorial_publication' as const,
          sourceUrl: 'javascript:alert(1)',
          rawScore: 9.5,
          rawScaleMax: 10,
          normalizedScore5: 4.75,
          normalizedScore10: 9.5,
          testedVariantNote: null,
          publishedAt: '2026-09-01T00:00:00Z',
        },
      ],
    });
    assert.equal(
      /href\s*=\s*["']\s*javascript:/i.test(unsafeCitationHtml),
      false,
      `${loc}: unsafe javascript: citation URL must never render as href`
    );
    assert.equal(
      unsafeCitationHtml.includes('XSS Source'),
      false,
      `${loc}: citation with unsafe URL is filtered out cleanly`
    );
    assert.match(
      unsafeCitationHtml,
      new RegExp(
        `data-testid="expert-sources-count-badge"[^>]*>${escapeRe(expectedCountBadge)}<`
      ),
      `${loc}: unsafe citation is excluded from source count badge`
    );

    // Citations still render cleanly even when cached expertRating is temporarily null.
    const citationsOnlyHtml = renderReviewsSection(loc, {
      ...sharedDualProps,
      expertRating: null,
      expertCitations: [
        ...citationFixtures,
        {
          id: 'cit-zero-score',
          sourceSlug: 'zero-score',
          sourceName: 'Zero Score',
          sourceDomain: 'zero.example',
          sourceKind: 'editorial_publication' as const,
          sourceUrl: 'https://zero.example/review',
          rawScore: 0,
          rawScaleMax: 10,
          normalizedScore5: 0,
          normalizedScore10: 0,
          testedVariantNote: null,
          publishedAt: '2026-09-01T00:00:00Z',
        },
      ],
    });
    assert.ok(
      citationsOnlyHtml.includes('data-testid="expert-citations-list"') &&
        rtingsHeadingRe.test(citationsOnlyHtml) &&
        nbcHeadingRe.test(citationsOnlyHtml),
      `${loc}: renders cited sources even when cached expertRating is null`
    );
    assert.match(
      citationsOnlyHtml,
      new RegExp(
        `data-testid="expert-sources-count-badge"[^>]*>${escapeRe(expectedCountBadge)}<`
      ),
      `${loc}: shows source count badge and drops zero-score citation when expertRating is null`
    );
    assert.equal(
      citationsOnlyHtml.includes(dict.updatingLabTestsTitle) ||
        citationsOnlyHtml.includes('Zero Score'),
      false,
      `${loc}: does not hide citations behind empty state or render zero-score citation`
    );

    // Empty citations + null expertRating preserves #2009 empty state.
    const emptyCitedHtml = renderReviewsSection(loc, {
      expertRating: null,
      expertCitations: [],
    });
    assert.ok(
      emptyCitedHtml.includes(dict.summaryEmpty),
      `${loc}: empty citations and null expertRating collapse to the one-line empty state`
    );
    assert.equal(
      emptyCitedHtml.includes('data-testid="expert-citations-list"'),
      false,
      `${loc}: omits citations list when empty`
    );
  }

  console.warn('✅ Review display suite passed');
}

main();
