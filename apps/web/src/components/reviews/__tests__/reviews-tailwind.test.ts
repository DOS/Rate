import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/rate-domain';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';
import ReviewFormV2 from '../ReviewFormV2';
import { ReportReasonDialog } from '../ReviewReportDialog';

type Locale = 'vi' | 'en';

function makeReview(
  id: string,
  index: number,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id,
    author_name: `Buyer ${index + 1}`,
    rating_star: 5 - (index % 2),
    comment: 'Solid display, long battery life, and smooth daily performance.',
    variation: '256GB',
    created_at: '2026-11-20T10:00:00Z',
    edited_at: index === 1 ? '2026-11-22T10:00:00Z' : null,
    reviewer_type: index === 0 ? 'expert' : 'user',
    upvotes: 2 + index,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.5,
    include_in_rating: true,
    criteria_ratings: {
      display: 5,
      battery: 4.5,
      camera: 4,
      performance: 5,
      value: 4,
    },
    verdict: 'authentic',
    fake_probability: 0.05,
    flag_category: 'authentic',
    reason: index === 1 ? 'Verified purchase pattern' : null,
    signals: null,
    images: [],
    seller_reply: index === 2 ? 'Thank you for your review!' : null,
    seller_reply_at: index === 2 ? '2026-11-21T10:00:00Z' : null,
    ...overrides,
  };
}

function getMessages(locale: Locale) {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'productDetail'
  );
}

function renderSection(
  locale: Locale,
  overrides: Partial<JReviewsSectionProps> = {}
): string {
  const messages = getMessages(locale);
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: typeof messages;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const reviews = Array.from({ length: 6 }, (_, i) =>
    makeReview(`44444444-4444-4444-8444-44444444440${i}`, i)
  );
  const props: JReviewsSectionProps = {
    masterProductId: '22222222-2222-4222-8222-222222221727',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'iphone-16-pro-max-256gb',
    productName: 'iPhone 16 Pro Max 256GB',
    averageRating: 4.6,
    userRatingWeighted: 4.6,
    ratingScore: 4.6,
    expertRating: 4.4,
    authenticReviewCount: 5,
    ignoredReviewCount: 0,
    reviews,
    summary: {
      total_analyzed: 6,
      authentic_pct: 90,
      suspicious_pct: 5,
      fake_pct: 5,
      pros: ['Great screen'],
      cons: ['Expensive'],
      ai_summary: 'Strong overall.',
    },
    initialMyReviewIds: ['44444444-4444-4444-8444-444444444401'],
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

function renderForm(locale: Locale, editingReview?: ReviewItem): string {
  const messages = getMessages(locale);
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
      React.createElement(ReviewFormV2, {
        masterProductId: '22222222-2222-4222-8222-222222221727',
        productName: 'iPhone 16 Pro Max 256GB',
        categorySlug: 'smartphones',
        defaultAuthorName: 'Tester',
        editingReview,
        onCancel: editingReview ? () => {} : undefined,
        onStored: () => {},
      })
    )
  );
}

function renderReportDialog(locale: Locale, reviewId: string): string {
  const messages = getMessages(locale);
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
      React.createElement(ReportReasonDialog, {
        dialogId: 'review-report-dialog-test',
        reviewId,
        onClose: () => {},
        onSubmit: () => {},
      })
    )
  );
}

const LEGACY_CLASS_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['btn-group / btn-close', /\b(?:btn-group|btn-close)(?:-\w+)?\b/],
  [
    'btn-* / btn',
    /(?:^|\s)btn(?:-(?:sm|primary|secondary|outline-\w+|warning|dark))?(?=\s|$)/,
  ],
  ['progress / progress-bar', /\bprogress(?:-bar)?\b/],
  [
    'col-* / row / g-*',
    /(?:^|\s)(?:col-(?:\d+|sm-|md-|lg-|xl-)\w*|row|g-[0-5])(?=\s|$)/,
  ],
  [
    'd-flex / d-inline-flex / d-block / d-inline-block',
    /\bd-(?:inline-)?(?:flex|block|none)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-*',
    /\b(?:flex-column|flex-md-row|flex-grow-1|flex-shrink-0|justify-content-\w+|align-items-\w+)\b/,
  ],
  ['card-body / alert-*', /\b(?:card-body|alert(?:-\w+)?)\b/],
  [
    'form-control / form-select / form-label / form-check-input',
    /\bform-(?:control|select|label|check-input)\b/,
  ],
  [
    'rounded-pill / rounded-circle / rounded-3 / rounded-4',
    /\brounded-(?:pill|circle|3|4)\b/,
  ],
  [
    'legacy spacing / typography',
    /\b(?:fw-(?:bold|semibold|normal)|text-(?:dark|muted|secondary|danger|success|warning|primary|truncate|nowrap)|bg-(?:light|white|dark)|ms-auto|me-1|ps-3|lh-base|h-100|w-100|list-unstyled|spinner-border|stretched-link)\b/,
  ],
];

