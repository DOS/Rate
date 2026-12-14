import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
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
import WatchlistWorkspace, {
  hasWatchlistComboQueryParams,
  observeWatchlistComboViewportMount,
  WATCHLIST_COMBO_OBSERVER_OPTIONS,
} from '../WatchlistWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const workspacePath = join(here, '..', 'WatchlistWorkspace.tsx');
const testFilePath = fileURLToPath(import.meta.url);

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
    avg_rating: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 8.8,
    review_count: 14,
    merchant_count: 3,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    specifications: {},
    metadata: { category_slug: categorySlug },
  } as unknown as MasterProduct;
}

interface MockObserverRecord {
  readonly callback: IntersectionObserverCallback;
  readonly options: IntersectionObserverInit | undefined;
  observedNodes: Element[];
  disconnectCalls: number;
}

function createFakeElement(): Element {
  return {} as Element;
}

function createMockIntersectionObserver(options?: {
  readonly onObserve?: (
    target: Element,
    callback: IntersectionObserverCallback,
    instance: IntersectionObserver
  ) => void;
}) {
  const records: MockObserverRecord[] = [];

  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin: string;
    readonly scrollMargin = '0px';
    readonly thresholds = [0];
    private readonly record: MockObserverRecord;

    constructor(
      callback: IntersectionObserverCallback,
      init?: IntersectionObserverInit
    ) {
      this.rootMargin = init?.rootMargin ?? '0px';
      this.record = {
        callback,
        options: init,
        observedNodes: [],
        disconnectCalls: 0,
      };
      records.push(this.record);
    }

    observe(target: Element): void {
      this.record.observedNodes.push(target);
      options?.onObserve?.(target, this.record.callback, this);
    }

    unobserve(): void {}

    disconnect(): void {
      this.record.disconnectCalls += 1;
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  return {
    MockIntersectionObserver:
      MockIntersectionObserver as unknown as typeof IntersectionObserver,
    records,
  };
}

function createMockWindow(search = '') {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    location: { search },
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

describe('WatchlistWorkspace lazy WatchlistComboOptimizer code-splitting (DOS/Rate#3949)', () => {
  const workspaceSrc = readFileSync(workspacePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('has zero static value import of WatchlistComboOptimizer in WatchlistWorkspace.tsx', () => {
    assert.doesNotMatch(
      workspaceSrc,
      /^\s*import\s+(?!type\b)[^;]*?from\s+['"](?:\.\/|@\/components\/watchlist\/)WatchlistComboOptimizer(?:\.tsx)?['"]/m,
      'WatchlistWorkspace.tsx must not statically value-import WatchlistComboOptimizer'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /^\s*import\s+['"](?:\.\/|@\/components\/watchlist\/)WatchlistComboOptimizer(?:\.tsx)?['"]/m,
      'WatchlistWorkspace.tsx must not side-effect import WatchlistComboOptimizer'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /<WatchlistComboOptimizer\b/,
      'WatchlistWorkspace.tsx must render LazyWatchlistComboOptimizer instead of eager WatchlistComboOptimizer'
    );
    assert.match(
      workspaceSrc,
      /import\s+type\s*\{[\s\S]*?\bComboCartApiPayload\b[\s\S]*?\bComboCartQueryState\b[\s\S]*?\}\s*from\s+['"]\.\/WatchlistComboOptimizer['"]/,
      'WatchlistWorkspace.tsx should retain type-only imports from ./WatchlistComboOptimizer'
    );
    assert.match(
      workspaceSrc,
      /React\.lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/WatchlistComboOptimizer['"]\)\s*\)/,
      'WatchlistWorkspace.tsx must code-split WatchlistComboOptimizer via React.lazy'
    );
    assert.match(
      workspaceSrc,
      /<Suspense\s+fallback=\{COMBO_OPTIMIZER_FALLBACK\}>/,
      'WatchlistWorkspace.tsx must wrap LazyWatchlistComboOptimizer in Suspense with an accessible fallback'
    );
    assert.match(
      workspaceSrc,
      /<Suspense\s+fallback=\{null\}>\s*<WatchlistComboUrlMountWatcher\b/,
      'WatchlistWorkspace.tsx must watch soft-navigated combo query params inside Suspense fallback={null}'
    );
    assert.match(
      workspaceSrc,
      /<LazyWatchlistComboOptimizer[\s\S]*?isComboEligibleWatchlistItem[\s\S]*?isComboEligibleCatalogProduct/,
      'WatchlistWorkspace.tsx must keep combo eligibility filters wired into LazyWatchlistComboOptimizer'
    );
    assert.equal(WATCHLIST_COMBO_OBSERVER_OPTIONS.rootMargin, '400px 0px');
  });

  it('renders cleanly across vi, en, and cs locales with 5-star ratings, accessible placeholder, and priority ordering', () => {
    const catalog: MasterProduct[] = [
      makeCatalogProduct('1', 'phone-1', 'Phone 1', 'smartphones', 15_000_000),
      makeCatalogProduct('2', 'laptop-1', 'Laptop 1', 'laptops', 22_000_000),
    ];

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const messages = pickClientMessages(localeCatalogs[locale], 'watchlist');
      const emptyTitle = (
        localeCatalogs[locale] as { watchlist: { emptyTitle: string } }
      ).watchlist.emptyTitle;

      const defaultElement = React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(WatchlistWorkspace, {
            catalogProducts: catalog,
            locale,
            initialItems: [],
          })
        )
      );

      const defaultMarkup = renderToStaticMarkup(defaultElement);
      const defaultHydratable = renderToString(defaultElement);

      assert.ok(
        defaultHydratable.includes(
          'data-lazy-section="watchlist-combo-optimizer"'
        ),
        `${locale}: renderToString must emit lazy combo placeholder`
      );
      assert.match(
        defaultMarkup,
        /<div[^>]*aria-busy="true"[^>]*data-testid="watchlist-combo-optimizer"[^>]*data-lazy-section="watchlist-combo-optimizer"[^>]*>/,
        `${locale}: default SSR must emit accessible aria-busy placeholder`
      );
      assert.match(
        defaultMarkup,
        /min-h-\[260px\]/,
        `${locale}: placeholder must reserve min-height to prevent CLS`
      );

      // Default order: primary watchlist empty state comes before combo placeholder
      const emptyIdx = defaultMarkup.indexOf(emptyTitle);
      const comboIdx = defaultMarkup.indexOf(
        'data-testid="watchlist-combo-optimizer"'
      );
      assert.ok(emptyIdx > 0 && comboIdx > emptyIdx);

      // 5-star ratings preserved and buyer stars appear before expert stars; zero /10
      const buyerIdx = defaultMarkup.indexOf('class="rate-stars');
      const expertIdx = defaultMarkup.indexOf('class="rate-expert-stars');
      assert.ok(
        buyerIdx > 0 && expertIdx > buyerIdx,
        `${locale}: buyer 5-star rating must render before expert 5-star rating`
      );
      assert.doesNotMatch(
        defaultMarkup,
        /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/,
        `${locale}: rendered watchlist must never contain /10 ratings`
      );
      assert.doesNotMatch(
        defaultMarkup,
        /[\u2013\u2014]/,
        `${locale}: rendered watchlist must not contain em-dashes or en-dashes`
      );

      // Prioritized shared combo URL (>= 2 slugs): Suspense fallback renders BEFORE empty state
      const prioritizedMarkup = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(WatchlistWorkspace, {
              catalogProducts: catalog,
              locale,
              initialItems: [],
              initialComboSlugs: ['phone-1', 'laptop-1'],
            })
          )
        )
      );
      const prioEmptyIdx = prioritizedMarkup.indexOf(emptyTitle);
      const prioComboIdx = prioritizedMarkup.indexOf(
        'data-testid="watchlist-combo-optimizer"'
      );
      assert.ok(prioComboIdx > 0 && prioEmptyIdx > prioComboIdx);
      assert.ok(
        prioritizedMarkup.includes(
          'data-lazy-section="watchlist-combo-optimizer"'
        )
      );
      assert.doesNotMatch(prioritizedMarkup, /[\u2013\u2014]/);
    }
  });

  it('detects combo optimizer query parameters accurately', () => {
    assert.equal(hasWatchlistComboQueryParams(''), false);
    assert.equal(
      hasWatchlistComboQueryParams('?add=phone-1&target=10000000'),
      false
    );
    assert.equal(hasWatchlistComboQueryParams('?unsub=v1.abc.def'), false);
    assert.equal(hasWatchlistComboQueryParams('?items=phone-1,laptop-1'), true);
    assert.equal(hasWatchlistComboQueryParams('items=phone-1,laptop-1'), true);
    assert.equal(hasWatchlistComboQueryParams('?officialOnly=1'), true);
    assert.equal(hasWatchlistComboQueryParams('?minTrust=85'), true);
    assert.equal(hasWatchlistComboQueryParams('?maxStores=2'), true);
    assert.equal(hasWatchlistComboQueryParams('?shippingVnd=30000'), true);
  });

  it('defers mounting until viewport intersection within 400px rootMargin and cleans up once', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const sentinel = createFakeElement();
      let mountCount = 0;
      const cleanup = observeWatchlistComboViewportMount(sentinel, () => {
        mountCount += 1;
      });

      assert.equal(mountCount, 0);
      assert.equal(records.length, 1);
      const record = records[0]!;
      assert.equal(record.options?.rootMargin, '400px 0px');
      assert.deepEqual(record.observedNodes, [sentinel]);
      assert.equal(listeners.get('beforeprint')?.size, 1);

      // Non-intersecting entry keeps chunk unmounted
      record.callback(
        [
          {
            isIntersecting: false,
            intersectionRatio: 0,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(mountCount, 0);
      assert.equal(record.disconnectCalls, 0);

      // Intersecting entry triggers mount once and cleans up observer + listener
      record.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 0.1,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(mountCount, 1);
      assert.equal(record.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);

      // Duplicate callbacks and unmount cleanup are idempotent
      record.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 1,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      cleanup();
      assert.equal(mountCount, 1);
      assert.equal(record.disconnectCalls, 1);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('mounts immediately when shared combo query params are present without registering an observer', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow(
      '?items=phone-1,laptop-1'
    );
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        }
      );
      assert.equal(mountCount, 1);
      assert.equal(records.length, 0);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
      cleanup();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('disconnects observer and suppresses late callbacks on unmount before intersection', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        }
      );
      const record = records[0]!;
      assert.equal(listeners.get('beforeprint')?.size, 1);

      cleanup();
      assert.equal(record.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);

      record.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 0.5,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(mountCount, 0);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('mounts immediately when IntersectionObserver is unavailable, throws, or sentinel is null', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow } = createMockWindow('');

    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      (
        globalThis as unknown as {
          IntersectionObserver: typeof IntersectionObserver | undefined;
        }
      ).IntersectionObserver = undefined;

      let missingIoMounts = 0;
      const cleanupMissing = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          missingIoMounts += 1;
        }
      );
      assert.equal(missingIoMounts, 1);
      cleanupMissing();

      globalThis.IntersectionObserver = class ThrowingObserver {
        constructor() {
          throw new Error('Observer unavailable');
        }
      } as unknown as typeof IntersectionObserver;

      let ctorThrowMounts = 0;
      const cleanupCtor = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          ctorThrowMounts += 1;
        }
      );
      assert.equal(ctorThrowMounts, 1);
      cleanupCtor();

      const { MockIntersectionObserver, records } =
        createMockIntersectionObserver({
          onObserve() {
            throw new Error('Observe failed');
          },
        });
      globalThis.IntersectionObserver = MockIntersectionObserver;

      let observeThrowMounts = 0;
      const cleanupObserve = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          observeThrowMounts += 1;
        }
      );
      assert.equal(observeThrowMounts, 1);
      assert.equal(records[0]!.disconnectCalls, 1);
      cleanupObserve();

      let nullNodeMounts = 0;
      const cleanupNull = observeWatchlistComboViewportMount(null, () => {
        nullNodeMounts += 1;
      });
      assert.equal(nullNodeMounts, 1);
      cleanupNull();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('mounts before printing when beforeprint fires at y=0 and removes listener', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        }
      );

      const beforePrintSet = listeners.get('beforeprint');
      assert.equal(beforePrintSet?.size, 1);

      for (const listener of [...(beforePrintSet ?? [])]) {
        listener({} as Event);
      }

      assert.equal(mountCount, 1);
      assert.equal(records[0]!.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);

      cleanup();
      assert.equal(records[0]!.disconnectCalls, 1);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('survives hostile globals (throwing location, addEventListener, disconnect, and synchronous ctor callback)', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      // 1. Throwing window.location getter and throwing window.addEventListener still clean up observer
      const { MockIntersectionObserver, records } =
        createMockIntersectionObserver();
      globalThis.IntersectionObserver = MockIntersectionObserver;
      (globalThis as unknown as { window: Record<string, unknown> }).window = {
        get location() {
          throw new Error('Blocked location');
        },
        addEventListener() {
          throw new Error('Blocked addEventListener');
        },
        removeEventListener() {},
      };

      let mounts1 = 0;
      const cleanup1 = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          mounts1 += 1;
        }
      );
      assert.equal(mounts1, 0);
      assert.equal(records.length, 1);
      cleanup1();
      assert.equal(records[0]!.disconnectCalls, 1);

      // 2. Throwing observer.disconnect() still removes the beforeprint listener
      const { mockWindow, listeners } = createMockWindow('');
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;
      class ThrowingDisconnectObserver {
        observe() {}
        unobserve() {}
        disconnect() {
          throw new Error('disconnect failed');
        }
        takeRecords() {
          return [];
        }
      }
      globalThis.IntersectionObserver =
        ThrowingDisconnectObserver as unknown as typeof IntersectionObserver;

      const cleanup2 = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {}
      );
      assert.equal(listeners.get('beforeprint')?.size, 1);
      assert.doesNotThrow(() => cleanup2());
      assert.equal(listeners.get('beforeprint')?.size, 0);

      // 3. Synchronous callback inside constructor does not call observe() after settling
      let observeCalledAfterSyncTrigger = false;
      class SyncCallbackObserver {
        constructor(callback: IntersectionObserverCallback) {
          callback(
            [
              {
                isIntersecting: true,
                intersectionRatio: 1,
              } as IntersectionObserverEntry,
            ],
            this as unknown as IntersectionObserver
          );
        }
        observe() {
          observeCalledAfterSyncTrigger = true;
        }
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      globalThis.IntersectionObserver =
        SyncCallbackObserver as unknown as typeof IntersectionObserver;

      let mounts3 = 0;
      const cleanup3 = observeWatchlistComboViewportMount(
        createFakeElement(),
        () => {
          mounts3 += 1;
        }
      );
      assert.equal(mounts3, 1);
      assert.equal(observeCalledAfterSyncTrigger, false);
      cleanup3();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('contains zero em-dashes or en-dashes in WatchlistWorkspace.tsx and this test', () => {
    for (const [label, src] of [
      ['WatchlistWorkspace.tsx', workspaceSrc],
      ['lazy-watchlist-combo-optimizer.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
