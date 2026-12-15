import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ReviewerProfileClient, {
  RankTierEmblem,
  isSafeAvatarUrl,
  submitExpertClaimWithAbort,
} from '../ReviewerProfileClient';
import {
  DEFAULT_REVIEWER_PROFILE_URL_STATE,
  MAX_REVIEWER_SEARCH_QUERY_LENGTH,
  buildReviewerProfileUrlHref,
  filterAndSortExpertScores,
  filterAndSortMemberReviews,
  formatReviewerProfileUrlSearch,
  hasReviewerProfileUrlParams,
  isDefaultReviewerProfileUrlState,
  isReviewerProfilePathname,
  mergeReviewerProfileSearchParams,
  normalizeReviewerProfileUrlState,
  normalizeReviewerProfileUrlStateForMode,
  parseReviewerProfileUrlState,
  sanitizeReviewerReviewFilter,
  sanitizeReviewerReviewSort,
  sanitizeReviewerSearchQuery,
  syncReviewerProfileHistory,
} from '../../../lib/reviewer-profile-url';
import {
  computeRankProgress,
  type PublicReviewerProfile,
  type ReviewerExpertScoreItem,
  type ReviewerMemberReviewItem,
  type ReviewerRankTier,
} from '../../../server/rate/reviewer-profiles';

const catalogs = { vi: viMessages, en: enMessages, cs: csMessages } as const;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function render(
  locale: keyof typeof catalogs,
  profile: PublicReviewerProfile,
  options?: { claimEnabled?: boolean }
): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages: catalogs[locale], timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ReviewerProfileClient, {
        profile,
        claimEnabled: options?.claimEnabled,
      })
    )
  );
}

const MEMBER_PROFILE: PublicReviewerProfile = {
  id: 'prof-member-1',
  slug: 'minh-khoa',
  displayName: 'Minh Khoa N.',
  avatarUrl: null,
  bio: 'Đồ công nghệ, cà phê & dịch vụ tại TP.HCM.',
  profileKind: 'rate_member',
  identityLevel: 2,
  identityLevelKey: 'phone',
  trustXp: 4280,
  level: 14,
  rankTier: 'gold',
  rankProgress: computeRankProgress(4280),
  reviewWeightVerified: 3.0,
  reviewWeightStandard: 1.5,
  createdAt: '2026-10-01T00:00:00Z',
  memberStats: {
    realReviews: 38,
    verifiedOrders: 29,
    helpfulVotes: 412,
    extensionPrices: 146,
  },
  xpBreakdown: {
    verifiedReviews: 2050,
    extensionPrices: 1030,
    helpfulVotes: 770,
    spamReports: 430,
  },
  achievements: [
    {
      code: 'first_review',
      title: 'Review đầu tiên',
      icon: '★',
      xpBonus: 50,
      unlocked: true,
      unlockedAt: '2026-10-02T00:00:00Z',
      unlockHint: null,
    },
    {
      code: 'diamond_rank',
      title: 'Kim cương',
      icon: '💎',
      xpBonus: 500,
      unlocked: false,
      unlockedAt: null,
      unlockHint: 'Lv.25+',
    },
  ],
  recentReviews: [
    {
      id: 'rev-1',
      targetTitle: 'Apple iPhone 18 Pro Max',
      targetHref: '/smartphones/apple-iphone-18-pro-max',
      rating5: 5,
      body: 'Dùng 2 tháng ổn định, mua rẻ hơn giá trung bình 500K.',
      pros: ['Màn chống lóa tốt'],
      cons: ['Cầm 1 tay hơi nặng'],
      verifiedPurchase: true,
      verifiedLabel: '✓ Đã mua (Shopee)',
      weightMultiplier: 3.0,
      helpfulCount: 24,
      superUpvoteCount: 3,
      createdAt: '2026-11-10T00:00:00Z',
    },
  ],
  expertSource: null,
  recentExpertScores: [],
};

const EXPERT_PROFILE: PublicReviewerProfile = {
  id: 'src-rtings',
  slug: 'rtings',
  displayName: 'RTINGS.com',
  avatarUrl: null,
  bio: null,
  profileKind: 'external_expert',
  identityLevel: 0,
  identityLevelKey: 'unverified',
  trustXp: 0,
  level: 1,
  rankTier: 'bronze',
  rankProgress: computeRankProgress(0),
  reviewWeightVerified: 2.5,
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
    id: 'src-rtings',
    slug: 'rtings',
    name: 'RTINGS.com',
    domain: 'rtings.com',
    sourceKind: 'lab_benchmark',
    citationCount: 142,
    labWeightMultiplier: 1.2,
    categoryCount: 6,
  },
  recentExpertScores: [
    {
      id: 'cit-1',
      targetTitle: 'Apple iPhone 18 Pro Max',
      targetHref: '/smartphones/apple-iphone-18-pro-max',
      sourceUrl: 'https://www.rtings.com/phone/reviews/apple/iphone-18-pro-max',
      sourceDomain: 'rtings.com',
      score10: 8.8,
      testedVariantNote: '256GB',
      publishedAt: '2026-11-01T00:00:00Z',
    },
  ],
};

const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: '/10 scale', re: /\/\s?10(?![\d])/ },
  { label: 'thang 10', re: /\bthang (?:điểm )?10\b/i },
  { label: 'em-dash', re: /\u2014|&mdash;/ },
  { label: 'en-dash', re: /\u2013|&ndash;/ },
  { label: 'thực chất', re: /thực chất/i },
  { label: 'trung vị', re: /trung vị/i },
];

