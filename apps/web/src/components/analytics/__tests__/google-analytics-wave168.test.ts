import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GA_SCRIPT_ELEMENT_ID } from '@/lib/analytics';
import {
  GA_FALLBACK_DELAY_MS,
  GA_INTERACTION_EVENTS,
  GoogleAnalytics,
  injectGoogleAnalytics,
  runGoogleAnalyticsEffect,
  scheduleGoogleAnalytics,
  type AnalyticsDocument,
  type AnalyticsSchedulerWindow,
  type AnalyticsScriptElement,
  type AnalyticsWindow,
} from '../GoogleAnalytics';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'GoogleAnalytics.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);
const VALID_GA_ID = 'G-RATEVN2026';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function createScriptStub(): AnalyticsScriptElement {
  return { id: '', async: false, src: '' };
}

function createMockDoc(
  overrides: Partial<AnalyticsDocument> = {},
  appended: AnalyticsScriptElement[] = []
): { doc: AnalyticsDocument; appended: AnalyticsScriptElement[] } {
  const doc: AnalyticsDocument = {
    readyState: 'complete',
    getElementById(id: string) {
      return appended.find((node) => node.id === id) ?? null;
    },
    createElement() {
      return createScriptStub();
    },
    head: {
      appendChild(node: AnalyticsScriptElement) {
        appended.push(node);
        return node;
      },
    },
    documentElement: null,
    ...overrides,
  };
  return { doc, appended };
}

function withGlobalProp<T>(
  key: 'window' | 'document',
  descriptor: PropertyDescriptor | undefined,
  run: () => T
): T {
  const target = globalThis as Record<string, unknown>;
  const hadOwn = Object.hasOwn(target, key);
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(target, key) : null;
  if (descriptor === undefined) {
    delete target[key];
  } else {
    Object.defineProperty(target, key, {
      configurable: true,
      ...descriptor,
    });
  }
  try {
    return run();
  } finally {
    if (prevDesc) {
      Object.defineProperty(target, key, prevDesc);
    } else {
      delete target[key];
    }
  }
}

