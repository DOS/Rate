import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import {
  LazyProductValueCalculator,
  observeViewportMount,
  VALUE_CALCULATOR_OBSERVER_OPTIONS,
} from '../LazyProductSectionLoaders';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const loadersPath = join(
  webSrcDir,
  'components/product/LazyProductSectionLoaders.tsx'
);
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const BASE_CALCULATOR_PROPS = {
  productName: 'iPhone 16 Pro Max 256GB',
  brand: 'Apple',
  categorySlug: 'smartphones',
  minPriceVnd: 29_990_000,
  maxPriceVnd: 34_990_000,
  userScore5: 4.7,
  expertScore10: 9.2,
  valueCriterionScore5: 4.3,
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

describe('LazyProductValueCalculator viewport code-splitting (DOS/Rate#3937)', () => {
  const loadersSrc = readFileSync(loadersPath, 'utf8');
  const pdvPageSrc = readFileSync(pdvPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static ProductValueCalculator import from smartphones/[slug]/page.tsx and mounts LazyProductValueCalculator', () => {
    assert.doesNotMatch(
      pdvPageSrc,
      /import\s+[^;]*from\s+['"]@\/components\/leaderboard\/ProductValueCalculator['"]/,
      'smartphones/[slug]/page.tsx must not statically import ProductValueCalculator'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /next\/dynamic[\s\S]*ProductValueCalculator/,
      'smartphones/[slug]/page.tsx must not wrap ProductValueCalculator in next/dynamic'
    );
    assert.match(
      pdvPageSrc,
      /import\s*\{[\s\S]*?\bLazyProductValueCalculator\b[\s\S]*?\}\s*from\s*['"]@\/components\/product\/LazyProductSectionLoaders['"]/,
      'smartphones/[slug]/page.tsx must import LazyProductValueCalculator from LazyProductSectionLoaders'
    );
    assert.match(
      pdvPageSrc,
      /<LazyProductValueCalculator\b/,
      'smartphones/[slug]/page.tsx must render <LazyProductValueCalculator>'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /<ProductValueCalculator\b/,
      'smartphones/[slug]/page.tsx must not mount eager <ProductValueCalculator>'
    );
  });

  it('configures client React.lazy with IntersectionObserver rootMargin 400px 0px and Suspense fallback', () => {
    assert.match(
      loadersSrc,
      /^['"]use client['"];/,
      'LazyProductSectionLoaders.tsx must be a client component'
    );
    assert.match(
      loadersSrc,
      /const\s+InnerProductValueCalculator\s*=\s*React\.lazy\(\s*\(\)\s*=>\s*import\(['"]@\/components\/leaderboard\/ProductValueCalculator['"]\)\s*\)/,
      'InnerProductValueCalculator must use React.lazy dynamic import'
    );
    assert.doesNotMatch(
      loadersSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyProductSectionLoaders.tsx must not import next/dynamic'
    );
    assert.equal(VALUE_CALCULATOR_OBSERVER_OPTIONS.rootMargin, '400px 0px');
    assert.match(
      loadersSrc,
      /aria-busy="true"/,
      'Placeholder and Suspense fallback must declare aria-busy="true"'
    );
    assert.match(
      loadersSrc,
      /mb-\[24px\]\s+min-h-\[120px\]/,
      'Placeholder and Suspense fallback must mirror Card mb-[24px] and reserve height'
    );
  });

  it('renders the aria-busy placeholder cleanly during SSR without hydrating ProductValueCalculator', () => {
    const staticHtml = renderToStaticMarkup(
      React.createElement(LazyProductValueCalculator, BASE_CALCULATOR_PROPS)
    );
    assert.equal(
      staticHtml,
      '<div class="mb-[24px] min-h-[120px]" aria-busy="true" data-lazy-section="value-calculator"></div>'
    );

    const ssrHtml = renderToString(
      React.createElement(LazyProductValueCalculator, BASE_CALCULATOR_PROPS)
    );
    assert.match(
      ssrHtml,
      /^<div class="mb-\[24px\] min-h-\[120px\]" aria-busy="true" data-lazy-section="value-calculator"><\/div>$/
    );
  });

  it('collapses cleanly to null during SSR when minPriceVnd rounds to <= 0 or is non-finite', () => {
    for (const invalidPrice of [
      0,
      0.4,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const html = renderToStaticMarkup(
        React.createElement(LazyProductValueCalculator, {
          ...BASE_CALCULATOR_PROPS,
          minPriceVnd: invalidPrice,
        })
      );
      assert.equal(
        html,
        '',
        `Expected empty SSR markup for invalid minPriceVnd=${String(invalidPrice)}`
      );
    }
  });

  it('defers mounting while offscreen at y=0 and mounts once when intersecting within 400px rootMargin', () => {
    const originalIO = globalThis.IntersectionObserver;
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();
    globalThis.IntersectionObserver = MockIntersectionObserver;

    try {
      const sentinel = createFakeElement();
      let mountCount = 0;
      const cleanup = observeViewportMount(sentinel, () => {
        mountCount += 1;
      });

      assert.equal(records.length, 1);
      const record = records[0]!;
      assert.equal(record.options?.rootMargin, '400px 0px');
      assert.deepEqual(record.observedNodes, [sentinel]);
      assert.equal(
        mountCount,
        0,
        'Must not mount immediately before intersecting'
      );

      // Initial y=0 callback with non-intersecting entry keeps calculator unmounted.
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

      // Approaching viewport triggers mount once and disconnects observer.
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

      // Duplicate notifications and post-trigger cleanup must stay idempotent.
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
    }
  });

  it('mounts when intersectionRatio > 0 even if isIntersecting is false', () => {
    const originalIO = globalThis.IntersectionObserver;
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();
    globalThis.IntersectionObserver = MockIntersectionObserver;

    try {
      let mountCount = 0;
      const cleanup = observeViewportMount(createFakeElement(), () => {
        mountCount += 1;
      });
      const record = records[0]!;

      record.callback(
        [
          {
            isIntersecting: false,
            intersectionRatio: 0.25,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );

      assert.equal(mountCount, 1);
      assert.equal(record.disconnectCalls, 1);
      cleanup();
    } finally {
      globalThis.IntersectionObserver = originalIO;
    }
  });

  it('does not leak beforeprint listener when observe() triggers callback synchronously', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow();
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

    try {
      let mountCount = 0;
      const cleanup = observeViewportMount(createFakeElement(), () => {
        mountCount += 1;
      });

      assert.equal(mountCount, 1);
      assert.equal(records[0]!.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);

      cleanup();
      assert.equal(records[0]!.disconnectCalls, 1);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('disconnects observer and removes beforeprint listener on cleanup before intersection', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow();
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeViewportMount(createFakeElement(), () => {
        mountCount += 1;
      });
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

    try {
      // 1. IntersectionObserver undefined
      (
        globalThis as unknown as {
          IntersectionObserver: typeof IntersectionObserver | undefined;
        }
      ).IntersectionObserver = undefined;

      let missingIoMounts = 0;
      const cleanupMissing = observeViewportMount(createFakeElement(), () => {
        missingIoMounts += 1;
      });
      assert.equal(missingIoMounts, 1);
      cleanupMissing();

      // 2. IntersectionObserver constructor throws
      globalThis.IntersectionObserver = class ThrowingObserver {
        constructor() {
          throw new Error('Observer unavailable');
        }
      } as unknown as typeof IntersectionObserver;

      let ctorThrowMounts = 0;
      const cleanupCtor = observeViewportMount(createFakeElement(), () => {
        ctorThrowMounts += 1;
      });
      assert.equal(ctorThrowMounts, 1);
      cleanupCtor();

      // 3. observe() throws after construction (must also disconnect)
      const { MockIntersectionObserver, records } =
        createMockIntersectionObserver({
          onObserve() {
            throw new Error('Observe failed');
          },
        });
      globalThis.IntersectionObserver = MockIntersectionObserver;

      let observeThrowMounts = 0;
      const cleanupObserve = observeViewportMount(createFakeElement(), () => {
        observeThrowMounts += 1;
      });
      assert.equal(observeThrowMounts, 1);
      assert.equal(records[0]!.disconnectCalls, 1);
      cleanupObserve();

      // 4. Null sentinel falls back to immediate mount
      let nullNodeMounts = 0;
      const cleanupNull = observeViewportMount(null, () => {
        nullNodeMounts += 1;
      });
      assert.equal(nullNodeMounts, 1);
      cleanupNull();
    } finally {
      globalThis.IntersectionObserver = originalIO;
    }
  });

  it('mounts before printing when beforeprint fires at y=0 and removes listener', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow();
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeViewportMount(createFakeElement(), () => {
        mountCount += 1;
      });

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

  it('contains zero em-dashes or en-dashes in LazyProductSectionLoaders and this test', () => {
    for (const [label, src] of [
      ['LazyProductSectionLoaders.tsx', loadersSrc],
      ['lazy-product-value-calculator.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
