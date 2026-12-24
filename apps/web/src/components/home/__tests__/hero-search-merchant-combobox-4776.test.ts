import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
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
  HERO_SEARCH_LISTBOX_HEADING_ID,
  HERO_SEARCH_LISTBOX_ID,
  HERO_SEARCH_MERCHANTS_HEADING_ID,
  heroSearchOptionId,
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
  bfcacheId: 'test-hero-search-merchant-combobox-4776',
};

const SAMPLE_PRODUCTS: HeroProductSuggestion[] = [
  {
    id: 'mp-4776-1',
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

const SAMPLE_MERCHANTS: HeroMerchantSuggestion[] = [
  {
    id: 'm-shop-1',
    name: 'CellphoneS Official',
    platform: 'shopee',
    platform_shop_id: '88201679',
    is_official: true,
    trust_score: 94,
    dosafe_risk_score: 6,
  },
  {
    id: 'm-shop-2',
    name: 'Tiki Trading',
    platform: 'tiki',
    platform_shop_id: '991122',
    is_official: true,
    trust_score: 91,
    dosafe_risk_score: 9,
  },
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

describe('HeroSearchInspector merchant-only combobox ARIA and keyboard semantics (DOS/Rate#4776)', () => {
  it('expands combobox and wires valid ARIA grid semantics for merchant-only matches when open and collapses when closed', () => {
    assert.equal(
      HERO_SEARCH_MERCHANTS_HEADING_ID,
      'hero-search-merchants-heading'
    );

    for (const locale of ['vi', 'en'] as const) {
      const openMerchantOnlyHtml = renderHero(locale, {
        initialProducts: [],
        initialMerchants: SAMPLE_MERCHANTS,
        initialMode: 'search',
        initialDropdownOpen: true,
      });

      assert.match(
        openMerchantOnlyHtml,
        /role="combobox"[^>]*aria-haspopup="grid"/,
        `${locale}: combobox must keep aria-haspopup="grid"`
      );
      assert.match(
        openMerchantOnlyHtml,
        new RegExp(
          `aria-expanded="true"[^>]*aria-controls="${HERO_SEARCH_LISTBOX_ID}"`
        ),
        `${locale}: merchant-only open popup must set aria-expanded="true" and aria-controls`
      );
      assert.equal(
        (
          openMerchantOnlyHtml.match(
            new RegExp(`id="${HERO_SEARCH_LISTBOX_ID}"`, 'g')
          ) ?? []
        ).length,
        1,
        `${locale}: merchant-only popup must render exactly one grid with HERO_SEARCH_LISTBOX_ID`
      );
      assert.match(
        openMerchantOnlyHtml,
        new RegExp(`<span[^>]*id="${HERO_SEARCH_MERCHANTS_HEADING_ID}"[^>]*>`),
        `${locale}: merchants heading must carry HERO_SEARCH_MERCHANTS_HEADING_ID`
      );
      assert.match(
        openMerchantOnlyHtml,
        new RegExp(
          `id="${HERO_SEARCH_LISTBOX_ID}"[^>]*role="grid"[^>]*aria-labelledby="${HERO_SEARCH_MERCHANTS_HEADING_ID}"`
        ),
        `${locale}: merchant-only grid must link aria-labelledby to merchants heading`
      );
      assert.equal(
        (openMerchantOnlyHtml.match(/role="row"/g) ?? []).length,
        2,
        `${locale}: merchant-only grid must emit one role="row" per merchant`
      );
      assert.equal(
        (openMerchantOnlyHtml.match(/role="gridcell"/g) ?? []).length,
        2,
        `${locale}: merchant-only grid must emit one role="gridcell" per merchant row`
      );
      assert.match(
        openMerchantOnlyHtml,
        new RegExp(
          `id="${heroSearchOptionId(0)}"[^>]*role="gridcell"[^>]*><a[^>]*href="/merchants/m-shop-1"`
        ),
        `${locale}: first merchant cell must expose hero-search-option-0`
      );
      assert.match(
        openMerchantOnlyHtml,
        new RegExp(
          `id="${heroSearchOptionId(1)}"[^>]*role="gridcell"[^>]*><a[^>]*href="/merchants/m-shop-2"`
        ),
        `${locale}: second merchant cell must expose hero-search-option-1`
      );
      assert.doesNotMatch(
        openMerchantOnlyHtml,
        /role="listbox"|role="option"/,
        `${locale}: grid combobox must never emit listbox/option roles`
      );

      // Closed dropdown with merchant suggestions stays collapsed without dangling aria-controls
      const closedMerchantOnlyHtml = renderHero(locale, {
        initialProducts: [],
        initialMerchants: SAMPLE_MERCHANTS,
        initialMode: 'search',
        initialDropdownOpen: false,
      });
      assert.match(
        closedMerchantOnlyHtml,
        /aria-expanded="false"/,
        `${locale}: closed dropdown must set aria-expanded="false"`
      );
      assert.doesNotMatch(
        closedMerchantOnlyHtml,
        /aria-controls=/,
        `${locale}: closed dropdown must omit aria-controls`
      );
      assert.doesNotMatch(
        closedMerchantOnlyHtml,
        /role="grid"/,
        `${locale}: closed dropdown must not render grid`
      );

      // Open dropdown with neither products nor merchants stays aria-expanded="false" (no dangling aria-controls)
      const openEmptyHtml = renderHero(locale, {
        initialProducts: [],
        initialMerchants: [],
        initialMode: 'search',
        initialDropdownOpen: true,
      });
      assert.match(
        openEmptyHtml,
        /aria-expanded="false"/,
        `${locale}: open popup with zero products and zero merchants must set aria-expanded="false"`
      );
      assert.doesNotMatch(
        openEmptyHtml,
        /aria-controls=/,
        `${locale}: open empty popup must not emit dangling aria-controls`
      );

      // Mixed products + merchants keeps single grid ID on product ListGroup without duplicate IDs or orphaned rows
      const mixedHtml = renderHero(locale, {
        initialProducts: SAMPLE_PRODUCTS,
        initialMerchants: SAMPLE_MERCHANTS,
        initialMode: 'search',
        initialDropdownOpen: true,
      });
      assert.equal(
        (
          mixedHtml.match(new RegExp(`id="${HERO_SEARCH_LISTBOX_ID}"`, 'g')) ??
          []
        ).length,
        1,
        `${locale}: mixed popup must have strictly one HERO_SEARCH_LISTBOX_ID`
      );
      assert.equal(
        (mixedHtml.match(/role="grid"/g) ?? []).length,
        1,
        `${locale}: mixed popup must render strictly one role="grid"`
      );
      assert.match(
        mixedHtml,
        new RegExp(
          `id="${HERO_SEARCH_LISTBOX_ID}"[^>]*role="grid"[^>]*aria-labelledby="${HERO_SEARCH_LISTBOX_HEADING_ID}"`
        ),
        `${locale}: mixed popup keeps product ListGroup as the controlled grid`
      );
      assert.equal(
        (mixedHtml.match(/role="row"/g) ?? []).length,
        1,
        `${locale}: mixed popup must not emit orphaned role="row" elements on secondary merchant links`
      );
    }
  });

  it('resolves keyboard Enter submission to the selected merchant in merchant-only mode and guards hostile IDs', () => {
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'cellphones',
        isListboxVisible: true,
        activeIndex: 0,
        filteredProducts: [],
        filteredMerchants: SAMPLE_MERCHANTS,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/merchants/m-shop-1' }
    );

    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: '',
        isListboxVisible: true,
        activeIndex: 1,
        filteredProducts: [],
        filteredMerchants: SAMPLE_MERCHANTS,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/merchants/m-shop-2' }
    );

    // No active selection falls back to category search
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'cellphones',
        isListboxVisible: true,
        activeIndex: -1,
        filteredProducts: [],
        filteredMerchants: SAMPLE_MERCHANTS,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/smartphones?q=cellphones' }
    );

    // Closed popup ignores stale activeIndex
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: '',
        isListboxVisible: false,
        activeIndex: 0,
        filteredProducts: [],
        filteredMerchants: SAMPLE_MERCHANTS,
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/leaderboard' }
    );

    // Mixed products + merchants: out-of-range product index must not jump into merchants
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'iphone',
        isListboxVisible: true,
        activeIndex: 1,
        filteredProducts: SAMPLE_PRODUCTS,
        filteredMerchants: SAMPLE_MERCHANTS,
        activeCategorySlug: 'smartphones',
        heroFilterHref: '/smartphones',
      }),
      { kind: 'navigate', href: '/smartphones?q=iphone' }
    );

    // Hostile merchant ID is rejected safely
    const hostileMerchant: HeroMerchantSuggestion = {
      ...SAMPLE_MERCHANTS[0]!,
      id: '../admin',
    };
    assert.deepEqual(
      resolveHeroSearchSubmitAction({
        query: 'shop',
        isListboxVisible: true,
        activeIndex: 0,
        filteredProducts: [],
        filteredMerchants: [hostileMerchant],
        activeCategorySlug: null,
        heroFilterHref: '/leaderboard',
      }),
      { kind: 'navigate', href: '/smartphones?q=shop' }
    );
  });

  it('keeps HeroSearchInspector free of em-dashes and en-dashes', () => {
    const src = readFileSync(
      join(webSrcDir, 'components/home/HeroSearchInspector.tsx'),
      'utf8'
    );
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
  });
});