const RAW_RANK_EMOJIS = ['🥉', '🥈', '🥇', '💠', '💎'] as const;

test('SSR renders rate_member mode cleanly across vi, en, cs with zero forbidden copy', () => {
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const html = render(locale, MEMBER_PROFILE);
    assert.ok(
      html.includes('data-testid="reviewer-profile-member"'),
      `${locale}: member root`
    );
    assert.ok(html.includes('Minh Khoa N.'), `${locale}: display name`);
    assert.ok(html.includes('role="progressbar"'), `${locale}: XP progressbar`);
    assert.ok(html.includes('/rewards'), `${locale}: /rewards link`);
    assert.ok(html.includes('/requests'), `${locale}: /requests link`);
    assert.ok(html.includes('5 RATE'), `${locale}: Super Upvote button`);
    assert.ok(
      html.includes('data-testid="reviewer-reviews-toolbar"'),
      `${locale}: reviews filter/sort/search toolbar`
    );
    assert.ok(
      html.includes('aria-pressed="false"'),
      `${locale}: helpful button and inactive filter button expose aria-pressed`
    );
    assert.ok(
      html.includes('aria-pressed="true"'),
      `${locale}: active filter button exposes aria-pressed="true"`
    );

    const visibleHtml = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
    for (const rule of FORBIDDEN_PATTERNS) {
      assert.equal(
        rule.re.test(visibleHtml),
        false,
        `${locale} member HTML must not contain ${rule.label}`
      );
    }
  }
});

test('SSR renders external_expert mode across vi, en, cs using ExpertStarRating (never /10)', () => {
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const html = render(locale, EXPERT_PROFILE);
    assert.ok(
      html.includes('data-testid="reviewer-profile-expert"'),
      `${locale}: expert root`
    );
    assert.match(html, />RTINGS\.com</, `${locale}: expert display name`);
    assert.ok(
      html.includes('data-testid="expert-claim-card"'),
      `${locale}: claim card`
    );
    assert.ok(
      html.includes('rate-expert-stars'),
      `${locale}: uses ExpertStarRating`
    );
    assert.ok(html.includes('rate-stars-fill'), `${locale}: renders star fill`);
    assert.ok(
      html.includes('rel="noopener noreferrer nofollow"'),
      `${locale}: external expert citation link enforces rel="noopener noreferrer nofollow"`
    );

    const visibleHtml = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
    // 8.8 / 2 = 4.4 stars; never prints 8.8 or 8,8 or /10
    assert.equal(
      visibleHtml.includes('8.8') || visibleHtml.includes('8,8'),
      false,
      `${locale}: must not print raw 0-10 score`
    );
    for (const rule of FORBIDDEN_PATTERNS) {
      assert.equal(
        rule.re.test(visibleHtml),
        false,
        `${locale} expert HTML must not contain ${rule.label}`
      );
    }
  }
});

test('SSR hides dead expert claim form and shows honest rollout notice when claimEnabled is false (default)', () => {
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const defaultHtml = render(locale, EXPERT_PROFILE);
    assert.ok(
      defaultHtml.includes('data-testid="expert-claim-card"'),
      `${locale}: claim card rendered`
    );
    assert.ok(
      defaultHtml.includes('data-testid="expert-claim-rollout-notice"'),
      `${locale}: rollout notice rendered when claimEnabled is omitted/false`
    );
    assert.equal(
      defaultHtml.includes('<form'),
      false,
      `${locale}: dead claim form must NOT render when claimEnabled is false`
    );
    assert.equal(
      defaultHtml.includes('type="submit"'),
      false,
      `${locale}: dead submit button must NOT render when claimEnabled is false`
    );

    const enabledHtml = render(locale, EXPERT_PROFILE, { claimEnabled: true });
    assert.equal(
      enabledHtml.includes('data-testid="expert-claim-rollout-notice"'),
      false,
      `${locale}: rollout notice must NOT render when claimEnabled is true`
    );
    assert.ok(
      enabledHtml.includes('<form'),
      `${locale}: claim form renders when claimEnabled is true`
    );
    assert.ok(
      enabledHtml.includes('type="submit"'),
      `${locale}: claim submit button renders when claimEnabled is true`
    );
  }
});

function flattenCatalogStrings(
  obj: Record<string, unknown>,
  prefix = ''
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out[path] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(
        out,
        flattenCatalogStrings(value as Record<string, unknown>, path)
      );
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

test('reviewers locale catalogs across vi, en, cs have matching nested keys, ICU placeholders, and zero forbidden copy', () => {
  const viFlat = flattenCatalogStrings(catalogs.vi.reviewers);
  const enFlat = flattenCatalogStrings(catalogs.en.reviewers);
  const csFlat = flattenCatalogStrings(catalogs.cs.reviewers);

  const viKeys = Object.keys(viFlat).sort();
  assert.deepEqual(
    Object.keys(enFlat).sort(),
    viKeys,
    'en.json reviewers nested keys must match vi.json'
  );
  assert.deepEqual(
    Object.keys(csFlat).sort(),
    viKeys,
    'cs.json reviewers nested keys must match vi.json'
  );
  for (const key of viKeys) {
    assert.deepEqual(
      extractPlaceholders(enFlat[key]!),
      extractPlaceholders(viFlat[key]!),
      `en.json reviewers.${key} ICU placeholders must match vi.json`
    );
    assert.deepEqual(
      extractPlaceholders(csFlat[key]!),
      extractPlaceholders(viFlat[key]!),
      `cs.json reviewers.${key} ICU placeholders must match vi.json`
    );
  }

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const serialized = JSON.stringify(catalogs[locale].reviewers);
    for (const rule of FORBIDDEN_PATTERNS) {
      assert.equal(
        rule.re.test(serialized),
        false,
        `${locale}.json reviewers must not contain ${rule.label}`
      );
    }
  }
});

