import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import type { MasterProduct } from '@repo/shared-data';
import LazyCompareWorkspace, {
  COMPARE_WORKSPACE_OBSERVER_OPTIONS,
  LazyCompareWorkspace as NamedLazyCompareWorkspace,
  observeCompareWorkspaceMount,
} from '../LazyCompareWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const webRootDir = join(webSrcDir, '..');
const loaderPath = join(
  webSrcDir,
  'components/compare/LazyCompareWorkspace.tsx'
);
const versusPagePath = join(
  webSrcDir,
  'app/[locale]/compare/[versus]/page.tsx'
);
const comparePagePath = join(webSrcDir, 'app/[locale]/compare/page.tsx');
const versusBootstrapTestPath = join(
  webSrcDir,
  'app/[locale]/compare/[versus]/__tests__/versus-page-bootstrap-prune.test.ts'
);
const phoneCardsSpecPath = join(webRootDir, 'e2e/compare-phone-cards.spec.ts');
const a11yCompareSpecPath = join(webRootDir, 'e2e/a11y-compare-page.spec.ts');
const testFilePath = fileURLToPath(import.meta.url);

function makeProduct(slug: string, name: string, brand: string): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand,
    model: name,
    category_id: 'smartphones',
    min_price: 24_990_000,
    max_price: 27_990_000,
    offer_count: 3,
    weighted_rating: 4.7,
    total_reviews: 32,
    authentic_review_count: 30,
    expert_rating: 4.5,
    key_specs: { screen: '6.8 inch OLED 120Hz', chip: 'Flagship SoC' },
    metadata: { category_slug: 'smartphones', expert_score_10: 9.0 },
    specifications: {},
  } as unknown as MasterProduct;
}

