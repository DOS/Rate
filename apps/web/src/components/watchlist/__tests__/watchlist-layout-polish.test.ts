import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { WatchlistItem } from '../watchlist-store';
import WatchlistComboOptimizer, {
  buildQuickPickCandidates,
} from '../WatchlistComboOptimizer';
import WatchlistWorkspace from '../WatchlistWorkspace';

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

const viClientMessages = pickClientMessages(
  viMessages as unknown as Record<string, unknown>,
  'watchlist'
);

function makeCatalogProduct(
  id: string,
  slug: string,
  name: string,
  categorySlug: string,
  minPrice: number
): MasterProduct {
  return {
    id,
    slug,
    name,
    brand: 'TestBrand',
    model: name,
    category_id: `cat-${categorySlug}`,
    status: 'published',
    min_price: minPrice,
    max_price: minPrice + 500_000,
    avg_rating: 4.5,
    user_rating_weighted: 4.5,
    expert_rating: 8.6,
    review_count: 10,
    merchant_count: 3,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    specifications: {},
    metadata: { category_slug: categorySlug },
  } as unknown as MasterProduct;
}

function renderWithProviders(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale: 'vi',
          messages: viClientMessages,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        node
      )
    )
  );
}

test('buildQuickPickCandidates preserves watched items first and round-robins catalog categories', () => {
  const watched: WatchlistItem[] = [
    {
      slug: 'watched-phone',
      name: 'Watched Phone',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 19_000_000,
      targetPrice: 18_000_000,
      addedAt: '2026-11-01T00:00:00Z',
    },
    {
      slug: 'watched-laptop',
      name: 'Watched Laptop',
      brand: 'Apple',
      categoryPath: '/laptops',
      thumbnail: null,
      priceWhenAdded: 25_000_000,
      targetPrice: 23_000_000,
      addedAt: '2026-11-02T00:00:00Z',
    },
  ];

  const catalog: MasterProduct[] = [
    makeCatalogProduct(
      '1',
      'WATCHED-PHONE',
      'Duplicate Phone',
      'smartphones',
      18_500_000
    ),
    makeCatalogProduct('2', 'phone-1', 'Phone 1', 'smartphones', 15_000_000),
    makeCatalogProduct('3', 'phone-2', 'Phone 2', 'smartphones', 16_000_000),
    makeCatalogProduct('4', 'phone-3', 'Phone 3', 'smartphones', 17_000_000),
    makeCatalogProduct('5', 'laptop-1', 'Laptop 1', 'laptops', 22_000_000),
    makeCatalogProduct('6', 'laptop-2', 'Laptop 2', 'laptops', 24_000_000),
    makeCatalogProduct('7', 'tablet-1', 'Tablet 1', 'tablets', 11_500_000),
    makeCatalogProduct('8', '__proto__', 'Unsafe', 'tablets', 1_000_000),
  ];

  const candidates = buildQuickPickCandidates(watched, catalog, 12);

  assert.deepEqual(
    candidates.map((c) => c.slug),
    [
      'watched-phone',
      'watched-laptop',
      'phone-1',
      'laptop-1',
      'tablet-1',
      'phone-2',
      'laptop-2',
      'phone-3',
    ]
  );
  assert.equal(candidates[0]?.fromWatchlist, true);
  assert.equal(candidates[1]?.fromWatchlist, true);
  assert.equal(candidates[2]?.fromWatchlist, false);
});