test('RankTierEmblem renders accessible inline SVGs for all 5 tiers with zero raw emojis', () => {
  const tiers: readonly ReviewerRankTier[] = [
    'bronze',
    'silver',
    'gold',
    'platinum',
    'diamond',
  ];

  for (const tier of tiers) {
    const svgHtml = renderToStaticMarkup(
      React.createElement(RankTierEmblem, { tier })
    );
    assert.ok(svgHtml.includes('<svg'), `${tier}: renders inline SVG`);
    assert.ok(
      svgHtml.includes(`data-rank-emblem="${tier}"`),
      `${tier}: tags emblem tier`
    );
    assert.ok(
      svgHtml.includes('aria-hidden="true"'),
      `${tier}: SVG is decorative alongside rank text`
    );
    assert.ok(
      svgHtml.includes('focusable="false"'),
      `${tier}: SVG is non-focusable`
    );
    for (const emoji of RAW_RANK_EMOJIS) {
      assert.equal(
        svgHtml.includes(emoji),
        false,
        `${tier}: must not contain raw emoji ${emoji}`
      );
    }

    const pageHtml = render('vi', { ...MEMBER_PROFILE, rankTier: tier });
    const badgeMatch = pageHtml.match(
      /data-testid="reviewer-rank-badge"[\s\S]*?<\/span><\/span>/
    );
    assert.ok(badgeMatch, `${tier}: rank badge rendered`);
    assert.ok(
      badgeMatch[0].includes(`data-rank-emblem="${tier}"`),
      `${tier}: rank badge contains SVG emblem`
    );
    for (const emoji of RAW_RANK_EMOJIS) {
      assert.equal(
        badgeMatch[0].includes(emoji),
        false,
        `${tier}: rank badge must not contain raw emoji ${emoji}`
      );
    }
  }
});

test('avatar hardens decoding, referrerPolicy, safe URLs, and initials fallback', () => {
  assert.equal(isSafeAvatarUrl('https://cdn.rate.vn/a.png'), true);
  assert.equal(isSafeAvatarUrl('http://cdn.rate.vn/a.png'), true);
  assert.equal(isSafeAvatarUrl('/avatars/member.png'), true);
  assert.equal(isSafeAvatarUrl('//evil.com/x.png'), false);
  assert.equal(isSafeAvatarUrl('/\\evil.com/x.png'), false);
  assert.equal(isSafeAvatarUrl('/avatars\\bad.png'), false);
  assert.equal(isSafeAvatarUrl('https://'), false);
  assert.equal(isSafeAvatarUrl('https://user:pass@cdn.rate.vn/a.png'), false);
  assert.equal(isSafeAvatarUrl('https://cdn.rate.vn/a\u0000.png'), false);
  assert.equal(isSafeAvatarUrl('https://cdn.rate.vn/a\u202E.png'), false);
  assert.equal(isSafeAvatarUrl('https://cdn.rate.vn/a\uD800.png'), false);
  assert.equal(
    isSafeAvatarUrl(`https://cdn.rate.vn/${'a'.repeat(2100)}.png`),
    false
  );
  assert.equal(isSafeAvatarUrl('javascript:alert(1)'), false);
  assert.equal(isSafeAvatarUrl('data:image/svg+xml,<svg/>'), false);
  assert.equal(isSafeAvatarUrl('   '), false);
  assert.equal(isSafeAvatarUrl(null), false);

  const memberWithAvatar = render('en', {
    ...MEMBER_PROFILE,
    avatarUrl: 'https://cdn.rate.vn/u/minh-khoa.webp',
  });
  assert.ok(
    memberWithAvatar.includes('src="https://cdn.rate.vn/u/minh-khoa.webp"'),
    'member avatar renders valid https src'
  );
  assert.ok(
    memberWithAvatar.includes('decoding="async"'),
    'member avatar sets decoding="async"'
  );
  assert.ok(
    memberWithAvatar.includes('referrerPolicy="no-referrer"') ||
      memberWithAvatar.includes('referrerpolicy="no-referrer"'),
    'member avatar sets referrerPolicy="no-referrer"'
  );

  const expertWithUnsafeAvatar = render('en', {
    ...EXPERT_PROFILE,
    avatarUrl: 'javascript:alert(1)',
  });
  assert.equal(
    expertWithUnsafeAvatar.includes('<img'),
    false,
    'unsafe avatar URL falls back to initials without rendering <img>'
  );
  assert.ok(
    expertWithUnsafeAvatar.includes('>RT<'),
    'expert initials fallback rendered when avatar URL is unsafe'
  );
});

