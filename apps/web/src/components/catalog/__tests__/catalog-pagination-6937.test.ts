import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import * as sass from 'sass';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import CatalogMessages from '../CatalogMessages';
import CatalogProductGrid, {
  CATALOG_EXPANDED_STORAGE_PREFIX,
  CATALOG_INITIAL_VISIBLE_COUNT,
  CATALOG_LOAD_MORE_STEP,
  buildCatalogExpandedStorageKey,
  getCatalogExpandedStorageKeyFromWindow,
  readPersistedCatalogExpandedCount,
  writePersistedCatalogExpandedCount,
} from '../CatalogProductGrid';
import type { CatalogGridCardItem } from '../catalog-grid-item';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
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
  bfcacheId: 'test-catalog-pagination-6937',
};

function makeItems(count: number): CatalogGridCardItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    key: `hotel-${idx + 1}`,
    slug: `hotel-${idx + 1}`,
    name: `Grand Sample Hotel ${idx + 1}`,
    brand: 'Sample Brand',
    userScore: 4.5,
    reviewCount: 12,
    expertScore: 8.6,
    minPrice: 1_500_000,
    maxPrice: 2_500_000,
    currency: 'VND',
    merchantCount: 3,
    entityType: 'place',
  }));
}

function renderGrid(
  locale: 'vi' | 'en',
  items: readonly CatalogGridCardItem[],
  extraProps?: {
    readonly initialVisibleCount?: number;
    readonly loadMoreStep?: number;
    readonly resetKey?: string;
  }
): string {
  const localeMsgs = (locale === 'vi' ? viMessages : enMessages) as Record<
    string,
    unknown
  >;
  const sharedMsgs = pickClientMessages(localeMsgs);
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: sharedMsgs,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(
          CatalogMessages,
          { messages: localeMsgs, categorySlug: 'hotels' },
          React.createElement(CatalogProductGrid, {
            categoryPath: '/hotels',
            items,
            ...extraProps,
          })
        )
      )
    )
  );
}

