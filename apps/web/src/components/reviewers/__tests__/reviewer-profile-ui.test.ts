import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ReviewerProfileClient from '../ReviewerProfileClient';
import {
  computeRankProgress,
  type PublicReviewerProfile,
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

test('reviewers locale catalogs across vi, en, cs have zero forbidden copy', () => {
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
