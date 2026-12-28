import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { ReviewItem } from '../../../lib/review-scoring';
import { compactReviewsForClient } from '../../product/compact-client-props';
import JReviewsSection, {
  orderFilteredReviewsForDisplay,
  resolveNextPageAfterLoadMore,
  type JReviewsSectionProps,
} from '../JReviewsSection';
import JReviewsSsrFacade from '../JReviewsSsrFacade';

const WEB_ROOT = resolve(import.meta.dirname, '../../../../');

function makeReview(
  id: string,
  overrides: Partial<ReviewItem> = {}
): ReviewItem {
  return {
    id,
    author_name: 'Buyer',
    rating_star: 5,
    comment: 'Solid build quality and reliable everyday performance.',
    variation: '256GB',
    created_at: '2026-12-27T08:00:00Z',
    reviewer_type: 'user',
    upvotes: 1,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1,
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
  overrides: Partial<JReviewsSectionProps>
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
    masterProductId: '22222222-2222-4222-8222-222222225981',
    categorySlug: 'smartphones',
    reviewCategorySlug: 'smartphones',
    productSlug: 'test-phone',
    productName: 'Test Phone',
    averageRating: 4.5,
    userRatingWeighted: 4.5,
    ratingScore: 4.5,
    expertRating: null,
    authenticReviewCount: 2,
    ignoredReviewCount: 0,
    reviews: [],
    summary: {
      total_analyzed: 2,
      authentic_pct: 100,
      suspicious_pct: 0,
      fake_pct: 0,
      ai_summary: '',
      pros: [],
      cons: [],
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

describe('Owner UX & Data Fixes (DOS/Rate#5981)', () => {
  it('uses solid brand background and brand-fg on active pagination button (.pga)', () => {
    const css = readFileSync(
      resolve(WEB_ROOT, 'src/components/reviews/JReviewsSection.module.css'),
      'utf8'
    );
    assert.match(
      css,
      /\.pga,\s*\.pga:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--rate-brand\);[^}]*color:\s*var\(--rate-brand-fg\);/
    );
  });

  it('displays platform_created_at instead of crawl created_at and sorts newest-first by written date', () => {
    const olderCrawlNewerWritten = makeReview('rev-newer-written', {
      created_at: '2026-12-27T01:00:00Z',
      platform_created_at: '2024-03-19T10:00:00Z',
    });
    const newerCrawlOlderWritten = makeReview('rev-older-written', {
      created_at: '2026-12-27T09:00:00Z',
      platform_created_at: '2023-06-17T10:00:00Z',
    });
    const fallbackWritten = makeReview('rev-fallback', {
      created_at: '2025-05-01T10:00:00Z',
      platform_created_at: 'not-a-valid-date',
    });

    const sorted = orderFilteredReviewsForDisplay(
      [newerCrawlOlderWritten, fallbackWritten, olderCrawlNewerWritten],
      { sortMode: 'newest' }
    );
    assert.deepEqual(
      sorted.map((r) => r.id),
      ['rev-fallback', 'rev-newer-written', 'rev-older-written']
    );

    for (const Component of [JReviewsSection, JReviewsSsrFacade]) {
      const html = renderReviews(Component, 'vi', {
        reviews: [olderCrawlNewerWritten, newerCrawlOlderWritten],
      });
      assert.ok(html.includes('17/6/2023'), 'shows older written date');
      assert.ok(html.includes('19/3/2024'), 'shows newer written date');
      assert.equal(
        html.includes('27/12/2026'),
        false,
        'does not show crawl ingestion date when platform_created_at exists'
      );
      assert.equal(html.includes('rate-export-menu'), false);
      assert.equal(html.includes('data-testid="copy-reviews-md-btn"'), false);
      assert.equal(
        html.includes('data-testid="download-reviews-csv-btn"'),
        false
      );
      assert.equal(
        html.includes('data-testid="download-reviews-json-btn"'),
        false
      );
    }
  });

  it('collapses redundant right-hand buyer summary column when criteria and expert data are absent', () => {
    const revWithoutCriteria = makeReview('rev-no-crit', {
      criteria_ratings: {},
    });
    for (const Component of [JReviewsSection, JReviewsSsrFacade]) {
      const html = renderReviews(Component, 'vi', {
        expertRating: null,
        expertCitations: [],
        reviews: [revWithoutCriteria],
      });
      assert.equal(
        html.includes('data-testid="review-summary-buyer"'),
        false,
        'omits empty right-hand USER SCORE column'
      );
      assert.equal(
        html.includes('data-testid="review-dual-score-grid"'),
        false,
        'omits empty dual score grid wrapper'
      );
      assert.ok(
        html.includes('data-testid="jreviews-overall-score"'),
        'preserves overall star score'
      );
    }
  });

  it('exposes platform_created_at in rate-api.ts mapper and uses updated vi.json oNeed copy', () => {
    const rateApiSrc = readFileSync(
      resolve(WEB_ROOT, 'src/lib/rate-api.ts'),
      'utf8'
    );
    assert.match(
      rateApiSrc,
      /const platformCreatedAt = sanitizeReviewTimestamp\(r\.platform_created_at\);/
    );
    assert.match(
      rateApiSrc,
      /\.\.\.\(platformCreatedAt \? \{ platform_created_at: platformCreatedAt \} : \{\}\)/
    );

    const vi = viMessages as { priceVerdict?: { oNeed?: string } };
    assert.equal(vi.priceVerdict?.oNeed, 'Chưa đủ ngày thống kê');
  });

  it('configures hover-only desktop catalog sidebar scrollbar with WebKit fallback', () => {
    const scss = readFileSync(
      resolve(WEB_ROOT, 'src/app/style/scss/_catalog.scss'),
      'utf8'
    );
    assert.match(scss, /scrollbar-gutter:\s*stable;/);
    assert.match(scss, /scrollbar-width:\s*thin;/);
    assert.match(scss, /scrollbar-color:\s*transparent transparent;/);
    assert.match(scss, /--scrollbar-thumb:\s*var\(--rate-fg-muted\);/);
    assert.match(
      scss,
      /@supports not \(scrollbar-color: auto\)[\s\S]*scrollbar-width:\s*auto;[\s\S]*::-webkit-scrollbar/
    );
  });

  it('preserves platform_created_at through compactReviewsForClient and omits empty values', () => {
    const withWrittenDate = makeReview('rev-compacted-written', {
      created_at: '2026-12-27T08:00:00Z',
      platform_created_at: '2024-03-19T10:00:00Z',
    });
    const withNullWrittenDate = makeReview('rev-compacted-null', {
      created_at: '2026-12-27T08:00:00Z',
      platform_created_at: null,
    });

    const compacted = compactReviewsForClient([
      withWrittenDate,
      withNullWrittenDate,
    ]);
    assert.equal(compacted[0]?.platform_created_at, '2024-03-19T10:00:00Z');
    assert.equal('platform_created_at' in compacted[1]!, false);

    for (const Component of [JReviewsSection, JReviewsSsrFacade]) {
      const html = renderReviews(Component, 'vi', { reviews: compacted });
      assert.ok(html.includes('19/3/2024'));
    }
  });

  it('resets pagination page when newly loaded newest-sort batch reorders earlier pages', () => {
    const batchA = Array.from({ length: 12 }, (_, idx) =>
      makeReview(`a-${idx}`, {
        created_at: `2026-12-27T${String(23 - idx).padStart(2, '0')}:00:00Z`,
        platform_created_at: `2023-06-${String(20 - idx).padStart(2, '0')}T10:00:00Z`,
      })
    );
    const batchBOlder = Array.from({ length: 6 }, (_, idx) =>
      makeReview(`b-old-${idx}`, {
        created_at: `2026-12-26T${String(20 - idx).padStart(2, '0')}:00:00Z`,
        platform_created_at: `2022-01-${String(20 - idx).padStart(2, '0')}T10:00:00Z`,
      })
    );
    const batchBNewer = Array.from({ length: 6 }, (_, idx) =>
      makeReview(`b-new-${idx}`, {
        created_at: `2026-12-25T${String(20 - idx).padStart(2, '0')}:00:00Z`,
        platform_created_at: `2025-03-${String(20 - idx).padStart(2, '0')}T10:00:00Z`,
      })
    );

    assert.equal(
      resolveNextPageAfterLoadMore(batchA, [...batchA, ...batchBOlder], {
        sortMode: 'newest',
        advanceToPage: 3,
      }),
      3,
      'advances normally when newly fetched reviews sort after existing prefix'
    );
    assert.equal(
      resolveNextPageAfterLoadMore(batchA, [...batchA, ...batchBNewer], {
        sortMode: 'newest',
        advanceToPage: 3,
      }),
      1,
      'resets to page where newly fetched newer-written reviews landed'
    );
  });
});