describe('catalog pagination and 2-col mobile grid (DOS/Rate#6937)', () => {
  it('defaults to 20 rendered cards with Show more remaining count and 44px touch target', () => {
    assert.equal(CATALOG_INITIAL_VISIBLE_COUNT, 20);
    assert.equal(CATALOG_LOAD_MORE_STEP, 20);

    const items200 = makeItems(200);
    for (const locale of ['vi', 'en'] as const) {
      const html = renderGrid(locale, items200, {
        resetKey: 'hotels|1|default',
      });
      const cardCount =
        html.match(/<article class="rate-card rate-product-card/g)?.length ?? 0;
      assert.equal(
        cardCount,
        20,
        `${locale}: /hotels initial SSR DOM must render exactly 20 cards instead of 200`
      );
      assert.match(html, /data-testid="catalog-show-more-btn"/);
      assert.match(html, /min-h-\[44px\]/);
      assert.match(
        html,
        locale === 'vi' ? /Xem thêm \(còn 180\)/ : /Show more \(180 left\)/
      );
      assert.match(
        html,
        locale === 'vi'
          ? /Đang hiển thị 20\/200 mục/
          : /Showing 20 of 200 items/
      );
      assert.doesNotMatch(html, /\/10\b|thang 10/i);
      assert.doesNotMatch(html, /[\u2013\u2014]/);
    }
  });

  it('omits the Show more control when items fit within the initial page slice', () => {
    const html = renderGrid('vi', makeItems(20));
    const cardCount =
      html.match(/<article class="rate-card rate-product-card/g)?.length ?? 0;
    assert.equal(cardCount, 20);
    assert.doesNotMatch(html, /data-testid="catalog-show-more-btn"/);
    assert.doesNotMatch(html, /data-testid="catalog-show-more-wrap"/);
  });

  it('supports custom initialVisibleCount and wires resetKey in CategoryCatalogContent', () => {
    const html = renderGrid('en', makeItems(25), {
      initialVisibleCount: 10,
      loadMoreStep: 5,
      resetKey: 'hotels|1|price_asc',
    });
    const cardCount =
      html.match(/<article class="rate-card rate-product-card/g)?.length ?? 0;
    assert.equal(cardCount, 10);
    assert.match(html, /Show more \(15 left\)/);

    const pageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/page.tsx'),
      'utf8'
    );
    assert.match(
      pageSrc,
      /<CatalogProductGrid\s+categoryPath=\{basePath\}\s+resetKey=\{\[/,
      'smartphones/page.tsx must pass filter/sort/page resetKey into CatalogProductGrid'
    );
  });

  it('compiles compact 2-column mobile grid and contain-intrinsic-block-size in _catalog.scss', () => {
    const compiled = sass.compile(
      join(webSrcDir, 'app/style/scss/catalog.scss'),
      { style: 'compressed' }
    ).css;
    assert.match(
      compiled,
      /@media\(max-width: 640px\)\{\.rate-catalog-grid\{grid-template-columns:repeat\(2, minmax\(0, 1fr\)\);/,
      'catalog.scss must switch .rate-catalog-grid to a 2-column grid at <= 640px'
    );
    assert.match(
      compiled,
      /\.rate-catalog-grid>div\{min-width:0\}/,
      'catalog grid wrappers must set min-width: 0 to avoid horizontal overflow on 320px/375px'
    );
    assert.match(
      compiled,
      /\.rate-product-card-price\{font-size:\.875rem;flex-wrap:wrap;white-space:normal;overflow-wrap:anywhere\}/,
      'mobile 2-col product card price must wrap safely at >= 14px without horizontal overflow'
    );
    assert.match(
      compiled,
      /content-visibility:auto;contain-intrinsic-size:auto 560px;contain-intrinsic-block-size:auto 560px/,
      'desktop below-the-fold catalog cards must pair content-visibility: auto with contain-intrinsic-block-size'
    );
    assert.match(
      compiled,
      /content-visibility:auto;contain-intrinsic-size:auto 340px;contain-intrinsic-block-size:auto 340px/,
      'mobile below-the-fold catalog cards must pair content-visibility: auto with contain-intrinsic-block-size'
    );
  });

  it('persists expanded visible count in sessionStorage keyed by pathname + search and handles SSR/errors safely (DOS/Rate#6953)', () => {
    const key1 = buildCatalogExpandedStorageKey('/smartphones', '?page=1');
    const key2 = buildCatalogExpandedStorageKey(
      '/smartphones',
      '?page=1&sort=price_asc'
    );
    assert.equal(key1, `${CATALOG_EXPANDED_STORAGE_PREFIX}/smartphones?page=1`);
    assert.notEqual(key1, key2);

    const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'window'
    );
    const restoreWindow = () => {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    };

    try {
      // 1. SSR guard (window undefined)
      delete (globalThis as { window?: unknown }).window;
      assert.equal(getCatalogExpandedStorageKeyFromWindow(), null);
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-a', 20, 200),
        null
      );
      assert.doesNotThrow(() =>
        writePersistedCatalogExpandedCount(key1, 'reset-a', 40)
      );

      // 2. Working sessionStorage keyed by pathname + search
      const store = new Map<string, string>();
      const mockStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      };
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          location: { pathname: '/smartphones', search: '?page=1' },
          sessionStorage: mockStorage,
        },
      });

      assert.equal(getCatalogExpandedStorageKeyFromWindow(), key1);
      writePersistedCatalogExpandedCount(key1, 'reset-a', 60);
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-a', 20, 200),
        60
      );
      // Different search query has an independent key
      assert.equal(
        readPersistedCatalogExpandedCount(key2, 'reset-a', 20, 200),
        null
      );
      // Mismatched resetKey ignores stale count
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-b', 20, 200),
        null
      );
      // Clamps down when item count shrinks
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-a', 20, 45),
        45
      );
      // Ignores count at or below initialVisibleCount
      writePersistedCatalogExpandedCount(key1, 'reset-a', 20);
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-a', 20, 200),
        null
      );
      // Ignores malformed JSON
      store.set(key1, '{not-json');
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-a', 20, 200),
        null
      );

      // 3. Private-mode / SecurityError / QuotaExceededError fallback
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          get location() {
            throw new Error('Blocked location');
          },
          get sessionStorage() {
            throw new Error('SecurityError: storage disabled');
          },
        },
      });
      assert.equal(getCatalogExpandedStorageKeyFromWindow(), null);
      assert.equal(
        readPersistedCatalogExpandedCount(key1, 'reset-a', 20, 200),
        null
      );
      assert.doesNotThrow(() =>
        writePersistedCatalogExpandedCount(key1, 'reset-a', 40)
      );
    } finally {
      restoreWindow();
    }
  });
});
