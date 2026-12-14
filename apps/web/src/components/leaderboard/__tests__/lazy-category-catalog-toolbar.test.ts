import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import type { CatalogToolbarRow } from '@/lib/catalog-toolbar-row';
import LazyCategoryCatalogToolbar, {
  createEmptyPendingToolbarInteraction,
  detectToolbarFocusTarget,
  observeBeforePrintMount,
  observeFacadeInteraction,
  replayPendingToolbarInteraction,
} from '../LazyCategoryCatalogToolbar';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const lazyLoaderPath = join(
  webSrcDir,
  'components/leaderboard/LazyCategoryCatalogToolbar.tsx'
);
const toolbarPath = join(
  webSrcDir,
  'components/leaderboard/CategoryCatalogToolbar.tsx'
);
const catalogPagePath = join(webSrcDir, 'app/[locale]/smartphones/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const SAMPLE_PRODUCTS: readonly CatalogToolbarRow[] = [
  {
    slug: 'iphone-16-pro-max-256gb',
    item_slug: 'iphone-16-pro-max',
    name: 'Apple iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    min_price: 29_990_000,
    max_price: 34_490_000,
    merchant_count: 8,
    rating_score: 4.8,
    total_reviews: 420,
    expert_rating: 9.2,
  } as unknown as CatalogToolbarRow,
  {
    slug: 'galaxy-s25-ultra-256gb',
    item_slug: 'galaxy-s25-ultra',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    min_price: 28_490_000,
    max_price: 33_990_000,
    merchant_count: 6,
    rating_score: 4.7,
    total_reviews: 310,
    expert_rating: 9.0,
  } as unknown as CatalogToolbarRow,
];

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

function createFakeSelect(optionValues: readonly string[], initial: string) {
  const dispatched: string[] = [];
  let currentValue = initial;
  const select = {
    options: optionValues.map((value) => ({ value })),
    get value() {
      return currentValue;
    },
    set value(next: string) {
      currentValue = next;
    },
    dispatchEvent(event: Event) {
      dispatched.push(event.type);
      return true;
    },
    focused: false,
    focus() {
      this.focused = true;
    },
  };
  return { select, dispatched };
}

