import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { pickClientMessages } from '../../../../lib/client-messages';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import viMessages from '../../../../../locales/vi.json';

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
  bfcacheId: 'test-merchant-v5-business-item',
};

function makePaginatedMerchant(listingCount: number) {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    platform: 'shopee',
    platform_shop_id: 'shop_v5',
    name: 'Di Dong Viet Official',
    slug: 'di-dong-viet-official',
    url: 'https://shopee.vn/didongviet',
    is_official: true,
    trust_score: 94,
    dosafe_risk_score: 2,
    dosafe_risk_known: true,
    review_risk_score: 5,
    rating_star: 4.8,
    follower_count: 25_000,
    product_count: listingCount,
    location: 'Ho Chi Minh City',
    review_risk_breakdown: {
      total_reviews: 10,
      authentic_count: 9,
      coin_spam_count: 1,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 10,
    },
    recent_reviews: [
      {
        id: 'rev-v5-1',
        author_name: 'Minh Khoa',
        rating_star: 5,
        comment: 'Sealed unit, VAT invoice included.',
        include_in_rating: true,
        flag_category: 'authentic',
        helpfulness_weight: 1.0,
        reason: 'verified',
        product_title: 'iPhone 16 Pro Max 256GB',
        master_slug: 'iphone-16-pro-max-256gb',
        master_category_slug: 'smartphones',
        writer_pros: ['Genuine sealed box', 'Fast delivery'],
        writer_cons: ['Busy on weekends'],
        seller_reply: 'Thank you for shopping with us!',
      },
    ],
    listings: Array.from({ length: listingCount }, (_, i) => ({
      id: `list-${i + 1}`,
      platform: 'shopee',
      platform_item_id: `item_${i + 1}`,
      title: `Product Listing #${i + 1}`,
      price_current: 10_000_000 + i * 100_000,
      price_original: 12_000_000 + i * 100_000,
      currency: 'VND',
      stock: 5,
      availability: 'in_stock',
      rating_star: 4.8,
      rating_count: 20,
      historical_sold: 100,
      historical_sold_display: null,
      image: i === 0 ? '/img/devices/apple-iphone-16-pro-max-256gb.jpg' : null,
      url: `https://shopee.vn/item-${i + 1}`,
      master_product: {
        slug: `product-${i + 1}`,
        name: `Canonical Product ${i + 1}`,
        category_slug: 'smartphones',
        market_min_price: 9_900_000,
        display_names: null,
      },
      discount_analysis: {
        verdict: 'genuine_deal',
        historical_min_price: 9_900_000,
        observation_count: 6,
        claimed_discount_pct: 15,
        real_discount_vs_median_pct: 5,
      },
    })),
  };
}

