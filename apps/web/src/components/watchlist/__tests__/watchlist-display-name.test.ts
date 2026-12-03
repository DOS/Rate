import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { formatProductDisplayTitle } from '../../../lib/product-display-title';
import type { WatchlistItem } from '../watchlist-store';
import WatchlistWorkspace, {
  buildWatchlistPortfolioMarkdown,
  resolveWatchlistItemDisplayName,
  type LiveWatchlistDeal,
} from '../WatchlistWorkspace';

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
} as const;

function main() {
  console.warn(
    'Testing Watchlist display_name resolution and locale forwarding (#2478)'
  );

  const item: WatchlistItem = {
    slug: 'vcb-phat-loc-12m',
    name: 'Fallback Raw Watchlist Name',
    brand: 'Vietcombank',
    categoryPath: '/bank-savings',
    thumbnail: null,
    priceWhenAdded: 5.2,
    targetPrice: 5.5,
    currency: 'PCT',
    addedAt: '2026-11-20T08:00:00.000Z',
  };

  const liveProduct = {
    id: 'mp-vcb-12m',
    slug: 'vcb-phat-loc-12m',
    name: 'Vietcombank Tiet kiem Phat Loc',
    brand: 'Vietcombank',
    model: 'Phat Loc',
    category_id: 'cat-bank-savings',
    status: 'published',
    min_price: 5.2,
    max_price: 5.4,
    avg_rating: 4.5,
    user_rating_weighted: 4.5,
    expert_rating: 8.6,
    review_count: 10,
    merchant_count: 1,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    metadata: { category_slug: 'bank-savings' },
    specifications: {
      category_slug: 'bank-savings',
      custom_fields: {
        tenor_months: 12,
        account_type: 'online',
      },
    },
  } as unknown as MasterProduct;

  const localizedDealNames = {
    vi: 'VCB Localized VI',
    en: 'VCB Localized EN',
    cs: 'VCB Localized CS',
  };

  for (const locale of ['vi', 'en', 'cs'] as const) {
    // 1. Live deal display_name wins over display_names, liveProduct, and item.name
    assert.equal(
      resolveWatchlistItemDisplayName({
        item,
        liveDeal: {
          display_name: '  API Single Display Name  ',
          display_names: localizedDealNames,
        },
        liveProduct,
        locale,
      }),
      'API Single Display Name',
      `${locale}: display_name must take highest precedence and trim whitespace`
    );

    // 2. Empty/whitespace display_name falls back to display_names[locale]
    assert.equal(
      resolveWatchlistItemDisplayName({
        item,
        liveDeal: {
          display_name: '   ',
          display_names: localizedDealNames,
        },
        liveProduct,
        locale,
      }),
      localizedDealNames[locale],
      `${locale}: blank display_name must fall back to display_names[${locale}]`
    );

    // 3. Missing/blank display_names[locale] falls back to formatted liveProduct title
    assert.equal(
      resolveWatchlistItemDisplayName({
        item,
        liveDeal: {
          display_names: {
            ...localizedDealNames,
            [locale]: '  ',
          },
        },
        liveProduct,
        locale,
      }),
      formatProductDisplayTitle(liveProduct, locale, {
        categorySlug: 'bank-savings',
      }),
      `${locale}: blank display_names[${locale}] must fall back to formatted liveProduct title`
    );

    // 4. Null/absent liveDeal and liveProduct falls back to stored item.name
    assert.equal(
      resolveWatchlistItemDisplayName({
        item,
        liveDeal: null,
        liveProduct: null,
        locale,
      }),
      item.name,
      `${locale}: missing liveDeal and liveProduct must fall back to item.name`
    );
  }

  // 5. Category inference works even when liveProduct omits metadata.category_slug
  const inferredCategoryProduct = {
    id: 'mp-inferred-vcb',
    slug: 'vietcombank-gui-tiet-kiem-12-thang',
    name: 'Vietcombank Gui tiet kiem',
    brand: 'Vietcombank',
    model: 'Phat Loc',
    status: 'published',
    min_price: 5.2,
    max_price: 5.4,
    merchant_count: 1,
    specifications: {
      custom_fields: {
        tenor_months: 12,
        account_type: 'online',
      },
    },
    metadata: {},
  } as unknown as MasterProduct;

  assert.equal(
    resolveWatchlistItemDisplayName({
      item: { name: 'Raw Stored Name' },
      liveDeal: null,
      liveProduct: inferredCategoryProduct,
      locale: 'cs',
    }),
    'Vietcombank Gui tiet kiem 12 měsíců Online',
    'resolveWatchlistItemDisplayName must pass inferred categorySlug when metadata.category_slug is absent'
  );

  // 6. Portfolio markdown and Workspace SSR both honor liveDeal.display_name
  const liveDealsWithDisplayName: Record<string, LiveWatchlistDeal> = {
    [item.slug]: {
      slug: item.slug,
      product_href: `/bank-savings/${item.slug}`,
      display_name: 'Preferred Live Display Name',
      display_names: localizedDealNames,
      current_min_price: 5.2,
      current_max_price: 5.4,
      merchant_count: 1,
      platform_count: 1,
      offer_platforms: [],
      best_offer: null,
    },
  };

  const md = buildWatchlistPortfolioMarkdown({
    items: [item],
    productBySlug: new Map([[item.slug, liveProduct]]),
    liveDeals: liveDealsWithDisplayName,
    portfolioStats: {
      totalMinVnd: 0,
      totalTargetVnd: 0,
      totalSpreadSavingsVnd: 0,
    },
    avgPortfolioRating2d: '4.5',
    t: (key) => key,
    locale: 'en',
  });
  assert.ok(
    md.includes('Preferred Live Display Name'),
    'buildWatchlistPortfolioMarkdown must prefer liveDeal.display_name'
  );

  const enWsMessages = pickClientMessages(localeCatalogs.en, 'watchlist');
  const wsHtml = renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: enWsMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(WatchlistWorkspace, {
          catalogProducts: [liveProduct],
          locale: 'en',
          initialItems: [item],
          initialLiveDeals: liveDealsWithDisplayName,
        })
      )
    )
  );
  assert.ok(
    wsHtml.includes('Preferred Live Display Name'),
    'WatchlistWorkspace SSR must render liveDeal.display_name'
  );

  // 7. Source contracts for locale forwarding and zero em/en-dashes
  const workspaceSrc = readFileSync(
    new URL('../WatchlistWorkspace.tsx', import.meta.url),
    'utf8'
  );
  const testSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.equal(
    /[\u2013\u2014]/.test(workspaceSrc),
    false,
    'WatchlistWorkspace.tsx must contain zero em-dashes or en-dashes'
  );
  assert.equal(
    /[\u2013\u2014]/.test(testSrc),
    false,
    'watchlist-display-name.test.ts must contain zero em-dashes or en-dashes'
  );

  assert.match(
    workspaceSrc,
    /fetch\(\s*`\/api\/v1\/rate\/watchlist\?slugs=\$\{encodeURIComponent\(slugs\)\}&locale=\$\{encodeURIComponent\(toFormatLocale\(locale\)\)\}`/,
    'WatchlistWorkspace.tsx must forward locale to /api/v1/rate/watchlist'
  );
  assert.match(
    workspaceSrc,
    /\[items,\s*locale\]/,
    'WatchlistWorkspace.tsx watchlist fetch useEffect must re-run when locale changes'
  );
  assert.match(
    workspaceSrc,
    /\/api\/v1\/rate\/products\/\$\{encodeURIComponent\(slug\)\}\?locale=\$\{encodeURIComponent\(toFormatLocale\(initialLocaleRef\.current\)\)\}/,
    'WatchlistWorkspace.tsx ?add= fetch must forward initialLocaleRef.current'
  );
  assert.match(
    workspaceSrc,
    /\/api\/v1\/rate\/products\/\$\{encodeURIComponent\(slug\)\}\?locale=\$\{encodeURIComponent\(toFormatLocale\(locale\)\)\}/,
    'WatchlistWorkspace.tsx size picker fetch must forward locale'
  );

  console.warn(
    'All Watchlist display_name and locale forwarding checks passed'
  );
}

main();
