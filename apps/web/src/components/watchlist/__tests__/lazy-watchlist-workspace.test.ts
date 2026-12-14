import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { withFormattedDisplayName } from '../../../lib/product-display-title';
import { getMasterProductCategorySlug } from '../../../lib/rate-domain-shell';
import WatchlistWorkspace from '../WatchlistWorkspace';
import LazyWatchlistWorkspace, {
  createEmptyPendingWatchlistInteraction,
  detectWatchlistQuickAddIndex,
  observeBeforePrintMount,
  observeWatchlistFacadeInteraction,
  observeWatchlistStorageMount,
  replayPendingWatchlistInteraction,
} from '../LazyWatchlistWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const lazyLoaderPath = join(
  webSrcDir,
  'components/watchlist/LazyWatchlistWorkspace.tsx'
);
const comboOptimizerPath = join(
  webSrcDir,
  'components/watchlist/WatchlistComboOptimizer.tsx'
);
const watchlistPagePath = join(webSrcDir, 'app/[locale]/watchlist/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const LOCALES = ['vi', 'en', 'cs'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-lazy-watchlist-workspace',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

function makeCatalogProduct(
  id: string,
  slug: string,
  name: string,
  categorySlug: string,
  minPrice: number,
  extra: Record<string, unknown> = {}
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
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    authentic_review_count: 14,
    total_reviews: 14,
    review_count: 14,
    expert_rating: 8.8,
    merchant_count: 3,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    specifications: {},
    metadata: { category_slug: categorySlug },
    ...extra,
  } as unknown as MasterProduct;
}

function createMockWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    addEventListener(type: string, listener: EventListener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return { mockWindow, listeners };
}

function createMockElement(
  attrs: Record<string, string> = {},
  parent?: unknown
) {
  const listeners = new Map<string, Set<EventListener>>();
  const el = {
    tagName: 'BUTTON',
    isConnected: true,
    clicked: 0,
    focused: 0,
    getAttribute(name: string) {
      return Object.hasOwn(attrs, name) ? attrs[name]! : null;
    },
    closest(selector: string) {
      if (
        selector === '[data-watchlist-quick-add-index]' &&
        Object.hasOwn(attrs, 'data-watchlist-quick-add-index')
      ) {
        return el;
      }
      if (parent && typeof (parent as Element).closest === 'function') {
        return (parent as Element).closest(selector);
      }
      return null;
    },
    contains(node: unknown) {
      return node === el || node === parent;
    },
    click() {
      el.clicked += 1;
    },
    focus() {
      el.focused += 1;
    },
    addEventListener(type: string, listener: EventListener) {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string, event: Record<string, unknown>) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event as unknown as Event);
      }
    },
    listeners,
  };
  return el;
}

