import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import viMessages from '../../../../locales/vi.json';
import {
  computeStarDistribution,
  normalizeReviewStarBucket,
  readLinkedVerifiedBusinessWithClient,
  readSellerRepliesWithClient,
  selectSimilarMerchants,
} from '../../../app/[locale]/merchants/[id]/merchant-v5-data';
import {
  computeReviewTabCounts,
  filterMerchantReviews,
  matchesMerchantReviewFilter,
} from '../merchant-review-filters';
import type { MerchantSummary } from '@/lib/rate-domain-core';

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchant-v5-reviews-and-sidebar',
};

function makeCandidate(
  overrides: Partial<MerchantSummary> & { id: string; name: string }
): MerchantSummary {
  return {
    platform: 'shopee',
    platform_shop_id: 'shop-1',
    slug: 'shop-1',
    url: 'https://shopee.vn/shop-1',
    is_official: true,
    risk_score: 2,
    trust_score: 90,
    dosafe_risk_score: 2,
    dosafe_risk_known: true,
    review_risk_score: 4,
    rating_star: 4.8,
    follower_count: 1000,
    product_count: 12,
    min_price: null,
    max_price: null,
    updated_at: null,
    location: 'Ho Chi Minh City',
    review_risk_breakdown: {
      total_reviews: 20,
      authentic_count: 18,
      coin_spam_count: 2,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 10,
    },
    ...overrides,
  };
}

test('normalizeReviewStarBucket and computeStarDistribution handle populated and empty reviews honestly', () => {
  assert.equal(normalizeReviewStarBucket(5), 5);
  assert.equal(normalizeReviewStarBucket(4.6), 5);
  assert.equal(normalizeReviewStarBucket(4.4), 4);
  assert.equal(normalizeReviewStarBucket('3'), 3);
  assert.equal(normalizeReviewStarBucket(0.4), 1);
  assert.equal(normalizeReviewStarBucket(9), 5);
  assert.equal(normalizeReviewStarBucket(0), null);
  assert.equal(normalizeReviewStarBucket(-2), null);
  assert.equal(normalizeReviewStarBucket(Number.NaN), null);
  assert.equal(normalizeReviewStarBucket(''), null);
  assert.equal(normalizeReviewStarBucket(null), null);

  const empty = computeStarDistribution([]);
  assert.equal(empty.total, 0);
  assert.deepEqual(
    empty.buckets.map((b) => [b.star, b.count, b.pct]),
    [
      [5, 0, 0],
      [4, 0, 0],
      [3, 0, 0],
      [2, 0, 0],
      [1, 0, 0],
    ]
  );

  const populated = computeStarDistribution([
    { rating_star: 5 },
    { rating_star: 5 },
    { rating_star: 4 },
    { rating_star: 1 },
    { rating_star: 0 },
  ]);
  assert.equal(populated.total, 4);
  assert.deepEqual(
    populated.buckets.map((b) => [b.star, b.count, b.pct]),
    [
      [5, 2, 50],
      [4, 1, 25],
      [3, 0, 0],
      [2, 0, 0],
      [1, 1, 25],
    ]
  );
});

test('merchant review filter helpers compute accurate counts and filter cleanly', () => {
  const sample = [
    { id: 'r1', ratingStar: 5, hasSellerReply: true },
    { id: 'r2', ratingStar: 5, hasSellerReply: false },
    { id: 'r3', ratingStar: 4, hasSellerReply: true },
    { id: 'r4', ratingStar: 2, hasSellerReply: false },
    { id: 'r5', ratingStar: 0, hasSellerReply: false },
  ];
  const counts = computeReviewTabCounts(sample);
  assert.deepEqual(counts, {
    all: 5,
    '5': 2,
    '4': 1,
    '3': 0,
    '2': 1,
    '1': 0,
    reply: 2,
  });

  assert.equal(matchesMerchantReviewFilter(5, false, 'all'), true);
  assert.equal(matchesMerchantReviewFilter(5, false, '5'), true);
  assert.equal(matchesMerchantReviewFilter(4, false, '5'), false);
  assert.equal(matchesMerchantReviewFilter(4, true, 'reply'), true);
  assert.equal(matchesMerchantReviewFilter(4, false, 'reply'), false);

  assert.deepEqual(
    filterMerchantReviews(sample, 'all').map((r) => r.id),
    ['r1', 'r2', 'r3', 'r4', 'r5']
  );
  assert.deepEqual(
    filterMerchantReviews(sample, '5').map((r) => r.id),
    ['r1', 'r2']
  );
  assert.deepEqual(
    filterMerchantReviews(sample, 'reply').map((r) => r.id),
    ['r1', 'r3']
  );
  assert.deepEqual(filterMerchantReviews(sample, '3'), []);
});

