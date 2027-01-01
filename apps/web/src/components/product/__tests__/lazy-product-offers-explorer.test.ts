import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import {
  LazyProductOffersExplorer,
  observeViewportMount,
  OFFERS_EXPLORER_ANCHOR_HASHES,
  OFFERS_EXPLORER_OBSERVER_OPTIONS,
  resolveOffersExplorerTriggerHashes,
  scrollOffersExplorerAnchorIntoView,
} from '../LazyProductSectionLoaders';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const loadersPath = join(
  webSrcDir,
  'components/product/LazyProductSectionLoaders.tsx'
);
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const BASE_OFFERS_EXPLORER_PROPS = {
  productName: 'iPhone 16 Pro Max 256GB',
  productSlug: 'iphone-16-pro-max-256gb',
  offers: [],
  byOffer: {},
  radarSignal: null,
  storeBrandByPlatform: {},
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

function createMockWindow(
  initialHash = '',
  opts?: {
    readonly innerHeight?: number;
    readonly reducedMotion?: boolean;
  }
) {
  const listeners = new Map<string, Set<EventListener>>();
  const location = { hash: initialHash };
  const mockWindow = {
    location,
    innerHeight: opts?.innerHeight ?? 900,
    matchMedia(query: string) {
      return {
        matches:
          Boolean(opts?.reducedMotion) &&
          query === '(prefers-reduced-motion: reduce)',
      };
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
    dispatch(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener({} as Event);
      }
    },
  };
  return { mockWindow, listeners, location };
}

describe('LazyProductOffersExplorer viewport code-splitting (DOS/Rate#3956)', () => {
  const loadersSrc = readFileSync(loadersPath, 'utf8');
  const pdvPageSrc = readFileSync(pdvPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static runtime ProductOffersExplorer import from smartphones/[slug]/page.tsx while preserving shared store brand helper, lazy size byte short-circuit, anchors, PriceStrip, and Offer JSON-LD', () => {
    assert.doesNotMatch(
      pdvPageSrc,
      /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/leaderboard\/ProductOffersExplorer['"]/,
      'smartphones/[slug]/page.tsx must not have a static runtime import of ProductOffersExplorer'
    );
    assert.match(
      pdvPageSrc,
      /import\s*\{[\s\S]*?\bbuildOfferStoreBrandMap\b[\s\S]*?\}\s*from\s*['"]@\/lib\/store-brands['"]/,
      'smartphones/[slug]/page.tsx must import buildOfferStoreBrandMap from @/lib/store-brands'
    );
    assert.match(
      pdvPageSrc,
      /itemVariants\.length\s*>\s*LAZY_ITEM_SIZES_ABOVE\s*\?\s*0\s*:\s*itemSizePanelBytes\(/,
      'smartphones/[slug]/page.tsx must short-circuit itemSizePanelBytes when itemVariants.length > LAZY_ITEM_SIZES_ABOVE (#7092)'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /next\/dynamic[\s\S]*ProductOffersExplorer/,
      'smartphones/[slug]/page.tsx must not wrap ProductOffersExplorer in next/dynamic'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /\bssr\s*:\s*false\b/,
      'smartphones/[slug]/page.tsx must never use ssr: false'
    );
    assert.match(
      pdvPageSrc,
      /import\s*\{[\s\S]*?\bLazyProductOffersExplorer\s+as\s+ProductOffersExplorer\b[\s\S]*?\}\s*from\s*['"]@\/components\/product\/LazyProductSectionLoaders['"]/,
      'smartphones/[slug]/page.tsx must import LazyProductOffersExplorer as ProductOffersExplorer'
    );
    assert.match(
      pdvPageSrc,
      /<ProductOffersExplorer\b/,
      'smartphones/[slug]/page.tsx must keep <ProductOffersExplorer> JSX tags'
    );
    assert.match(
      pdvPageSrc,
      /<Card\b[\s\S]*?id="offers-table"/,
      'smartphones/[slug]/page.tsx must keep permanent SSR <Card id="offers-table">'
    );
    assert.match(
      pdvPageSrc,
      /<Card\b[\s\S]*?id="offers-unknown-size"/,
      'smartphones/[slug]/page.tsx must keep permanent SSR <Card id="offers-unknown-size">'
    );
    assert.match(
      pdvPageSrc,
      /<PriceStrip\b/,
      'smartphones/[slug]/page.tsx must keep SSR PriceStrip'
    );
    assert.match(
      pdvPageSrc,
      /sanitizeJsonLdOffers\(/,
      'smartphones/[slug]/page.tsx must keep SSR Offer / AggregateOffer JSON-LD'
    );
  });

  it('configures client React.lazy with 400px rootMargin, offers anchor hashes, and CLS-safe placeholder', () => {
    assert.match(
      loadersSrc,
      /^['"]use client['"];/,
      'LazyProductSectionLoaders.tsx must be a client component'
    );
    assert.match(
      loadersSrc,
      /const\s+InnerProductOffersExplorer\s*=\s*React\.lazy\(\s*\(\)\s*=>\s*import\(['"]@\/components\/leaderboard\/ProductOffersExplorer['"]\)\s*\)/,
      'InnerProductOffersExplorer must use React.lazy dynamic import'
    );
    assert.doesNotMatch(
      loadersSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyProductSectionLoaders.tsx must not import next/dynamic'
    );
    assert.equal(OFFERS_EXPLORER_OBSERVER_OPTIONS.rootMargin, '400px 0px');
    assert.deepEqual(OFFERS_EXPLORER_ANCHOR_HASHES, [
      '#offers-table',
      '#offers-unknown-size',
    ]);
    assert.match(
      loadersSrc,
      /min-h-\[320px\][\s\S]*data-lazy-section="offers-explorer"/,
      'Placeholder and Suspense fallback must reserve min-h-[320px] with data-lazy-section="offers-explorer"'
    );
  });

  it('renders the aria-busy placeholder cleanly during SSR without hydrating ProductOffersExplorer', () => {
    const staticHtml = renderToStaticMarkup(
      React.createElement(LazyProductOffersExplorer, BASE_OFFERS_EXPLORER_PROPS)
    );
    assert.equal(
      staticHtml,
      '<div class="min-h-[320px]" aria-busy="true" data-lazy-section="offers-explorer"></div>'
    );

    const ssrHtml = renderToString(
      React.createElement(LazyProductOffersExplorer, BASE_OFFERS_EXPLORER_PROPS)
    );
    assert.match(
      ssrHtml,
      /^<div class="min-h-\[320px\]" aria-busy="true" data-lazy-section="offers-explorer"><\/div>$/
    );
  });

  it('defers mounting at y=0 with unrelated hash and mounts once on intersection, cleaning up all listeners', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('#pdv-price-history');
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
        OFFERS_EXPLORER_OBSERVER_OPTIONS,
        OFFERS_EXPLORER_ANCHOR_HASHES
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
            intersectionRatio: 0.15,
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

  it('mounts immediately when initial window.location.hash targets #offers-table or #offers-unknown-size', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      for (const hash of OFFERS_EXPLORER_ANCHOR_HASHES) {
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
          OFFERS_EXPLORER_OBSERVER_OPTIONS,
          OFFERS_EXPLORER_ANCHOR_HASHES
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

  it('mounts on hashchange to #offers-table or #offers-unknown-size while ignoring unrelated hashes', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      for (const targetHash of OFFERS_EXPLORER_ANCHOR_HASHES) {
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
          OFFERS_EXPLORER_OBSERVER_OPTIONS,
          OFFERS_EXPLORER_ANCHOR_HASHES
        );

        assert.equal(mountCount, 0);
        assert.equal(listeners.get('hashchange')?.size, 1);

        // Unrelated hash jump keeps offers explorer unmounted.
        location.hash = '#pdv-price-history';
        mockWindow.dispatch('hashchange');
        assert.equal(mountCount, 0);
        assert.equal(records[0]!.disconnectCalls, 0);
        assert.equal(listeners.get('hashchange')?.size, 1);

        // Matching offers anchor hash mounts immediately and tears down observer + listeners.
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

  it('mounts immediately on beforeprint, missing IntersectionObserver, missing node, or throwing observer', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      // 1. beforeprint triggers mount and cleans up both listeners.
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
          OFFERS_EXPLORER_OBSERVER_OPTIONS,
          OFFERS_EXPLORER_ANCHOR_HASHES
        );
        assert.equal(mountCount, 0);
        mockWindow.dispatch('beforeprint');
        assert.equal(mountCount, 1);
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size, 0);
        assert.equal(listeners.get('hashchange')?.size, 0);
        cleanup();
      }

      // 2. Missing IntersectionObserver falls back to immediate mount.
      {
        const { mockWindow } = createMockWindow('');
        (
          globalThis as unknown as { IntersectionObserver: unknown }
        ).IntersectionObserver = undefined;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          OFFERS_EXPLORER_OBSERVER_OPTIONS,
          OFFERS_EXPLORER_ANCHOR_HASHES
        );
        assert.equal(mountCount, 1);
        cleanup();
      }

      // 3. Missing sentinel node falls back to immediate mount.
      {
        const { mockWindow } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          null,
          () => {
            mountCount += 1;
          },
          OFFERS_EXPLORER_OBSERVER_OPTIONS,
          OFFERS_EXPLORER_ANCHOR_HASHES
        );
        assert.equal(mountCount, 1);
        assert.equal(records.length, 0);
        cleanup();
      }

      // 4. Throwing IntersectionObserver falls back to immediate mount with zero listeners.
      {
        const { mockWindow, listeners } = createMockWindow('');
        class ThrowingObserver {
          constructor() {
            throw new Error('IntersectionObserver unsupported');
          }
        }
        globalThis.IntersectionObserver =
          ThrowingObserver as unknown as typeof IntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          },
          OFFERS_EXPLORER_OBSERVER_OPTIONS,
          OFFERS_EXPLORER_ANCHOR_HASHES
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

  it('scrolls permanent offers anchor smoothly into view only when needed and isolates #offers-table from #offers-unknown-size', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    try {
      const { mockWindow } = createMockWindow('', {
        innerHeight: 900,
        reducedMotion: false,
      });
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      const scrollCalls: Array<{
        anchor: string;
        arg: ScrollIntoViewOptions | undefined;
      }> = [];

      let offersTableTop = 1400;
      const offersTableCard = {
        getBoundingClientRect() {
          return { top: offersTableTop } as DOMRect;
        },
        scrollIntoView(arg?: ScrollIntoViewOptions) {
          scrollCalls.push({ anchor: '#offers-table', arg });
        },
      } as unknown as Element;

      const unknownSizeCard = {
        getBoundingClientRect() {
          return { top: 2200 } as DOMRect;
        },
        scrollIntoView(arg?: ScrollIntoViewOptions) {
          scrollCalls.push({ anchor: '#offers-unknown-size', arg });
        },
      } as unknown as Element;

      const offersTableSentinel = {
        closest(selector: string) {
          return selector === '#offers-table' ? offersTableCard : null;
        },
      } as unknown as Element;

      const unknownSizeSentinel = {
        closest(selector: string) {
          return selector === '#offers-unknown-size' ? unknownSizeCard : null;
        },
      } as unknown as Element;

      // Ignores unrelated and empty hashes.
      assert.equal(
        scrollOffersExplorerAnchorIntoView(offersTableSentinel, ''),
        false
      );
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#specs-section'
        ),
        false
      );
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#pdv-price-history'
        ),
        false
      );
      assert.equal(scrollCalls.length, 0);

      // Scrolls #offers-table smoothly when off-screen below viewport.
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#offers-table'
        ),
        true
      );
      assert.deepEqual(scrollCalls, [
        {
          anchor: '#offers-table',
          arg: { behavior: 'smooth', block: 'start' },
        },
      ]);

      // Does not scroll the unrelated #offers-unknown-size sentinel when hash is #offers-table.
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          unknownSizeSentinel,
          '#offers-table'
        ),
        false
      );
      assert.equal(scrollCalls.length, 1);

      // Does not scroll the unrelated #offers-table sentinel when hash is #offers-unknown-size.
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#offers-unknown-size'
        ),
        false
      );
      assert.equal(scrollCalls.length, 1);

      // Scrolls #offers-unknown-size smoothly when targeted directly.
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          unknownSizeSentinel,
          '#offers-unknown-size'
        ),
        true
      );
      assert.deepEqual(scrollCalls[1], {
        anchor: '#offers-unknown-size',
        arg: { behavior: 'smooth', block: 'start' },
      });

      // Skips redundant scroll when anchor is already positioned near the top of the viewport,
      // including HiDPI subpixel offsets like -0.5px.
      offersTableTop = 80;
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#offers-table'
        ),
        false
      );
      offersTableTop = -0.5;
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#offers-table'
        ),
        false
      );
      assert.equal(scrollCalls.length, 2);

      // Scrolls again when anchor is scrolled above the viewport (top < 0).
      offersTableTop = -120;
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#offers-table'
        ),
        true
      );
      assert.equal(scrollCalls.length, 3);

      // Uses behavior: 'auto' when prefers-reduced-motion: reduce is active.
      const { mockWindow: reducedMotionWindow } = createMockWindow('', {
        innerHeight: 900,
        reducedMotion: true,
      });
      (globalThis as unknown as { window: typeof reducedMotionWindow }).window =
        reducedMotionWindow;
      offersTableTop = 1600;
      assert.equal(
        scrollOffersExplorerAnchorIntoView(
          offersTableSentinel,
          '#offers-table'
        ),
        true
      );
      assert.deepEqual(scrollCalls[3], {
        anchor: '#offers-table',
        arg: { behavior: 'auto', block: 'start' },
      });

      // Falls back to document.getElementById when sentinel is null.
      let docScrolls = 0;
      (globalThis as unknown as { document: unknown }).document = {
        getElementById(id: string) {
          if (id !== 'offers-table') return null;
          return {
            scrollIntoView() {
              docScrolls += 1;
            },
          };
        },
      };
      assert.equal(
        scrollOffersExplorerAnchorIntoView(null, '#offers-table'),
        true
      );
      assert.equal(docScrolls, 1);

      // Survives throwing closest/scrollIntoView without throwing.
      const throwingSentinel = {
        closest() {
          throw new Error('closest failed');
        },
      } as unknown as Element;
      assert.equal(
        scrollOffersExplorerAnchorIntoView(throwingSentinel, '#offers-table'),
        false
      );

      // Integrated with observeViewportMount on initial hash and hashchange for both anchors.
      for (const targetHash of OFFERS_EXPLORER_ANCHOR_HASHES) {
        for (const mode of ['initial', 'hashchange'] as const) {
          let localScrolls = 0;
          let localMounts = 0;
          const wrapper = {
            getBoundingClientRect() {
              return { top: 1500 } as DOMRect;
            },
            scrollIntoView() {
              localScrolls += 1;
            },
          } as unknown as Element;
          const node = {
            closest(selector: string) {
              return selector === targetHash ? wrapper : null;
            },
          } as unknown as Element;

          const { mockWindow: win, location } = createMockWindow(
            mode === 'initial' ? targetHash : ''
          );
          const { MockIntersectionObserver } = createMockIntersectionObserver();
          globalThis.IntersectionObserver = MockIntersectionObserver;
          (globalThis as unknown as { window: typeof win }).window = win;

          const cleanup = observeViewportMount(
            node,
            () => {
              scrollOffersExplorerAnchorIntoView(node);
              localMounts += 1;
            },
            OFFERS_EXPLORER_OBSERVER_OPTIONS,
            OFFERS_EXPLORER_ANCHOR_HASHES
          );

          if (mode === 'hashchange') {
            assert.equal(localMounts, 0);
            assert.equal(localScrolls, 0);
            location.hash = targetHash;
            win.dispatch('hashchange');
          }

          assert.equal(localMounts, 1, `${targetHash}/${mode}: must mount`);
          assert.equal(
            localScrolls,
            1,
            `${targetHash}/${mode}: must scroll ${targetHash} into view`
          );
          cleanup();
        }
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
      (
        globalThis as unknown as { document: typeof originalDocument }
      ).document = originalDocument;
    }
  });

  it('scopes triggerHashes per offers wrapper so dual #offers-table / #offers-unknown-size pages isolate mounts', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      const offersTableCard = createFakeElement();
      const unknownSizeCard = createFakeElement();
      const offersTableSentinel = {
        closest(selector: string) {
          return selector === '#offers-table' ? offersTableCard : null;
        },
      } as unknown as Element;
      const unknownSizeSentinel = {
        closest(selector: string) {
          return selector === '#offers-unknown-size' ? unknownSizeCard : null;
        },
      } as unknown as Element;
      const throwingSentinel = {
        closest() {
          throw new Error('closest failed');
        },
      } as unknown as Element;

      assert.deepEqual(
        resolveOffersExplorerTriggerHashes(offersTableSentinel),
        ['#offers-table']
      );
      assert.deepEqual(
        resolveOffersExplorerTriggerHashes(unknownSizeSentinel),
        ['#offers-unknown-size']
      );
      assert.deepEqual(
        resolveOffersExplorerTriggerHashes(createFakeElement()),
        OFFERS_EXPLORER_ANCHOR_HASHES
      );
      assert.deepEqual(
        resolveOffersExplorerTriggerHashes(throwingSentinel),
        OFFERS_EXPLORER_ANCHOR_HASHES
      );
      assert.deepEqual(
        resolveOffersExplorerTriggerHashes(null),
        OFFERS_EXPLORER_ANCHOR_HASHES
      );

      // Deep-linking to #offers-unknown-size mounts only #offers-unknown-size and leaves #offers-table deferred.
      const { mockWindow } = createMockWindow('#offers-unknown-size');
      const { MockIntersectionObserver, records } =
        createMockIntersectionObserver();
      globalThis.IntersectionObserver = MockIntersectionObserver;
      (globalThis as unknown as { window: typeof mockWindow }).window =
        mockWindow;

      let offersTableMounts = 0;
      let unknownSizeMounts = 0;
      const cleanupTable = observeViewportMount(
        offersTableSentinel,
        () => {
          offersTableMounts += 1;
        },
        OFFERS_EXPLORER_OBSERVER_OPTIONS,
        resolveOffersExplorerTriggerHashes(offersTableSentinel)
      );
      const cleanupUnknown = observeViewportMount(
        unknownSizeSentinel,
        () => {
          unknownSizeMounts += 1;
        },
        OFFERS_EXPLORER_OBSERVER_OPTIONS,
        resolveOffersExplorerTriggerHashes(unknownSizeSentinel)
      );

      assert.equal(
        offersTableMounts,
        0,
        '#offers-table must stay deferred when deep-linking to #offers-unknown-size'
      );
      assert.equal(
        unknownSizeMounts,
        1,
        '#offers-unknown-size must mount immediately on matching hash'
      );
      assert.equal(records.length, 1);

      cleanupTable();
      cleanupUnknown();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('contains zero em-dashes or en-dashes in modified source and test files', () => {
    for (const [label, src] of [
      ['LazyProductSectionLoaders.tsx', loadersSrc],
      ['smartphones/[slug]/page.tsx', pdvPageSrc],
      ['lazy-product-offers-explorer.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