test('WatchlistWorkspace prioritizes primary watchlist by default and combo optimizer for shared combo URLs', () => {
  const catalog: MasterProduct[] = [
    makeCatalogProduct('1', 'phone-1', 'Phone 1', 'smartphones', 15_000_000),
    makeCatalogProduct('2', 'laptop-1', 'Laptop 1', 'laptops', 22_000_000),
  ];

  const defaultHtml = renderWithProviders(
    React.createElement(WatchlistWorkspace, {
      catalogProducts: catalog,
      locale: 'vi',
      initialItems: [],
    })
  );

  // Hero action buttons align inline on desktop
  assert.match(
    defaultHtml,
    /class="[^"]*shrink-0[^"]*lg:justify-end[^"]*"/,
    'hero action button row should include shrink-0 and lg:justify-end'
  );

  // All 3 KPI cards use equal-height elevated dark surface and balanced 3rd value typography
  const kpiCards = defaultHtml.match(
    /flex h-full flex-col justify-between gap-\[4px\] rounded-\[10px\] border-\[1px\] border-solid border-border-subtle bg-elevated p-\[16px\]/g
  );
  assert.equal(kpiCards?.length, 3, 'expected 3 equal-height KPI cards');
  assert.match(
    defaultHtml,
    /text-\[18px\] leading-\[1\.3\] font-bold text-ink-info sm:text-\[20px\]/,
    '3rd KPI value should use balanced typography'
  );

  // Default order: primary watchlist empty state comes BEFORE combo optimizer
  const emptyTitleText = (viMessages as { watchlist: { emptyTitle: string } })
    .watchlist.emptyTitle;
  const defaultEmptyIdx = defaultHtml.indexOf(emptyTitleText);
  const defaultComboIdx = defaultHtml.indexOf(
    'data-testid="watchlist-combo-optimizer"'
  );
  assert.ok(defaultEmptyIdx > 0, 'empty state should render');
  assert.ok(defaultComboIdx > 0, 'combo optimizer should render');
  assert.ok(
    defaultEmptyIdx < defaultComboIdx,
    'primary watchlist should render before combo optimizer by default'
  );

  // Shared combo URL (>= 2 slugs): combo optimizer comes BEFORE primary watchlist
  const sharedComboHtml = renderWithProviders(
    React.createElement(WatchlistWorkspace, {
      catalogProducts: catalog,
      locale: 'vi',
      initialItems: [],
      initialComboSlugs: ['phone-1', 'laptop-1'],
    })
  );
  const sharedEmptyIdx = sharedComboHtml.indexOf(emptyTitleText);
  const sharedComboIdx = sharedComboHtml.indexOf(
    'data-testid="watchlist-combo-optimizer"'
  );
  assert.ok(sharedComboIdx > 0 && sharedEmptyIdx > 0);
  assert.ok(
    sharedComboIdx < sharedEmptyIdx,
    'shared combo URL should render combo optimizer before primary watchlist'
  );
});

test('WatchlistComboOptimizer renders consistent disabled share variant, flex input row, and scrollable quick-pick rail', () => {
  const catalog: MasterProduct[] = [
    makeCatalogProduct('1', 'phone-1', 'Phone 1', 'smartphones', 15_000_000),
    makeCatalogProduct('2', 'laptop-1', 'Laptop 1', 'laptops', 22_000_000),
  ];

  const disabledHtml = renderWithProviders(
    React.createElement(WatchlistComboOptimizer, {
      watchedItems: [],
      catalogProducts: catalog,
      locale: 'vi',
      initialSelectedSlugs: [],
    })
  );

  // Disabled share button uses outline variant (bg-surface border-border-strong), not bg-brand
  const disabledShareMatch = disabledHtml.match(
    /<button[^>]*data-testid="combo-copy-share-btn"[^>]*>/
  );
  assert.ok(disabledShareMatch, 'combo-copy-share-btn should render');
  assert.match(disabledShareMatch[0], /\bbg-surface\b/);
  assert.doesNotMatch(disabledShareMatch[0], /\bbg-brand\b/);

  // Enabled share button (>= 2 items) uses primary variant (bg-brand)
  const enabledHtml = renderWithProviders(
    React.createElement(WatchlistComboOptimizer, {
      watchedItems: [],
      catalogProducts: catalog,
      locale: 'vi',
      initialSelectedSlugs: ['phone-1', 'laptop-1'],
    })
  );
  const enabledShareMatch = enabledHtml.match(
    /<button[^>]*data-testid="combo-copy-share-btn"[^>]*>/
  );
  assert.ok(enabledShareMatch, 'enabled combo-copy-share-btn should render');
  assert.match(enabledShareMatch[0], /\bbg-brand\b/);

  // Input + add button form uses flex row on sm+, not md:grid-cols-12
  assert.match(
    disabledHtml,
    /<form[^>]*class="[^"]*flex flex-col gap-\[8px\] sm:flex-row sm:items-end[^"]*"/
  );
  assert.match(disabledHtml, /class="min-w-0 flex-1"/);
  assert.match(
    disabledHtml,
    /<button[^>]*type="submit"[^>]*class="[^"]*w-full shrink-0 sm:w-auto[^"]*"/
  );

  // Quick-pick rail is 1-row horizontally scrollable with nowrap chips
  assert.match(
    disabledHtml,
    /class="[^"]*\bflex flex-nowrap gap-\[8px\] overflow-x-auto pb-\[4px\]"/
  );
  assert.match(
    disabledHtml,
    /aria-pressed="false"[^>]*class="[^"]*shrink-0 whitespace-nowrap[^"]*"|class="[^"]*shrink-0 whitespace-nowrap[^"]*"[^>]*aria-pressed="false"/
  );
});

