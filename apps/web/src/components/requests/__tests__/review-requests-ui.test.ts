import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type {
  PublicReviewerProfileSummary,
  ReviewRequestItem,
} from '../../../lib/review-requests-shared';
import ReviewRequestsClient from '../ReviewRequestsClient';

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-review-requests-ui',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

const SAMPLE_RESPONDENTS: readonly PublicReviewerProfileSummary[] = [
  {
    id: 'prof-1',
    slug: 'minh-khoa',
    display_name: 'Minh Khoa N.',
    rank_tier: 'gold',
    level: 14,
    identity_level: 'phone',
  },
];

const SAMPLE_REQUESTS: readonly ReviewRequestItem[] = [
  {
    id: '11111111-2222-3333-4444-555555555555',
    requester_profile_id: 'prof-1',
    item_id: null,
    requested_title: 'Breville Barista Express BES870',
    source_url: 'https://shopee.vn/Breville-Barista-Express-BES870',
    source_hostname: 'shopee.vn',
    category_slug: 'coffee-machines',
    question_note: 'Does the pump stay reliable after 1 year of daily use?',
    bounty_rate: 80,
    watcher_count: 47,
    status: 'open',
    fulfilled_review_id: null,
    created_at: '2026-12-09T10:00:00.000Z',
    requester: SAMPLE_RESPONDENTS[0]!,
  },
  {
    id: '22222222-3333-4444-5555-666666666666',
    requester_profile_id: 'prof-1',
    item_id: null,
    requested_title: 'VIB Family Link Credit Card',
    source_url: null,
    source_hostname: null,
    category_slug: 'credit-cards',
    question_note: 'How easy is it to waive the second-year annual fee?',
    bounty_rate: 0,
    watcher_count: 29,
    status: 'fulfilled',
    fulfilled_review_id: '33333333-4444-5555-6666-777777777777',
    fulfilled_rating_5: 4.6,
    created_at: '2026-12-08T08:00:00.000Z',
    requester: SAMPLE_RESPONDENTS[0]!,
  },
];

const FORBIDDEN_PATTERNS: readonly [string, RegExp][] = [
  ['/10 denominator', /\/\s*10(?![\d])/],
  ['thang 10', /\bthang\s+(?:điểm\s+)?10\b/i],
  ['em-dash', /\u2014|&mdash;/],
  ['en-dash', /\u2013|&ndash;/],
  ['thực chất', /thực chất/i],
  ['trung vị', /trung vị/i],
];

for (const locale of LOCALES) {
  const picked = pickClientMessages(
    messagesForLocale(locale) as Record<string, unknown>,
    'requests'
  );
  const html = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: picked,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ReviewRequestsClient, {
          initialRequests: SAMPLE_REQUESTS,
          initialTotalOpenCount: 142,
          initialTopRespondents: SAMPLE_RESPONDENTS,
          initialSort: 'hot',
          schemaReady: true,
        })
      )
    )
  );

  for (const [label, pattern] of FORBIDDEN_PATTERNS) {
    assert.equal(
      pattern.test(html),
      false,
      `Locale ${locale} SSR HTML must not contain ${label}`
    );
  }

  assert.ok(
    html.includes('href="/reviewers/minh-khoa"') ||
      html.includes(`href="/${locale}/reviewers/minh-khoa"`),
    `Locale ${locale} should link to reviewer profile`
  );
  assert.ok(
    html.includes('href="/rewards"') ||
      html.includes(`href="/${locale}/rewards"`),
    `Locale ${locale} should link to rewards hub`
  );
  assert.ok(
    html.includes('rate-stars'),
    `Locale ${locale} should render StarRating on answered requests`
  );

  if (locale === 'vi') {
    assert.ok(html.includes('Yêu cầu review'), 'VI should render heading');
    assert.ok(
      html.includes('Gửi yêu cầu review (-2⚡)'),
      'VI should render submit CTA'
    );
  } else if (locale === 'en') {
    assert.ok(html.includes('Review requests'), 'EN should render heading');
  } else if (locale === 'cs') {
    assert.ok(html.includes('Žádosti o recenzi'), 'CS should render heading');
  }
}

// Guard: answered request without fulfilled_rating_5 must NOT fabricate a 5-star rating
{
  const unratedAnswered: ReviewRequestItem = {
    ...SAMPLE_REQUESTS[1]!,
    id: '44444444-5555-6666-7777-888888888888',
    fulfilled_rating_5: null,
  };
  const picked = pickClientMessages(
    viMessages as Record<string, unknown>,
    'requests'
  );
  const html = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale: 'vi',
          messages: picked,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ReviewRequestsClient, {
          initialRequests: [unratedAnswered],
          initialTotalOpenCount: 0,
          initialTopRespondents: [],
          initialSort: 'answered',
          schemaReady: true,
        })
      )
    )
  );
  assert.equal(
    html.includes('rate-stars'),
    false,
    'Fulfilled request without real rating must not fabricate a StarRating'
  );
}

// Guard: writesEnabled=false hides composer form, renders honest notice, and disables +1 buttons
for (const locale of LOCALES) {
  const picked = pickClientMessages(
    messagesForLocale(locale) as Record<string, unknown>,
    'requests'
  );
  const html = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: picked,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ReviewRequestsClient, {
          initialRequests: SAMPLE_REQUESTS,
          initialTotalOpenCount: 142,
          initialTopRespondents: SAMPLE_RESPONDENTS,
          initialSort: 'hot',
          schemaReady: true,
          writesEnabled: false,
        })
      )
    )
  );

  assert.ok(
    html.includes('data-testid="review-requests-writes-unavailable"'),
    `Locale ${locale} should render writes-unavailable notice when writesEnabled=false`
  );
  assert.equal(
    html.includes('<form'),
    false,
    `Locale ${locale} must hide composer form when writesEnabled=false`
  );
  assert.match(
    html,
    /<button[^>]*disabled=""[^>]*>\+1\s*\(47\)<\/button>/,
    `Locale ${locale} must disable +1 watch button when writesEnabled=false`
  );
  for (const [label, pattern] of FORBIDDEN_PATTERNS) {
    assert.equal(
      pattern.test(html),
      false,
      `Locale ${locale} writesEnabled=false SSR HTML must not contain ${label}`
    );
  }
}

console.log('✅ review-requests UI SSR suite passed');