test('merchant v5.3 business item: pagination, pros/cons, seller reply, claim card, and empty-review hide', async () => {
  let activeMerchant = makePaginatedMerchant(14);
  let activeClaimStatus: {
    claimed: boolean;
    tier: string | null;
    updatedAt: string | null;
  } | null = null;

  const seenProfileCalls: Array<{
    id: string;
    options: unknown;
  }> = [];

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
    if (req === '@/server/rate') {
      return {
        getCachedMerchantProfileById: async (id: string, options?: unknown) => {
          seenProfileCalls.push({ id, options });
          return activeMerchant;
        },
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        getCrossPlatformDealRadar: async () => ({
          totalOffersAnalyzed: 10,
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
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const mod = await import('../[id]/page');
    const MerchantProfilePage = mod.default;
    const { parseMerchantListingsPage } = mod;

    assert.equal(parseMerchantListingsPage(undefined, 3), 1);
    assert.equal(parseMerchantListingsPage('2', 3), 2);
    assert.equal(parseMerchantListingsPage('99', 3), 3);
    assert.equal(parseMerchantListingsPage('0', 3), 1);
    assert.equal(parseMerchantListingsPage('-2', 3), 1);
    assert.equal(parseMerchantListingsPage('abc', 3), 1);

    const renderPage = async () => {
      const el = await MerchantProfilePage({
        params: Promise.resolve({ locale: 'vi', id: activeMerchant.id }),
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

    // Page 1 shows listings 1..10, pagination bar, pros/cons, seller reply, unclaimed B2B card, top deals
    seenProfileCalls.length = 0;
    const page1 = await renderPage();
    await mod.generateMetadata({
      params: Promise.resolve({ locale: 'vi', id: activeMerchant.id }),
    });
    assert.deepEqual(seenProfileCalls, [
      {
        id: activeMerchant.id,
        options: {
          window: { offset: 0, limit: mod.MERCHANT_LISTINGS_PAGE_SIZE },
        },
      },
      {
        id: activeMerchant.id,
        options: {
          window: { offset: 0, limit: mod.MERCHANT_LISTINGS_PAGE_SIZE },
        },
      },
    ]);
    assert.ok(page1.includes('Product Listing #1'));
    assert.ok(page1.includes('Product Listing #10'));
    assert.ok(!page1.includes('Product Listing #11'));
    assert.ok(page1.includes('data-testid="merchant-listings-pagination"'));
    assert.ok(page1.includes('Genuine sealed box'));
    assert.ok(page1.includes('Busy on weekends'));
    assert.ok(page1.includes('Thank you for shopping with us!'));
    assert.ok(page1.includes('data-testid="merchant-claim-business-card"'));
    assert.ok(page1.includes(viMessages.merchants.claimTitle));
    assert.ok(page1.includes(viMessages.merchants.unclaimedBusinessBadge));
    assert.ok(!page1.includes(viMessages.merchants.verifiedBusinessBadge));
    assert.ok(page1.includes('data-testid="merchant-sidebar-top-deals"'));
    assert.ok(page1.includes('class="imgFb"'));
    assert.ok(
      page1.includes(
        'inline-flex min-h-[44px] items-center sm:min-h-[24px] lg:min-h-0'
      )
    );

    // Sidebar pricedInStock fallback stays scoped to pagedListings (DOS/Rate#4309):
    // an out-of-window listing #11 with a cheaper stale stored price must not enter the sidebar.
    const merchantWithCheapOutOfWindow = makePaginatedMerchant(14);
    merchantWithCheapOutOfWindow.listings[10] = {
      ...merchantWithCheapOutOfWindow.listings[10]!,
      title: 'Out-Of-Window Cheap Bait',
      price_current: 500_000,
      master_product: {
        ...merchantWithCheapOutOfWindow.listings[10]!.master_product,
        slug: 'out-of-window-cheap-bait',
        name: 'Out-Of-Window Cheap Bait',
      },
      discount_analysis: null as never,
    };
    activeMerchant = merchantWithCheapOutOfWindow;
    const scopedSidebarHtml = await renderPage();
    const sidebarStart = scopedSidebarHtml.indexOf(
      'data-testid="merchant-sidebar-top-deals"'
    );
    assert.ok(sidebarStart > -1);
    const sidebarSection = scopedSidebarHtml.slice(
      sidebarStart,
      sidebarStart + 2_500
    );
    assert.ok(sidebarSection.includes('Canonical Product 1'));
    assert.ok(!sidebarSection.includes('Out-Of-Window Cheap Bait'));
    activeMerchant = makePaginatedMerchant(14);

    // Verified business subscription renders claimed state
    activeClaimStatus = { claimed: true, tier: 'pro', updatedAt: null };
    const claimedHtml = await renderPage();
    assert.ok(claimedHtml.includes(viMessages.merchants.verifiedBusinessBadge));
    assert.ok(claimedHtml.includes(viMessages.merchants.claimedTitle));

    // Zero reviews hides authenticity bar and shows compact 1-line prompt
    activeClaimStatus = null;
    activeMerchant = {
      ...makePaginatedMerchant(1),
      recent_reviews: [],
      review_risk_breakdown: {
        total_reviews: 0,
        authentic_count: 0,
        coin_spam_count: 0,
        seeding_fake_count: 0,
        sabotage_or_bombing_count: 0,
        suspicious_ratio_pct: 0,
      },
    };
    const zeroRevHtml = await renderPage();
    assert.ok(!zeroRevHtml.includes('class="authBar"'));
    assert.ok(zeroRevHtml.includes('class="emptyLine"'));
    assert.ok(
      !zeroRevHtml.includes('data-testid="merchant-listings-pagination"')
    );
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }
});
