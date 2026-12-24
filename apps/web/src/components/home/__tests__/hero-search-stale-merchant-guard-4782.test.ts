import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { HeroMerchantSuggestion } from '@/lib/hero-merchants';
import type { HeroProductSuggestion } from '@/lib/hero-products';
import HeroSearchInspector, {
  HERO_SEARCH_LISTBOX_ID,
  HERO_SEARCH_MERCHANTS_HEADING_ID,
  fetchHeroMerchantSuggestions,
  heroSearchOptionId,
  resolveHeroSearchComboboxState,
  resolveHeroSearchNextActiveIndex,
  resolveHeroSearchSubmitAction,
} from '../HeroSearchInspector';

const extMap = (
  Module as unknown as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
  }
)._extensions;
if (extMap && !extMap['.css']) {
  extMap['.css'] = (mod) => {
    mod.exports = {};
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-hero-search-stale-merchant-guard-4782',
};

const SAMPLE_PRODUCTS: HeroProductSuggestion[] = [
  {
    id: 'mp-4782-1',
    slug: 'iphone-16-pro-max',
    name: 'iPhone 16 Pro Max',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    model_key: 'apple-iphone-16-pro-max',
    category_slug: 'smartphones',
    key_specs: { chip: 'Apple A18 Pro', storage: '256GB' },
    storage_gb: 256,
    min_price: 28_990_000,
    merchant_count: 3,
    rating_score: 4.8,
    average_rating: 4.8,
    total_reviews: 120,
  } as unknown as HeroProductSuggestion,
];

const CELLPHONES_MERCHANT: HeroMerchantSuggestion = {
  id: 'm-shop-cellphones',
  name: 'CellphoneS Official',
  platform: 'shopee',
  platform_shop_id: '88201679',
  is_official: true,
  trust_score: 94,
  dosafe_risk_score: 6,
};

const TIKI_MERCHANT: HeroMerchantSuggestion = {
  id: 'm-shop-tiki',
  name: 'Tiki Trading',
  platform: 'tiki',
  platform_shop_id: '991122',
  is_official: true,
  trust_score: 91,
  dosafe_risk_score: 9,
};

const INITIAL_MERCHANTS: HeroMerchantSuggestion[] = [
  CELLPHONES_MERCHANT,
  TIKI_MERCHANT,
];

function renderHero(
  locale: 'vi' | 'en',
  props: React.ComponentProps<typeof HeroSearchInspector>
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: RAW_MESSAGES[locale],
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(HeroSearchInspector, props)
      )
    )
  );
}