test('source-level guards: ISR revalidate = 120, IntentLink, popstate, no raw emojis, avatar onError, aria-pressed, AbortController', () => {
  const clientSrc = readFileSync(
    join(__dirname, '../ReviewerProfileClient.tsx'),
    'utf8'
  );
  const pageSrc = readFileSync(
    join(__dirname, '../../../app/[locale]/reviewers/[slug]/page.tsx'),
    'utf8'
  );

  assert.ok(
    pageSrc.includes('export const revalidate = 120;'),
    'reviewers/[slug]/page.tsx must retain ISR revalidate = 120'
  );
  assert.equal(
    /\bsearchParams\b/.test(pageSrc),
    false,
    'reviewers/[slug]/page.tsx must not read searchParams'
  );
  assert.equal(
    /\buseSearchParams\b/.test(clientSrc),
    false,
    'ReviewerProfileClient must not call useSearchParams (preserve ISR)'
  );
  assert.equal(
    /\brouter\.replace\b/.test(clientSrc),
    false,
    'ReviewerProfileClient must use History API replaceState instead of router.replace'
  );

  assert.ok(
    clientSrc.includes("from '@/components/elementary/IntentLink'"),
    'ReviewerProfileClient must import IntentLink'
  );
  assert.equal(
    /<Link[\s>]/.test(clientSrc),
    false,
    'ReviewerProfileClient must replace all eager <Link> tags with <IntentLink>'
  );
  const intentLinkMatches = clientSrc.match(/<IntentLink[\s>]/g) ?? [];
  assert.equal(
    intentLinkMatches.length,
    5,
    'ReviewerProfileClient must render all 5 links with <IntentLink>'
  );

  for (const emoji of RAW_RANK_EMOJIS) {
    assert.equal(
      clientSrc.includes(emoji),
      false,
      `ReviewerProfileClient source must not include raw rank emoji ${emoji}`
    );
  }

  assert.match(
    clientSrc,
    /window\.addEventListener\(\s*'popstate'/,
    'ReviewerProfileClient must register a popstate listener'
  );
  assert.match(
    clientSrc,
    /window\.removeEventListener\(\s*'popstate'/,
    'ReviewerProfileClient must clean up its popstate listener'
  );
  assert.ok(
    clientSrc.includes('onError={() => setFailedSrc(safeSrc)}'),
    'ReviewerAvatar must wire onError fallback'
  );
  assert.ok(
    clientSrc.includes('aria-pressed={isHelpful}'),
    'Helpful vote button must wire aria-pressed={isHelpful}'
  );
  assert.ok(
    clientSrc.includes('new AbortController()'),
    'handleClaimSubmit must use AbortController'
  );
  assert.ok(
    clientSrc.includes('cancelUnreadResponseBody'),
    'claim submission must cancel unread response body on abort/stale response'
  );
  assert.ok(
    clientSrc.includes('QUERY_URL_SYNC_DEBOUNCE_MS') &&
      clientSrc.includes('clearPendingQuerySync'),
    'search query URL sync must debounce History API writes and clean up timers'
  );
});

test('reviewer-profile-url pure sanitizers, parsing, building, and pathname validation', () => {
  assert.equal(sanitizeReviewerReviewFilter('verified'), 'verified');
  assert.equal(sanitizeReviewerReviewFilter('  VERIFIED\u200B '), 'verified');
  assert.equal(sanitizeReviewerReviewFilter('all'), 'all');
  assert.equal(sanitizeReviewerReviewFilter('__proto__'), 'all');
  assert.equal(sanitizeReviewerReviewFilter('invalid'), 'all');
  assert.equal(sanitizeReviewerReviewFilter('ver\uD800ified'), 'all');

  assert.equal(sanitizeReviewerReviewSort('newest'), 'newest');
  assert.equal(sanitizeReviewerReviewSort('RATING_DESC'), 'rating_desc');
  assert.equal(sanitizeReviewerReviewSort('helpful'), 'helpful');
  assert.equal(sanitizeReviewerReviewSort('constructor'), 'newest');
  assert.equal(sanitizeReviewerReviewSort('oldest'), 'newest');

  assert.equal(
    sanitizeReviewerSearchQuery('  iPhone\t\n18\u200B  Pro  '),
    'iPhone 18 Pro'
  );
  assert.equal(
    sanitizeReviewerSearchQuery('bad\uD800pair\uDC00ok'),
    'badpairok'
  );
  const longQuery = 'a'.repeat(MAX_REVIEWER_SEARCH_QUERY_LENGTH + 30);
  assert.equal(
    sanitizeReviewerSearchQuery(longQuery).length,
    MAX_REVIEWER_SEARCH_QUERY_LENGTH
  );
  // Surrogate pair right at boundary is never split into a lone surrogate
  const boundaryQuery = `${'a'.repeat(MAX_REVIEWER_SEARCH_QUERY_LENGTH - 1)}🚀`;
  const clipped = sanitizeReviewerSearchQuery(boundaryQuery);
  assert.equal(clipped.length, MAX_REVIEWER_SEARCH_QUERY_LENGTH - 1);
  assert.equal(sanitizeReviewerSearchQuery(123), '');

  assert.equal(isReviewerProfilePathname('/reviewers/minh-khoa'), true);
  assert.equal(isReviewerProfilePathname('/vi/reviewers/minh-khoa'), true);
  assert.equal(isReviewerProfilePathname('/en/reviewers/minh-khoa/'), true);
  assert.equal(isReviewerProfilePathname('/cs/reviewers/rtings'), true);
  assert.equal(
    isReviewerProfilePathname('/en/reviewers/minh-khoa', 'minh-khoa'),
    true
  );
  assert.equal(
    isReviewerProfilePathname('/en/reviewers/minh-khoa', 'other-slug'),
    false
  );
  assert.equal(isReviewerProfilePathname('/requests'), false);
  assert.equal(isReviewerProfilePathname('//evil.com/reviewers/rtings'), false);
  assert.equal(isReviewerProfilePathname('/reviewers/rtings?q=1'), false);
  assert.equal(isReviewerProfilePathname('/reviewers/rtings#top'), false);
  assert.equal(isReviewerProfilePathname('/reviewers/rtings\\x'), false);
  assert.equal(isReviewerProfilePathname(' /reviewers/minh-khoa '), false);
  assert.equal(isReviewerProfilePathname('/reviewers/'), false);

  // Mode coercion strips member-only filter/sort on expert profiles
  assert.deepEqual(
    normalizeReviewerProfileUrlStateForMode(
      { filter: 'verified', sort: 'helpful', q: 'OLED' },
      'expert'
    ),
    { filter: 'all', sort: 'newest', q: 'OLED' }
  );
  assert.deepEqual(
    normalizeReviewerProfileUrlStateForMode(
      { filter: 'verified', sort: 'rating_desc', q: 'OLED' },
      'expert'
    ),
    { filter: 'all', sort: 'rating_desc', q: 'OLED' }
  );
  assert.deepEqual(
    normalizeReviewerProfileUrlStateForMode(
      { filter: 'verified', sort: 'helpful', q: 'OLED' },
      'member'
    ),
    { filter: 'verified', sort: 'helpful', q: 'OLED' }
  );

  assert.deepEqual(
    parseReviewerProfileUrlState(''),
    DEFAULT_REVIEWER_PROFILE_URL_STATE
  );
  assert.deepEqual(
    parseReviewerProfileUrlState(
      '?filter=verified&sort=helpful&q=iPhone+18&utm_source=x'
    ),
    { filter: 'verified', sort: 'helpful', q: 'iPhone 18' }
  );
  assert.deepEqual(
    parseReviewerProfileUrlState(
      new URLSearchParams('filter=all&sort=rating_desc&q=  camera ')
    ),
    { filter: 'all', sort: 'rating_desc', q: 'camera' }
  );
  assert.deepEqual(
    parseReviewerProfileUrlState({
      filter: ['verified', 'all'],
      sort: 'invalid',
      q: 'pin tốt',
    }),
    { filter: 'verified', sort: 'newest', q: 'pin tốt' }
  );

  // Hostile object with throwing getter does not throw
  const hostile = {};
  Object.defineProperty(hostile, 'filter', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.deepEqual(
    parseReviewerProfileUrlState(hostile as Record<string, string>),
    DEFAULT_REVIEWER_PROFILE_URL_STATE
  );

  assert.equal(
    isDefaultReviewerProfileUrlState(DEFAULT_REVIEWER_PROFILE_URL_STATE),
    true
  );
  assert.equal(isDefaultReviewerProfileUrlState({ filter: 'verified' }), false);
  assert.equal(hasReviewerProfileUrlParams('?utm_source=abc'), false);
  assert.equal(hasReviewerProfileUrlParams('?q=iphone'), true);

  const merged = mergeReviewerProfileSearchParams(
    '?utm_source=share&filter=verified&sort=helpful',
    { filter: 'all', sort: 'rating_desc', q: 'oled' }
  );
  assert.equal(merged.toString(), 'utm_source=share&sort=rating_desc&q=oled');

  assert.equal(
    formatReviewerProfileUrlSearch({ filter: 'all', sort: 'newest', q: '' }),
    ''
  );
  assert.equal(
    buildReviewerProfileUrlHref(
      { filter: 'verified', sort: 'helpful', q: 'iphone' },
      {
        basePath: '/en/reviewers/minh-khoa',
        currentSearch: '?ref=card',
        hash: '#reviews',
      }
    ),
    '/en/reviewers/minh-khoa?ref=card&filter=verified&sort=helpful&q=iphone#reviews'
  );
  assert.equal(
    buildReviewerProfileUrlHref(
      { filter: 'verified' },
      { basePath: '//evil.com/reviewers/a', hash: 'no-hash' }
    ),
    '/reviewers?filter=verified'
  );
  assert.deepEqual(
    normalizeReviewerProfileUrlState(null),
    DEFAULT_REVIEWER_PROFILE_URL_STATE
  );
});

test('syncReviewerProfileHistory preserves history.state, handles SecurityError, and supports popstate transitions', () => {
  const calls: Array<{ state: unknown; url: string | URL | null | undefined }> =
    [];
  const existingState = { scrollY: 420, marker: 'keep-me' };

  const locationLike = {
    pathname: '/vi/reviewers/minh-khoa',
    search: '?utm_source=fb',
    hash: '#reviews',
  };
  const historyLike = {
    state: existingState,
    replaceState(
      data: unknown,
      _unused: string,
      url?: string | URL | null
    ): void {
      calls.push({ state: data, url });
      if (typeof url === 'string') {
        const qIdx = url.indexOf('?');
        const hIdx = url.indexOf('#');
        const pathEnd = qIdx !== -1 ? qIdx : hIdx !== -1 ? hIdx : url.length;
        locationLike.pathname = url.slice(0, pathEnd);
        locationLike.search =
          qIdx !== -1 ? url.slice(qIdx, hIdx !== -1 ? hIdx : url.length) : '';
        locationLike.hash = hIdx !== -1 ? url.slice(hIdx) : '';
      }
    },
  };

  // Clean default URL with unrelated utm param is left untouched
  assert.equal(
    syncReviewerProfileHistory(
      locationLike,
      historyLike,
      DEFAULT_REVIEWER_PROFILE_URL_STATE,
      { expectedSlug: 'minh-khoa' }
    ),
    false
  );
  assert.equal(calls.length, 0);

  // Applying non-default filter + sort + q writes canonical URL and preserves history.state
  assert.equal(
    syncReviewerProfileHistory(
      locationLike,
      historyLike,
      { filter: 'verified', sort: 'helpful', q: 'iPhone' },
      { expectedSlug: 'minh-khoa' }
    ),
    true
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.state, existingState);
  assert.equal(
    calls[0]!.url,
    '/vi/reviewers/minh-khoa?utm_source=fb&filter=verified&sort=helpful&q=iPhone#reviews'
  );

  // Idempotent repeat call is a no-op
  assert.equal(
    syncReviewerProfileHistory(
      locationLike,
      historyLike,
      { filter: 'verified', sort: 'helpful', q: 'iPhone' },
      { expectedSlug: 'minh-khoa' }
    ),
    false
  );
  assert.equal(calls.length, 1);

  // Simulated popstate back to an earlier history entry parses cleanly
  const backSearch = '?utm_source=fb&sort=rating_desc';
  assert.deepEqual(parseReviewerProfileUrlState(backSearch), {
    filter: 'all',
    sort: 'rating_desc',
    q: '',
  });

  // Resetting back to defaults removes managed params while keeping utm_source + hash
  assert.equal(
    syncReviewerProfileHistory(
      locationLike,
      historyLike,
      DEFAULT_REVIEWER_PROFILE_URL_STATE,
      { expectedSlug: 'minh-khoa' }
    ),
    true
  );
  assert.equal(calls[1]!.url, '/vi/reviewers/minh-khoa?utm_source=fb#reviews');

  // Rejects mismatched slug / unrelated pathname
  assert.equal(
    syncReviewerProfileHistory(
      { pathname: '/vi/reviewers/other-user', search: '', hash: '' },
      historyLike,
      { filter: 'verified' },
      { expectedSlug: 'minh-khoa' }
    ),
    false
  );

  // Strips invalid/default managed params while preserving duplicate unrelated params and ignoring prototype keys
  const dirtyLocation = {
    pathname: '/en/reviewers/minh-khoa',
    search:
      '?tag=a&tag=b&filter=all&sort=bogus&__proto__=polluted&constructor=bad',
    hash: '',
  };
  const dirtyCalls: Array<string | URL | null | undefined> = [];
  const dirtyHistory = {
    state: null,
    replaceState(
      _data: unknown,
      _unused: string,
      url?: string | URL | null
    ): void {
      dirtyCalls.push(url);
    },
  };
  assert.equal(
    syncReviewerProfileHistory(
      dirtyLocation,
      dirtyHistory,
      DEFAULT_REVIEWER_PROFILE_URL_STATE,
      { expectedSlug: 'minh-khoa' }
    ),
    true
  );
  assert.equal(dirtyCalls[0], '/en/reviewers/minh-khoa?tag=a&tag=b');

  // Handles sandboxed SecurityError from history.replaceState gracefully
  const throwingHistory = {
    state: null,
    replaceState(): void {
      const err = new Error('Blocked by sandboxed iframe');
      err.name = 'SecurityError';
      throw err;
    },
  };
  assert.equal(
    syncReviewerProfileHistory(
      { pathname: '/reviewers/minh-khoa', search: '', hash: '' },
      throwingHistory,
      { filter: 'verified' },
      { expectedSlug: 'minh-khoa' }
    ),
    false
  );
});

test('filterAndSortMemberReviews and filterAndSortExpertScores filter and sort deterministically', () => {
  const reviews: readonly ReviewerMemberReviewItem[] = [
    {
      id: 'r-old-high',
      targetTitle: 'Sony WH-1000XM6',
      targetHref: '/headphones/sony-wh-1000xm6',
      rating5: 5,
      body: 'Chống ồn xuất sắc khi đi máy bay.',
      pros: ['Pin lâu'],
      cons: [],
      verifiedPurchase: false,
      verifiedLabel: null,
      weightMultiplier: 1.5,
      helpfulCount: 10,
      superUpvoteCount: 1,
      createdAt: '2026-10-01T00:00:00Z',
    },
    {
      id: 'r-new-low',
      targetTitle: 'Daikin Inverter 1HP',
      targetHref: '/air-conditioners/daikin-1hp',
      rating5: 3.5,
      body: 'Làm lạnh ổn nhưng cục nóng hơi ồn.',
      pros: ['Tiết kiệm điện'],
      cons: ['Hơi ồn'],
      verifiedPurchase: true,
      verifiedLabel: '✓ Đã mua',
      weightMultiplier: 3.0,
      helpfulCount: 42,
      superUpvoteCount: 5,
      createdAt: '2026-12-01T00:00:00Z',
    },
    {
      id: 'r-mid',
      targetTitle: 'Apple iPhone 18 Pro Max',
      targetHref: '/smartphones/apple-iphone-18-pro-max',
      rating5: 4.5,
      body: 'Màn chống lóa tốt và camera quay đêm nét.',
      pros: ['Màn chống lóa tốt'],
      cons: [],
      verifiedPurchase: true,
      verifiedLabel: '✓ Đã mua',
      weightMultiplier: 3.0,
      helpfulCount: 24,
      superUpvoteCount: 2,
      createdAt: '2026-11-15T00:00:00Z',
    },
  ];

  // Default: all + newest
  assert.deepEqual(
    filterAndSortMemberReviews(reviews, DEFAULT_REVIEWER_PROFILE_URL_STATE).map(
      (r) => r.id
    ),
    ['r-new-low', 'r-mid', 'r-old-high']
  );

  // Filter: verified only
  assert.deepEqual(
    filterAndSortMemberReviews(reviews, { filter: 'verified' }).map(
      (r) => r.id
    ),
    ['r-new-low', 'r-mid']
  );

  // Sort: rating_desc
  assert.deepEqual(
    filterAndSortMemberReviews(reviews, { sort: 'rating_desc' }).map(
      (r) => r.id
    ),
    ['r-old-high', 'r-mid', 'r-new-low']
  );

  // Sort: helpful
  assert.deepEqual(
    filterAndSortMemberReviews(reviews, { sort: 'helpful' }).map((r) => r.id),
    ['r-new-low', 'r-mid', 'r-old-high']
  );

  // Diacritic-insensitive Vietnamese search
  assert.deepEqual(
    filterAndSortMemberReviews(reviews, { q: 'chong loa' }).map((r) => r.id),
    ['r-mid']
  );
  assert.deepEqual(
    filterAndSortMemberReviews(reviews, { filter: 'verified', q: 'sony' }),
    []
  );

  const scores: readonly ReviewerExpertScoreItem[] = [
    {
      id: 's1',
      targetTitle: 'LG C5 OLED',
      targetHref: '/tvs/lg-c5-oled',
      sourceUrl: 'https://rtings.com/tv/lg-c5',
      sourceDomain: 'rtings.com',
      score10: 9.1,
      testedVariantNote: '65-inch',
      publishedAt: '2026-10-10T00:00:00Z',
    },
    {
      id: 's2',
      targetTitle: 'Samsung S95E OLED',
      targetHref: '/tvs/samsung-s95e',
      sourceUrl: 'https://rtings.com/tv/s95e',
      sourceDomain: 'rtings.com',
      score10: 8.6,
      testedVariantNote: '55-inch',
      publishedAt: '2026-12-02T00:00:00Z',
    },
  ];
  assert.deepEqual(
    filterAndSortExpertScores(scores, { sort: 'newest' }).map((s) => s.id),
    ['s2', 's1']
  );
  assert.deepEqual(
    filterAndSortExpertScores(scores, { sort: 'rating_desc' }).map((s) => s.id),
    ['s1', 's2']
  );
  assert.deepEqual(
    filterAndSortExpertScores(scores, { q: '65-inch' }).map((s) => s.id),
    ['s1']
  );

  // Deterministic index tie-breaking when two items have null or invalid timestamps (no NaN comparator)
  const nullDateScores: readonly ReviewerExpertScoreItem[] = [
    { ...scores[0]!, id: 'null-1', publishedAt: null },
    { ...scores[1]!, id: 'null-2', publishedAt: 'not-a-date' },
    { ...scores[0]!, id: 'valid-1', publishedAt: '2026-11-01T00:00:00Z' },
  ];
  assert.deepEqual(
    filterAndSortExpertScores(nullDateScores, { sort: 'newest' }).map(
      (s) => s.id
    ),
    ['valid-1', 'null-1', 'null-2']
  );

  const invalidDateReviews: readonly ReviewerMemberReviewItem[] = [
    { ...reviews[0]!, id: 'bad-1', createdAt: '' },
    { ...reviews[1]!, id: 'bad-2', createdAt: 'invalid' },
    { ...reviews[2]!, id: 'good-1', createdAt: '2026-11-01T00:00:00Z' },
  ];
  assert.deepEqual(
    filterAndSortMemberReviews(invalidDateReviews, { sort: 'newest' }).map(
      (r) => r.id
    ),
    ['good-1', 'bad-1', 'bad-2']
  );
});

test('submitExpertClaimWithAbort aborts on re-submit, cleans up on unmount, and handles responses cleanly', async () => {
  // 1. Re-submit aborts the first request and cancels its unread body
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let seq = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    let bodyACancelled = false;
    const successes: string[] = [];
    let finishCount = 0;

    const fakeFetch = ((_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    }) as typeof fetch;

    const seqA = ++seq;
    const reqA = submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => seq === seqA,
        onSuccess: ({ verificationTarget }) =>
          successes.push(`A:${verificationTarget}`),
        onError: () => {
          throw new Error('aborted request A must not call onError');
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      fakeFetch
    );

    const seqB = ++seq;
    const reqB = submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => seq === seqB,
        onSuccess: ({ verificationTarget }) =>
          successes.push(`B:${verificationTarget}`),
        onError: () => {
          throw new Error('successful request B must not call onError');
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      fakeFetch
    );

    assert.equal(signals.length, 2);
    assert.equal(
      signals[0]!.aborted,
      true,
      'Re-submit must abort prior request signal'
    );
    assert.equal(
      signals[1]!.aborted,
      false,
      'Latest request signal must stay active'
    );

    // Resolve stale request A after abort
    resolvers[0]!({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          bodyACancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'editor@rtings.com' },
      }),
    } as unknown as Response);

    const outcomeA = await reqA;
    assert.equal(outcomeA, 'aborted');
    assert.equal(
      bodyACancelled,
      true,
      'Aborted stale response A must cancel unread body'
    );
    assert.equal(
      finishCount,
      0,
      'Aborted request A must not prematurely call onFinish while B is in flight'
    );

    // Resolve active request B
    resolvers[1]!({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        claim: {
          verificationTarget: 'rtings.com',
          txtRecordHint: 'rate-expert-verify=rtings',
        },
      }),
    } as unknown as Response);

    const outcomeB = await reqB;
    assert.equal(outcomeB, 'ok');
    assert.deepEqual(successes, ['B:rtings.com']);
    assert.equal(finishCount, 1);
    assert.equal(abortRef.current, null);
  }

  // 2. Unmount abort suppresses state callbacks cleanly even when fetch rejects with AbortError
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let mounted = true;
    let called = false;

    const fakeFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;

    const pending = submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => mounted,
        onSuccess: () => {
          called = true;
        },
        onError: () => {
          called = true;
        },
        onFinish: () => {
          called = true;
        },
      },
      fakeFetch
    );

    // Simulate component unmount cleanup
    mounted = false;
    abortRef.current?.abort();

    const outcome = await pending;
    assert.equal(outcome, 'aborted');
    assert.equal(called, false, 'Unmount abort must not invoke any callbacks');
    assert.equal(abortRef.current, null);
  }

  // 3. Error HTTP status invokes onError + onFinish
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let capturedStatus = -1;
    let capturedMessage: string | undefined;
    let finished = false;

    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 429,
        json: async () => ({ ok: false, error: 'Too many requests' }),
      }) as unknown as Response) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('429 must not call onSuccess');
        },
        onError: (status, msg) => {
          capturedStatus = status;
          capturedMessage = msg;
        },
        onFinish: () => {
          finished = true;
        },
      },
      fakeFetch
    );

    assert.equal(outcome, 'error');
    assert.equal(capturedStatus, 429);
    assert.equal(capturedMessage, 'Too many requests');
    assert.equal(finished, true);
    assert.equal(abortRef.current, null);
  }

  // 4. Malformed JSON response body falls back cleanly to generic error without throwing
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let capturedStatus = -1;
    let capturedMessage: string | undefined = 'unset';
    let finished = false;

    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      }) as unknown as Response) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('malformed JSON must not call onSuccess');
        },
        onError: (status, msg) => {
          capturedStatus = status;
          capturedMessage = msg;
        },
        onFinish: () => {
          finished = true;
        },
      },
      fakeFetch
    );

    assert.equal(outcome, 'error');
    assert.equal(capturedStatus, 200);
    assert.equal(capturedMessage, undefined);
    assert.equal(finished, true);
  }

  // 5. Network failure invokes onError(0) + onFinish
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let capturedStatus = -1;
    let finished = false;

    const fakeFetch = (async () => {
      throw new TypeError('NetworkError when attempting to fetch resource.');
    }) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('network error must not call onSuccess');
        },
        onError: (status) => {
          capturedStatus = status;
        },
        onFinish: () => {
          finished = true;
        },
      },
      fakeFetch
    );

    assert.equal(outcome, 'error');
    assert.equal(capturedStatus, 0);
    assert.equal(finished, true);
  }

  // 6. Abort occurring after fetch() resolves but before response.json() settles suppresses callbacks
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let resolveJson!: (val: unknown) => void;
    let called = false;

    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((resolve) => {
            resolveJson = resolve;
          }),
      }) as unknown as Response) as typeof fetch;

    const pending = submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          called = true;
        },
        onError: () => {
          called = true;
        },
        onFinish: () => {
          called = true;
        },
      },
      fakeFetch
    );

    await Promise.resolve();
    abortRef.current?.abort();
    resolveJson({
      ok: true,
      claim: { verificationTarget: 'editor@rtings.com' },
    });

    const outcome = await pending;
    assert.equal(outcome, 'aborted');
    assert.equal(called, false);
    assert.equal(abortRef.current, null);
  }
});

