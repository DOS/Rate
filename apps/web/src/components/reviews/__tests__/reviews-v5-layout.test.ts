import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

describe('Compact score block, tight histogram, icon-only vote buttons, and hidden ignored reviews (#3839)', () => {
  test('defines unlayered CSS overrides in JReviewsSection.module.css outside @layer components', () => {
    const css = readFileSync(
      new URL('../JReviewsSection.module.css', import.meta.url),
      'utf8'
    );
    const layerIdx = css.indexOf('@layer components {');
    assert.ok(layerIdx >= 0, 'keeps @layer components block');

    // Find the matching closing brace of @layer components by brace depth.
    let depth = 0;
    let layerCloseIdx = -1;
    for (let i = layerIdx; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          layerCloseIdx = i;
          break;
        }
      }
    }
    assert.ok(
      layerCloseIdx > layerIdx,
      'finds closing brace of @layer components'
    );
    const unlayeredCss = css.slice(layerCloseIdx + 1);

    // Compact overall score header overrides unlayered .rate-rehub-total-tile.
    assert.match(
      unlayeredCss,
      /\.tl:global\(\.rate-rehub-total-tile\)\s*\{[\s\S]*?flex-direction:\s*row;[\s\S]*?padding:\s*0;[\s\S]*?border:\s*0;[\s\S]*?background:\s*transparent;/
    );
    assert.match(
      unlayeredCss,
      /\.tl\s+:global\(\.rate-rv-big-num\)\s*\{[\s\S]*?font-size:\s*1\.875rem;/
    );

    // Tight 5..1 star histogram overrides unlayered .rate-rv-hist / .rate-rv-hist-row.
    assert.match(
      unlayeredCss,
      /\.hs:global\(\.rate-rv-hist\)\s*\{[\s\S]*?gap:\s*2px;/
    );
    assert.match(
      unlayeredCss,
      /\.hs\s+:global\(\.rate-rv-hist-row\)\s*\{[\s\S]*?min-height:\s*24px;[\s\S]*?padding:\s*1px 4px;/
    );
    assert.match(
      unlayeredCss,
      /\.hs\s+:global\(\.rate-rv-bar\)\s*\{[\s\S]*?height:\s*7px;/
    );

    // Uniform compact action buttons container.
    assert.match(
      unlayeredCss,
      /\.va\s+:global\(\[data-slot='button'\]\)\s*\{[\s\S]*?height:\s*32px;[\s\S]*?padding-inline:\s*10px;/
    );
  });

  test('renders uniform icon-only (+ count) review action buttons with sr-only labels and title tooltips across locales', () => {
    const dicts = {
      vi: viMessages.reviews,
      en: enMessages.reviews,
      cs: csMessages.reviews,
    } as const;
    const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    for (const locale of LOCALES) {
      const dict = dicts[locale];
      const html = renderSection(locale, {
        reviews: [
          makeReview('11111111-1111-4111-8111-111111113839', {
            upvotes: 7,
            downvotes: 2,
            report_count: 1,
          }),
        ],
      });

      const normalizedHtml = html.replaceAll('&#x27;', "'");
      const extractBtn = (titleText: string): string => {
        const re = new RegExp(
          `<button[^>]*title="${escapeRe(titleText)}"[^>]*>[\\s\\S]*?<\\/button>`
        );
        const match = normalizedHtml.match(re);
        assert.ok(match, `${locale}: button with title "${titleText}" exists`);
        return match[0];
      };

      const upBtn = extractBtn(dict.upvoteTitle);
      const downBtn = extractBtn(dict.downvoteTitle);
      const reportBtn = extractBtn(dict.reportTitle);

      // Assert exact button children: <svg aria-hidden="true"> + <span class="sr-only"> + <span aria-hidden="true">count</span>
      // with zero extra visible text labels or parentheses.
      const assertIconCountOnly = (
        btnHtml: string,
        expectedCount: number,
        label: string
      ) => {
        const match = btnHtml.match(
          /^<button\b[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg><span class="sr-only">([^<]*)<\/span>\s*<span aria-hidden="true">(\d+)<\/span><\/button>$/
        );
        assert.ok(
          match,
          `${locale}: ${label} button must render icon + sr-only label + aria-hidden count only`
        );
        assert.ok(
          match[1]!.includes(String(expectedCount)),
          `${locale}: ${label} sr-only label includes count ${expectedCount}`
        );
        assert.equal(
          match[2],
          String(expectedCount),
          `${locale}: ${label} visible count equals ${expectedCount}`
        );
      };

      assertIconCountOnly(upBtn, 7, 'upvote');
      assertIconCountOnly(downBtn, 2, 'downvote');
      assertIconCountOnly(reportBtn, 1, 'report');
      assert.match(reportBtn, /aria-haspopup="dialog"/);
      assert.match(reportBtn, /aria-expanded="false"/);
    }
  });

  test('removes ignored tab, hides filtered-out fake/spam reviews, omits redundant tabs when no expert reviews exist, and shows blockedSeedingBadge only when ignored > 0', () => {
    const dicts = {
      vi: viMessages.reviews,
      en: enMessages.reviews,
      cs: csMessages.reviews,
    } as const;
    const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const expectedBlockedOne: Record<Locale, string> = {
      vi: 'Đã lọc 1 đánh giá ảo hoặc spam',
      en: 'Filtered 1 fake or spam review',
      cs: 'Odfiltrována 1 falešná nebo spamová recenze',
    };
    const expectedBlockedZeroRe =
      /Đã lọc 0 đánh giá ảo|Filtered 0 fake or spam|Odfiltrováno 0 falešných/;

    for (const locale of LOCALES) {
      const dict = dicts[locale];
      const authenticReview = makeReview(
        '11111111-1111-4111-8111-111111113801',
        {
          author_name: 'Real Buyer Alpha',
          comment: 'Genuine multi-week usage report.',
        }
      );
      const pendingReview = makeReview('11111111-1111-4111-8111-111111113802', {
        author_name: 'Pending Buyer Beta',
        comment: 'Just submitted review awaiting AI check.',
        verdict: 'unanalyzed',
        include_in_rating: false,
        helpfulness_weight: 0,
      });
      const fakeReview = makeReview('11111111-1111-4111-8111-111111113803', {
        author_name: 'Seeding Bot Gamma',
        comment: 'Spam seeding comment that must stay hidden.',
        verdict: 'fake',
        flag_category: 'seeding_fake',
        include_in_rating: false,
        helpfulness_weight: 0,
      });
      const expertReview = makeReview('11111111-1111-4111-8111-111111113804', {
        author_name: 'Lab Reviewer Delta',
        reviewer_type: 'expert',
        comment: 'Independent lab measurement summary.',
      });

      // Case 1: Buyer reviews + fake review (NO expert reviews) -> no filter tabs, fake hidden, badge shown.
      const buyerOnlyHtml = renderSection(locale, {
        authenticReviewCount: 1,
        ignoredReviewCount: 1,
        reviews: [authenticReview, pendingReview, fakeReview],
      });
      assert.equal(
        (buyerOnlyHtml.match(/data-testid="review-card"/g) ?? []).length,
        2,
        `${locale}: renders authentic + pending cards and excludes fake/spam card`
      );
      assert.ok(buyerOnlyHtml.includes('Real Buyer Alpha'));
      assert.ok(buyerOnlyHtml.includes('Pending Buyer Beta'));
      assert.equal(
        buyerOnlyHtml.includes('Seeding Bot Gamma'),
        false,
        `${locale}: never displays filtered-out fake/spam review author`
      );
      assert.equal(
        buyerOnlyHtml.includes('Spam seeding comment that must stay hidden.'),
        false,
        `${locale}: never displays filtered-out fake/spam review comment`
      );
      assert.equal(
        buyerOnlyHtml.includes(`aria-label="${dict.filterGroupAria}"`),
        false,
        `${locale}: omits redundant filter tab group when counts.expert === 0`
      );
      assert.ok(
        buyerOnlyHtml.includes(expectedBlockedOne[locale]),
        `${locale}: keeps blockedSeedingBadge in summary meta bar when ignored > 0`
      );

      // Case 2: Zero ignored reviews -> hides blockedSeedingBadge.
      const zeroIgnoredHtml = renderSection(locale, {
        authenticReviewCount: 1,
        ignoredReviewCount: 0,
        reviews: [authenticReview],
      });
      assert.doesNotMatch(
        zeroIgnoredHtml,
        expectedBlockedZeroRe,
        `${locale}: hides blockedSeedingBadge when counts.ignored === 0`
      );

      // Case 3: Expert reviews present + fake review -> shows All / Authentic / Expert tabs ONLY (zero tabIgnored), fake still hidden.
      const withExpertHtml = renderSection(locale, {
        authenticReviewCount: 1,
        ignoredReviewCount: 1,
        reviews: [authenticReview, expertReview, fakeReview],
      });
      assert.equal(
        (withExpertHtml.match(/data-testid="review-card"/g) ?? []).length,
        2,
        `${locale}: renders authentic + expert cards and excludes fake/spam card`
      );
      const tabGroupMatch = withExpertHtml.match(
        new RegExp(
          `<div[^>]*role="group"[^>]*aria-label="${escapeRe(dict.filterGroupAria)}"[^>]*>[\\s\\S]*?<\\/div>`
        )
      );
      assert.ok(
        tabGroupMatch,
        `${locale}: renders filter tab group when expert reviews exist`
      );
      const tabGroupHtml = tabGroupMatch[0];
      assert.equal(
        (tabGroupHtml.match(/<button\b/g) ?? []).length,
        3,
        `${locale}: renders exactly 3 tabs (All, Authentic, Expert) and never tabIgnored`
      );
      assert.ok(tabGroupHtml.includes(dict.tabAll.replace('{count}', '2')));
      assert.ok(
        tabGroupHtml.includes(dict.tabAuthentic.replace('{count}', '1'))
      );
      assert.ok(tabGroupHtml.includes(dict.tabExpert.replace('{count}', '1')));
      assert.equal(
        tabGroupHtml.includes(dict.tabIgnored.replace('{count}', '1')),
        false,
        `${locale}: never renders tabIgnored`
      );

      // Case 4: Loaded list has only expertReview while summary authenticReviewCount=5
      // -> tabAuthentic reflects loaded count (0), never contradictory Genuine (5) inside All (1).
      const expertOnlyLoadedHtml = renderSection(locale, {
        authenticReviewCount: 5,
        ignoredReviewCount: Number.NaN,
        reviews: [expertReview],
      });
      const expertOnlyTabsMatch = expertOnlyLoadedHtml.match(
        new RegExp(
          `<div[^>]*role="group"[^>]*aria-label="${escapeRe(dict.filterGroupAria)}"[^>]*>[\\s\\S]*?<\\/div>`
        )
      );
      assert.ok(
        expertOnlyTabsMatch,
        `${locale}: renders tabs for expert-only loaded list`
      );
      assert.ok(
        expertOnlyTabsMatch[0].includes(dict.tabAll.replace('{count}', '1'))
      );
      assert.ok(
        expertOnlyTabsMatch[0].includes(
          dict.tabAuthentic.replace('{count}', '0')
        ),
        `${locale}: tabAuthentic matches loaded authentic count (0), not summary fallback (5)`
      );
      assert.ok(
        expertOnlyTabsMatch[0].includes(dict.tabExpert.replace('{count}', '1'))
      );
      assert.doesNotMatch(expertOnlyLoadedHtml, /\bNaN\b/);

      // Case 5: Author still sees their own excluded review (via initialMyReviewIds) so edit/delete remains accessible.
      const ownerExcludedHtml = renderSection(locale, {
        authenticReviewCount: 1,
        ignoredReviewCount: 1,
        initialMyReviewIds: [fakeReview.id],
        reviews: [authenticReview, fakeReview],
      });
      assert.equal(
        (ownerExcludedHtml.match(/data-testid="review-card"/g) ?? []).length,
        2,
        `${locale}: owner still sees their own excluded review card for edit/delete`
      );
      assert.ok(ownerExcludedHtml.includes('data-testid="review-edit-btn"'));
      assert.ok(ownerExcludedHtml.includes('data-testid="review-delete-btn"'));
    }
  });
});