test('selectSimilarMerchants excludes self, skips high-risk and zero-signal rows, and ranks same-platform trusted peers first', () => {
  const selfId = '11111111-1111-4111-8111-111111111111';
  const samePlatId = '22222222-2222-4222-8222-222222222222';
  const otherPlatId = '33333333-3333-4333-8333-333333333333';
  const noSignalOfficialId = '44444444-4444-4444-8444-444444444444';
  const highRiskId = '55555555-5555-4555-8555-555555555555';

  const result = selectSimilarMerchants(
    {
      id: selfId,
      platform: 'shopee',
      is_official: true,
    },
    [
      makeCandidate({ id: selfId, name: 'Self Store' }),
      makeCandidate({
        id: highRiskId,
        name: 'High Risk Store',
        platform: 'shopee',
        trust_score: 40,
      }),
      makeCandidate({
        id: otherPlatId,
        name: 'Tiki Peer',
        platform: 'tiki',
        trust_score: 92,
      }),
      makeCandidate({
        id: samePlatId,
        name: 'Shopee Peer',
        platform: 'shopee',
        trust_score: 88,
        rating_star: 5.8,
      }),
      makeCandidate({
        id: samePlatId.toUpperCase(),
        name: 'Duplicate Shopee Peer',
        platform: 'shopee',
      }),
      makeCandidate({
        id: noSignalOfficialId,
        name: 'Official No Data Placeholder',
        is_official: true,
        trust_score: null,
        rating_star: 0,
        product_count: 0,
        review_risk_breakdown: {
          total_reviews: 0,
          authentic_count: 0,
          coin_spam_count: 0,
          seeding_fake_count: 0,
          sabotage_or_bombing_count: 0,
          suspicious_ratio_pct: 0,
        },
      }),
      makeCandidate({ id: 'not-a-uuid', name: 'Bad ID' }),
    ],
    3
  );

  assert.equal(result.length, 2);
  assert.equal(result[0]?.id, samePlatId);
  assert.equal(result[0]?.ratingStar, 5);
  assert.equal(result[1]?.id, otherPlatId);
  assert.ok(!result.some((r) => r.id === highRiskId));
  assert.ok(!result.some((r) => r.id === noSignalOfficialId));
});

test('readLinkedVerifiedBusinessWithClient selects only public columns, handles errors, and supports throwOnError for cache bypass', async () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const bizId = '55555555-5555-4555-8555-555555555555';
  const seenSelects: Array<{ table: string; cols: string }> = [];

  const makeMockClient = ({
    listings = [{ business_id: bizId }] as Array<{
      business_id?: string | null;
    }> | null,
    listingErr = null as unknown,
    businesses = [
      {
        id: bizId,
        slug: 'Verified-Retail-VN',
        name: 'Verified Retail Vietnam',
        primary_domain: 'retail.vn',
        verification_status: 'verified',
      },
    ] as Array<Record<string, unknown>> | null,
    bizErr = null as unknown,
    throwOnQuery = false,
  }) => ({
    from: (table: string) => ({
      select: (cols: string) => {
        seenSelects.push({ table, cols });
        return {
          eq: () => ({
            eq: () => ({
              order: () => ({
                limit: async () => {
                  if (throwOnQuery) throw new Error('network down');
                  assert.equal(table, 'business_listings');
                  return { data: listings, error: listingErr };
                },
              }),
            }),
          }),
          in: () => ({
            eq: () => ({
              order: () => ({
                limit: async () => {
                  if (throwOnQuery) throw new Error('network down');
                  assert.equal(table, 'businesses');
                  return { data: businesses, error: bizErr };
                },
              }),
            }),
          }),
        };
      },
    }),
  });

  // Invalid UUID fails open immediately
  assert.equal(
    await readLinkedVerifiedBusinessWithClient(makeMockClient({}), 'bad-id'),
    null
  );

  // Happy path returns lowercased slug and safe public fields only
  const linked = await readLinkedVerifiedBusinessWithClient(
    makeMockClient({}),
    merchantId
  );
  assert.deepEqual(linked, {
    id: bizId,
    slug: 'verified-retail-vn',
    name: 'Verified Retail Vietnam',
    primaryDomain: 'retail.vn',
  });

  // Assert strict public-only column selection (no PII)
  assert.equal(seenSelects[0]?.table, 'business_listings');
  assert.equal(seenSelects[0]?.cols, 'business_id');
  assert.equal(seenSelects[1]?.table, 'businesses');
  const bizCols = seenSelects[1]!.cols
    .split(',')
    .map((c) => c.trim())
    .sort();
  assert.deepEqual(bizCols, [
    'id',
    'name',
    'primary_domain',
    'slug',
    'verification_status',
  ]);

  // Unverified status, invalid slug, listing error, business error, thrown error fail open by default
  assert.equal(
    await readLinkedVerifiedBusinessWithClient(
      makeMockClient({
        businesses: [
          {
            id: bizId,
            slug: 'verified-retail-vn',
            name: 'Unverified',
            primary_domain: null,
            verification_status: 'pending',
          },
        ],
      }),
      merchantId
    ),
    null
  );

  assert.equal(
    await readLinkedVerifiedBusinessWithClient(
      makeMockClient({
        businesses: [
          {
            id: bizId,
            slug: '../bad/slug',
            name: 'Bad Slug',
            primary_domain: null,
            verification_status: 'verified',
          },
        ],
      }),
      merchantId
    ),
    null
  );

  assert.equal(
    await readLinkedVerifiedBusinessWithClient(
      makeMockClient({ listingErr: { message: 'rls' } }),
      merchantId
    ),
    null
  );

  assert.equal(
    await readLinkedVerifiedBusinessWithClient(
      makeMockClient({ bizErr: { message: 'timeout' } }),
      merchantId
    ),
    null
  );

  assert.equal(
    await readLinkedVerifiedBusinessWithClient(
      makeMockClient({ throwOnQuery: true }),
      merchantId
    ),
    null
  );

  // throwOnError rethrows transient DB errors so callers avoid negative caching
  await assert.rejects(() =>
    readLinkedVerifiedBusinessWithClient(
      makeMockClient({ bizErr: new Error('db timeout') }),
      merchantId,
      { throwOnError: true }
    )
  );
});

