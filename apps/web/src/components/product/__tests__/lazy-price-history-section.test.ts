import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import {
  LazyPriceHistorySection,
  observeViewportMount,
  PRICE_HISTORY_ANCHOR_HASHES,
  PRICE_HISTORY_OBSERVER_OPTIONS,
  scrollPriceHistoryAnchorIntoView,
} from '../LazyProductSectionLoaders';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const loadersPath = join(
  webSrcDir,
  'components/product/LazyProductSectionLoaders.tsx'
);
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const BASE_PRICE_HISTORY_PROPS = {
  productName: 'iPhone 16 Pro Max 256GB',
  categorySlug: 'smartphones',
  currency: 'VND',
  history: {
    points: [],
    byOffer: {},
    lowestEverPrice: 28_490_000,
    lowestEverDate: '2026-10-01',
    lowestEverMerchant: 'Apple Flagship Store',
    highestEverPrice: 34_990_000,
    currentMinPrice: 28_990_000,
    fakeDiscountCount: 0,
    genuineDealCount: 1,
  },
  radarSignal: null,
  offers: [],
};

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

function createMockWindow(initialHash = '') {
  const listeners = new Map<string, Set<EventListener>>();
  const location = { hash: initialHash };
  const mockWindow = {
    location,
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
    dispatch(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener({} as Event);
      }
    },
  };
  return { mockWindow, listeners, location };
}

