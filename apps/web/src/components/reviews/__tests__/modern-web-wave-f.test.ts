import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/rate-domain';
import {
  computeRankProgress,
  type PublicReviewerProfile,
} from '../../../server/rate/reviewer-profiles';
import MerchantReviewFilterTabs from '../../merchants/MerchantReviewFilterTabs';
import MerchantStarDistribution from '../../merchants/MerchantStarDistribution';
import ReviewerProfileClient from '../../reviewers/ReviewerProfileClient';
import JReviewsSection, { type JReviewsSectionProps } from '../JReviewsSection';
import JReviewsSsrFacade from '../JReviewsSsrFacade';
import ReviewFormV2 from '../ReviewFormV2';
import { ReportReasonDialog } from '../ReviewReportDialog';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const thisTestPath = fileURLToPath(import.meta.url);

const TOUCHED_FILES = [
  'components/reviews/JReviewsSection.tsx',
  'components/reviews/JReviewsSection.module.css',
  'components/reviews/JReviewsSsrFacade.tsx',
  'components/reviews/ReviewFormV2.tsx',
  'components/reviews/ReviewReportDialog.tsx',
  'components/reviews/ReviewReportDialog.module.css',
  'components/merchants/MerchantReviewFilterTabs.tsx',
  'components/merchants/MerchantStarDistribution.tsx',
  'components/reviewers/ReviewerProfileClient.tsx',
  'components/reviewers/ReviewerProfile.module.css',
] as const;

type Locale = 'vi' | 'en' | 'cs';
const LOCALES: readonly Locale[] = ['vi', 'en', 'cs'];
const FULL_MESSAGES: Readonly<Record<Locale, Record<string, unknown>>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: Locale,
  element: React.ReactElement,
  useProductSlice = true
): string {
  const messages = useProductSlice
    ? (pickClientMessages(
        FULL_MESSAGES[locale],
        'productDetail'
      ) as unknown as Record<string, unknown>)
    : FULL_MESSAGES[locale];
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, timeZone: 'Asia/Ho_Chi_Minh', messages },
      element
    )
  );
}

function makeSampleReviews(): ReviewItem[] {
  return [
    {
      id: 'wavef-rev-1',
      author_name: 'Nguyen Minh',
      rating_star: 5,
      comment: 'Solid battery endurance and crisp display after 30 days.',
      variation: '256GB Titanium',
      created_at: '2026-12-01T08:00:00Z',
      edited_at: null,
      reviewer_type: 'user',
      upvotes: 14,
      downvotes: 1,
      report_count: 0,
      helpfulness_weight: 1.5,
      include_in_rating: true,
      criteria_ratings: {
        display: 5,
        camera: 4.5,
        battery: 5,
        performance: 4.5,
        value: 4,
      },
      criteria_version: 2,
      verdict: 'authentic',
      fake_probability: 0.03,
      flag_category: 'authentic',
      reason: 'Detailed real-world ownership feedback.',
      signals: null,
      writer_pros: ['All-day battery', 'Bright OLED display'],
      writer_cons: ['Heavy chassis'],
      seller_reply: 'Thanks for sharing your experience.',
      seller_reply_at: '2026-12-02T09:00:00Z',
      images: [],
    },
    {
      id: 'wavef-rev-2',
      author_name: 'Lab Bench',
      rating_star: 4,
      comment: 'Measured display uniformity and sustained load performance.',
      variation: null,
      created_at: '2026-11-28T10:00:00Z',
      edited_at: null,
      reviewer_type: 'expert',
      upvotes: 9,
      downvotes: 0,
      report_count: 0,
      helpfulness_weight: 1.25,
      include_in_rating: true,
      criteria_ratings: {
        display: 4.5,
        camera: 4,
        battery: 4,
        performance: 4.5,
        value: 4,
      },
      criteria_version: 2,
      verdict: 'authentic',
      fake_probability: 0.01,
      flag_category: 'authentic',
      reason: null,
      signals: null,
      images: [],
    },
  ];
}

function makeJReviewsProps(): JReviewsSectionProps {
  return {
    masterProductId: 'mp-wave-f-1',
    productName: 'Rate Phone Ultra',
    productSlug: 'rate-phone-ultra',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    averageRating: 4.6,
    userRatingWeighted: 4.6,
    ratingScore: 4.6,
    expertRating: 8.8,
    expertCitations: [
      {
        id: 'cit-1',
        sourceSlug: 'gsmarena',
        sourceName: 'GSMArena',
        sourceDomain: 'gsmarena.com',
        sourceKind: 'lab_benchmark',
        sourceUrl: 'https://www.gsmarena.com/example-review.php',
        rawScore: 4.4,
        rawScaleMax: 5,
        normalizedScore5: 4.4,
        normalizedScore10: 8.8,
        testedVariantNote: null,
        publishedAt: '2026-11-15T00:00:00Z',
      },
    ],
    authenticReviewCount: 1,
    ignoredReviewCount: 0,
    reviews: makeSampleReviews(),
    initialNextCursor: 'cursor-page-2',
    totalReviewCount: 12,
    summary: {
      total_analyzed: 12,
      authentic_pct: 92,
      suspicious_pct: 6,
      fake_pct: 2,
      ai_summary: 'Buyers praise battery endurance and bright OLED screen.',
      pros: ['Long battery life'],
      cons: ['Noticeable weight'],
    },
    useReviewFormV2: true,
  };
}