test('readSellerRepliesWithClient sanitizes replies, selects only id and seller_reply, and fails open on errors', async () => {
  const revId1 = '77777777-7777-4777-8777-777777777771';
  const revId2 = '77777777-7777-4777-8777-777777777772';
  const seenCalls: Array<{
    table: string;
    cols: string;
    ids: readonly string[];
  }> = [];

  const makeReplyClient = ({
    rows = [
      { id: revId1, seller_reply: '  Thank you for ordering!  ' },
      { id: revId2, seller_reply: '   ' },
    ] as Array<{ id?: string | null; seller_reply?: unknown }> | null,
    error = null as unknown,
  }) => ({
    from: (table: string) => ({
      select: (cols: string) => ({
        in: async (_col: string, ids: readonly string[]) => {
          seenCalls.push({ table, cols, ids });
          return { data: rows, error };
        },
      }),
    }),
  });

  // Non-UUID IDs skip DB call cleanly
  assert.deepEqual(
    await readSellerRepliesWithClient(makeReplyClient({}), ['bad-id']),
    {}
  );
  assert.equal(seenCalls.length, 0);

  const replies = await readSellerRepliesWithClient(makeReplyClient({}), [
    revId1,
    revId2,
    'not-a-uuid',
  ]);
  assert.deepEqual(replies, { [revId1]: 'Thank you for ordering!' });
  assert.equal(seenCalls[0]?.table, 'reviews');
  assert.equal(seenCalls[0]?.cols, 'id, seller_reply');
  assert.deepEqual(seenCalls[0]?.ids, [revId1, revId2]);

  // Fails open by default, rethrows with throwOnError
  assert.deepEqual(
    await readSellerRepliesWithClient(
      makeReplyClient({ error: { message: 'timeout' } }),
      [revId1]
    ),
    {}
  );
  await assert.rejects(() =>
    readSellerRepliesWithClient(
      makeReplyClient({ error: new Error('timeout') }),
      [revId1],
      { throwOnError: true }
    )
  );
});