describe('LazyCategoryCatalogToolbar code-splitting (DOS/Rate#3947)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const toolbarSrc = readFileSync(toolbarPath, 'utf8');
  const catalogPageSrc = readFileSync(catalogPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static CategoryCatalogToolbar import from smartphones/page.tsx and mounts LazyCategoryCatalogToolbar', () => {
    assert.doesNotMatch(
      catalogPageSrc,
      /import\s+[^;]*from\s+['"]@\/components\/leaderboard\/CategoryCatalogToolbar['"]/,
      'smartphones/page.tsx must not statically import CategoryCatalogToolbar'
    );
    assert.doesNotMatch(
      catalogPageSrc,
      /next\/dynamic[\s\S]*CategoryCatalogToolbar/,
      'smartphones/page.tsx must not wrap CategoryCatalogToolbar in next/dynamic'
    );
    assert.match(
      catalogPageSrc,
      /import\s+LazyCategoryCatalogToolbar\s+from\s+['"]@\/components\/leaderboard\/LazyCategoryCatalogToolbar['"]/,
      'smartphones/page.tsx must import LazyCategoryCatalogToolbar'
    );
    assert.match(
      catalogPageSrc,
      /<LazyCategoryCatalogToolbar\b/,
      'smartphones/page.tsx must render <LazyCategoryCatalogToolbar>'
    );
    assert.doesNotMatch(
      catalogPageSrc,
      /<CategoryCatalogToolbar\b/,
      'smartphones/page.tsx must not render eager <CategoryCatalogToolbar>'
    );
  });

  it('keeps LazyCategoryCatalogToolbar ultra-thin with React-only runtime imports and React.lazy split', () => {
    assert.match(
      lazyLoaderSrc,
      /^['"]use client['"];/,
      'LazyCategoryCatalogToolbar.tsx must be a client component'
    );
    assert.match(
      lazyLoaderSrc,
      /import\(\s*['"]@\/components\/leaderboard\/CategoryCatalogToolbar['"]\s*\)/,
      'LazyCategoryCatalogToolbar.tsx must dynamically import CategoryCatalogToolbar'
    );
    assert.match(
      lazyLoaderSrc,
      /React\.lazy\(/,
      'LazyCategoryCatalogToolbar.tsx must use React.lazy'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyCategoryCatalogToolbar.tsx must not import next/dynamic'
    );

    // Every runtime static import in LazyCategoryCatalogToolbar.tsx must be from 'react'.
    const runtimeImports = [
      ...lazyLoaderSrc.matchAll(
        /^import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyCategoryCatalogToolbar.tsx must only have react as a static runtime import'
    );
  });

  it('preserves named helper exports on CategoryCatalogToolbar.tsx', () => {
    for (const exportName of [
      'lookupCatalogOwnSlug',
      'isValidCatalogVersusPair',
      'sanitizeCatalogToolbarText',
      'sanitizeCatalogPriceVnd',
      'buildCatalogItemSlugMap',
      'resolveCatalogCsvCurrencyMode',
      'buildCatalogCsvHeaders',
      'buildCatalogCsvRow',
      'buildCatalogJsonProductEntry',
      'buildCatalogMarkdown',
    ]) {
      assert.match(
        toolbarSrc,
        new RegExp(`export\\s+function\\s+${exportName}\\b`),
        `CategoryCatalogToolbar.tsx must preserve named export ${exportName}`
      );
    }
  });

  it('renders SSR-parity facade children and default aria-busy placeholder cleanly during SSR', () => {
    const facade = React.createElement(
      'div',
      { className: 'rate-catalog-toolbar' },
      React.createElement(
        'a',
        { href: '/compare/a-vs-b', 'data-testid': 'catalog-1v1-go-btn' },
        'Compare'
      )
    );
    const withFacade = renderToStaticMarkup(
      React.createElement(
        LazyCategoryCatalogToolbar,
        {
          categorySlug: 'smartphones',
          categoryTitle: 'Smartphones',
          products: SAMPLE_PRODUCTS,
        },
        facade
      )
    );
    assert.equal(
      withFacade,
      '<div data-lazy-section="category-catalog-toolbar"><div class="rate-catalog-toolbar"><a href="/compare/a-vs-b" data-testid="catalog-1v1-go-btn">Compare</a></div></div>'
    );

    const defaultFallbackStatic = renderToStaticMarkup(
      React.createElement(LazyCategoryCatalogToolbar, {
        categorySlug: 'smartphones',
        categoryTitle: 'Smartphones',
        products: SAMPLE_PRODUCTS,
      })
    );
    assert.equal(
      defaultFallbackStatic,
      '<div data-lazy-section="category-catalog-toolbar"><div class="rate-catalog-toolbar mb-[16px] min-h-[66px]" aria-busy="true"></div></div>'
    );

    const defaultFallbackSsr = renderToString(
      React.createElement(LazyCategoryCatalogToolbar, {
        categorySlug: 'smartphones',
        categoryTitle: 'Smartphones',
        products: SAMPLE_PRODUCTS,
      })
    );
    assert.match(
      defaultFallbackSsr,
      /^<div data-lazy-section="category-catalog-toolbar"><div class="rate-catalog-toolbar mb-\[16px\] min-h-\[66px\]" aria-busy="true"><\/div><\/div>$/
    );
  });

  it('collapses cleanly to null during SSR when products array is empty', () => {
    const html = renderToStaticMarkup(
      React.createElement(LazyCategoryCatalogToolbar, {
        categorySlug: 'smartphones',
        categoryTitle: 'Smartphones',
        products: [],
      })
    );
    assert.equal(html, '');
  });

  it('mounts once on beforeprint and cleans up listeners idempotently', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeBeforePrintMount(() => {
        mountCount += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);

      for (const listener of [...(listeners.get('beforeprint') ?? [])]) {
        listener({} as Event);
      }
      assert.equal(mountCount, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);

      cleanup();
      assert.equal(mountCount, 1);

      // Cleanup before event prevents late firing.
      let canceledMountCount = 0;
      const cancelBeforeFire = observeBeforePrintMount(() => {
        canceledMountCount += 1;
      });
      assert.equal(listeners.get('beforeprint')?.size, 1);
      cancelBeforeFire();
      assert.equal(listeners.get('beforeprint')?.size, 0);
      assert.equal(canceledMountCount, 0);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('handles missing or throwing window cleanly in observeBeforePrintMount', () => {
    const originalWindow = globalThis.window;
    try {
      (globalThis as unknown as { window: undefined }).window = undefined;
      let calls = 0;
      const noopCleanup = observeBeforePrintMount(() => {
        calls += 1;
      });
      noopCleanup();
      assert.equal(calls, 0);

      (
        globalThis as unknown as {
          window: { addEventListener: () => never };
        }
      ).window = {
        addEventListener() {
          throw new Error('Blocked');
        },
      };
      const throwingCleanup = observeBeforePrintMount(() => {
        calls += 1;
      });
      throwingCleanup();
      assert.equal(calls, 0);
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('detects facade focus targets cleanly', () => {
    const makeEl = (attrs: Record<string, string>, matchSelector?: string) =>
      ({
        getAttribute(name: string) {
          return attrs[name] ?? null;
        },
        closest(selector: string) {
          return selector === matchSelector ? {} : null;
        },
      }) as unknown as EventTarget;

    assert.equal(
      detectToolbarFocusTarget(makeEl({ 'data-catalog-select': 'a' })),
      'select-a'
    );
    assert.equal(
      detectToolbarFocusTarget(makeEl({ 'data-catalog-select': 'b' })),
      'select-b'
    );
    assert.equal(
      detectToolbarFocusTarget(makeEl({ 'data-testid': 'catalog-1v1-go-btn' })),
      'go-btn'
    );
    assert.equal(
      detectToolbarFocusTarget(makeEl({}, 'details.rate-export-menu summary')),
      'export-summary'
    );
    assert.equal(detectToolbarFocusTarget(null), null);
  });

  it('replays pending export open, A/B select changes, and lost focus onto committed DOM', async () => {
    const selectA = createFakeSelect(
      ['iphone-16-pro-max-256gb', 'galaxy-s25-ultra-256gb'],
      'iphone-16-pro-max-256gb'
    );
    const selectB = createFakeSelect(
      ['galaxy-s25-ultra-256gb', 'xiaomi-15-ultra-256gb'],
      'galaxy-s25-ultra-256gb'
    );
    const details = { open: false };
    const summaryEl = {
      focused: false,
      focus() {
        this.focused = true;
      },
    };

    const fakeContainer = {
      querySelectorAll(selector: string) {
        return selector === 'select' ? [selectA.select, selectB.select] : [];
      },
      querySelector(selector: string) {
        if (selector === 'details.rate-export-menu') return details;
        if (selector === 'details.rate-export-menu summary') return summaryEl;
        return null;
      },
      contains() {
        return false;
      },
    } as unknown as HTMLElement;

    const originalDocument = globalThis.document;
    const fakeBody = {};
    (
      globalThis as unknown as {
        document: {
          activeElement: unknown;
          body: unknown;
          documentElement: unknown;
        };
      }
    ).document = {
      activeElement: fakeBody,
      body: fakeBody,
      documentElement: {},
    };

    try {
      const pending = createEmptyPendingToolbarInteraction();
      pending.exportMenuOpen = true;
      pending.selectA = 'galaxy-s25-ultra-256gb';
      pending.selectB = 'xiaomi-15-ultra-256gb';
      pending.focusTarget = 'export-summary';

      const cancelDeferred = replayPendingToolbarInteraction(
        fakeContainer,
        pending
      );

      // Pending record is immediately cleared for idempotency.
      assert.deepEqual(pending, createEmptyPendingToolbarInteraction());
      assert.equal(details.open, true);
      assert.equal(selectA.select.value, 'galaxy-s25-ultra-256gb');
      assert.deepEqual(selectA.dispatched, ['change']);
      assert.equal(summaryEl.focused, true);

      // Select B applies on macrotask after Select A when both changed.
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(selectB.select.value, 'xiaomi-15-ultra-256gb');
      assert.deepEqual(selectB.dispatched, ['change']);
      cancelDeferred();

      // Does not steal focus when visitor moved focus to an external interactive control.
      const externalInput = {};
      (
        globalThis as unknown as {
          document: {
            activeElement: unknown;
            body: unknown;
            documentElement: unknown;
          };
        }
      ).document.activeElement = externalInput;
      summaryEl.focused = false;
      const externalFocusPending = createEmptyPendingToolbarInteraction();
      externalFocusPending.focusTarget = 'export-summary';
      replayPendingToolbarInteraction(fakeContainer, externalFocusPending);
      assert.equal(
        summaryEl.focused,
        false,
        'Must never hijack focus from an active element outside the toolbar'
      );

      // Ignores detached containers (isConnected === false) and unknown option values.
      const detachedContainer = {
        ...fakeContainer,
        isConnected: false,
      } as unknown as HTMLElement;
      details.open = false;
      const detachedPending = createEmptyPendingToolbarInteraction();
      detachedPending.exportMenuOpen = true;
      replayPendingToolbarInteraction(detachedContainer, detachedPending);
      assert.equal(details.open, false);

      const invalidPending = createEmptyPendingToolbarInteraction();
      invalidPending.selectA = 'non-existent-slug';
      replayPendingToolbarInteraction(fakeContainer, invalidPending);
      assert.equal(selectA.select.value, 'galaxy-s25-ultra-256gb');
      replayPendingToolbarInteraction(null, invalidPending);

      // Canceling deferred replay before macrotask prevents stale selectB dispatch.
      selectA.select.value = 'iphone-16-pro-max-256gb';
      selectB.select.value = 'galaxy-s25-ultra-256gb';
      selectB.dispatched.length = 0;
      const cancelPending = createEmptyPendingToolbarInteraction();
      cancelPending.selectA = 'galaxy-s25-ultra-256gb';
      cancelPending.selectB = 'xiaomi-15-ultra-256gb';
      const cancel = replayPendingToolbarInteraction(
        fakeContainer,
        cancelPending
      );
      cancel();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(selectB.select.value, 'galaxy-s25-ultra-256gb');
      assert.deepEqual(selectB.dispatched, []);
    } finally {
      (
        globalThis as unknown as { document: typeof originalDocument }
      ).document = originalDocument;
    }
  });

  it('observes facade interactions, prevents mid-press unmount, clears stale state, and detaches cleanly', () => {
    const originalWindow = globalThis.window;
    const { mockWindow, listeners: windowListeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    const listeners = new Map<string, Set<EventListener>>();
    const externalNode = {} as Node;
    const fakeContainer = {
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
      contains(node: Node | null) {
        return node !== externalNode;
      },
    } as unknown as HTMLElement;

    const dispatch = (type: string, event: unknown) => {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event as Event);
      }
    };

    try {
      const pending = createEmptyPendingToolbarInteraction();
      let preloads = 0;
      let mounts = 0;
      const cleanup = observeFacadeInteraction(fakeContainer, {
        pending,
        onPreload: () => {
          preloads += 1;
        },
        onMount: () => {
          mounts += 1;
        },
      });

      // pointerdown -> focusin -> click must NOT mount mid-press before click fires.
      dispatch('pointerenter', { pointerType: 'touch' });
      dispatch('pointerdown', { pointerType: 'touch' });
      dispatch('focusin', {
        target: {
          getAttribute: () => null,
          closest: (sel: string) =>
            sel === 'details.rate-export-menu summary' ? {} : null,
        },
      });
      assert.equal(preloads, 3);
      assert.equal(mounts, 0, 'focusin during pointerdown must preload only');
      assert.equal(pending.focusTarget, 'export-summary');

      // Click completes the tap, records exportMenuOpen, and triggers mount.
      const fakeDetails = { open: false };
      const fakeSummary = {
        closest: (sel: string) =>
          sel === 'details.rate-export-menu' ? fakeDetails : null,
      };
      dispatch('click', {
        target: {
          closest: (sel: string) =>
            sel === 'details.rate-export-menu summary' ? fakeSummary : null,
        },
      });
      assert.equal(pending.exportMenuOpen, true);
      assert.equal(mounts, 1);

      // Escape key clears pending exportMenuOpen.
      dispatch('keydown', { key: 'Escape' });
      assert.equal(pending.exportMenuOpen, false);
      assert.equal(mounts, 2);

      // Non-summary click outside export menu also clears pending exportMenuOpen.
      pending.exportMenuOpen = true;
      dispatch('click', {
        target: { closest: () => null },
      });
      assert.equal(pending.exportMenuOpen, false);

      // Mouse pointerenter mounts eagerly before click.
      dispatch('pointerenter', { pointerType: 'mouse' });
      assert.equal(mounts, 4);

      // Keyboard focusin (without active pointerdown) mounts and focusout outside clears focusTarget.
      dispatch('focusin', {
        target: {
          getAttribute: (name: string) =>
            name === 'data-catalog-select' ? 'a' : null,
          closest: () => null,
        },
      });
      assert.equal(pending.focusTarget, 'select-a');
      assert.equal(mounts, 5);

      dispatch('focusout', { relatedTarget: externalNode });
      assert.equal(pending.focusTarget, null);

      // Select A/B change events record chosen values and trigger mount.
      dispatch('change', {
        target: {
          getAttribute: (name: string) =>
            name === 'data-catalog-select' ? 'a' : null,
          value: 'galaxy-s25-ultra-256gb',
        },
      });
      dispatch('change', {
        target: {
          getAttribute: (name: string) =>
            name === 'data-catalog-select' ? 'b' : null,
          value: 'iphone-16-pro-max-256gb',
        },
      });
      assert.equal(pending.selectA, 'galaxy-s25-ultra-256gb');
      assert.equal(pending.selectB, 'iphone-16-pro-max-256gb');

      // Cleanup detaches both container and window listeners idempotently.
      cleanup();
      cleanup();
      for (const bucket of listeners.values()) {
        assert.equal(bucket.size, 0);
      }
      for (const bucket of windowListeners.values()) {
        assert.equal(bucket.size, 0);
      }
    } finally {
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('contains zero em-dashes or en-dashes in LazyCategoryCatalogToolbar, smartphones/page.tsx, and this test', () => {
    for (const [label, src] of [
      ['LazyCategoryCatalogToolbar.tsx', lazyLoaderSrc],
      ['smartphones/page.tsx', catalogPageSrc],
      ['lazy-category-catalog-toolbar.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
