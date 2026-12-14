import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { ALL_CANONICAL_CATEGORY_SLUGS } from '../../../lib/rate-domain-core';
import type {
  PublicReviewerProfileSummary,
  ReviewRequestItem,
} from '../../../lib/review-requests-shared';
import ReviewRequestsClient, {
  buildReviewRequestsHref,
  deriveRequestCategoryOptions,
  fetchReviewRequestsWithAbort,
  fetchWatchedRequestIdsWithAbort,
  filterRequestsByCategory,
  formatRequestDate,
  isRequestsPathname,
  normalizeRequestCategorySlug,
  parseReviewRequestsUrlState,
  resolveRequestCategoryLabel,
  syncReviewRequestsHistory,
} from '../ReviewRequestsClient';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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

function buildCategoryLabelsForLocale(
  locale: (typeof LOCALES)[number]
): Record<string, string> {
  const nav = messagesForLocale(locale).rate.nav as Record<string, string>;
  const labels: Record<string, string> = {};
  for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
    const label = nav[slug];
    if (typeof label === 'string' && label.length > 0) {
      labels[slug] = label;
    }
  }
  return labels;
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
  {
    id: '55555555-6666-7777-8888-999999999999',
    requester_profile_id: 'prof-1',
    item_id: null,
    requested_title: 'Daikin Inverter 1HP FTKB25',
    source_url: null,
    source_hostname: null,
    category_slug: 'air-conditioners',
    question_note: 'Is the indoor unit quiet enough for a bedroom?',
    bounty_rate: 20,
    watcher_count: 15,
    status: 'open',
    fulfilled_review_id: null,
    created_at: '2026-12-07T06:00:00.000Z',
    requester: SAMPLE_RESPONDENTS[0]!,
  },
  {
    id: '66666666-7777-8888-9999-aaaaaaaaaaaa',
    requester_profile_id: 'prof-1',
    item_id: null,
    requested_title: 'Techcombank Online Term Deposit 6M',
    source_url: null,
    source_hostname: null,
    category_slug: 'bank-savings',
    question_note: 'How fast is early withdrawal through the mobile app?',
    bounty_rate: 0,
    watcher_count: 11,
    status: 'open',
    fulfilled_review_id: null,
    created_at: '2026-12-06T04:00:00.000Z',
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
  const fullMsgs = messagesForLocale(locale);
  const picked = pickClientMessages(
    fullMsgs as Record<string, unknown>,
    'requests'
  );
  const categoryLabels = buildCategoryLabelsForLocale(locale);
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
          locale,
          categoryLabels,
          allCategoryLabel: fullMsgs.categoriesPage.filterAll,
          categoryFilterAriaLabel: fullMsgs.rate.nav.categories,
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
    html.includes('href="/inspect?q=') ||
      html.includes(`href="/${locale}/inspect?q=`),
    `Locale ${locale} should link write/view review CTAs to /inspect?q=`
  );
  assert.ok(
    html.includes('rate-stars'),
    `Locale ${locale} should render StarRating on answered requests`
  );
  assert.ok(
    html.includes('data-testid="review-requests-category-filters"'),
    `Locale ${locale} should render category filter pills`
  );

  // Guard: no raw ISO YYYY-MM-DD visible text (datetime attribute is allowed on <time>)
  assert.equal(
    />2026-12-09</.test(html),
    false,
    `Locale ${locale} must not render raw ISO date text`
  );
  assert.equal(
    />2026-12-08</.test(html),
    false,
    `Locale ${locale} must not render raw ISO date text`
  );

  // Unknown non-canonical slug still falls back safely to Title Case
  assert.ok(
    html.includes('Coffee Machines'),
    `Locale ${locale} should keep safe fallback for unmapped slugs`
  );

  if (locale === 'vi') {
    assert.ok(html.includes('Yêu cầu review'), 'VI should render heading');
    assert.ok(
      html.includes('Gửi yêu cầu review (-2⚡)'),
      'VI should render submit CTA'
    );
    assert.ok(html.includes('Điều hòa'), 'VI should localize air-conditioners');
    assert.ok(html.includes('Tiết kiệm'), 'VI should localize bank-savings');
    assert.ok(html.includes('Thẻ tín dụng'), 'VI should localize credit-cards');
    assert.ok(html.includes('Tất cả'), 'VI should render localized All pill');
    assert.equal(
      html.includes('Air Conditioners'),
      false,
      'VI must not leak raw English Title Case Air Conditioners'
    );
    assert.equal(
      html.includes('Bank Savings'),
      false,
      'VI must not leak raw English Title Case Bank Savings'
    );
    assert.equal(
      html.includes('Credit Cards'),
      false,
      'VI must not leak raw English Title Case Credit Cards'
    );
    assert.ok(
      html.includes(`>${formatRequestDate('2026-12-09T10:00:00.000Z', 'vi')}<`),
      'VI should render vi-VN formatted date'
    );
  } else if (locale === 'en') {
    assert.ok(html.includes('Review requests'), 'EN should render heading');
    assert.ok(
      html.includes('Air conditioners'),
      'EN should localize air-conditioners'
    );
    assert.ok(html.includes('Bank savings'), 'EN should localize bank-savings');
    assert.ok(html.includes('Credit cards'), 'EN should localize credit-cards');
    assert.ok(html.includes('>All<'), 'EN should render All pill');
    assert.ok(
      html.includes('Dec 9, 2026'),
      'EN should render unambiguous English date (Dec 9, 2026)'
    );
  } else if (locale === 'cs') {
    assert.ok(html.includes('Žádosti o recenzi'), 'CS should render heading');
    assert.ok(
      html.includes('Klimatizace'),
      'CS should localize air-conditioners'
    );
    assert.ok(
      html.includes('Spoření v bankách'),
      'CS should localize bank-savings'
    );
    assert.ok(
      html.includes('Kreditní karty'),
      'CS should localize credit-cards'
    );
    assert.ok(html.includes('>Vše<'), 'CS should render localized All pill');
    assert.equal(
      html.includes('Air Conditioners'),
      false,
      'CS must not leak raw English Title Case Air Conditioners'
    );
    assert.equal(
      html.includes('Bank Savings'),
      false,
      'CS must not leak raw English Title Case Bank Savings'
    );
    assert.equal(
      html.includes('Credit Cards'),
      false,
      'CS must not leak raw English Title Case Credit Cards'
    );
    assert.ok(
      html.includes(`>${formatRequestDate('2026-12-09T10:00:00.000Z', 'cs')}<`),
      'CS should render cs-CZ formatted date'
    );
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
  // Even without explicit categoryLabels prop, canonical slugs resolve via rate.nav
  assert.ok(
    html.includes('Thẻ tín dụng'),
    'Canonical slug should localize via rate.nav fallback even if categoryLabels prop is omitted'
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
          locale,
          categoryLabels: buildCategoryLabelsForLocale(locale),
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

// Source-level guards: ISR, IntentLink, History API popstate, cancelUnreadResponseBody
{
  const clientSrc = readFileSync(
    join(__dirname, '../ReviewRequestsClient.tsx'),
    'utf8'
  );
  const pageSrc = readFileSync(
    join(__dirname, '../../../app/[locale]/requests/page.tsx'),
    'utf8'
  );

  assert.ok(
    pageSrc.includes('export const revalidate = 60;'),
    'requests/page.tsx must preserve ISR revalidate = 60'
  );
  assert.equal(
    /\bsearchParams\b/.test(pageSrc),
    false,
    'requests/page.tsx must not read searchParams (preserve ISR)'
  );
  assert.ok(
    pageSrc.includes('categoryLabels={categoryLabels}') &&
      pageSrc.includes('locale={resolvedLocale}'),
    'requests/page.tsx must pass categoryLabels and locale to ReviewRequestsClient'
  );

  assert.ok(
    clientSrc.includes("from '@/components/elementary/IntentLink'"),
    'ReviewRequestsClient must import IntentLink'
  );
  assert.equal(
    /<Link[\s>]/.test(clientSrc),
    false,
    'ReviewRequestsClient must replace all raw <Link> tags with <IntentLink>'
  );
  assert.ok(
    clientSrc.includes('cancelUnreadResponseBody'),
    'ReviewRequestsClient must use cancelUnreadResponseBody'
  );
  assert.match(
    clientSrc,
    /window\.addEventListener\(\s*'popstate'/,
    'ReviewRequestsClient must register a popstate listener'
  );
  assert.match(
    clientSrc,
    /window\.removeEventListener\(\s*'popstate'/,
    'ReviewRequestsClient must remove its popstate listener on cleanup'
  );
  assert.equal(
    /\brouter\.replace\b/.test(clientSrc),
    false,
    'ReviewRequestsClient must use History API replaceState rather than router.replace'
  );
}

// Unit tests: category & date helpers
{
  assert.equal(
    normalizeRequestCategorySlug('  Air-Conditioners '),
    'air-conditioners'
  );
  assert.equal(normalizeRequestCategorySlug('all'), null);
  assert.equal(normalizeRequestCategorySlug('__proto__'), null);
  assert.equal(normalizeRequestCategorySlug('constructor'), null);
  assert.equal(normalizeRequestCategorySlug('../etc/passwd'), null);
  assert.equal(normalizeRequestCategorySlug(''), null);
  assert.equal(normalizeRequestCategorySlug(null), null);

  const viLabels = buildCategoryLabelsForLocale('vi');
  const csLabels = buildCategoryLabelsForLocale('cs');
  assert.equal(
    resolveRequestCategoryLabel('air-conditioners', viLabels),
    'Điều hòa'
  );
  assert.equal(
    resolveRequestCategoryLabel('bank-savings', viLabels),
    'Tiết kiệm'
  );
  assert.equal(
    resolveRequestCategoryLabel('air-conditioners', csLabels),
    'Klimatizace'
  );
  assert.equal(
    resolveRequestCategoryLabel('bank-savings', csLabels),
    'Spoření v bankách'
  );
  assert.equal(
    resolveRequestCategoryLabel('coffee-machines', viLabels),
    'Coffee Machines'
  );
  assert.equal(resolveRequestCategoryLabel('__proto__', viLabels), null);

  assert.equal(
    formatRequestDate('2026-12-09T10:00:00.000Z', 'en'),
    'Dec 9, 2026'
  );
  // Late-UTC timestamp crosses midnight in Asia/Ho_Chi_Minh (+07:00), guarding
  // deterministic SSR/CSR timezone pinning against hydration mismatch.
  assert.equal(
    formatRequestDate('2026-12-09T18:00:00.000Z', 'en'),
    'Dec 10, 2026'
  );
  assert.equal(
    formatRequestDate('2026-12-09T10:00:00.000Z', 'vi').includes('2026'),
    true
  );
  assert.equal(
    formatRequestDate('2026-12-09T10:00:00.000Z', 'vi').includes('2026-12-09'),
    false
  );
  assert.equal(
    formatRequestDate('2026-12-09T10:00:00.000Z', 'cs').includes('2026'),
    true
  );
  assert.equal(
    formatRequestDate('2026-12-09T10:00:00.000Z', 'cs').includes('2026-12-09'),
    false
  );
  assert.equal(formatRequestDate('not-a-date', 'en'), '');
  assert.equal(formatRequestDate('', 'vi'), '');
}

// Unit tests: category filtering & option derivation
{
  const viLabels = buildCategoryLabelsForLocale('vi');
  const options = deriveRequestCategoryOptions(SAMPLE_REQUESTS, null, viLabels);
  assert.deepEqual(
    options.map((o) => [o.slug, o.label, o.count]),
    [
      ['coffee-machines', 'Coffee Machines', 1],
      ['credit-cards', 'Thẻ tín dụng', 1],
      ['air-conditioners', 'Điều hòa', 1],
      ['bank-savings', 'Tiết kiệm', 1],
    ]
  );

  // Active category from shared URL not present in current feed stays visible with count 0
  const withUrlOnlyCategory = deriveRequestCategoryOptions(
    SAMPLE_REQUESTS,
    'smartphones',
    viLabels
  );
  const phonesOpt = withUrlOnlyCategory.find((o) => o.slug === 'smartphones');
  assert.deepEqual(phonesOpt, {
    slug: 'smartphones',
    label: 'Điện thoại',
    count: 0,
  });

  assert.equal(filterRequestsByCategory(SAMPLE_REQUESTS, null).length, 4);
  assert.equal(filterRequestsByCategory(SAMPLE_REQUESTS, 'all').length, 4);
  const acOnly = filterRequestsByCategory(SAMPLE_REQUESTS, 'air-conditioners');
  assert.equal(acOnly.length, 1);
  assert.equal(acOnly[0]!.requested_title, 'Daikin Inverter 1HP FTKB25');
  assert.equal(
    filterRequestsByCategory(SAMPLE_REQUESTS, 'smartphones').length,
    0
  );
}

// Unit tests: URL parsing, formatting, replaceState & popstate transitions
{
  assert.equal(isRequestsPathname('/requests'), true);
  assert.equal(isRequestsPathname('/vi/requests'), true);
  assert.equal(isRequestsPathname('/en/requests/'), true);
  assert.equal(isRequestsPathname('/cs/requests'), true);
  assert.equal(isRequestsPathname('/reviewers/minh-khoa'), false);
  assert.equal(isRequestsPathname('//evil.com/requests'), false);
  assert.equal(isRequestsPathname('/requests?sort=hot'), false);

  assert.deepEqual(parseReviewRequestsUrlState(''), {
    sort: 'hot',
    category: null,
  });
  assert.deepEqual(
    parseReviewRequestsUrlState('?sort=bounty&category=Air-Conditioners'),
    { sort: 'bounty', category: 'air-conditioners' }
  );
  assert.deepEqual(
    parseReviewRequestsUrlState('?sort=invalid&category=__proto__'),
    { sort: 'hot', category: null }
  );

  assert.equal(
    buildReviewRequestsHref({ sort: 'hot', category: null }),
    '/requests'
  );
  assert.equal(
    buildReviewRequestsHref(
      { sort: 'newest', category: 'bank-savings' },
      { currentSearch: '?utm_source=share&sort=hot', hash: '#compose' }
    ),
    '/requests?utm_source=share&sort=newest&category=bank-savings#compose'
  );
  assert.equal(
    buildReviewRequestsHref(
      { sort: 'hot', category: null },
      { currentSearch: '?utm_source=share&sort=bounty&category=credit-cards' }
    ),
    '/requests?utm_source=share'
  );

  // History replaceState behavior
  const calls: Array<{ state: unknown; url: string | URL | null | undefined }> =
    [];
  const fakeHistory = {
    state: { keep: true },
    replaceState(data: unknown, _unused: string, url?: string | URL | null) {
      calls.push({ state: data, url });
    },
  };

  // Clean default URL is untouched
  assert.equal(
    syncReviewRequestsHistory(
      { pathname: '/requests', search: '', hash: '' },
      fakeHistory,
      { sort: 'hot', category: null }
    ),
    false
  );
  assert.equal(calls.length, 0);

  // Changing sort + category calls replaceState preserving state, utm, and hash
  assert.equal(
    syncReviewRequestsHistory(
      { pathname: '/requests', search: '?utm_medium=nav', hash: '#compose' },
      fakeHistory,
      { sort: 'bounty', category: 'air-conditioners' }
    ),
    true
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    state: { keep: true },
    url: '/requests?utm_medium=nav&sort=bounty&category=air-conditioners#compose',
  });

  // Canonicalizes locale-prefixed path and strips invalid/default query params
  assert.equal(
    syncReviewRequestsHistory(
      {
        pathname: '/vi/requests',
        search: '?sort=hot&category=all',
        hash: '',
      },
      fakeHistory,
      { sort: 'hot', category: null }
    ),
    true
  );
  assert.equal(calls[1]?.url, '/requests');

  // Refuses to touch history on non-/requests routes
  assert.equal(
    syncReviewRequestsHistory(
      { pathname: '/reviewers/minh-khoa', search: '', hash: '' },
      fakeHistory,
      { sort: 'newest', category: 'credit-cards' }
    ),
    false
  );
  assert.equal(calls.length, 2);

  // Simulated popstate state restoration across history entries
  const historyEntries = [
    '?sort=bounty&category=air-conditioners',
    '?category=bank-savings',
    '',
  ];
  const restored = historyEntries.map((search) =>
    parseReviewRequestsUrlState(search)
  );
  assert.deepEqual(restored, [
    { sort: 'bounty', category: 'air-conditioners' },
    { sort: 'hot', category: 'bank-savings' },
    { sort: 'hot', category: null },
  ]);
}

// Async abort-race & cancelUnreadResponseBody tests
async function runAbortRaceTests() {
  // 1. Rapid sort switch A -> B where A resolves AFTER B:
  //    A must be aborted, its unread body cancelled, and B's data preserved.
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let seq = 0;
    let activeRequests: readonly ReviewRequestItem[] = [];
    let activeOpenCount = 0;
    let loading = false;
    let bodyACancelled = false;
    let signalAAborted = false;
    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;
    let callIndex = 0;

    const fakeFetch = ((_input: unknown, init?: RequestInit) => {
      callIndex += 1;
      if (callIndex === 1) {
        init?.signal?.addEventListener('abort', () => {
          signalAAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveA = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveB = resolve;
      });
    }) as typeof fetch;

    const launch = (sort: 'bounty' | 'newest') => {
      const mySeq = ++seq;
      const isCurrent = () => seq === mySeq;
      return fetchReviewRequestsWithAbort(
        sort,
        abortRef,
        {
          isCurrent,
          onStart: () => {
            if (isCurrent()) loading = true;
          },
          onSuccess: (res) => {
            if (!isCurrent()) return;
            activeRequests = res.requests;
            if (typeof res.totalOpenCount === 'number') {
              activeOpenCount = res.totalOpenCount;
            }
          },
          onFinish: () => {
            if (isCurrent()) loading = false;
          },
        },
        fakeFetch
      );
    };

    const pA = launch('bounty');
    assert.equal(loading, true);
    const pB = launch('newest');
    assert.equal(
      signalAAborted,
      true,
      'Request B must abort in-flight request A'
    );

    // Resolve B first (the newest request)
    resolveB({
      ok: true,
      body: { cancel: () => Promise.resolve() },
      json: async () => ({
        ok: true,
        requests: [SAMPLE_REQUESTS[2]!],
        total_open_count: 15,
      }),
    } as unknown as Response);

    const outcomeB = await pB;
    assert.equal(outcomeB, 'applied');
    assert.equal(loading, false);
    assert.equal(activeRequests.length, 1);
    assert.equal(activeRequests[0]!.id, SAMPLE_REQUESTS[2]!.id);
    assert.equal(activeOpenCount, 15);

    // Now stale/aborted request A resolves late out-of-order
    resolveA({
      ok: true,
      body: {
        cancel: () => {
          bodyACancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => ({
        ok: true,
        requests: [SAMPLE_REQUESTS[0]!],
        total_open_count: 999,
      }),
    } as unknown as Response);

    const outcomeA = await pA;
    assert.equal(outcomeA, 'aborted');
    assert.equal(
      bodyACancelled,
      true,
      'Aborted response A must cancel its unread body'
    );
    assert.equal(
      activeRequests[0]!.id,
      SAMPLE_REQUESTS[2]!.id,
      'Stale response A must NOT overwrite newer response B'
    );
    assert.equal(activeOpenCount, 15);
  }

  // 2. Non-OK HTTP error cancels unread response body and keeps state intact
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let bodyCancelled = false;
    let successCalled = false;
    let finishCalled = false;

    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 503,
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
        json: async () => {
          throw new Error('json should not be read on non-OK response');
        },
      }) as unknown as Response) as typeof fetch;

    const outcome = await fetchReviewRequestsWithAbort(
      'answered',
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          successCalled = true;
        },
        onFinish: () => {
          finishCalled = true;
        },
      },
      fakeFetch
    );

    assert.equal(outcome, 'error');
    assert.equal(
      bodyCancelled,
      true,
      'Non-OK response must cancel unread body'
    );
    assert.equal(successCalled, false);
    assert.equal(finishCalled, true);
    assert.equal(abortRef.current, null);
  }

  // 3. Stale sequence guard (e.g., unmount / popstate invalidation while fetch resolves)
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let currentSeq = 1;
    let bodyCancelled = false;
    let successCalled = false;
    let finishCalled = false;
    let resolveFetch!: (res: Response) => void;

    const fakeFetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as typeof fetch;

    const p = fetchReviewRequestsWithAbort(
      'hot',
      abortRef,
      {
        isCurrent: () => currentSeq === 1,
        onSuccess: () => {
          successCalled = true;
        },
        onFinish: () => {
          finishCalled = true;
        },
      },
      fakeFetch
    );

    // Invalidate sequence without aborting (tests monotonic guard independently)
    currentSeq = 2;

    resolveFetch({
      ok: true,
      body: {
        cancel: () => {
          bodyCancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => ({
        ok: true,
        requests: [SAMPLE_REQUESTS[0]!],
      }),
    } as unknown as Response);

    const outcome = await p;
    assert.equal(outcome, 'stale');
    assert.equal(bodyCancelled, true, 'Stale response must cancel unread body');
    assert.equal(successCalled, false);
    assert.equal(finishCalled, false);
  }

  // 4. Sort fetch aborted/invalidated mid-res.json() must NOT overwrite newer state
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let seq = 1;
    let successCalled = false;
    let finishCalled = false;
    let resolveJson!: (payload: unknown) => void;

    const fakeFetch = (async () =>
      ({
        ok: true,
        body: { cancel: () => Promise.resolve() },
        json: () =>
          new Promise((resolve) => {
            resolveJson = resolve;
          }),
      }) as unknown as Response) as typeof fetch;

    const p = fetchReviewRequestsWithAbort(
      'bounty',
      abortRef,
      {
        isCurrent: () => seq === 1,
        onSuccess: () => {
          successCalled = true;
        },
        onFinish: () => {
          finishCalled = true;
        },
      },
      fakeFetch
    );

    // Wait for fetch to resolve and enter res.json()
    await Promise.resolve();
    await Promise.resolve();
    seq = 2;
    abortRef.current?.abort();

    resolveJson({
      ok: true,
      requests: [SAMPLE_REQUESTS[0]!],
      total_open_count: 42,
    });

    const outcome = await p;
    assert.equal(outcome, 'aborted');
    assert.equal(successCalled, false, 'Mid-JSON aborted fetch must not apply');
    assert.equal(
      finishCalled,
      false,
      'Mid-JSON stale fetch must not clear loading'
    );
  }

  // 5. Watch-sync aborted mid-res.json() (rejection turned into null by .catch)
  //    must NOT trigger onFailed and clobber a newer sync
  {
    const controller = new AbortController();
    let seq = 1;
    let readyCalled = false;
    let failedCalled = false;
    let rejectJson!: (err: Error) => void;

    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        body: { cancel: () => Promise.resolve() },
        json: () =>
          new Promise((_resolve, reject) => {
            rejectJson = reject;
          }),
      }) as unknown as Response) as typeof fetch;

    const p = fetchWatchedRequestIdsWithAbort(
      [SAMPLE_REQUESTS[0]!.id],
      controller,
      {
        isCurrent: () => seq === 1,
        onAnonymous: () => {},
        onReady: () => {
          readyCalled = true;
        },
        onFailed: () => {
          failedCalled = true;
        },
      },
      fakeFetch
    );

    await Promise.resolve();
    await Promise.resolve();
    seq = 2;
    controller.abort();
    rejectJson(new Error('AbortError'));

    const outcome = await p;
    assert.equal(outcome, 'aborted');
    assert.equal(readyCalled, false);
    assert.equal(
      failedCalled,
      false,
      'Aborted watch-sync res.json() must never trigger onFailed'
    );
  }

  // 6. Watch-sync stale sequence resolving late after account switch must NOT overwrite watchedIds
  {
    const controller = new AbortController();
    let seq = 1;
    let readyCalled = false;
    let failedCalled = false;
    let resolveJson!: (payload: unknown) => void;

    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        body: { cancel: () => Promise.resolve() },
        json: () =>
          new Promise((resolve) => {
            resolveJson = resolve;
          }),
      }) as unknown as Response) as typeof fetch;

    const p = fetchWatchedRequestIdsWithAbort(
      [SAMPLE_REQUESTS[0]!.id],
      controller,
      {
        isCurrent: () => seq === 1,
        onAnonymous: () => {},
        onReady: () => {
          readyCalled = true;
        },
        onFailed: () => {
          failedCalled = true;
        },
      },
      fakeFetch
    );

    await Promise.resolve();
    await Promise.resolve();
    seq = 2;
    resolveJson({ ok: true, watched_ids: [SAMPLE_REQUESTS[0]!.id] });

    const outcome = await p;
    assert.equal(outcome, 'stale');
    assert.equal(
      readyCalled,
      false,
      'Stale watch-sync resolution must not overwrite newer account watch state'
    );
    assert.equal(failedCalled, false);
  }
}

runAbortRaceTests()
  .then(() => {
    console.log('✅ review-requests UI SSR suite passed');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