test('MerchantStarDistribution and MerchantReviewFilterTabs SSR markup meet a11y and star-only rules', async () => {
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function (req: string, parent: unknown, isMain: boolean) {
    if (req.endsWith('.module.css')) {
      return new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    }
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: MerchantStarDistribution } =
      await import('../MerchantStarDistribution');
    const { default: MerchantReviewFilterTabs } =
      await import('../MerchantReviewFilterTabs');

    const distLabels = {
      ariaLabel: 'Review star distribution',
      emptyLabel: 'No reviews to distribute yet.',
      notRatedLabel: 'Not rated yet',
      formatRowAria: (star: number, count: string, pct: number) =>
        `${star} ${star === 1 ? 'star' : 'stars'}: ${count} (${pct}%)`,
    };

    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: {},
          timeZone: 'UTC',
        },
        React.createElement(MerchantStarDistribution, {
          distribution: computeStarDistribution([]),
          locale: 'en',
          labels: distLabels,
        })
      )
    );
    assert.ok(
      emptyHtml.includes('data-testid="merchant-star-distribution-empty"')
    );
    assert.ok(!emptyHtml.includes('role="progressbar"'));
    // Honest 0-review state never fabricates star SVGs
    assert.ok(!emptyHtml.includes('<svg'));

    const populatedHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: {},
          timeZone: 'UTC',
        },
        React.createElement(MerchantStarDistribution, {
          distribution: computeStarDistribution([
            { rating_star: 5 },
            { rating_star: 4 },
          ]),
          locale: 'en',
          labels: distLabels,
        })
      )
    );
    assert.ok(
      populatedHtml.includes('data-testid="merchant-star-distribution"')
    );
    for (const star of [5, 4, 3, 2, 1]) {
      assert.ok(
        populatedHtml.includes(`data-testid="merchant-star-dist-row-${star}"`)
      );
    }
    assert.ok(populatedHtml.includes('role="progressbar"'));
    assert.ok(populatedHtml.includes('aria-valuenow="50"'));
    assert.ok(populatedHtml.includes('aria-valuenow="0"'));
    assert.ok(populatedHtml.includes('aria-label="1 star: 0 (0%)"'));
    assert.ok(!populatedHtml.includes(['/', '10'].join('')));

    const tabsHtml = renderToStaticMarkup(
      React.createElement(MerchantReviewFilterTabs, {
        listId: 'mer-rev-list',
        counts: [3, 2, 1, 0, 0, 0, 1],
        labels: [
          'Filter reviews',
          'All',
          'With seller reply',
          'No matching reviews',
          'Show all',
        ],
      })
    );
    assert.ok(tabsHtml.includes('role="tablist"'));
    assert.ok(tabsHtml.includes('data-testid="merchant-review-filter-tabs"'));
    assert.ok(tabsHtml.includes('id="mer-rev-list-t-all"'));
    assert.ok(tabsHtml.includes('data-testid="merchant-review-tab-all"'));
    assert.ok(tabsHtml.includes('data-testid="merchant-review-tab-5"'));
    assert.ok(tabsHtml.includes('data-testid="merchant-review-tab-1"'));
    assert.ok(tabsHtml.includes('data-testid="merchant-review-tab-reply"'));
    assert.ok(tabsHtml.includes('aria-selected="true"'));
    assert.ok(tabsHtml.includes('aria-controls="mer-rev-list"'));
    assert.ok(tabsHtml.includes('id="mer-rev-list-empty"'));
    assert.ok(tabsHtml.includes('All (3)'));
    assert.ok(tabsHtml.includes('With seller reply (1)'));
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }
});