test('expert citation links sanitize hostile sourceUrl values via safeExternalHttpUrl and fall back to plain span', () => {
  const hostileUrls = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://user:pass@rtings.com/review',
    'https://rtings.com/review\uD800',
    'https://rtings.com/review\u0000',
    'http://localhost:3000/review',
    'http://127.0.0.1/review',
    'http://10.0.0.1/review',
    'http://[::1]/review',
    `https://rtings.com/${'x'.repeat(500)}`,
  ];

  for (const hostileUrl of hostileUrls) {
    const html = render('en', {
      ...EXPERT_PROFILE,
      recentExpertScores: [
        {
          ...EXPERT_PROFILE.recentExpertScores[0]!,
          id: 'cit-hostile',
          targetHref: null,
          sourceUrl: hostileUrl,
          sourceDomain: 'rtings.com',
        },
      ],
    });
    assert.equal(
      html.includes('target="_blank"'),
      false,
      `hostile sourceUrl must not render external <a>: ${hostileUrl}`
    );
    assert.equal(
      html.includes('javascript:'),
      false,
      `javascript: scheme must never render in HTML: ${hostileUrl}`
    );
    assert.match(
      html,
      /<span[^>]*>rtings\.com<\/span>/,
      `hostile sourceUrl must fall back to plain <span> domain text: ${hostileUrl}`
    );
  }
});