test('watchlist hero and combo optimizer tighten spacing and omit redundant eyebrows (DOS/Rate#7103)', () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const watchlistDir = join(testDir, '..');
  const pageSrc = readFileSync(
    join(watchlistDir, '..', '..', 'app', '[locale]', 'watchlist', 'page.tsx'),
    'utf8'
  );
  const workspaceSrc = readFileSync(
    join(watchlistDir, 'WatchlistWorkspace.tsx'),
    'utf8'
  );
  const lazyWorkspaceSrc = readFileSync(
    join(watchlistDir, 'LazyWatchlistWorkspace.tsx'),
    'utf8'
  );
  const comboSrc = readFileSync(
    join(watchlistDir, 'WatchlistComboOptimizer.tsx'),
    'utf8'
  );

  // Outer container and dark command header parity across SSR facade, fallback, and hydrated view
  for (const [label, src] of [
    ['watchlist/page.tsx', pageSrc],
    ['WatchlistWorkspace.tsx', workspaceSrc],
    ['LazyWatchlistWorkspace.tsx', lazyWorkspaceSrc],
  ] as const) {
    assert.ok(
      src.includes('py-[20px] sm:px-[16px] md:py-[28px]'),
      `${label} must use tightened container vertical padding (py-[20px] md:py-[28px])`
    );
    assert.ok(
      !src.includes('py-[48px]'),
      `${label} must not retain legacy py-[48px] container padding`
    );
  }

  for (const [label, src] of [
    ['watchlist/page.tsx', pageSrc],
    ['WatchlistWorkspace.tsx', workspaceSrc],
  ] as const) {
    assert.ok(
      src.includes(
        'rate-scoreboard-dark rate-surface-dark mb-[24px] p-[16px] md:p-[24px]'
      ),
      `${label} must use tightened dark command header padding (p-[16px] md:p-[24px])`
    );
    assert.ok(
      !src.includes(
        'rate-scoreboard-dark rate-surface-dark mb-[24px] p-[24px] md:p-[48px]'
      ),
      `${label} must not retain legacy p-[24px] md:p-[48px] header padding`
    );
    assert.ok(
      !src.includes('heroBadge'),
      `${label} must not render redundant heroBadge eyebrow`
    );
    assert.ok(
      !src.includes('rate-eyebrow'),
      `${label} must not render redundant rate-eyebrow chrome`
    );
  }

  assert.ok(
    !comboSrc.includes('comboEyebrow'),
    'WatchlistComboOptimizer.tsx must not render redundant comboEyebrow'
  );
  assert.ok(
    !comboSrc.includes('rate-eyebrow'),
    'WatchlistComboOptimizer.tsx must not render redundant rate-eyebrow chrome'
  );

  // Rendered workspace and combo optimizer omit rate-eyebrow and use ASCII hyphens only
  const catalog: MasterProduct[] = [
    makeCatalogProduct('1', 'phone-1', 'Phone 1', 'smartphones', 15_000_000),
  ];
  const workspaceHtml = renderWithProviders(
    React.createElement(WatchlistWorkspace, {
      catalogProducts: catalog,
      locale: 'vi',
      initialItems: [],
    })
  );
  assert.doesNotMatch(workspaceHtml, /rate-eyebrow/);
  assert.doesNotMatch(workspaceHtml, /[\u2013\u2014]/);

  const comboHtml = renderWithProviders(
    React.createElement(WatchlistComboOptimizer, {
      watchedItems: [],
      catalogProducts: catalog,
      locale: 'vi',
      initialSelectedSlugs: [],
    })
  );
  assert.doesNotMatch(comboHtml, /rate-eyebrow/);
  assert.doesNotMatch(comboHtml, /[\u2013\u2014]/);
});