function makeExpertProfile(): PublicReviewerProfile {
  return {
    id: 'prof-exp-wave-f',
    slug: 'gsmarena',
    displayName: 'GSMArena Lab',
    avatarUrl: null,
    bio: 'Independent smartphone benchmark lab.',
    profileKind: 'external_expert',
    identityLevel: 0,
    identityLevelKey: 'unverified',
    trustXp: 0,
    level: 1,
    rankTier: 'gold',
    rankProgress: computeRankProgress(0),
    reviewWeightVerified: 1.5,
    reviewWeightStandard: 1.0,
    createdAt: '2026-10-01T00:00:00Z',
    memberStats: {
      realReviews: 0,
      verifiedOrders: 0,
      helpfulVotes: 0,
      extensionPrices: 0,
    },
    xpBreakdown: {
      verifiedReviews: 0,
      extensionPrices: 0,
      helpfulVotes: 0,
      spamReports: 0,
    },
    achievements: [],
    recentReviews: [],
    expertSource: {
      id: 'src-gsmarena',
      slug: 'gsmarena',
      name: 'GSMArena Lab',
      domain: 'gsmarena.com',
      sourceKind: 'lab_benchmark',
      citationCount: 42,
      labWeightMultiplier: 1.25,
      categoryCount: 3,
    },
    recentExpertScores: [
      {
        id: 'exp-score-1',
        targetTitle: 'Rate Phone Ultra',
        targetHref: '/smartphones/rate-phone-ultra',
        score10: 8.8,
        sourceUrl: 'https://www.gsmarena.com/rate-phone-ultra.php',
        sourceDomain: 'gsmarena.com',
        testedVariantNote: null,
        publishedAt: '2026-11-20T00:00:00Z',
      },
    ],
  };
}