describe('LazyPriceHistorySection viewport code-splitting (DOS/Rate#3948)', () => {
  const loadersSrc = readFileSync(loadersPath, 'utf8');
  const pdvPageSrc = readFileSync(pdvPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static PriceHistorySection import from smartphones/[slug]/page.tsx while preserving JSX and #pdv-price-history anchor', () => {
    assert.doesNotMatch(
      pdvPageSrc,
      /import\s+[^;]*from\s+['"]@\/components\/price-history\/PriceHistorySection['"]/,
      'smartphones/[slug]/page.tsx must not statically import PriceHistorySection'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /next\/dynamic[\s\S]*PriceHistorySection/,
      'smartphones/[slug]/page.tsx must not wrap PriceHistorySection in next/dynamic'
    );
    assert.match(
      pdvPageSrc,
      /import\s*\{[\s\S]*?\bLazyPriceHistorySection\s+as\s+PriceHistorySection\b[\s\S]*?\}\s*from\s*['"]@\/components\/product\/LazyProductSectionLoaders['"]/,
      'smartphones/[slug]/page.tsx must import LazyPriceHistorySection as PriceHistorySection'
    );
    assert.match(
      pdvPageSrc,
      /<PriceHistorySection\b/,
      'smartphones/[slug]/page.tsx must keep <PriceHistorySection> JSX tag for source guards'
    );
    assert.match(
      pdvPageSrc,
      /<div\s+id="pdv-price-history">/,
      'smartphones/[slug]/page.tsx must keep outer #pdv-price-history anchor at y=0'
    );
  });

  it('configures client React.lazy with 400px rootMargin, anchor hashes, and aria-busy placeholder', () => {
    assert.match(
      loadersSrc,
      /^['"]use client['"];/,
      'LazyProductSectionLoaders.tsx must be a client component'
    );
    assert.match(
      loadersSrc,
      /const\s+InnerPriceHistorySection\s*=\s*React\.lazy\(\s*\(\)\s*=>\s*import\(['"]@\/components\/price-history\/PriceHistorySection['"]\)\s*\)/,
      'InnerPriceHistorySection must use React.lazy dynamic import'
    );
    assert.doesNotMatch(
      loadersSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyProductSectionLoaders.tsx must not import next/dynamic'
    );
    assert.equal(PRICE_HISTORY_OBSERVER_OPTIONS.rootMargin, '400px 0px');
    assert.deepEqual(PRICE_HISTORY_ANCHOR_HASHES, [
      '#pdv-price-history',
      '#price-history-section',
    ]);
    assert.match(
      loadersSrc,
      /mb-\[32px\]\s+min-h-\[560px\]/,
      'Placeholder and Suspense fallback must mirror Card mb-[32px] and reserve height'
    );
  });

  it('renders the aria-busy placeholder cleanly during SSR without hydrating PriceHistorySection', () => {
    const staticHtml = renderToStaticMarkup(
      React.createElement(LazyPriceHistorySection, BASE_PRICE_HISTORY_PROPS)
    );
    assert.equal(
      staticHtml,
      '<div class="mb-[32px] min-h-[560px]" aria-busy="true" data-lazy-section="price-history"></div>'
    );

    const ssrHtml = renderToString(
      React.createElement(LazyPriceHistorySection, BASE_PRICE_HISTORY_PROPS)
    );
    assert.match(
      ssrHtml,
      /^<div class="mb-\[32px\] min-h-\[560px\]" aria-busy="true" data-lazy-section="price-history"><\/div>$/
    );
  });

  it('defers mounting at y=0 with unrelated hash and mounts once on intersection, cleaning up all listeners', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('#specs-section');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const sentinel = createFakeElement();
      let mountCount = 0;
      const cleanup = observeViewportMount(
        sentinel,
        () => {
          mountCount += 1;
        },
        PRICE_HISTORY_OBSERVER_OPTIONS,
        PRICE_HISTORY_ANCHOR_HASHES
      );

      assert.equal(records.length, 1);
      const record = records[0]!;
      assert.equal(record.options?.rootMargin, '400px 0px');
      assert.deepEqual(record.observedNodes, [sentinel]);
      assert.equal(mountCount, 0);
      assert.equal(listeners.get('beforeprint')?.size, 1);
      assert.equal(listeners.get('hashchange')?.size, 1);

      record.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 0.2,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );

      assert.equal(mountCount, 1);
      assert.equal(record.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      assert.equal(listeners.get('hashchange')?.size, 0);

      cleanup();
      assert.equal(mountCount, 1);
      assert.equal(record.disconnectCalls, 1);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('mounts immediately when initial window.location.hash targets #pdv-price-history or #price-history-section', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      for (const hash of PRICE_HISTORY_ANCHOR_HASHES) {
        const { mockWindow, listeners } = createMockWindow(hash);
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();

        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );

        assert.equal(
          mountCount,
          1,
          `Must mount immediately when initial hash is ${hash}`
        );
        assert.equal(
          records.length,
          0,
          `Must not construct IntersectionObserver when initial hash ${hash} matches`
        );
        assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
        assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
        cleanup();
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('mounts on hashchange to #pdv-price-history or #price-history-section while ignoring unrelated hashes', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      for (const targetHash of PRICE_HISTORY_ANCHOR_HASHES) {
        const { mockWindow, listeners, location } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();

        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );

        assert.equal(mountCount, 0);
        assert.equal(listeners.get('hashchange')?.size, 1);

        // Unrelated hash jump keeps price history unmounted.
        location.hash = '#offers-table';
        mockWindow.dispatch('hashchange');
        assert.equal(mountCount, 0);
        assert.equal(records[0]!.disconnectCalls, 0);
        assert.equal(listeners.get('hashchange')?.size, 1);

        // Matching anchor hash mounts immediately and tears down observer + listeners.
        location.hash = targetHash;
        mockWindow.dispatch('hashchange');
        assert.equal(
          mountCount,
          1,
          `Must mount on hashchange to ${targetHash}`
        );
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size, 0);
        assert.equal(listeners.get('hashchange')?.size, 0);

        cleanup();
        assert.equal(mountCount, 1);
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('cleans up hashchange and beforeprint listeners on unmount and does not leak on sync intersection', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      // 1. Cleanup before intersection removes all listeners.
      {
        const { mockWindow, listeners, location } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );
        assert.equal(listeners.get('beforeprint')?.size, 1);
        assert.equal(listeners.get('hashchange')?.size, 1);

        cleanup();
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size, 0);
        assert.equal(listeners.get('hashchange')?.size, 0);

        location.hash = '#pdv-price-history';
        mockWindow.dispatch('hashchange');
        assert.equal(mountCount, 0);
      }

      // 2. Synchronous intersection inside observe() registers no lingering listeners.
      {
        const { mockWindow, listeners } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver({
            onObserve(_target, callback, instance) {
              callback(
                [
                  {
                    isIntersecting: true,
                    intersectionRatio: 1,
                  } as IntersectionObserverEntry,
                ],
                instance
              );
            },
          });
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );
        assert.equal(mountCount, 1);
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
        assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
        cleanup();
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('survives throwing window.location getters and does not attach hashchange when triggerHashes is omitted', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      const { mockWindow, listeners } = createMockWindow('');
      Object.defineProperty(mockWindow, 'location', {
        get() {
          throw new Error('Blocked location read');
        },
        configurable: true,
      });
      const { MockIntersectionObserver, records } =
        createMockIntersectionObserver();

      globalThis.IntersectionObserver = MockIntersectionObserver;
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      let mountCount = 0;
      const cleanupWithHashes = observeViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        },
        PRICE_HISTORY_OBSERVER_OPTIONS,
        PRICE_HISTORY_ANCHOR_HASHES
      );
      assert.equal(mountCount, 0);
      assert.equal(records.length, 1);
      assert.equal(listeners.get('hashchange')?.size, 1);
      cleanupWithHashes();
      assert.equal(listeners.get('hashchange')?.size, 0);

      const cleanupWithoutHashes = observeViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        },
        PRICE_HISTORY_OBSERVER_OPTIONS
      );
      assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
      cleanupWithoutHashes();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('scrolls #pdv-price-history anchor into view for #price-history-section deep-links only', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      let ancestorScrolls = 0;
      let sentinelScrolls = 0;
      const ancestor = {
        scrollIntoView() {
          ancestorScrolls += 1;
        },
      } as unknown as Element;
      const sentinelWithAncestor = {
        closest(selector: string) {
          return selector === '#pdv-price-history' ? ancestor : null;
        },
        scrollIntoView() {
          sentinelScrolls += 1;
        },
      } as unknown as Element;

      // Ignores #pdv-price-history (browser scrolls native SSR anchor) and unrelated hashes.
      assert.equal(
        scrollPriceHistoryAnchorIntoView(
          sentinelWithAncestor,
          '#pdv-price-history'
        ),
        false
      );
      assert.equal(
        scrollPriceHistoryAnchorIntoView(sentinelWithAncestor, '#offers-table'),
        false
      );
      assert.equal(
        scrollPriceHistoryAnchorIntoView(sentinelWithAncestor, ''),
        false
      );
      assert.equal(ancestorScrolls, 0);
      assert.equal(sentinelScrolls, 0);

      // Scrolls the permanent #pdv-price-history wrapper when #price-history-section is targeted.
      assert.equal(
        scrollPriceHistoryAnchorIntoView(
          sentinelWithAncestor,
          '#price-history-section'
        ),
        true
      );
      assert.equal(ancestorScrolls, 1);
      assert.equal(sentinelScrolls, 0);

      // Falls back to sentinel when no #pdv-price-history ancestor exists.
      const standaloneSentinel = {
        closest() {
          return null;
        },
        scrollIntoView() {
          sentinelScrolls += 1;
        },
      } as unknown as Element;
      assert.equal(
        scrollPriceHistoryAnchorIntoView(
          standaloneSentinel,
          '#price-history-section'
        ),
        true
      );
      assert.equal(sentinelScrolls, 1);

      // Survives throwing closest/scrollIntoView without throwing.
      const throwingSentinel = {
        closest() {
          throw new Error('closest failed');
        },
      } as unknown as Element;
      assert.equal(
        scrollPriceHistoryAnchorIntoView(
          throwingSentinel,
          '#price-history-section'
        ),
        false
      );

      // Integrated with observeViewportMount on initial #price-history-section and hashchange.
      for (const mode of ['initial', 'hashchange'] as const) {
        let localScrolls = 0;
        let localMounts = 0;
        const wrapper = {
          scrollIntoView() {
            localScrolls += 1;
          },
        } as unknown as Element;
        const node = {
          closest(selector: string) {
            return selector === '#pdv-price-history' ? wrapper : null;
          },
        } as unknown as Element;

        const { mockWindow, location } = createMockWindow(
          mode === 'initial' ? '#price-history-section' : ''
        );
        const { MockIntersectionObserver } = createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        const cleanup = observeViewportMount(
          node,
          () => {
            scrollPriceHistoryAnchorIntoView(node);
            localMounts += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );

        if (mode === 'hashchange') {
          assert.equal(localMounts, 0);
          assert.equal(localScrolls, 0);
          location.hash = '#price-history-section';
          mockWindow.dispatch('hashchange');
        }

        assert.equal(localMounts, 1, `${mode}: must mount`);
        assert.equal(
          localScrolls,
          1,
          `${mode}: must scroll #pdv-price-history into view`
        );
        cleanup();
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('removes both beforeprint and hashchange listeners on beforeprint and handles observe/disconnect throws', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      // 1. beforeprint fires while triggerHashes is active: cleans up both listeners.
      {
        const { mockWindow, listeners } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );
        assert.equal(listeners.get('beforeprint')?.size, 1);
        assert.equal(listeners.get('hashchange')?.size, 1);

        mockWindow.dispatch('beforeprint');
        assert.equal(mountCount, 1);
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size, 0);
        assert.equal(listeners.get('hashchange')?.size, 0);
        cleanup();
      }

      // 2. observe() throws AND disconnect() throws: still mounts immediately with zero listeners.
      {
        const { mockWindow, listeners } = createMockWindow('');
        class HostileObserver {
          observe() {
            throw new Error('observe failed');
          }
          disconnect() {
            throw new Error('disconnect failed');
          }
        }
        globalThis.IntersectionObserver =
          HostileObserver as unknown as typeof IntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          PRICE_HISTORY_OBSERVER_OPTIONS,
          PRICE_HISTORY_ANCHOR_HASHES
        );
        assert.equal(mountCount, 1);
        assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
        assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
        cleanup();
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('contains zero em-dashes or en-dashes in LazyProductSectionLoaders and this test', () => {
    for (const [label, src] of [
      ['LazyProductSectionLoaders.tsx', loadersSrc],
      ['lazy-price-history-section.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