describe('LazyWatchlistWorkspace code-splitting and SSR parity (DOS/Rate#3993)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const comboOptimizerSrc = readFileSync(comboOptimizerPath, 'utf8');
  const watchlistPageSrc = readFileSync(watchlistPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('keeps LazyWatchlistWorkspace strictly React-only with React.lazy and local WatchlistErrorBoundary', () => {
    assert.match(lazyLoaderSrc, /^'use client';/);

    // Verify all runtime (non-type) imports come strictly from 'react'.
    const runtimeImportRe =
      /^\s*import\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const runtimeSources: string[] = [];
    for (const match of lazyLoaderSrc.matchAll(runtimeImportRe)) {
      runtimeSources.push(match[1]!);
    }
    assert.deepEqual(
      runtimeSources,
      ['react'],
      'LazyWatchlistWorkspace.tsx must only have React runtime imports'
    );

    assert.doesNotMatch(
      lazyLoaderSrc,
      /^\s*import\s+['"][^'"]+['"]/m,
      'LazyWatchlistWorkspace.tsx must not have side-effect imports'
    );
    assert.match(
      lazyLoaderSrc,
      /import\s+type\s+WatchlistWorkspace\s+from\s+['"]\.\/WatchlistWorkspace['"]/,
      'LazyWatchlistWorkspace.tsx must keep type-only import of WatchlistWorkspace'
    );
    assert.match(
      lazyLoaderSrc,
      /React\.lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/WatchlistWorkspace['"]\)\s*\)/,
      'LazyWatchlistWorkspace.tsx must code-split WatchlistWorkspace via React.lazy'
    );
    assert.match(
      lazyLoaderSrc,
      /class\s+WatchlistErrorBoundary\s+extends\s+Component\b/,
      'LazyWatchlistWorkspace.tsx must define a local WatchlistErrorBoundary'
    );
    assert.match(
      lazyLoaderSrc,
      /startTransition\(/,
      'LazyWatchlistWorkspace.tsx must hydrate via startTransition'
    );
    const lazyLoaderCode = lazyLoaderSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      lazyLoaderCode,
      /\buseSearchParams\b|\brate-domain\b|\bwatchlist-store\b/,
      'LazyWatchlistWorkspace.tsx must not pull navigation or domain modules'
    );
  });

  it('wires LazyWatchlistWorkspace in watchlist/page.tsx while preserving ISR, SEO, PageShell, and display-name guards', () => {
    assert.doesNotMatch(
      watchlistPageSrc,
      /from\s+['"]@\/components\/watchlist\/WatchlistWorkspace['"]/,
      'watchlist/page.tsx must not statically import WatchlistWorkspace'
    );
    assert.doesNotMatch(
      watchlistPageSrc,
      /from\s+['"]@\/components\/watchlist\/watchlist-store['"]/,
      'watchlist/page.tsx must not import client watchlist-store module'
    );
    assert.match(
      watchlistPageSrc,
      /import\s+LazyWatchlistWorkspace\s+from\s+['"]@\/components\/watchlist\/LazyWatchlistWorkspace['"]/,
      'watchlist/page.tsx must import LazyWatchlistWorkspace'
    );
    assert.match(watchlistPageSrc, /export const revalidate = 300;/);
    assert.match(watchlistPageSrc, /getCachedMasterProducts/);
    assert.doesNotMatch(watchlistPageSrc, /\bgetMasterProducts\b/);
    assert.doesNotMatch(
      watchlistPageSrc,
      /searchParams:|\bheaders\(|\bcookies\(|export const dynamic\b|force-dynamic|\buseSearchParams\(/
    );
    assert.match(
      watchlistPageSrc,
      /robots:\s*\{\s*index:\s*false,\s*follow:\s*true\s*\}/
    );
    assert.ok(
      watchlistPageSrc.includes(
        'populatedCategorySlugs={populatedCategorySlugs}'
      )
    );
    assert.match(
      watchlistPageSrc,
      /withFormattedDisplayName\([\s\S]*?categorySlug:/
    );
  });

  it('drops rate-domain-core from WatchlistComboOptimizer.tsx in favor of rate-domain-shell', () => {
    assert.doesNotMatch(
      comboOptimizerSrc,
      /from\s+['"]@\/lib\/rate-domain-core['"]/,
      'WatchlistComboOptimizer.tsx must not import from @/lib/rate-domain-core'
    );
    assert.match(
      comboOptimizerSrc,
      /import\s*\{[\s\S]*?\bgetMasterProductCategorySlug\b[\s\S]*?\bisCanonicalCategorySlug\b[\s\S]*?\}\s*from\s+['"]@\/lib\/rate-domain-shell['"]/,
      'WatchlistComboOptimizer.tsx must import getMasterProductCategorySlug and isCanonicalCategorySlug from @/lib/rate-domain-shell'
    );
    assert.match(
      comboOptimizerSrc,
      /import\s*\{[\s\S]*?\bformatProductDisplayTitle\b[\s\S]*?\}\s*from\s+['"]@\/lib\/product-display-title['"]/,
      'WatchlistComboOptimizer.tsx must keep formatProductDisplayTitle untouched'
    );
  });

  it('renders SSR fallback children or default accessible placeholder in LazyWatchlistWorkspace', () => {
    const withFacade = renderToString(
      React.createElement(
        LazyWatchlistWorkspace,
        { catalogProducts: [], locale: 'vi' },
        React.createElement('section', { 'data-testid': 'ssr-facade' }, 'Ready')
      )
    );
    assert.ok(withFacade.includes('data-lazy-section="watchlist-workspace"'));
    assert.ok(withFacade.includes('data-testid="ssr-facade"'));

    const withoutFacade = renderToStaticMarkup(
      React.createElement(LazyWatchlistWorkspace, {
        catalogProducts: [],
        locale: 'en',
      })
    );
    assert.ok(
      withoutFacade.includes('data-lazy-section="watchlist-workspace"')
    );
    assert.ok(
      withoutFacade.includes('data-testid="watchlist-workspace-loading"')
    );
    assert.ok(withoutFacade.includes('aria-busy="true"'));
  });

  it('renders exact SSR-parity empty-state facade from watchlist/page.tsx across vi, en, and cs', async () => {
    const sampleCatalog: MasterProduct[] = [
      makeCatalogProduct(
        'org-1',
        'fpt-retail-chain',
        'FPT Retail',
        'chains',
        0,
        { entity_type: 'organization' }
      ),
      makeCatalogProduct(
        'p-1',
        'apple-iphone-16',
        'Apple iPhone 16',
        'smartphones',
        18_500_000
      ),
      makeCatalogProduct(
        'p-2',
        'vietcombank-12m',
        'Vietcombank 12M Savings',
        'bank-savings',
        5.4,
        { metadata: { category_slug: 'bank-savings', price_currency: 'PCT' } }
      ),
      makeCatalogProduct(
        'p-3',
        'apple-macbook-air-m4',
        'Apple MacBook Air M4',
        'laptops',
        26_900_000,
        { expert_rating: null, authentic_review_count: 0 }
      ),
      makeCatalogProduct(
        'p-4',
        'samsung-galaxy-s26',
        'Samsung Galaxy S26',
        'smartphones',
        21_000_000
      ),
    ];

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) => {
            const safeLocale =
              locale === 'en' || locale === 'cs' ? locale : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: messagesForLocale(safeLocale) as unknown as Record<
                string,
                unknown
              >,
              namespace: namespace as never,
            });
          },
        };
      }
      if (
        req === '../components/page-shell' ||
        req.endsWith('/components/page-shell')
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/components/providers/ClientMessages') {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement(React.Fragment, null, children),
        };
      }
      if (req === '@/components/compare/CompareTrayBar') {
        return {
          __esModule: true,
          default: () => null,
        };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          IntentLink: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
          }) => React.createElement('a', { ...rest, href }, children),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMasterProducts: async () => sampleCatalog,
          getCachedPopulatedCategorySlugs: async () => [
            'smartphones',
            'laptops',
          ],
          getMasterProductCategorySlug,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const pageMod = await import('../../../app/[locale]/watchlist/page');
      for (const locale of LOCALES) {
        const fullMsgs = messagesForLocale(locale) as unknown as Record<
          string,
          unknown
        >;
        const wsMsgs = pickClientMessages(fullMsgs, 'watchlist');

        const pageElement = await pageMod.default({
          params: Promise.resolve({ locale }),
        });
        const pageHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: fullMsgs },
            pageElement
          )
        );

        assert.ok(pageHtml.includes('data-lazy-section="watchlist-workspace"'));
        assert.ok(pageHtml.includes('href="/inspect"'));
        assert.ok(pageHtml.includes('href="/smartphones"'));
        assert.match(pageHtml, /data-slot="button"/);
        assert.match(pageHtml, /rounded-\[var\(--rate-radius-btn\)\]/);
        assert.ok(
          pageHtml.includes('data-testid="watchlist-quick-card-ratings"')
        );
        assert.ok(pageHtml.includes('data-testid="watchlist-combo-optimizer"'));
        assert.ok(
          pageHtml.includes('data-lazy-section="watchlist-combo-optimizer"')
        );
        // Organization entity is filtered out; at most 3 retail/service quick cards render.
        assert.equal(pageHtml.includes('FPT Retail'), false);
        assert.equal(pageHtml.includes('Samsung Galaxy S26'), false);
        assert.equal(
          (pageHtml.match(/data-watchlist-quick-add-index="/g) ?? []).length,
          3
        );

        // Buyer stars appear before Expert stars; zero /10 ratings; zero em/en-dashes.
        const buyerIdx = pageHtml.indexOf('class="rate-stars');
        const expertIdx = pageHtml.indexOf('class="rate-expert-stars');
        assert.ok(buyerIdx > 0 && expertIdx > buyerIdx);
        assert.doesNotMatch(pageHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
        assert.doesNotMatch(pageHtml, /[\u2013\u2014]/);

        // Compare inner markup against WatchlistWorkspace(initialItems=[]) for CLS 0.000 parity.
        const formattedCatalog = sampleCatalog.map((p) =>
          withFormattedDisplayName(p, locale, {
            categorySlug: getMasterProductCategorySlug(p),
          })
        );
        const hydratedHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: wsMsgs },
              React.createElement(WatchlistWorkspace, {
                catalogProducts: formattedCatalog,
                locale,
                initialItems: [],
              })
            )
          )
        );

        const unwrapFacade = pageHtml
          .replace(/^<main><div data-lazy-section="watchlist-workspace">/, '')
          .replace(/<\/div><\/main>$/, '')
          .replace(/\sdata-watchlist-quick-add-index="\d+"/g, '')
          .replace(/\shref="\/(?:en|cs)\//g, ' href="/');
        const normalizedHydrated = hydratedHtml.replace(
          /\shref="\/(?:en|cs)\//g,
          ' href="/'
        );

        assert.equal(
          unwrapFacade,
          normalizedHydrated,
          `${locale}: SSR facade must match WatchlistWorkspace empty state markup identically for CLS 0.000`
        );
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('detects valid quick-add button indices and ignores links or invalid attributes', () => {
    assert.equal(detectWatchlistQuickAddIndex(null), null);
    assert.equal(
      detectWatchlistQuickAddIndex(
        createMockElement({
          'data-watchlist-quick-add-index': '0',
        }) as unknown as EventTarget
      ),
      0
    );
    assert.equal(
      detectWatchlistQuickAddIndex(
        createMockElement({
          'data-watchlist-quick-add-index': '2',
        }) as unknown as EventTarget
      ),
      2
    );
    // Nested child inside button resolves via .closest().
    const parentBtn = createMockElement({
      'data-watchlist-quick-add-index': '1',
    });
    const childSpan = createMockElement({}, parentBtn);
    assert.equal(
      detectWatchlistQuickAddIndex(childSpan as unknown as EventTarget),
      1
    );

    // Out-of-range, malformed, or link targets return null.
    for (const bad of ['-1', '3', '99', '01', 'abc', '']) {
      assert.equal(
        detectWatchlistQuickAddIndex(
          createMockElement({
            'data-watchlist-quick-add-index': bad,
          }) as unknown as EventTarget
        ),
        null
      );
    }
    assert.equal(
      detectWatchlistQuickAddIndex(
        createMockElement({ href: '/inspect' }) as unknown as EventTarget
      ),
      null
    );
  });

  it('captures facade quick-add interactions without dropping taps and replays cleanly', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners: winListeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const container = createMockElement();
      const quickBtn = createMockElement({
        'data-watchlist-quick-add-index': '1',
      });
      const navLink = createMockElement({ href: '/smartphones' });
      const pending = createEmptyPendingWatchlistInteraction();

      let preloads = 0;
      let mounts = 0;
      const pointerStates: boolean[] = [];

      const stop = observeWatchlistFacadeInteraction(
        container as unknown as HTMLElement,
        {
          pending,
          onPreload: () => {
            preloads += 1;
          },
          onMount: () => {
            mounts += 1;
          },
          onPointerDownChange: (active) => {
            pointerStates.push(active);
          },
        }
      );

      // Navigation link pointerdown/click does not trigger preload or mount.
      container.dispatch('pointerdown', { target: navLink });
      container.dispatch('click', { target: navLink });
      assert.equal(preloads, 0);
      assert.equal(mounts, 0);
      assert.deepEqual(pointerStates, []);

      // Pointerdown + focusin on quick-add button preloads without unmounting mid-tap.
      container.dispatch('pointerdown', { target: quickBtn });
      container.dispatch('focusin', { target: quickBtn });
      assert.equal(preloads, 2);
      assert.equal(mounts, 0);
      assert.deepEqual(pointerStates, [true]);
      assert.equal(pending.focusQuickAddIndex, 1);

      // Click captures quickAddIndex, releases pointerdown, and requests mount.
      container.dispatch('click', { target: quickBtn });
      assert.equal(mounts, 1);
      assert.equal(pending.quickAddIndex, 1);
      assert.deepEqual(pointerStates, [true, false]);

      // Replay clicks the corresponding hydrated button and clears pending state.
      const hydratedButtons = [
        createMockElement({ 'data-slot': 'button' }),
        createMockElement({ 'data-slot': 'button' }),
        createMockElement({ 'data-slot': 'button' }),
      ];
      const hydratedContainer = {
        isConnected: true,
        querySelectorAll: () =>
          hydratedButtons.map((btn) => ({ nextElementSibling: btn })),
      };
      replayPendingWatchlistInteraction(
        hydratedContainer as unknown as HTMLElement,
        pending
      );
      assert.equal(hydratedButtons[0]!.clicked, 0);
      assert.equal(hydratedButtons[1]!.clicked, 1);
      assert.equal(hydratedButtons[2]!.clicked, 0);
      assert.equal(pending.quickAddIndex, null);
      assert.equal(pending.focusQuickAddIndex, null);

      // Cleanup detaches all listeners cleanly and is idempotent.
      stop();
      stop();
      assert.equal(winListeners.get('pointerup')?.size ?? 0, 0);
      assert.equal(winListeners.get('pointercancel')?.size ?? 0, 0);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('restores lost keyboard focus on commit without stealing active focus', () => {
    const originalDoc = globalThis.document;
    const bodyEl = { isConnected: true };
    const otherControl = { isConnected: true };
    const hydratedBtn = createMockElement({ 'data-slot': 'button' });
    const hydratedContainer = {
      isConnected: true,
      querySelectorAll: () => [{ nextElementSibling: hydratedBtn }],
    };

    try {
      (
        globalThis as unknown as { document: Record<string, unknown> }
      ).document = {
        body: bodyEl,
        documentElement: {},
        activeElement: bodyEl,
      };
      const pendingLost = { quickAddIndex: null, focusQuickAddIndex: 0 };
      replayPendingWatchlistInteraction(
        hydratedContainer as unknown as HTMLElement,
        pendingLost
      );
      assert.equal(hydratedBtn.focused, 1);

      // Active focus on another connected element must not be stolen.
      (
        globalThis as unknown as { document: Record<string, unknown> }
      ).document = {
        body: bodyEl,
        documentElement: {},
        activeElement: otherControl,
      };
      const pendingKeep = { quickAddIndex: null, focusQuickAddIndex: 0 };
      replayPendingWatchlistInteraction(
        hydratedContainer as unknown as HTMLElement,
        pendingKeep
      );
      assert.equal(hydratedBtn.focused, 1);
    } finally {
      (globalThis as unknown as { document: typeof originalDoc }).document =
        originalDoc;
    }
  });

  it('handles beforeprint and cross-tab storage mount triggers cleanly', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let printMounts = 0;
      const stopPrint = observeBeforePrintMount(() => {
        printMounts += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);
      for (const listener of [...(listeners.get('beforeprint') ?? [])]) {
        listener({} as Event);
      }
      assert.equal(printMounts, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      stopPrint();

      let storageMounts = 0;
      const stopStorage = observeWatchlistStorageMount(() => {
        storageMounts += 1;
      });
      assert.equal(listeners.get('storage')?.size, 1);
      // Unrelated storage key does not trigger mount.
      for (const listener of [...(listeners.get('storage') ?? [])]) {
        listener({ key: 'unrelated_key' } as unknown as Event);
      }
      assert.equal(storageMounts, 0);
      assert.equal(listeners.get('storage')?.size, 1);

      // Watchlist storage key triggers mount once and detaches.
      for (const listener of [...(listeners.get('storage') ?? [])]) {
        listener({ key: 'rate_price_watchlist_v1' } as unknown as Event);
      }
      assert.equal(storageMounts, 1);
      assert.equal(listeners.get('storage')?.size, 0);
      stopStorage();
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('enforces zero em/en-dashes, 5-star ratings only, zero object-cover, and zero hardcoded hex colors across touched files', () => {
    for (const [label, src, isSource] of [
      ['LazyWatchlistWorkspace.tsx', lazyLoaderSrc, true],
      ['watchlist/page.tsx', watchlistPageSrc, true],
      ['WatchlistComboOptimizer.tsx', comboOptimizerSrc, true],
      ['lazy-watchlist-workspace.test.ts', selfSrc, false],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      if (isSource) {
        assert.doesNotMatch(
          src,
          /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])|\bout of 10\b|thang 10/i,
          `${label} must keep 5-star ratings only`
        );
        const codeOnly = src
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        assert.doesNotMatch(
          codeOnly,
          /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
          `${label} must contain zero hardcoded hex colors`
        );
        assert.doesNotMatch(
          src,
          /object-cover/,
          `${label} must not use object-cover`
        );
      }
    }
  });
});