describe('HeroSearchInspector stale merchant keyboard selection guard (DOS/Rate#4782)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('suppresses stale merchant ARIA grid binding and ArrowDown/ArrowUp + Enter activation while a new query lookup is pending or fails, then enables selection once fresh results arrive', async () => {
    // 1. User previously queried "cellphones" and received fresh merchant results
    let merchantMatches: {
      q: string;
      items: HeroMerchantSuggestion[];
    } | null = {
      q: 'cellphones',
      items: [CELLPHONES_MERCHANT],
    };

    const freshPriorState = resolveHeroSearchComboboxState({
      trimmedQuery: 'cellphones',
      merchantMatchesQuery: merchantMatches.q,
      isDropdownOpen: true,
      activeIndex: -1,
      filteredProductsCount: 0,
      filteredMerchantsCount: merchantMatches.items.length,
    });
    assert.deepEqual(freshPriorState, {
      hasFreshMerchantMatches: true,
      isMerchantOnlyGrid: true,
      selectableCount: 1,
      isListboxVisible: true,
      activeOptionId: undefined,
    });

    const priorActiveIndex = resolveHeroSearchNextActiveIndex(
      -1,
      'ArrowDown',
      freshPriorState.selectableCount
    );
    assert.equal(priorActiveIndex, 0);
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'cellphones',
        isListboxVisible: freshPriorState.isListboxVisible,
        activeIndex: priorActiveIndex,
        filteredProducts: [],
        filteredMerchants: merchantMatches.items,
        hasFreshMerchantMatches: freshPriorState.hasFreshMerchantMatches,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/merchants/m-shop-cellphones' }
    );

    // 2. User types a new query "tiki" before the debounced async lookup completes.
    // filteredMerchants still holds [CELLPHONES_MERCHANT] to avoid flashing empty,
    // but merchantMatches.q ("cellphones") !== trimmedQuery ("tiki").
    const pendingState = resolveHeroSearchComboboxState({
      trimmedQuery: 'tiki',
      merchantMatchesQuery: merchantMatches.q,
      isDropdownOpen: true,
      activeIndex: -1,
      filteredProductsCount: 0,
      filteredMerchantsCount: merchantMatches.items.length,
    });
    assert.deepEqual(pendingState, {
      hasFreshMerchantMatches: false,
      isMerchantOnlyGrid: false,
      selectableCount: 0,
      isListboxVisible: false,
      activeOptionId: undefined,
    });

    // Even if an old activeIndex were present, activeOptionId must stay undefined.
    const pendingWithOldIndex = resolveHeroSearchComboboxState({
      trimmedQuery: 'tiki',
      merchantMatchesQuery: merchantMatches.q,
      isDropdownOpen: true,
      activeIndex: 0,
      filteredProductsCount: 0,
      filteredMerchantsCount: merchantMatches.items.length,
    });
    assert.equal(pendingWithOldIndex.activeOptionId, undefined);
    assert.equal(pendingWithOldIndex.isListboxVisible, false);

    // ArrowDown and ArrowUp cannot advance into stale merchants.
    const pendingDown = resolveHeroSearchNextActiveIndex(
      -1,
      'ArrowDown',
      pendingState.selectableCount
    );
    const pendingUp = resolveHeroSearchNextActiveIndex(
      -1,
      'ArrowUp',
      pendingState.selectableCount
    );
    assert.equal(pendingDown, -1);
    assert.equal(pendingUp, -1);

    // Enter submits the new query search rather than activating stale CellphoneS.
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'tiki',
        isListboxVisible: pendingState.isListboxVisible,
        activeIndex: pendingDown,
        filteredProducts: [],
        filteredMerchants: [],
        hasFreshMerchantMatches: pendingState.hasFreshMerchantMatches,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/smartphones?q=tiki' }
    );

    // Defense-in-depth: resolveHeroSearchSubmitAction itself refuses stale merchants
    // when hasFreshMerchantMatches is false even if stale filteredMerchants/activeIndex are passed.
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'tiki',
        isListboxVisible: true,
        activeIndex: 0,
        filteredProducts: [],
        filteredMerchants: [CELLPHONES_MERCHANT],
        hasFreshMerchantMatches: false,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/smartphones?q=tiki' }
    );

    // 3. Debounced fetch for "tiki" fails (HTTP 503): merchantMatches is unchanged (stale).
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 503,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: { cancel: () => Promise.resolve() },
      }) as unknown as Response) as typeof fetch;

    const failedItems = await fetchHeroMerchantSuggestions(
      'tiki',
      new AbortController()
    );
    assert.equal(failedItems, null);

    // Aborted controller also leaves merchantMatches stale without updating.
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedItems = await fetchHeroMerchantSuggestions(
      'tiki',
      abortedController
    );
    assert.equal(abortedItems, null);

    const failedState = resolveHeroSearchComboboxState({
      trimmedQuery: 'tiki',
      merchantMatchesQuery: merchantMatches.q,
      isDropdownOpen: true,
      activeIndex: -1,
      filteredProductsCount: 0,
      filteredMerchantsCount: merchantMatches.items.length,
    });
    assert.deepEqual(failedState, {
      hasFreshMerchantMatches: false,
      isMerchantOnlyGrid: false,
      selectableCount: 0,
      isListboxVisible: false,
      activeOptionId: undefined,
    });
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'tiki',
        isListboxVisible: failedState.isListboxVisible,
        activeIndex: resolveHeroSearchNextActiveIndex(
          -1,
          'ArrowDown',
          failedState.selectableCount
        ),
        filteredProducts: [],
        filteredMerchants: [],
        hasFreshMerchantMatches: failedState.hasFreshMerchantMatches,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/smartphones?q=tiki' }
    );

    // 4. Fresh matching results for "tiki" arrive from the API.
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            data: [TIKI_MERCHANT],
          }),
      }) as unknown as Response) as typeof fetch;

    const freshItems = await fetchHeroMerchantSuggestions(
      'tiki',
      new AbortController()
    );
    assert.notEqual(freshItems, null);
    assert.equal(freshItems?.length, 1);
    merchantMatches = { q: 'tiki', items: freshItems! };

    const arrivedState = resolveHeroSearchComboboxState({
      trimmedQuery: 'tiki',
      merchantMatchesQuery: merchantMatches.q,
      isDropdownOpen: true,
      activeIndex: -1,
      filteredProductsCount: 0,
      filteredMerchantsCount: merchantMatches.items.length,
    });
    assert.deepEqual(arrivedState, {
      hasFreshMerchantMatches: true,
      isMerchantOnlyGrid: true,
      selectableCount: 1,
      isListboxVisible: true,
      activeOptionId: undefined,
    });

    // ArrowDown highlights hero-search-option-0 and Enter navigates to Tiki Trading.
    const arrivedActiveIndex = resolveHeroSearchNextActiveIndex(
      -1,
      'ArrowDown',
      arrivedState.selectableCount
    );
    assert.equal(arrivedActiveIndex, 0);
    const highlightedState = resolveHeroSearchComboboxState({
      trimmedQuery: 'tiki',
      merchantMatchesQuery: merchantMatches.q,
      isDropdownOpen: true,
      activeIndex: arrivedActiveIndex,
      filteredProductsCount: 0,
      filteredMerchantsCount: merchantMatches.items.length,
    });
    assert.equal(highlightedState.activeOptionId, heroSearchOptionId(0));
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'tiki',
        isListboxVisible: highlightedState.isListboxVisible,
        activeIndex: arrivedActiveIndex,
        filteredProducts: [],
        filteredMerchants: merchantMatches.items,
        hasFreshMerchantMatches: highlightedState.hasFreshMerchantMatches,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/merchants/m-shop-tiki' }
    );
  });

  it('keeps initial/default merchant suggestions keyboard-selectable when trimmedQuery is empty and preserves product selection when products match alongside stale merchants', () => {
    // Empty query (or whitespace) always treats initialMerchants as fresh even if merchantMatches holds an earlier query
    for (const emptyQuery of ['', '   ']) {
      const emptyState = resolveHeroSearchComboboxState({
        trimmedQuery: emptyQuery,
        merchantMatchesQuery: 'cellphones',
        isDropdownOpen: true,
        activeIndex: 0,
        filteredProductsCount: 0,
        filteredMerchantsCount: INITIAL_MERCHANTS.length,
      });
      assert.deepEqual(emptyState, {
        hasFreshMerchantMatches: true,
        isMerchantOnlyGrid: true,
        selectableCount: 2,
        isListboxVisible: true,
        activeOptionId: heroSearchOptionId(0),
      });

      const nextIndex = resolveHeroSearchNextActiveIndex(
        0,
        'ArrowDown',
        emptyState.selectableCount
      );
      assert.equal(nextIndex, 1);
      assert.deepEqual(
        resolveHeroSearchSubmitAction({
          query: emptyQuery,
          isListboxVisible: emptyState.isListboxVisible,
          activeIndex: nextIndex,
          filteredProducts: [],
          filteredMerchants: INITIAL_MERCHANTS,
          hasFreshMerchantMatches: emptyState.hasFreshMerchantMatches,
          activeCategorySlug: null,
          heroFilterHref: '/leaderboard',
        }),
        { kind: 'navigate', href: '/merchants/m-shop-tiki' }
      );
    }

    // Trailing whitespace on a matching query stays fresh because trimmedQuery normalizes whitespace
    const paddedFreshState = resolveHeroSearchComboboxState({
      trimmedQuery: 'tiki   ',
      merchantMatchesQuery: 'tiki',
      isDropdownOpen: true,
      activeIndex: 0,
      filteredProductsCount: 0,
      filteredMerchantsCount: 1,
    });
    assert.equal(paddedFreshState.hasFreshMerchantMatches, true);
    assert.equal(paddedFreshState.isMerchantOnlyGrid, true);
    assert.equal(paddedFreshState.activeOptionId, heroSearchOptionId(0));

    // Product suggestions stay selectable even when merchant matches are stale
    const productWithStaleMerchants = resolveHeroSearchComboboxState({
      trimmedQuery: 'iphone',
      merchantMatchesQuery: 'cellphones',
      isDropdownOpen: true,
      activeIndex: 0,
      filteredProductsCount: SAMPLE_PRODUCTS.length,
      filteredMerchantsCount: INITIAL_MERCHANTS.length,
    });
    assert.deepEqual(productWithStaleMerchants, {
      hasFreshMerchantMatches: false,
      isMerchantOnlyGrid: false,
      selectableCount: 1,
      isListboxVisible: true,
      activeOptionId: heroSearchOptionId(0),
    });
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'iphone',
        isListboxVisible: productWithStaleMerchants.isListboxVisible,
        activeIndex: 0,
        filteredProducts: SAMPLE_PRODUCTS,
        filteredMerchants: [],
        hasFreshMerchantMatches:
          productWithStaleMerchants.hasFreshMerchantMatches,
        activeCategorySlug: 'smartphones',
        heroFilterHref: '/smartphones',
      }),
      { kind: 'navigate', href: '/smartphones/iphone-16-pro-max' }
    );

    // Fresh empty match response keeps hasFreshMerchantMatches true with zero selectable grid rows
    const freshEmptyState = resolveHeroSearchComboboxState({
      trimmedQuery: 'zzzz',
      merchantMatchesQuery: 'zzzz',
      isDropdownOpen: true,
      activeIndex: 0,
      filteredProductsCount: 0,
      filteredMerchantsCount: 0,
    });
    assert.deepEqual(freshEmptyState, {
      hasFreshMerchantMatches: true,
      isMerchantOnlyGrid: false,
      selectableCount: 0,
      isListboxVisible: false,
      activeOptionId: undefined,
    });

    // Hostile/boundary inputs normalize safely without invalid indices or activeOptionId
    assert.deepEqual(
      resolveHeroSearchComboboxState({
        trimmedQuery: 'tiki\u0000\uD800',
        merchantMatchesQuery: null,
        isDropdownOpen: true,
        activeIndex: Number.NaN,
        filteredProductsCount: Number.POSITIVE_INFINITY,
        filteredMerchantsCount: 1.5,
      }),
      {
        hasFreshMerchantMatches: false,
        isMerchantOnlyGrid: false,
        selectableCount: 0,
        isListboxVisible: false,
        activeOptionId: undefined,
      }
    );
    assert.equal(resolveHeroSearchNextActiveIndex(0.5, 'ArrowDown', 3), 0);
    assert.equal(resolveHeroSearchNextActiveIndex(0.5, 'ArrowUp', 3), 2);
    assert.equal(
      resolveHeroSearchNextActiveIndex(0, 'ArrowDown', Number.NaN),
      -1
    );
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'tiki',
        isListboxVisible: true,
        activeIndex: 0.5,
        filteredProducts: [],
        filteredMerchants: INITIAL_MERCHANTS,
        hasFreshMerchantMatches: true,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/smartphones?q=tiki' }
    );
  });

  it('preserves SSR/client WAI-ARIA combobox semantics for initial default merchants and wires stale-merchant guard inside HeroSearchInspector', () => {
    for (const locale of ['vi', 'en'] as const) {
      const openInitialMerchantsHtml = renderHero(locale, {
        initialProducts: [],
        initialMerchants: INITIAL_MERCHANTS,
        initialMode: 'search',
        initialDropdownOpen: true,
      });

      assert.match(
        openInitialMerchantsHtml,
        new RegExp(
          `aria-expanded="true"[^>]*aria-controls="${HERO_SEARCH_LISTBOX_ID}"`
        )
      );
      assert.match(
        openInitialMerchantsHtml,
        new RegExp(
          `id="${HERO_SEARCH_LISTBOX_ID}"[^>]*role="grid"[^>]*aria-labelledby="${HERO_SEARCH_MERCHANTS_HEADING_ID}"`
        )
      );
      assert.doesNotMatch(openInitialMerchantsHtml, /aria-activedescendant=/);

      const closedInitialMerchantsHtml = renderHero(locale, {
        initialProducts: [],
        initialMerchants: INITIAL_MERCHANTS,
        initialMode: 'search',
        initialDropdownOpen: false,
      });
      assert.match(closedInitialMerchantsHtml, /aria-expanded="false"/);
      assert.doesNotMatch(closedInitialMerchantsHtml, /aria-controls=/);
      assert.doesNotMatch(closedInitialMerchantsHtml, /aria-activedescendant=/);
    }

    const src = readFileSync(
      join(webSrcDir, 'components/home/HeroSearchInspector.tsx'),
      'utf8'
    );
    assert.match(
      src,
      /resolveHeroSearchComboboxState\(\{\s*trimmedQuery,\s*merchantMatchesQuery:\s*merchantMatches\?\.q,/
    );
    assert.match(
      src,
      /resolveHeroSearchSubmitAction\(\{[\s\S]*?filteredMerchants:\s*hasFreshMerchantMatches \? filteredMerchants : \[\],[\s\S]*?hasFreshMerchantMatches,/
    );
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
  });
});