const SAMPLE_PRODUCTS: MasterProduct[] = [
  makeProduct('iphone-16-pro-max-256gb', 'iPhone 16 Pro Max 256GB', 'Apple'),
  makeProduct(
    'samsung-galaxy-s25-ultra-256gb',
    'Samsung Galaxy S25 Ultra 256GB',
    'Samsung'
  ),
];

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
  readonly onConstruct?: (
    callback: IntersectionObserverCallback,
    instance: IntersectionObserver
  ) => void;
  readonly onObserve?: (
    target: Element,
    callback: IntersectionObserverCallback,
    instance: IntersectionObserver
  ) => void;
  readonly onDisconnect?: () => void;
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
      options?.onConstruct?.(callback, this);
    }

    observe(target: Element): void {
      this.record.observedNodes.push(target);
      options?.onObserve?.(target, this.record.callback, this);
    }

    unobserve(): void {}

    disconnect(): void {
      this.record.disconnectCalls += 1;
      options?.onDisconnect?.();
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

function createMockWindow(options?: {
  readonly throwOnAdd?: boolean;
  readonly throwOnRemove?: boolean;
}) {
  const listeners = new Map<string, Set<EventListener>>();
  const mockWindow = {
    addEventListener(type: string, listener: EventListener) {
      if (options?.throwOnAdd) {
        throw new Error('addEventListener blocked');
      }
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      if (options?.throwOnRemove) {
        throw new Error('removeEventListener blocked');
      }
      listeners.get(type)?.delete(listener);
    },
  };
  return { mockWindow, listeners };
}

function restoreGlobalProperty(
  key: 'IntersectionObserver' | 'window',
  descriptor: PropertyDescriptor | undefined
) {
  if (descriptor) {
    Object.defineProperty(globalThis, key, descriptor);
  } else {
    delete (globalThis as Record<string, unknown>)[key];
  }
}

describe('LazyCompareWorkspace viewport code-splitting (DOS/Rate#3955)', () => {
  const loaderSrc = readFileSync(loaderPath, 'utf8');
  const versusPageSrc = readFileSync(versusPagePath, 'utf8');
  const comparePageSrc = readFileSync(comparePagePath, 'utf8');
  const versusBootstrapTestSrc = readFileSync(versusBootstrapTestPath, 'utf8');
  const phoneCardsSpecSrc = readFileSync(phoneCardsSpecPath, 'utf8');
  const a11yCompareSpecSrc = readFileSync(a11yCompareSpecPath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static CompareWorkspace import from /compare/[versus]/page.tsx while preserving SSR hero, JSON-LD, and /compare SSR facade boundary', () => {
    assert.doesNotMatch(
      versusPageSrc,
      /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/compare\/CompareWorkspace['"]/,
      'compare/[versus]/page.tsx must have zero static runtime import of CompareWorkspace'
    );
    assert.doesNotMatch(
      versusPageSrc,
      /next\/dynamic[\s\S]*CompareWorkspace/,
      'compare/[versus]/page.tsx must not wrap CompareWorkspace in next/dynamic'
    );
    assert.match(
      versusPageSrc,
      /import\s+LazyCompareWorkspace\s+from\s+['"]@\/components\/compare\/LazyCompareWorkspace['"]/,
      'compare/[versus]/page.tsx must import LazyCompareWorkspace'
    );
    assert.match(
      versusPageSrc,
      /<LazyCompareWorkspace\b[\s\S]*?layout="versus"/,
      'compare/[versus]/page.tsx must render <LazyCompareWorkspace layout="versus" />'
    );
    assert.doesNotMatch(
      versusPageSrc,
      /<CompareWorkspace\b/,
      'compare/[versus]/page.tsx must not mount eager <CompareWorkspace>'
    );

    // Above-the-fold SSR hero and JSON-LD stay 100% SSR unchanged.
    assert.match(versusPageSrc, /<JsonLd\s+data=\{structuredData\}\s*\/>/);
    assert.match(versusPageSrc, /<h1\b/);
    assert.match(versusPageSrc, /<VersusInteractiveScoreboard\b/);
    assert.match(versusPageSrc, /<VersusMatchupSwitcher\b/);
    assert.match(
      versusPageSrc,
      /<section\s+className="[^"]*\bmin-w-0 max-w-full overflow-x-clip bg-elevated py-\[48px\]!">[\s\S]*?<LazyCompareWorkspace\b/
    );

    // /compare/page.tsx uses LazyCompareHubWorkspace + CompareHubSsrFacade (DOS/Rate#4072),
    // not the viewport-gated versus LazyCompareWorkspace or an eager CompareWorkspace import.
    assert.doesNotMatch(
      comparePageSrc,
      /import\s+(?!type\b)[^;]*from\s+['"]@\/components\/compare\/CompareWorkspace['"]/
    );
    assert.match(
      comparePageSrc,
      /import\s+LazyCompareHubWorkspace\s+from\s+['"]@\/components\/compare\/LazyCompareHubWorkspace['"]/
    );
    assert.match(
      comparePageSrc,
      /import\s+CompareHubSsrFacade\s+from\s+['"]@\/components\/compare\/CompareHubSsrFacade['"]/
    );
    assert.match(comparePageSrc, /<LazyCompareHubWorkspace\b/);
    assert.doesNotMatch(comparePageSrc, /\bLazyCompareWorkspace\b/);
  });

  it('keeps LazyCompareWorkspace.tsx strictly React-only runtime imports with client React.lazy and 400px rootMargin', () => {
    assert.equal(LazyCompareWorkspace, NamedLazyCompareWorkspace);
    assert.match(
      loaderSrc,
      /^['"]use client['"];/,
      'LazyCompareWorkspace.tsx must start with "use client"'
    );

    const runtimeImportSpecifiers: string[] = [];
    for (const match of loaderSrc.matchAll(
      /^import\s+(?!type\b)[^;]+?\s+from\s+['"]([^'"]+)['"];/gm
    )) {
      runtimeImportSpecifiers.push(match[1]!);
    }
    assert.deepEqual(
      runtimeImportSpecifiers,
      ['react'],
      'LazyCompareWorkspace.tsx must keep React-only runtime imports'
    );

    assert.match(
      loaderSrc,
      /import\s+type\s+CompareWorkspace\s+from\s+['"]\.\/CompareWorkspace['"];/,
      'CompareWorkspace type import must stay type-only'
    );
    assert.match(
      loaderSrc,
      /const\s+InnerCompareWorkspace\s*=\s*React\.lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/CompareWorkspace['"]\)\s*\);/,
      'InnerCompareWorkspace must use React.lazy dynamic import'
    );
    assert.doesNotMatch(
      loaderSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyCompareWorkspace.tsx must not import next/dynamic'
    );
    assert.equal(COMPARE_WORKSPACE_OBSERVER_OPTIONS.rootMargin, '400px 0px');
    assert.match(loaderSrc, /data-lazy-section="compare-workspace"/);
    assert.match(loaderSrc, /aria-busy="true"/);
    assert.match(loaderSrc, /className="min-h-\[640px\]"/);
  });

  it('renders the CLS-safe placeholder cleanly during SSR without hydrating CompareWorkspace across vi, en, and cs', () => {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const props = {
        initialProducts: SAMPLE_PRODUCTS,
        catalogCandidates: SAMPLE_PRODUCTS,
        initialCategory: 'smartphones' as const,
        hasExplicitSlugs: true,
        locale,
        layout: 'versus' as const,
      };

      const staticHtml = renderToStaticMarkup(
        React.createElement(LazyCompareWorkspace, props)
      );
      assert.equal(
        staticHtml,
        '<div data-lazy-section="compare-workspace" aria-busy="true" class="min-h-[640px]"></div>',
        `${locale}: static SSR markup must match CLS-safe placeholder`
      );

      const ssrHtml = renderToString(
        React.createElement(LazyCompareWorkspace, props)
      );
      assert.match(
        ssrHtml,
        /^<div data-lazy-section="compare-workspace" aria-busy="true" class="min-h-\[640px\]"><\/div>$/,
        `${locale}: renderToString markup must match CLS-safe placeholder`
      );
      assert.equal(
        ssrHtml.includes('<table'),
        false,
        `${locale}: SSR placeholder must not eagerly hydrate CompareWorkspace table`
      );
    }
  });

  it('defers mounting while offscreen at y=0 and mounts once when intersecting within 400px rootMargin', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();
    globalThis.IntersectionObserver = MockIntersectionObserver;

    try {
      const sentinel = createFakeElement();
      let mountCount = 0;
      const cleanup = observeCompareWorkspaceMount(sentinel, () => {
        mountCount += 1;
      });

      assert.equal(records.length, 1);
      const record = records[0]!;
      assert.equal(record.options?.rootMargin, '400px 0px');
      assert.deepEqual(record.observedNodes, [sentinel]);
      assert.equal(mountCount, 0);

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

      // Duplicate callbacks and post-trigger cleanup remain idempotent.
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
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
    }
  });

  it('mounts when intersectionRatio > 0 even if isIntersecting is false', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();
    globalThis.IntersectionObserver = MockIntersectionObserver;

    try {
      let mountCount = 0;
      const cleanup = observeCompareWorkspaceMount(createFakeElement(), () => {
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
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
    }
  });

  it('does not leak beforeprint listener when observe() or constructor triggers callback synchronously', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );
    const originalWindowDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'window'
    );
    const { mockWindow, listeners } = createMockWindow();
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      // 1. Synchronous trigger inside observe()
      const syncObserve = createMockIntersectionObserver({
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
      globalThis.IntersectionObserver = syncObserve.MockIntersectionObserver;

      let observeMounts = 0;
      const cleanupObserve = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          observeMounts += 1;
        }
      );

      assert.equal(observeMounts, 1);
      assert.equal(syncObserve.records[0]!.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
      cleanupObserve();
      assert.equal(syncObserve.records[0]!.disconnectCalls, 1);

      // 2. Synchronous trigger inside constructor
      const syncConstruct = createMockIntersectionObserver({
        onConstruct(callback, instance) {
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
      globalThis.IntersectionObserver = syncConstruct.MockIntersectionObserver;

      let ctorMounts = 0;
      const cleanupCtor = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          ctorMounts += 1;
        }
      );

      assert.equal(ctorMounts, 1);
      assert.equal(syncConstruct.records[0]!.disconnectCalls, 1);
      assert.equal(syncConstruct.records[0]!.observedNodes.length, 0);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
      cleanupCtor();
    } finally {
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
      restoreGlobalProperty('window', originalWindowDesc);
    }
  });

  it('disconnects observer and removes beforeprint listener on cleanup before intersection', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );
    const originalWindowDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'window'
    );
    const { mockWindow, listeners } = createMockWindow();
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeCompareWorkspaceMount(createFakeElement(), () => {
        mountCount += 1;
      });
      const record = records[0]!;
      assert.equal(listeners.get('beforeprint')?.size, 1);

      cleanup();
      assert.equal(record.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);

      // Subsequent callbacks after cleanup must not mount.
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

      // Second cleanup call stays idempotent.
      cleanup();
      assert.equal(record.disconnectCalls, 1);
    } finally {
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
      restoreGlobalProperty('window', originalWindowDesc);
    }
  });

  it('mounts before printing when beforeprint fires at y=0 and removes listener', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );
    const originalWindowDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'window'
    );
    const { mockWindow, listeners } = createMockWindow();
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeCompareWorkspaceMount(createFakeElement(), () => {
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
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
      restoreGlobalProperty('window', originalWindowDesc);
    }
  });

  it('falls back to immediate mount when IntersectionObserver is unavailable, throws, or sentinel is null', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );

    try {
      // 1. IntersectionObserver undefined
      (
        globalThis as unknown as {
          IntersectionObserver: typeof IntersectionObserver | undefined;
        }
      ).IntersectionObserver = undefined;

      let missingIoMounts = 0;
      const cleanupMissing = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          missingIoMounts += 1;
        }
      );
      assert.equal(missingIoMounts, 1);
      cleanupMissing();

      // 2. IntersectionObserver constructor throws
      globalThis.IntersectionObserver = class ThrowingObserver {
        constructor() {
          throw new Error('Observer unavailable');
        }
      } as unknown as typeof IntersectionObserver;

      let ctorThrowMounts = 0;
      const cleanupCtor = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          ctorThrowMounts += 1;
        }
      );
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
      const cleanupObserve = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          observeThrowMounts += 1;
        }
      );
      assert.equal(observeThrowMounts, 1);
      assert.equal(records[0]!.disconnectCalls, 1);
      cleanupObserve();

      // 4. Null sentinel falls back to immediate mount
      let nullNodeMounts = 0;
      const cleanupNull = observeCompareWorkspaceMount(null, () => {
        nullNodeMounts += 1;
      });
      assert.equal(nullNodeMounts, 1);
      cleanupNull();
    } finally {
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
    }
  });

  it('survives hostile globals (throwing IntersectionObserver/window getters and throwing teardown methods)', () => {
    const originalIoDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'IntersectionObserver'
    );
    const originalWindowDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'window'
    );

    try {
      // 1. Hostile IntersectionObserver getter
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        get() {
          throw new Error('Hostile IntersectionObserver getter');
        },
      });
      let hostileGetterMounts = 0;
      const cleanupHostileGetter = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          hostileGetterMounts += 1;
        }
      );
      assert.equal(hostileGetterMounts, 1);
      cleanupHostileGetter();

      // 2. Hostile window.addEventListener throws, IntersectionObserver still mounts
      const ioForAddThrow = createMockIntersectionObserver();
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: ioForAddThrow.MockIntersectionObserver,
      });
      const addThrowWindow = createMockWindow({ throwOnAdd: true });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: addThrowWindow.mockWindow,
      });

      let addThrowMounts = 0;
      const cleanupAddThrow = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          addThrowMounts += 1;
        }
      );
      ioForAddThrow.records[0]!.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 0.5,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(addThrowMounts, 1);
      assert.equal(ioForAddThrow.records[0]!.disconnectCalls, 1);
      cleanupAddThrow();

      // 3. Both observer.disconnect() and window.removeEventListener() throw during trigger & cleanup
      const ioForDisconnectThrow = createMockIntersectionObserver({
        onDisconnect() {
          throw new Error('disconnect failed');
        },
      });
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: ioForDisconnectThrow.MockIntersectionObserver,
      });
      const removeThrowWindow = createMockWindow({ throwOnRemove: true });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: removeThrowWindow.mockWindow,
      });

      let teardownThrowMounts = 0;
      const cleanupTeardown = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          teardownThrowMounts += 1;
        }
      );
      ioForDisconnectThrow.records[0]!.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 1,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(teardownThrowMounts, 1);
      cleanupTeardown();

      // Cleanup before intersection with throwing disconnect and removeEventListener must not throw.
      const cleanupEarly = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          teardownThrowMounts += 1;
        }
      );
      assert.doesNotThrow(() => cleanupEarly());
      assert.equal(teardownThrowMounts, 1);

      // 4. Hostile window getter throws; IntersectionObserver still drives mount
      const ioForWindowGetter = createMockIntersectionObserver();
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: ioForWindowGetter.MockIntersectionObserver,
      });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        get() {
          throw new Error('Hostile window getter');
        },
      });

      let hostileWindowMounts = 0;
      const cleanupHostileWindow = observeCompareWorkspaceMount(
        createFakeElement(),
        () => {
          hostileWindowMounts += 1;
        }
      );
      ioForWindowGetter.records[0]!.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 0.4,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(hostileWindowMounts, 1);
      cleanupHostileWindow();
    } finally {
      restoreGlobalProperty('IntersectionObserver', originalIoDesc);
      restoreGlobalProperty('window', originalWindowDesc);
    }
  });

  it('contains zero em-dashes or en-dashes across all touched files', () => {
    for (const [label, src] of [
      ['LazyCompareWorkspace.tsx', loaderSrc],
      ['compare/[versus]/page.tsx', versusPageSrc],
      ['versus-page-bootstrap-prune.test.ts', versusBootstrapTestSrc],
      ['compare-phone-cards.spec.ts', phoneCardsSpecSrc],
      ['a11y-compare-page.spec.ts', a11yCompareSpecSrc],
      ['lazy-compare-workspace.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