test('MerchantProfilePage SSR keeps business links separate from ownership claims and renders star meter, tabs, and similar merchants', async () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  let activeLinkedBusiness: {
    id: string;
    slug: string;
    name: string;
    primaryDomain: string | null;
  } | null = {
    id: '55555555-5555-4555-8555-555555555555',
    slug: 'verified-flagship-vn',
    name: 'Verified Flagship Vietnam',
    primaryDomain: 'flagship.vn',
  };
  let activeClaimStatus: {
    claimed: boolean;
    tier: string | null;
    updatedAt: string | null;
  } | null = null;

  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function (req: string, parent: unknown, isMain: boolean) {
    if (req.endsWith('.module.css')) {
      return new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    }
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getLocale: async () => 'vi',
        getTranslations: async ({
          locale,
          namespace,
        }: {
          locale: string;
          namespace: string;
        }) =>
          createTranslator({
            locale,
            messages: viMessages as unknown as Record<string, unknown>,
            namespace: namespace as never,
          }),
      };
    }
    if (
      req.endsWith('/components/page-shell') ||
      req === '../../components/page-shell'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (req === '@/components/providers/ClientMessages') {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(
            IntlProvider,
            {
              locale: 'vi',
              messages: viMessages as unknown as Record<string, unknown>,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            children
          ),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMerchantProfileById: async () => ({
          ...makeCandidate({ id: merchantId, name: 'Flagship Store' }),
          recent_reviews: [
            {
              id: 'rev-1',
              author_name: 'Buyer One',
              rating_star: 5,
              comment: 'Great service.',
              include_in_rating: true,
              flag_category: 'authentic',
              helpfulness_weight: 1.0,
              reason: 'verified',
              product_title: 'Test Phone',
              master_slug: 'test-phone',
              master_category_slug: 'smartphones',
              seller_reply: 'Thank you!',
            },
            {
              id: 'rev-2',
              author_name: 'Buyer Two',
              rating_star: 4,
              comment: 'Good packaging.',
              include_in_rating: true,
              flag_category: 'authentic',
              helpfulness_weight: 1.0,
              reason: 'verified',
              product_title: 'Test Phone',
              master_slug: 'test-phone',
              master_category_slug: 'smartphones',
              seller_reply: null,
            },
          ],
          listings: [],
        }),
        getCachedMerchantsList: async () => [
          makeCandidate({ id: merchantId, name: 'Flagship Store' }),
          makeCandidate({
            id: '66666666-6666-4666-8666-666666666666',
            name: 'Peer Store Alpha',
            platform: 'shopee',
          }),
        ],
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        getCrossPlatformDealRadar: async () => ({
          totalOffersAnalyzed: 0,
          genuineDeals: [],
          fakeSaleTraps: [],
          spreads: [],
        }),
      };
    }
    if (req === '@/server/rate/item-directory') {
      return { getItemSlugsFor: async () => ({}) };
    }
    if (req === '@/server/rate/business-claim') {
      return { getMerchantBusinessClaimStatus: async () => activeClaimStatus };
    }
    if (req === './merchant-v5-data') {
      const actual = origLoad.call(this, req, parent, isMain) as Record<
        string,
        unknown
      >;
      return {
        ...actual,
        getLinkedVerifiedBusinessForMerchant: async () => activeLinkedBusiness,
        getSellerRepliesForReviewIds: async () => ({
          'rev-2': 'Hydrated seller reply!',
        }),
        getSimilarMerchantsForProfile: async () => [
          {
            id: '66666666-6666-4666-8666-666666666666',
            name: 'Peer Store Alpha',
            platform: 'shopee',
            isOfficial: true,
            ratingStar: 4.8,
            reviewCount: 20,
            trustScore: 90,
            productCount: 12,
          },
        ],
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const mod = await import('../../../app/[locale]/merchants/[id]/page');
    const MerchantProfilePage = mod.default;

    const renderPage = async () => {
      const el = await MerchantProfilePage({
        params: Promise.resolve({ locale: 'vi', id: merchantId }),
      });
      return renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'vi',
              messages: pickClientMessages(
                viMessages as unknown as Record<string, unknown>,
                'shared'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            el
          )
        )
      );
    };

    // Unclaimed merchant with a linked verified business shows BOTH the link AND unclaimed B2B prompt
    const html = await renderPage();
    assert.ok(html.includes('data-testid="merchant-sidebar-trust-shield"'));
    assert.ok(html.includes('data-testid="merchant-star-distribution"'));
    assert.ok(html.includes('data-testid="merchant-review-filter-tabs"'));
    assert.ok(html.includes('data-testid="merchant-review-tabpanel"'));
    assert.ok(html.includes('aria-labelledby="mer-rev-list-t-all"'));
    assert.ok(html.includes('data-rs="5" data-rr="1"'));
    assert.ok(html.includes('data-rs="4" data-rr="1"'));
    assert.ok(html.includes('Hydrated seller reply!'));
    assert.ok(!html.includes('data-rr="0"'));
    assert.ok(html.includes('data-testid="merchant-verified-business-link"'));
    assert.ok(html.includes('/businesses/verified-flagship-vn'));
    assert.ok(html.includes('Verified Flagship Vietnam'));
    assert.ok(html.includes('flagship.vn'));
    assert.ok(html.includes(viMessages.merchants.claimTitle));
    assert.ok(!html.includes(viMessages.merchants.claimedDesc));
    assert.ok(html.includes('data-testid="merchant-sidebar-similar"'));
    assert.ok(html.includes('Peer Store Alpha'));
    assert.ok(html.includes('/merchants/66666666-6666-4666-8666-666666666666'));

    // Claimed merchant shows ownership copy alongside the linked verified business
    activeClaimStatus = { claimed: true, tier: 'pro', updatedAt: null };
    const claimedHtml = await renderPage();
    assert.ok(claimedHtml.includes(viMessages.merchants.claimedDesc));
    assert.ok(
      claimedHtml.includes('data-testid="merchant-verified-business-link"')
    );

    // Fail-open when neither linked business nor claim exists
    activeClaimStatus = null;
    activeLinkedBusiness = null;
    const unlinkedHtml = await renderPage();
    assert.ok(
      !unlinkedHtml.includes('data-testid="merchant-verified-business-link"')
    );
    assert.ok(unlinkedHtml.includes(viMessages.merchants.claimTitle));
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }
});