const SOURCE_ONLY_LEGACY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ...LEGACY_CLASS_PATTERNS,
  ['visually-hidden', /\bvisually-hidden\b/],
];

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const match of html.matchAll(/\bclass="([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  return classes;
}

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const match of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(match[1] ?? '');
  }
  for (const match of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = match[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function main() {
  console.warn('🧪 Reviews Tailwind CSS v4 migration suite (DOS/Rate#2260)');

  // 1. Source files are scanned by tailwind.css and free of Bootstrap classes & em/en-dashes.
  const tailwindCss = readFileSync(
    new URL('../../../app/style/tailwind.css', import.meta.url),
    'utf8'
  );
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindCss.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  for (const rel of [
    '../JReviewsSection.tsx',
    '../ReviewFormV2.tsx',
    '../ReviewReportDialog.tsx',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${rel} must contain zero em-dashes or en-dashes`
    );
    for (const cls of extractSourceClassStrings(src)) {
      for (const [label, re] of SOURCE_ONLY_LEGACY_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${rel} className "${cls}" must not contain legacy pattern: ${label}`
        );
      }
    }
  }

  // 2. Rendered SSR HTML preserves testids, shadcn primitives, Tailwind utilities,
  //    5-star rule, and zero legacy Bootstrap classes across all locales.
  for (const locale of ['vi', 'en'] as const) {
    const sectionHtml = renderSection(locale, {
      defaultReportReviewId: '44444444-4444-4444-8444-444444444400',
      expertCitations: [
        {
          id: 'cit-1',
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
    });

    for (const testId of [
      'review-summary',
      'review-star-histogram',
      'review-star-histogram-btn-5',
      'jreviews-overall-score',
      'jreviews-user-score',
      'jreviews-expert-score',
      'review-edited-badge',
      'review-edit-btn',
      'review-delete-btn',
      'review-seller-reply',
      'review-card',
    ]) {
      assert.ok(
        sectionHtml.includes(`data-testid="${testId}"`),
        `${locale}: JReviewsSection must preserve data-testid="${testId}"`
      );
    }

    for (const removedTestId of [
      'review-rating-weight',
      'review-authenticity-bar',
      'review-6axis-breakdown',
    ]) {
      assert.equal(
        sectionHtml.includes(`data-testid="${removedTestId}"`),
        false,
        `${locale}: JReviewsSection must omit removed data-testid="${removedTestId}"`
      );
    }

    assert.match(sectionHtml, /data-slot="card"/);
    assert.equal(
      (sectionHtml.match(/data-testid="review-card"/g) ?? []).length,
      6,
      `${locale}: JReviewsSection must render one data-testid="review-card" per review`
    );
    assert.match(sectionHtml, /data-slot="button"/);
    assert.match(sectionHtml, /data-slot="badge"/);
    assert.match(sectionHtml, /data-slot="select"/);
    assert.match(sectionHtml, /<a[^>]*data-slot="link"/);

    const reportDialogHtml = renderReportDialog(
      locale,
      '44444444-4444-4444-8444-444444444400'
    );
    assert.ok(
      reportDialogHtml.includes('data-testid="review-report-dialog"'),
      `${locale}: ReportReasonDialog must preserve data-testid="review-report-dialog"`
    );
    assert.ok(
      reportDialogHtml.includes('data-testid="review-report-submit-btn"'),
      `${locale}: ReportReasonDialog must preserve data-testid="review-report-submit-btn"`
    );
    assert.match(reportDialogHtml, /data-slot="dialog"/);
    for (const cls of extractHtmlClasses(reportDialogHtml)) {
      for (const [label, re] of LEGACY_CLASS_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: rendered ReportReasonDialog class "${cls}" must not contain ${label}`
        );
      }
    }
    assert.match(sectionHtml, /\bgrid-cols-1\b/);
    assert.match(sectionHtml, /\bmd:grid-cols-2\b/);
    assert.match(sectionHtml, /\blist-none\b/);
    assert.match(sectionHtml, /\bleading-normal!/);
    assert.match(sectionHtml, /\bsr-only\b/);
    assert.match(sectionHtml, /border-\[var\(--rate-input-border\)\]/);
    assert.doesNotMatch(sectionHtml, /\d\s*\/\s*10\b/);

    for (const cls of extractHtmlClasses(sectionHtml)) {
      for (const [label, re] of LEGACY_CLASS_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: rendered JReviewsSection class "${cls}" must not contain ${label}`
        );
      }
    }

    const formHtml = renderForm(locale);
    assert.ok(formHtml.includes('data-testid="review-form-v2"'));
    assert.ok(formHtml.includes('data-testid="review-v2-overall"'));
    assert.ok(formHtml.includes('data-testid="review-v2-submit-btn"'));
    assert.match(formHtml, /data-slot="card"/);
    assert.match(formHtml, /data-slot="button"/);
    assert.match(formHtml, /data-slot="input"/);
    for (const cls of extractHtmlClasses(formHtml)) {
      for (const [label, re] of SOURCE_ONLY_LEGACY_PATTERNS) {
        assert.doesNotMatch(
          cls,
          re,
          `${locale}: rendered ReviewFormV2 class "${cls}" must not contain ${label}`
        );
      }
    }

    const editFormHtml = renderForm(
      locale,
      makeReview('44444444-4444-4444-8444-444444444409', 1, {
        criteria_ratings: { thermals: 3, performance: 5 },
        criteria_version: 1,
        writer_verdict: 'Balanced daily phone with strong display.',
        writer_pros: ['Bright OLED'],
        writer_cons: ['Slow charging'],
      })
    );
    assert.ok(editFormHtml.includes('data-testid="review-edit-form-v2"'));
    assert.ok(editFormHtml.includes('data-testid="review-edit-cancel-btn"'));
    assert.ok(editFormHtml.includes('data-testid="review-edit-submit-btn"'));
    assert.match(
      editFormHtml,
      /<p[^>]*text-status-warn-fg!/,
      `${locale}: dropped-criteria notice paragraph must override style.scss color`
    );
    assert.match(
      editFormHtml,
      /<ul[^>]*list-disc!/,
      `${locale}: dropped-criteria list must override style.scss list-style:none`
    );
    const jreviewsSrc = readFileSync(
      new URL('../JReviewsSection.tsx', import.meta.url),
      'utf8'
    );
    assert.match(
      jreviewsSrc,
      /<DialogDescription id=\{`review-delete-desc-\$\{rev\.id\}`\}>/,
      'JReviewsSection delete-confirm prompt must use DialogDescription (unlayered .description overrides style.scss paragraph color)'
    );
  }

  // 3. Compact SSR HTML size check for /smartphones/[slug] 58 KB phone budget.
  const viSectionHtml = renderSection('vi');
  const rawBytes = Buffer.byteLength(viSectionHtml);
  const gzipBytes = zlib.gzipSync(viSectionHtml).length;
  assert.ok(
    gzipBytes <= 8600,
    `JReviewsSection SSR HTML gzip (${gzipBytes} B) must stay compact near baseline (8086 B)`
  );

  // Also measure 20-review loop scaling (typical product page).
  const manyReviews = Array.from({ length: 20 }, (_, i) =>
    makeReview(
      `55555555-5555-4555-8555-5555555555${String(i).padStart(2, '0')}`,
      i
    )
  );
  const manyHtml = renderSection('vi', { reviews: manyReviews });
  const manyGzip = zlib.gzipSync(manyHtml).length;
  assert.ok(
    manyGzip <= 11500,
    `20-review JReviewsSection SSR HTML gzip (${manyGzip} B) must remain compact`
  );

  const viFormHtml = renderForm('vi');
  console.warn(
    `SSR HTML metrics -> 6-review JReviewsSection: raw=${rawBytes}B gzip=${gzipBytes}B | 20-review: raw=${Buffer.byteLength(manyHtml)}B gzip=${manyGzip}B | ReviewFormV2: raw=${Buffer.byteLength(viFormHtml)}B gzip=${zlib.gzipSync(viFormHtml).length}B`
  );
  console.warn('✅ Reviews Tailwind CSS v4 migration suite passed');
}

main();
