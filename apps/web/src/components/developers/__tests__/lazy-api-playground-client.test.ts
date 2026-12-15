import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import LazyApiPlaygroundClient, {
  API_PLAYGROUND_ANCHOR_HASHES,
  API_PLAYGROUND_OBSERVER_OPTIONS,
  observeApiPlaygroundViewportMount,
  scrollApiPlaygroundAnchorIntoView,
} from '../LazyApiPlaygroundClient';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const webRootDir = join(webSrcDir, '..');
const lazyLoaderPath = join(
  webSrcDir,
  'components/developers/LazyApiPlaygroundClient.tsx'
);
const developersPagePath = join(webSrcDir, 'app/[locale]/developers/page.tsx');
const pillGroupSpecPath = join(webRootDir, 'e2e/pill-group-state.spec.ts');
const testFilePath = fileURLToPath(import.meta.url);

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

describe('LazyApiPlaygroundClient viewport code-splitting (DOS/Rate#3959)', () => {
  const lazyLoaderSrc = readFileSync(lazyLoaderPath, 'utf8');
  const developersPageSrc = readFileSync(developersPagePath, 'utf8');
  const pillGroupSpecSrc = readFileSync(pillGroupSpecPath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('removes static ApiPlaygroundClient import from developers/page.tsx while preserving SSR docs, ISR, and #playground anchor', () => {
    assert.doesNotMatch(
      developersPageSrc,
      /import\s+[^;]*from\s+['"]@\/components\/developers\/ApiPlaygroundClient['"]/,
      'developers/page.tsx must not statically import ApiPlaygroundClient'
    );
    assert.doesNotMatch(
      developersPageSrc,
      /next\/dynamic[\s\S]*ApiPlaygroundClient/,
      'developers/page.tsx must not wrap ApiPlaygroundClient in next/dynamic'
    );
    assert.doesNotMatch(
      developersPageSrc,
      /<ApiPlaygroundClient\b/,
      'developers/page.tsx must render LazyApiPlaygroundClient instead of eager ApiPlaygroundClient'
    );
    assert.match(
      developersPageSrc,
      /import\s+LazyApiPlaygroundClient\s+from\s+['"]@\/components\/developers\/LazyApiPlaygroundClient['"]/,
      'developers/page.tsx must import LazyApiPlaygroundClient'
    );
    assert.match(
      developersPageSrc,
      /<section\b[^>]*id="playground"[^>]*>[\s\S]*?<LazyApiPlaygroundClient\s*\/>[\s\S]*?<\/section>/,
      'developers/page.tsx must render <LazyApiPlaygroundClient /> inside <section id="playground">'
    );
    assert.ok(
      developersPageSrc.includes('export const revalidate = 300;'),
      'developers/page.tsx must keep revalidate = 300 for ISR'
    );
    assert.doesNotMatch(
      developersPageSrc,
      /\buseSearchParams\b/,
      'developers/page.tsx must not call useSearchParams'
    );
    assert.ok(
      developersPageSrc.includes('<JsonLd') &&
        developersPageSrc.includes('developersWebApiJsonLd(') &&
        !developersPageSrc.includes('<StaticPageJsonLd'),
      'developers/page.tsx must preserve unified developersWebApiJsonLd SSR JSON-LD without duplicate StaticPageJsonLd'
    );
  });

  it('uses React-only runtime imports, React.lazy code-splitting, zero useSearchParams, 400px rootMargin, and #playground anchor', () => {
    assert.match(
      lazyLoaderSrc,
      /^['"]use client['"];/,
      'LazyApiPlaygroundClient.tsx must be a client component'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /^\s*import\s+(?!type\b)[^;]*?from\s+['"](?!react['"])[^'"]+['"]/m,
      'LazyApiPlaygroundClient.tsx must only use React runtime imports'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /^\s*import\s+['"][^'"]+['"]/m,
      'LazyApiPlaygroundClient.tsx must not contain side-effect imports'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /\buseSearchParams\b/,
      'LazyApiPlaygroundClient.tsx must not call useSearchParams() (preserves /developers ISR)'
    );
    assert.doesNotMatch(
      lazyLoaderSrc,
      /from\s+['"]next\/dynamic['"]|import\(\s*['"]next\/dynamic['"]\s*\)/,
      'LazyApiPlaygroundClient.tsx must not import next/dynamic'
    );
    assert.match(
      lazyLoaderSrc,
      /const\s+InnerApiPlaygroundClient\s*=\s*React\.lazy\(\s*\(\)\s*=>\s*import\(['"]\.\/ApiPlaygroundClient['"]\)\s*\)/,
      'InnerApiPlaygroundClient must use React.lazy(() => import("./ApiPlaygroundClient"))'
    );
    assert.equal(API_PLAYGROUND_OBSERVER_OPTIONS.rootMargin, '400px 0px');
    assert.deepEqual(API_PLAYGROUND_ANCHOR_HASHES, ['#playground']);
    assert.match(
      lazyLoaderSrc,
      /data-lazy-section="api-playground"/,
      'LazyApiPlaygroundClient.tsx must emit data-lazy-section="api-playground"'
    );
    assert.match(
      lazyLoaderSrc,
      /min-h-\[480px\]/,
      'Placeholder and Suspense fallback must reserve min-h-[480px] to prevent CLS'
    );
  });

  it('renders CLS-safe aria-busy placeholder cleanly across vi, en, and cs during SSR without hydrating ApiPlaygroundClient', () => {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const messages = pickClientMessages(localeCatalogs[locale], 'developers');
      const element = React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(LazyApiPlaygroundClient)
      );

      const staticHtml = renderToStaticMarkup(element);
      assert.equal(
        staticHtml,
        '<div data-lazy-section="api-playground" aria-busy="true" class="min-h-[480px]"></div>',
        `${locale}: renderToStaticMarkup must render only the CLS-safe placeholder`
      );

      const ssrHtml = renderToString(element);
      assert.equal(
        ssrHtml,
        '<div data-lazy-section="api-playground" aria-busy="true" class="min-h-[480px]"></div>',
        `${locale}: renderToString must render only the CLS-safe placeholder`
      );

      assert.doesNotMatch(
        ssrHtml,
        /playground-code-snippet|copy-api-share-link-btn/,
        `${locale}: SSR output must not hydrate ApiPlaygroundClient eagerly`
      );
      assert.doesNotMatch(
        ssrHtml,
        /[\u2013\u2014]/,
        `${locale}: SSR placeholder must not contain em-dashes or en-dashes`
      );
    }
  });

  it('defers mounting at y=0 with unrelated hash, ignores non-intersecting entries, and mounts once on intersection with full cleanup', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('#mcp');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      const sentinel = createFakeElement();
      let mountCount = 0;
      const cleanup = observeApiPlaygroundViewportMount(sentinel, () => {
        mountCount += 1;
      });

      assert.equal(records.length, 1);
      const record = records[0]!;
      assert.equal(record.options?.rootMargin, '400px 0px');
      assert.deepEqual(record.observedNodes, [sentinel]);
      assert.equal(mountCount, 0);
      assert.equal(listeners.get('beforeprint')?.size, 1);
      assert.equal(listeners.get('hashchange')?.size, 1);

      // Non-intersecting entry keeps playground unmounted.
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
      assert.equal(listeners.get('beforeprint')?.size, 1);
      assert.equal(listeners.get('hashchange')?.size, 1);

      // Intersecting entry triggers mount once and cleans up observer + listeners.
      record.callback(
        [
          {
            isIntersecting: true,
            intersectionRatio: 0.25,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver
      );
      assert.equal(mountCount, 1);
      assert.equal(record.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      assert.equal(listeners.get('hashchange')?.size, 0);

      // Duplicate callbacks and unmount cleanup are idempotent.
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

  it('mounts immediately when initial window.location.hash targets #playground', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners } = createMockWindow('#playground');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeApiPlaygroundViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        }
      );

      assert.equal(mountCount, 1);
      assert.equal(records.length, 0);
      assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
      assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
      cleanup();
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('mounts on hashchange to #playground while ignoring unrelated hashes', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const { mockWindow, listeners, location } = createMockWindow('');
    const { MockIntersectionObserver, records } =
      createMockIntersectionObserver();

    globalThis.IntersectionObserver = MockIntersectionObserver;
    (globalThis as unknown as { window: typeof mockWindow }).window =
      mockWindow;

    try {
      let mountCount = 0;
      const cleanup = observeApiPlaygroundViewportMount(
        createFakeElement(),
        () => {
          mountCount += 1;
        }
      );

      assert.equal(mountCount, 0);
      assert.equal(listeners.get('hashchange')?.size, 1);

      location.hash = '#mcp';
      mockWindow.dispatch('hashchange');
      assert.equal(mountCount, 0);
      assert.equal(records[0]!.disconnectCalls, 0);
      assert.equal(listeners.get('hashchange')?.size, 1);

      location.hash = '#playground';
      mockWindow.dispatch('hashchange');
      assert.equal(mountCount, 1);
      assert.equal(records[0]!.disconnectCalls, 1);
      assert.equal(listeners.get('beforeprint')?.size, 0);
      assert.equal(listeners.get('hashchange')?.size, 0);

      cleanup();
      assert.equal(mountCount, 1);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('scrolls #playground into view for #playground deep-links only and survives throwing DOM methods', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;

    try {
      let sectionScrolls = 0;
      let sentinelScrolls = 0;
      let documentScrolls = 0;

      const sectionEl = {
        scrollIntoView() {
          sectionScrolls += 1;
        },
      } as unknown as Element;

      const sentinelInsideSection = {
        closest(selector: string) {
          return selector === '#playground' ? sectionEl : null;
        },
        scrollIntoView() {
          sentinelScrolls += 1;
        },
      } as unknown as Element;

      // Ignores unrelated hashes so normal scrolling is never hijacked.
      assert.equal(
        scrollApiPlaygroundAnchorIntoView(sentinelInsideSection, ''),
        false
      );
      assert.equal(
        scrollApiPlaygroundAnchorIntoView(sentinelInsideSection, '#mcp'),
        false
      );
      assert.equal(sectionScrolls, 0);
      assert.equal(sentinelScrolls, 0);

      // Scrolls the permanent #playground section when hash is #playground.
      assert.equal(
        scrollApiPlaygroundAnchorIntoView(sentinelInsideSection, '#playground'),
        true
      );
      assert.equal(sectionScrolls, 1);
      assert.equal(sentinelScrolls, 0);

      // Falls back to sentinel when no #playground ancestor exists.
      const standaloneSentinel = {
        closest() {
          return null;
        },
        scrollIntoView() {
          sentinelScrolls += 1;
        },
      } as unknown as Element;
      assert.equal(
        scrollApiPlaygroundAnchorIntoView(standaloneSentinel, '#playground'),
        true
      );
      assert.equal(sentinelScrolls, 1);

      // Falls back to document.getElementById('playground') when sentinel is null.
      (
        globalThis as unknown as { document: Record<string, unknown> }
      ).document = {
        getElementById(id: string) {
          return id === 'playground'
            ? {
                scrollIntoView() {
                  documentScrolls += 1;
                },
              }
            : null;
        },
      };
      assert.equal(
        scrollApiPlaygroundAnchorIntoView(null, '#playground'),
        true
      );
      assert.equal(documentScrolls, 1);

      // Survives throwing closest/scrollIntoView without throwing.
      const throwingSentinel = {
        closest() {
          throw new Error('closest failed');
        },
      } as unknown as Element;
      assert.equal(
        scrollApiPlaygroundAnchorIntoView(throwingSentinel, '#playground'),
        false
      );

      // Integrated with observeApiPlaygroundViewportMount on initial #playground and hashchange.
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
            return selector === '#playground' ? wrapper : null;
          },
        } as unknown as Element;

        const { mockWindow, location } = createMockWindow(
          mode === 'initial' ? '#playground' : ''
        );
        const { MockIntersectionObserver } = createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        const cleanup = observeApiPlaygroundViewportMount(node, () => {
          scrollApiPlaygroundAnchorIntoView(node);
          localMounts += 1;
        });

        if (mode === 'hashchange') {
          assert.equal(localMounts, 0);
          assert.equal(localScrolls, 0);
          location.hash = '#playground';
          mockWindow.dispatch('hashchange');
        }

        assert.equal(localMounts, 1, `${mode}: must mount`);
        assert.equal(
          localScrolls,
          1,
          `${mode}: must scroll #playground into view`
        );
        cleanup();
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

  it('mounts on beforeprint and cleans up all listeners on unmount before intersection', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      // 1. beforeprint triggers mount once and removes both listeners + observer.
      {
        const { mockWindow, listeners } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          }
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

      // 2. Unmount cleanup before intersection removes listeners and suppresses late events.
      {
        const { mockWindow, listeners, location } = createMockWindow('');
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;

        let mountCount = 0;
        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {
            mountCount += 1;
          }
        );
        assert.equal(listeners.get('beforeprint')?.size, 1);
        assert.equal(listeners.get('hashchange')?.size, 1);

        cleanup();
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size, 0);
        assert.equal(listeners.get('hashchange')?.size, 0);

        location.hash = '#playground';
        mockWindow.dispatch('hashchange');
        mockWindow.dispatch('beforeprint');
        records[0]!.callback(
          [
            {
              isIntersecting: true,
              intersectionRatio: 1,
            } as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver
        );
        assert.equal(mountCount, 0);
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('falls back immediately and survives hostile globals without leaking listeners or throwing', () => {
    const originalIO = globalThis.IntersectionObserver;
    const originalWindow = globalThis.window;

    try {
      // 1. Missing IntersectionObserver, non-function IO, and null sentinel mount immediately.
      const { mockWindow: baseWindow } = createMockWindow('');
      (globalThis as unknown as { window: typeof baseWindow }).window =
        baseWindow;
      (
        globalThis as unknown as {
          IntersectionObserver: typeof IntersectionObserver | undefined;
        }
      ).IntersectionObserver = undefined;

      let missingIoMounts = 0;
      observeApiPlaygroundViewportMount(createFakeElement(), () => {
        missingIoMounts += 1;
      })();
      assert.equal(missingIoMounts, 1);

      let nullSentinelMounts = 0;
      const { MockIntersectionObserver: ValidIO } =
        createMockIntersectionObserver();
      globalThis.IntersectionObserver = ValidIO;
      observeApiPlaygroundViewportMount(null, () => {
        nullSentinelMounts += 1;
      })();
      assert.equal(nullSentinelMounts, 1);

      // 2. Throwing constructor mounts immediately.
      globalThis.IntersectionObserver = class ThrowingCtorObserver {
        constructor() {
          throw new Error('IO ctor failed');
        }
      } as unknown as typeof IntersectionObserver;
      let ctorThrowMounts = 0;
      observeApiPlaygroundViewportMount(createFakeElement(), () => {
        ctorThrowMounts += 1;
      })();
      assert.equal(ctorThrowMounts, 1);

      // 3. Throwing observe() AND throwing disconnect() still mounts once with zero listeners.
      {
        const { mockWindow, listeners } = createMockWindow('');
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;
        globalThis.IntersectionObserver = class HostileObserver {
          observe() {
            throw new Error('observe failed');
          }
          disconnect() {
            throw new Error('disconnect failed');
          }
        } as unknown as typeof IntersectionObserver;

        let observeThrowMounts = 0;
        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {
            observeThrowMounts += 1;
          }
        );
        assert.equal(observeThrowMounts, 1);
        assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
        assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
        cleanup();
      }

      // 4. Synchronous callback inside constructor does not call observe() and disconnects cleanly.
      {
        const { mockWindow, listeners } = createMockWindow('');
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;
        let observeCalled = false;
        let disconnectCalled = 0;
        globalThis.IntersectionObserver = class SyncCtorObserver {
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
            observeCalled = true;
          }
          disconnect() {
            disconnectCalled += 1;
          }
        } as unknown as typeof IntersectionObserver;

        let syncCtorMounts = 0;
        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {
            syncCtorMounts += 1;
          }
        );
        assert.equal(syncCtorMounts, 1);
        assert.equal(observeCalled, false);
        assert.equal(disconnectCalled, 1);
        assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
        assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
        cleanup();
      }

      // 5. Synchronous callback inside observe() disconnects cleanly with zero lingering listeners.
      {
        const { mockWindow, listeners } = createMockWindow('');
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;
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

        let syncObserveMounts = 0;
        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {
            syncObserveMounts += 1;
          }
        );
        assert.equal(syncObserveMounts, 1);
        assert.equal(records[0]!.disconnectCalls, 1);
        assert.equal(listeners.get('beforeprint')?.size ?? 0, 0);
        assert.equal(listeners.get('hashchange')?.size ?? 0, 0);
        cleanup();
      }

      // 6. Throwing window.location, addEventListener, and disconnect still tear down safely.
      {
        const { MockIntersectionObserver, records } =
          createMockIntersectionObserver();
        globalThis.IntersectionObserver = MockIntersectionObserver;
        (globalThis as unknown as { window: Record<string, unknown> }).window =
          {
            get location() {
              throw new Error('Blocked location');
            },
            addEventListener() {
              throw new Error('Blocked addEventListener');
            },
            removeEventListener() {
              throw new Error('Blocked removeEventListener');
            },
          };

        let mounts = 0;
        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {
            mounts += 1;
          }
        );
        assert.equal(mounts, 0);
        assert.equal(records.length, 1);
        // Non-array / sparse / nullish entries do not throw.
        assert.doesNotThrow(() => {
          records[0]!.callback(
            null as unknown as IntersectionObserverEntry[],
            {} as IntersectionObserver
          );
          const sparse: IntersectionObserverEntry[] = new Array(2);
          sparse[1] = undefined as unknown as IntersectionObserverEntry;
          records[0]!.callback(sparse, {} as IntersectionObserver);
        });
        assert.equal(mounts, 0);
        assert.doesNotThrow(() => cleanup());
        assert.equal(records[0]!.disconnectCalls, 1);
      }

      // 7. Throwing disconnect() and throwing removeEventListener('beforeprint') still remove hashchange.
      {
        const { mockWindow, listeners } = createMockWindow('');
        const origRemove = mockWindow.removeEventListener.bind(mockWindow);
        mockWindow.removeEventListener = (
          type: string,
          listener: EventListener
        ) => {
          if (type === 'beforeprint') {
            throw new Error('removeEventListener failed');
          }
          origRemove(type, listener);
        };
        (globalThis as unknown as { window: typeof mockWindow }).window =
          mockWindow;
        globalThis.IntersectionObserver = class ThrowingDisconnectObserver {
          observe() {}
          disconnect() {
            throw new Error('disconnect failed');
          }
        } as unknown as typeof IntersectionObserver;

        const cleanup = observeApiPlaygroundViewportMount(
          createFakeElement(),
          () => {}
        );
        assert.equal(listeners.get('beforeprint')?.size, 1);
        assert.equal(listeners.get('hashchange')?.size, 1);
        assert.doesNotThrow(() => cleanup());
        assert.equal(listeners.get('hashchange')?.size, 0);
      }
    } finally {
      globalThis.IntersectionObserver = originalIO;
      (globalThis as unknown as { window: typeof originalWindow }).window =
        originalWindow;
    }
  });

  it('reveals the api-playground lazy section in e2e/pill-group-state.spec.ts and contains zero em/en-dashes', () => {
    assert.match(
      pillGroupSpecSrc,
      /lazySection:\s*['"]api-playground['"]/,
      'pill-group-state.spec.ts must declare lazySection: "api-playground" for /developers pill groups'
    );
    assert.match(
      pillGroupSpecSrc,
      /revealLazySectionIfPresent\(\s*page\s*,\s*['"]api-playground['"]\s*\)/,
      'pill-group-state.spec.ts must call revealLazySectionIfPresent(page, "api-playground") before testing pill toggle'
    );

    for (const [label, src] of [
      ['LazyApiPlaygroundClient.tsx', lazyLoaderSrc],
      ['developers/page.tsx', developersPageSrc],
      ['pill-group-state.spec.ts', pillGroupSpecSrc],
      ['lazy-api-playground-client.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${label} must not contain em-dashes or en-dashes`
      );
    }
  });
});