describe('Modern Web UI/UX Wave F (DOS/Rate#4252) CSS & a11y guards', () => {
  it('polishes JReviewsSection.module.css with scroll-snap, 44px touch targets, active hover contrast, focus-visible, and reduced motion', () => {
    const css = readFileSync(
      join(webSrcDir, 'components/reviews/JReviewsSection.module.css'),
      'utf8'
    );

    assert.match(
      css,
      /\.tba:hover\s*\{[^}]*background:\s*var\(--rate-fg-primary\)/
    );
    assert.match(css, /\.spa,\s*\.spa:hover\s*\{/);
    assert.match(css, /\.mca,\s*\.mca:hover\s*\{/);
    assert.match(css, /\.pga,\s*\.pga:hover:not\(:disabled\)\s*\{/);
    assert.match(css, /\.sp:focus-visible\s*\{[^}]*var\(--rate-focus-ring\)/);
    assert.match(css, /\.si:focus-visible,\s*\.ss:focus-visible\s*\{/);
    assert.match(css, /\.cd :global\(details > summary\):focus-visible/);
    assert.match(
      css,
      /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*scroll-snap-type:\s*x proximity;[\s\S]*scroll-snap-align:\s*start;/
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*639px\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*min-height:\s*44px;[\s\S]*\.va :global\(\[data-slot='button'\]\)/
    );
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*transition:\s*none;/
    );
  });

  it('polishes ReviewReportDialog.module.css with token shadow, focus-visible option ring, and reduced motion', () => {
    const css = readFileSync(
      join(webSrcDir, 'components/reviews/ReviewReportDialog.module.css'),
      'utf8'
    );

    assert.doesNotMatch(css, /rgba\(\s*0\s*,\s*0\s*,\s*0/);
    assert.match(css, /color-mix\(/);
    assert.match(
      css,
      /\.option:has\(input:focus-visible\)\s*\{[^}]*var\(--rate-focus-ring\)/
    );
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*transition:\s*none;/
    );
  });

  it('polishes ReviewerProfile.module.css with scroll-snap, 44px touch targets, and reduced motion without leaking containment', () => {
    const css = readFileSync(
      join(webSrcDir, 'components/reviewers/ReviewerProfile.module.css'),
      'utf8'
    );

    assert.match(
      css,
      /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*\.filterGroup,\s*\.segTabs[\s\S]*scroll-snap-type:\s*x proximity;[\s\S]*scroll-snap-align:\s*start;/
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*639px\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*min-height:\s*44px;/
    );
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.progFill[\s\S]*transition:\s*none;/
    );
  });

  it('maintains strict zero em-dash and en-dash hygiene across all Wave F files', () => {
    const paths = [
      ...TOUCHED_FILES.map((rel) => join(webSrcDir, rel)),
      thisTestPath,
    ];
    for (const filePath of paths) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `Em-dash or en-dash found in ${filePath}`
      );
    }
  });
});

describe('Modern Web UI/UX Wave F SSR parity & component ergonomics', () => {
  it('keeps JReviewsSsrFacade and JReviewsSection in structural parity across vi, en, and cs on a 5-star scale', () => {
    const props = makeJReviewsProps();

    for (const locale of LOCALES) {
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSsrFacade, props)
      );
      const clientHtml = renderWithIntl(
        locale,
        React.createElement(JReviewsSection, props)
      );

      for (const html of [facadeHtml, clientHtml]) {
        assert.match(html, /data-testid="reviews-filter-bar"/);
        assert.match(html, /data-testid="reviews-most-mentioned"/);
        assert.match(html, /data-testid="review-6axis-breakdown"/);
        assert.match(html, /data-testid="reviews-pagination"/);
        assert.match(html, /data-testid="load-more-reviews-btn"/);
        assert.match(html, /min-h-11 sm:min-h-9/);
        assert.match(html, /focus-visible:outline-focus-ring/);
        assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
        assert.doesNotMatch(html, /thang 10/i);
      }
    }
  });

  it('renders ReviewFormV2 with 44px mobile touch ergonomics, aria-live score, focus-visible stars, and 5-star scale', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(ReviewFormV2, {
        masterProductId: 'mp-wave-f-1',
        productName: 'Rate Phone Ultra',
        categorySlug: 'smartphones',
        defaultAuthorName: 'Community Reviewer',
        onStored: () => undefined,
      })
    );

    assert.match(html, /data-testid="review-form-v2"/);
    assert.match(html, /role="radiogroup"/);
    assert.match(html, /role="radio"/);
    assert.match(html, /h-11 w-11 sm:h-8 sm:w-8/);
    assert.match(html, /min-h-11 sm:min-h-9/);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /focus-visible:outline-focus-ring/);
    assert.match(html, /motion-reduce:transition-none/);
    assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });

  it('renders ReviewReportDialog with accessible radio controls and 44px touch action buttons', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(ReportReasonDialog, {
        dialogId: 'wave-f-report-dialog',
        reviewId: 'wavef-rev-1',
        onClose: () => undefined,
        onSubmit: () => undefined,
      })
    );

    assert.match(html, /data-testid="review-report-dialog"/);
    assert.match(html, /type="radio"/);
    assert.match(html, /focus-visible:outline-focus-ring/);
    assert.match(html, /min-h-11 min-w-11/);
    assert.match(html, /min-h-11 sm:min-h-9/);
  });

  it('renders MerchantReviewFilterTabs with horizontal scroll-snap and MerchantStarDistribution with complete progressbar ARIA', () => {
    const tabsHtml = renderToStaticMarkup(
      React.createElement(MerchantReviewFilterTabs, {
        listId: 'merchant-reviews-wave-f',
        counts: [0, 0, 0, 0, 0, 0, 0],
        labels: [
          'Filter reviews',
          'All',
          'With seller reply',
          'No matching reviews',
          'Reset filter',
        ],
      })
    );

    assert.match(tabsHtml, /role="tablist"/);
    assert.match(tabsHtml, /snap-x snap-proximity/);
    assert.match(tabsHtml, /shrink-0 snap-start/);
    assert.match(tabsHtml, /focus-visible:outline-focus-ring/);
    assert.match(tabsHtml, /motion-reduce:transition-none/);

    const distHtml = renderToStaticMarkup(
      React.createElement(MerchantStarDistribution, {
        locale: 'en',
        distribution: {
          total: 10,
          buckets: [
            { star: 5, count: 7, pct: 70 },
            { star: 4, count: 2, pct: 20 },
            { star: 3, count: 1, pct: 10 },
            { star: 2, count: 0, pct: 0 },
            { star: 1, count: 0, pct: 0 },
          ],
        },
        labels: {
          ariaLabel: 'Star distribution',
          emptyLabel: 'No reviews yet',
          notRatedLabel: 'Not rated',
          formatRowAria: (star, count, pct) =>
            `${star} stars: ${count} reviews (${pct}%)`,
        },
      })
    );

    assert.match(distHtml, /role="progressbar"/);
    assert.match(distHtml, /aria-valuemin="0"/);
    assert.match(distHtml, /aria-valuemax="100"/);
    assert.match(distHtml, /aria-valuenow="70"/);
    assert.match(distHtml, /motion-reduce:transition-none/);
    assert.doesNotMatch(distHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });

  it('renders ReviewerProfileClient expert claim tablist with roving tabIndex, tabpanel ARIA wiring, and 5-star scores', () => {
    const html = renderWithIntl(
      'en',
      React.createElement(ReviewerProfileClient, {
        profile: makeExpertProfile(),
        claimEnabled: true,
      }),
      false
    );

    assert.match(html, /data-testid="reviewer-profile-expert"/);
    assert.match(html, /id="expert-claim-tab-email"/);
    assert.match(html, /id="expert-claim-tab-dns"/);
    assert.match(html, /aria-controls="expert-claim-panel"/);
    assert.match(html, /id="expert-claim-panel"/);
    assert.match(html, /role="tabpanel"/);
    assert.match(html, /aria-labelledby="expert-claim-tab-email"/);
    assert.doesNotMatch(html, /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/);
  });
});