describe('GoogleAnalytics Wave 168 hardening (DOS/Rate#5631)', () => {
  it('guards injectGoogleAnalytics against nullish, primitive, and revoked window/document inputs', () => {
    const { doc, appended } = createMockDoc();
    const win: AnalyticsWindow = {};

    for (const badWin of [
      null,
      undefined,
      'win',
      42,
      true,
      makeRevokedProxy({}),
    ]) {
      assert.equal(
        injectGoogleAnalytics(
          VALID_GA_ID,
          badWin as unknown as AnalyticsWindow,
          doc
        ),
        false
      );
    }

    for (const badDoc of [
      null,
      undefined,
      'doc',
      42,
      false,
      makeRevokedProxy({}),
    ]) {
      assert.equal(
        injectGoogleAnalytics(
          VALID_GA_ID,
          win,
          badDoc as unknown as AnalyticsDocument
        ),
        false
      );
    }

    assert.equal(appended.length, 0);
    assert.equal(win.dataLayer, undefined);
    assert.equal(win.gtag, undefined);
  });

  it('guards injectGoogleAnalytics against throwing DOM getters, createElement, and appendChild', () => {
    // Throwing getElementById method and getter
    {
      const win: AnalyticsWindow = {};
      const { doc } = createMockDoc({
        getElementById() {
          throw new Error('getElementById blocked');
        },
      });
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
      assert.equal(win.dataLayer, undefined);
      assert.equal(win.gtag, undefined);
    }
    {
      const win: AnalyticsWindow = {};
      const doc = Object.defineProperty(createMockDoc().doc, 'getElementById', {
        get() {
          throw new Error('getElementById getter boom');
        },
      });
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
    }

    // Throwing doc.head falls back cleanly to doc.documentElement
    {
      const win: AnalyticsWindow = {};
      const fallbackAppended: AnalyticsScriptElement[] = [];
      const doc = {
        readyState: 'complete',
        getElementById: () => null,
        createElement: () => createScriptStub(),
        get head(): AnalyticsDocument['head'] {
          throw new Error('head restricted');
        },
        documentElement: {
          appendChild(node: AnalyticsScriptElement) {
            fallbackAppended.push(node);
            return node;
          },
        },
      } as unknown as AnalyticsDocument;
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), true);
      assert.equal(fallbackAppended.length, 1);
      assert.equal(fallbackAppended[0]?.id, GA_SCRIPT_ELEMENT_ID);
    }

    // Both doc.head and doc.documentElement throw or lack appendChild
    {
      const win: AnalyticsWindow = {};
      const doc = {
        readyState: 'complete',
        getElementById: () => null,
        createElement: () => createScriptStub(),
        get head(): AnalyticsDocument['head'] {
          throw new Error('head blocked');
        },
        get documentElement(): AnalyticsDocument['documentElement'] {
          throw new Error('documentElement blocked');
        },
      } as unknown as AnalyticsDocument;
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
      assert.equal(win.dataLayer, undefined);
    }

    // Throwing createElement, null return, or frozen script element
    for (const createElement of [
      () => {
        throw new Error('createElement blocked');
      },
      () => null as unknown as AnalyticsScriptElement,
      () => Object.freeze(createScriptStub()),
    ]) {
      const win: AnalyticsWindow = {};
      const { doc, appended } = createMockDoc({ createElement });
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
      assert.equal(appended.length, 0);
      assert.equal(win.dataLayer, undefined);
      assert.equal(win.gtag, undefined);
    }

    // Throwing container.appendChild fails closed without throwing
    {
      const win: AnalyticsWindow = {};
      const { doc } = createMockDoc({
        head: {
          appendChild() {
            throw new Error('appendChild blocked by CSP');
          },
        },
      });
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
    }
  });

  it('guards injectGoogleAnalytics against frozen/read-only window.dataLayer, window.gtag, and frozen/revoked dataLayer.push', () => {
    // Frozen window without dataLayer
    {
      const frozenWin = Object.freeze({}) as AnalyticsWindow;
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, frozenWin, doc), false);
      assert.equal(appended.length, 0);
    }

    // Frozen window with mutable dataLayer (cannot assign win.gtag)
    {
      const mutableLayer: unknown[] = [];
      const frozenWin = Object.freeze({
        dataLayer: mutableLayer,
      }) as AnalyticsWindow;
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, frozenWin, doc), false);
      assert.equal(appended.length, 0);
      assert.equal(mutableLayer.length, 0);
    }

    // Read-only non-array dataLayer
    {
      const win: AnalyticsWindow = {};
      Object.defineProperty(win, 'dataLayer', {
        value: 'not-an-array',
        writable: false,
        configurable: true,
      });
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
      assert.equal(appended.length, 0);
    }

    // Read-only win.dataLayer holding a valid mutable array still succeeds
    {
      const win: AnalyticsWindow = {};
      const existingLayer: unknown[] = [];
      Object.defineProperty(win, 'dataLayer', {
        value: existingLayer,
        writable: false,
        configurable: true,
      });
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), true);
      assert.equal(appended.length, 1);
      assert.equal(existingLayer.length, 2);
    }

    // Read-only win.gtag fails closed without pushing or appending script
    {
      const win: AnalyticsWindow = { dataLayer: [] };
      Object.defineProperty(win, 'gtag', {
        value: () => {},
        writable: false,
        configurable: true,
      });
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
      assert.equal(appended.length, 0);
      assert.equal(win.dataLayer?.length, 0);
    }

    // Frozen, sealed, revoked, and push-throwing dataLayer fail closed
    const hostileLayers: unknown[] = [
      Object.freeze([]),
      Object.seal([]),
      Object.preventExtensions([]),
      makeRevokedProxy([]),
      new Proxy([] as unknown[], {
        get(target, prop, receiver) {
          if (prop === 'push') {
            return () => {
              throw new Error('push blocked');
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
    ];
    for (const hostileLayer of hostileLayers) {
      const win: AnalyticsWindow = {
        dataLayer: hostileLayer as unknown[],
      };
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), false);
      assert.equal(appended.length, 0);
    }

    // Post-injection win.gtag(...) calls stay safe if dataLayer is later frozen or revoked
    {
      const revocable = Proxy.revocable([] as unknown[], {});
      const win: AnalyticsWindow = { dataLayer: revocable.proxy };
      const { doc, appended } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), true);
      assert.equal(appended.length, 1);
      assert.equal(typeof win.gtag, 'function');

      revocable.revoke();
      assert.doesNotThrow(() => {
        win.gtag?.('event', 'page_view', { page_path: '/test' });
      });
    }
    {
      const layer: unknown[] = [];
      const win: AnalyticsWindow = { dataLayer: layer };
      const { doc } = createMockDoc();
      assert.equal(injectGoogleAnalytics(VALID_GA_ID, win, doc), true);
      Object.freeze(layer);
      assert.doesNotThrow(() => {
        win.gtag?.('event', 'scroll');
      });
    }
  });

  it('isolates per-call removeEventListener and clearTimeout throws in scheduleGoogleAnalytics teardown', () => {
    const listeners = new Map<string, Set<() => void>>();
    const removedTypes: string[] = [];
    const clearedHandles: number[] = [];

    const win: AnalyticsSchedulerWindow = {
      addEventListener(type, fn) {
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type, fn) {
        removedTypes.push(type);
        listeners.get(type)?.delete(fn);
        if (type === 'pointerdown' || type === 'scroll' || type === 'load') {
          throw new Error(`removeEventListener failed for ${type}`);
        }
      },
      setTimeout() {
        return 0;
      },
      clearTimeout(handle) {
        clearedHandles.push(handle);
        throw new Error('clearTimeout restricted');
      },
    };
    const { doc, appended } = createMockDoc({ readyState: 'interactive' });

    const cleanup = scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
    // Fire load to arm timer with handle 0 (falsy numeric handle must still be cleared)
    const loadListener = [...(listeners.get('load') ?? [])][0];
    assert.equal(typeof loadListener, 'function');
    loadListener?.();

    assert.doesNotThrow(() => cleanup());
    assert.deepEqual(
      new Set(removedTypes),
      new Set([...GA_INTERACTION_EVENTS, 'load'])
    );
    for (const ev of [...GA_INTERACTION_EVENTS, 'load']) {
      assert.equal(listeners.get(ev)?.size ?? 0, 0);
    }
    assert.deepEqual(clearedHandles, [0]);
    assert.equal(appended.length, 0);

    // Second cleanup call is an idempotent no-op
    assert.doesNotThrow(() => cleanup());
    assert.deepEqual(clearedHandles, [0]);
  });

  it('cleans up already-registered listeners on mid-registration addEventListener or readyState throws', () => {
    // 1. Mid-registration throw on 3rd interaction event ('scroll') cleans up 'pointerdown' and 'keydown'
    {
      const active = new Map<string, Set<() => void>>();
      const removed: string[] = [];
      const win: AnalyticsSchedulerWindow = {
        addEventListener(type, fn) {
          if (type === 'scroll') {
            throw new Error('scroll listener blocked');
          }
          const set = active.get(type) ?? new Set<() => void>();
          set.add(fn);
          active.set(type, set);
        },
        removeEventListener(type, fn) {
          removed.push(type);
          active.get(type)?.delete(fn);
          if (type === 'pointerdown') {
            throw new Error('pointerdown removal failed');
          }
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
      };
      const { doc } = createMockDoc({ readyState: 'complete' });

      let cleanup: (() => void) | undefined;
      assert.doesNotThrow(() => {
        cleanup = scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
      });
      assert.deepEqual(removed, ['pointerdown', 'keydown']);
      assert.equal(active.get('pointerdown')?.size ?? 0, 0);
      assert.equal(active.get('keydown')?.size ?? 0, 0);
      assert.doesNotThrow(() => cleanup?.());
    }

    // 2. Throwing doc.readyState cleans up all 4 already-registered interaction listeners
    {
      const active = new Map<string, Set<() => void>>();
      const win: AnalyticsSchedulerWindow = {
        addEventListener(type, fn) {
          const set = active.get(type) ?? new Set<() => void>();
          set.add(fn);
          active.set(type, set);
        },
        removeEventListener(type, fn) {
          active.get(type)?.delete(fn);
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
      };
      const doc = {
        get readyState(): string {
          throw new Error('readyState getter blocked');
        },
        getElementById: () => null,
        createElement: () => createScriptStub(),
        head: null,
        documentElement: null,
      } as unknown as AnalyticsDocument;

      let cleanup: (() => void) | undefined;
      assert.doesNotThrow(() => {
        cleanup = scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
      });
      for (const ev of GA_INTERACTION_EVENTS) {
        assert.equal(active.get(ev)?.size ?? 0, 0);
      }
      assert.doesNotThrow(() => cleanup?.());
    }

    // 3. Throwing win.addEventListener('load', ...) cleans up all 4 interaction listeners
    {
      const active = new Map<string, Set<() => void>>();
      const win: AnalyticsSchedulerWindow = {
        addEventListener(type, fn) {
          if (type === 'load') {
            throw new Error('load listener blocked');
          }
          const set = active.get(type) ?? new Set<() => void>();
          set.add(fn);
          active.set(type, set);
        },
        removeEventListener(type, fn) {
          active.get(type)?.delete(fn);
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
      };
      const { doc } = createMockDoc({ readyState: 'loading' });

      assert.doesNotThrow(() => {
        scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
      });
      for (const ev of GA_INTERACTION_EVENTS) {
        assert.equal(active.get(ev)?.size ?? 0, 0);
      }
    }

    // 4. Nullish / revoked win or missing addEventListener returns safe no-op
    {
      const { doc } = createMockDoc();
      assert.doesNotThrow(() => {
        const c1 = scheduleGoogleAnalytics(
          VALID_GA_ID,
          null as unknown as AnalyticsSchedulerWindow,
          doc
        );
        c1();
        const c2 = scheduleGoogleAnalytics(
          VALID_GA_ID,
          makeRevokedProxy({}) as unknown as AnalyticsSchedulerWindow,
          doc
        );
        c2();
        const c3 = scheduleGoogleAnalytics(
          VALID_GA_ID,
          {} as unknown as AnalyticsSchedulerWindow,
          doc
        );
        c3();
      });
    }
  });

  it('validates setTimeout in armFallbackTimer and isolates DOM/teardown errors inside trigger', () => {
    // 1. Missing or throwing setTimeout does not throw and keeps interaction listeners active
    for (const badSetTimeout of [
      undefined,
      null,
      'not-a-function',
      () => {
        throw new Error('setTimeout blocked');
      },
    ]) {
      const listeners = new Map<string, Set<() => void>>();
      const win = {
        addEventListener(type: string, fn: () => void) {
          const set = listeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          listeners.set(type, set);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
        setTimeout: badSetTimeout,
        clearTimeout: () => {},
      } as unknown as AnalyticsSchedulerWindow;
      const { doc, appended } = createMockDoc({ readyState: 'interactive' });

      const cleanup = scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
      const loadFn = [...(listeners.get('load') ?? [])][0];
      assert.doesNotThrow(() => loadFn?.());
      assert.equal(appended.length, 0);

      // User interaction still injects cleanly even though fallback timer could not arm
      const pointerFn = [...(listeners.get('pointerdown') ?? [])][0];
      assert.doesNotThrow(() => pointerFn?.());
      assert.equal(appended.length, 1);
      cleanup();
    }

    // 2. trigger() isolates DOM/teardown throws during pointerdown/scroll/keydown
    for (const eventName of ['pointerdown', 'scroll', 'keydown'] as const) {
      const listeners = new Map<string, Set<() => void>>();
      let clearedTimer = false;
      const win: AnalyticsSchedulerWindow = {
        addEventListener(type, fn) {
          const set = listeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          listeners.set(type, set);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
          if (type === eventName) {
            throw new Error(`removeEventListener boom on ${type}`);
          }
        },
        setTimeout: () => 42,
        clearTimeout(id) {
          if (id === 42) clearedTimer = true;
          throw new Error('clearTimeout boom');
        },
      };
      const { doc } = createMockDoc({
        readyState: 'complete',
        getElementById() {
          throw new Error('DOM exploded inside event handler');
        },
      });

      const cleanup = scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
      const handler = [...(listeners.get(eventName) ?? [])][0];
      assert.equal(typeof handler, 'function');
      assert.doesNotThrow(() => handler?.());
      assert.equal(clearedTimer, true);
      for (const ev of GA_INTERACTION_EVENTS) {
        assert.equal(listeners.get(ev)?.size ?? 0, 0);
      }
      assert.doesNotThrow(() => cleanup());
    }

    // 3. Synchronous setTimeout firing trigger immediately does not leak a stale timer handle
    {
      const cleared: number[] = [];
      const win: AnalyticsSchedulerWindow = {
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout(cb) {
          cb();
          return 99;
        },
        clearTimeout(id) {
          cleared.push(id);
        },
      };
      const { doc, appended } = createMockDoc({ readyState: 'complete' });
      const cleanup = scheduleGoogleAnalytics(VALID_GA_ID, win, doc);
      assert.equal(appended.length, 1);
      cleanup();
      assert.deepEqual(cleared, []);
    }
  });

  it('guards GoogleAnalytics component and runGoogleAnalyticsEffect against missing/throwing globals and scheduler failures', () => {
    // Component renders null (zero DOM output)
    assert.equal(
      renderToStaticMarkup(
        React.createElement(GoogleAnalytics, { measurementId: VALID_GA_ID })
      ),
      ''
    );
    assert.equal(
      renderToStaticMarkup(
        React.createElement(GoogleAnalytics, { measurementId: 'invalid' })
      ),
      ''
    );

    // Missing window/document globals (default Node environment)
    withGlobalProp('window', undefined, () => {
      withGlobalProp('document', undefined, () => {
        assert.equal(runGoogleAnalyticsEffect(VALID_GA_ID), undefined);
      });
    });

    // Throwing window getter
    withGlobalProp(
      'window',
      {
        get() {
          throw new Error('window global restricted');
        },
      },
      () => {
        assert.equal(runGoogleAnalyticsEffect(VALID_GA_ID), undefined);
      }
    );

    // Throwing document getter
    withGlobalProp('window', { value: {}, writable: true }, () => {
      withGlobalProp(
        'document',
        {
          get() {
            throw new Error('document global restricted');
          },
        },
        () => {
          assert.equal(runGoogleAnalyticsEffect(VALID_GA_ID), undefined);
        }
      );
    });

    // Throwing scheduler and throwing cleanup function are isolated
    const { doc } = createMockDoc();
    withGlobalProp('window', { value: {}, writable: true }, () => {
      withGlobalProp('document', { value: doc, writable: true }, () => {
        assert.equal(
          runGoogleAnalyticsEffect(VALID_GA_ID, () => {
            throw new Error('scheduler boom');
          }),
          undefined
        );

        const safeCleanup = runGoogleAnalyticsEffect(VALID_GA_ID, () => {
          return () => {
            throw new Error('cleanup boom');
          };
        });
        assert.equal(typeof safeCleanup, 'function');
        assert.doesNotThrow(() => safeCleanup?.());
      });
    });

    // Valid globals invoke scheduleGoogleAnalytics and return a working cleanup
    const listeners = new Map<string, Set<() => void>>();
    const mockWin: AnalyticsSchedulerWindow = {
      addEventListener(type, fn) {
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      setTimeout: () => 7,
      clearTimeout: () => {},
    };
    withGlobalProp('window', { value: mockWin, writable: true }, () => {
      withGlobalProp('document', { value: doc, writable: true }, () => {
        const cleanup = runGoogleAnalyticsEffect(VALID_GA_ID);
        assert.equal(typeof cleanup, 'function');
        assert.equal(listeners.get('pointerdown')?.size, 1);
        cleanup?.();
        assert.equal(listeners.get('pointerdown')?.size, 0);
      });
    });
  });

  it('preserves GA4 constants and contains zero em-dashes or en-dashes', () => {
    assert.equal(GA_FALLBACK_DELAY_MS, 6000);
    const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
    const testSrc = readFileSync(TEST_PATH, 'utf8');
    assert.match(componentSrc, /transport_type:\s*['"]beacon['"]/);
    assert.doesNotMatch(componentSrc, /[\u2013\u2014]/);
    assert.doesNotMatch(testSrc, /[\u2013\u2014]/);
  });
});
