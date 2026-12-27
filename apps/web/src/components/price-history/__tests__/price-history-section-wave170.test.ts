import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import type { MasterProductPriceHistorySummary } from '../../../lib/rate-domain';
import PriceHistorySection, {
  MAX_PENDING_PRICE_HISTORY_OBJECT_URLS,
  PRICE_HISTORY_CHART_VIEWBOX_HEIGHT,
  PRICE_HISTORY_CHART_VIEWBOX_WIDTH,
  PRICE_HISTORY_COPIED_RESET_DELAY_MS,
  PRICE_HISTORY_DEFAULT_LABEL_UNITS,
  PRICE_HISTORY_MAX_LABEL_UNITS,
  PRICE_HISTORY_MIN_CHART_RECT_PX,
  PRICE_HISTORY_MIN_CHART_SCALE,
  PRICE_HISTORY_MIN_LABEL_UNITS,
  PRICE_HISTORY_OBJECT_URL_REVOKE_DELAY_MS,
  attachPriceHistoryChartResizeObserver,
  clearPriceHistoryCopyTimer,
  computePriceHistoryChartLabelUnits,
  createPriceHistoryDeferredObjectUrlRevoker,
  disconnectPriceHistoryChartObserver,
  formatPriceHistoryExportDateStamp,
  readSafePriceHistoryClipboard,
  runGuardedPriceHistoryCopy,
  serializePriceHistoryJsonExport,
  triggerPriceHistoryBlobDownload,
  writePriceHistoryTextToClipboard,
  type PriceHistoryChartElementLike,
  type PriceHistoryClipboardLike,
  type PriceHistoryDownloadAnchorLike,
  type PriceHistoryDownloadDocumentLike,
  type PriceHistoryResizeObserverCtor,
  type PriceHistoryResizeObserverLike,
} from '../PriceHistorySection';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'PriceHistorySection.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeTimerHarness() {
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  let nextId = 1;

  const setTimeoutFn = (fn: () => void, ms: number) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (timer: ReturnType<typeof setTimeout>) => {
    const id = timer as unknown as number;
    cleared.push(id);
    scheduled.delete(id);
  };

  const fire = (id: number) => {
    const entry = scheduled.get(id);
    assert.ok(entry, `Expected timer ${id} to be scheduled`);
    scheduled.delete(id);
    entry.fn();
  };

  const fireAll = () => {
    for (const [id, entry] of Array.from(scheduled.entries())) {
      scheduled.delete(id);
      entry.fn();
    }
  };

  return { scheduled, cleared, setTimeoutFn, clearTimeoutFn, fire, fireAll };
}

describe('PriceHistorySection Wave 170 hardening (DOS/Rate#5661)', () => {
  describe('static source guards and wiring invariants', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, or unguarded legacy patterns', () => {
      for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero Unicode em-dashes, en-dashes, or HTML dash entities`
        );
      }

      const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
      assert.match(componentSrc, /attachPriceHistoryChartResizeObserver\(/);
      assert.match(componentSrc, /disconnectPriceHistoryChartObserver\(/);
      assert.match(componentSrc, /readSafePriceHistoryClipboard\(/);
      assert.match(componentSrc, /writePriceHistoryTextToClipboard\(/);
      assert.match(componentSrc, /runGuardedPriceHistoryCopy\(/);
      assert.match(componentSrc, /clearPriceHistoryCopyTimer\(copyTimerRef\)/);
      assert.match(componentSrc, /downloadRevokerRef\.current\?\.flushAll\(\)/);
      assert.match(componentSrc, /serializePriceHistoryJsonExport\(payload\)/);
      assert.match(componentSrc, /triggerPriceHistoryBlobDownload\(/);

      // Ensure raw unguarded legacy patterns were removed from component handlers.
      const componentBody = componentSrc.slice(
        componentSrc.indexOf('export default function PriceHistorySection')
      );
      assert.doesNotMatch(
        componentBody,
        /new ResizeObserver\(/,
        'component must route ResizeObserver through attachPriceHistoryChartResizeObserver'
      );
      assert.doesNotMatch(
        componentBody,
        /navigator\.clipboard\.writeText\(/,
        'component must route clipboard writes through guarded helpers'
      );
      assert.doesNotMatch(
        componentBody,
        /setTimeout\(\(\)\s*=>\s*setCopiedHistoryMd\(false\)/,
        'component must not schedule untracked raw setTimeout for copiedHistoryMd'
      );
      assert.doesNotMatch(
        componentBody,
        /URL\.revokeObjectURL\(/,
        'component must not synchronously revoke object URLs in handlers'
      );
      assert.doesNotMatch(
        componentBody,
        /new Blob\(/,
        'component must route blob creation through triggerPriceHistoryBlobDownload'
      );
    });
  });

  describe('chart ResizeObserver and dimension bounds', () => {
    it('computes bounded finite labelUnits and rejects non-finite, sub-bound, or hostile rects', () => {
      assert.equal(
        computePriceHistoryChartLabelUnits({
          width: PRICE_HISTORY_CHART_VIEWBOX_WIDTH,
          height: PRICE_HISTORY_CHART_VIEWBOX_HEIGHT,
        }),
        PRICE_HISTORY_DEFAULT_LABEL_UNITS
      );
      assert.equal(
        computePriceHistoryChartLabelUnits({ width: 580, height: 198 }),
        18.4
      );
      assert.equal(
        computePriceHistoryChartLabelUnits({ width: 410, height: 140 }),
        26
      );
      assert.equal(
        computePriceHistoryChartLabelUnits({ width: 1640, height: 560 }),
        6.5
      );
      // Exact minimum scale boundary (0.2 -> 65 units)
      assert.equal(
        computePriceHistoryChartLabelUnits({
          width:
            PRICE_HISTORY_CHART_VIEWBOX_WIDTH * PRICE_HISTORY_MIN_CHART_SCALE,
          height:
            PRICE_HISTORY_CHART_VIEWBOX_HEIGHT * PRICE_HISTORY_MIN_CHART_SCALE,
        }),
        PRICE_HISTORY_MAX_LABEL_UNITS
      );

      // Throwing width/height getters
      const throwingWidthRect = {};
      Object.defineProperty(throwingWidthRect, 'width', {
        get() {
          throw new Error('width getter blocked');
        },
      });
      const throwingHeightRect = { width: 820 };
      Object.defineProperty(throwingHeightRect, 'height', {
        get() {
          throw new Error('height getter blocked');
        },
      });

      const badRects: unknown[] = [
        null,
        undefined,
        'rect',
        [],
        makeRevokedProxy({ width: 820, height: 280 }),
        throwingWidthRect,
        throwingHeightRect,
        { width: 0, height: 280 },
        { width: 820, height: 0 },
        { width: -100, height: 280 },
        { width: 820, height: -50 },
        { width: Number.NaN, height: 280 },
        { width: 820, height: Number.NaN },
        { width: Number.POSITIVE_INFINITY, height: 280 },
        { width: 820, height: Number.NEGATIVE_INFINITY },
        { width: '820', height: '280' },
        { width: PRICE_HISTORY_MIN_CHART_RECT_PX - 0.1, height: 280 },
        { width: 820, height: PRICE_HISTORY_MIN_CHART_RECT_PX - 0.1 },
        { width: 1e-300, height: 1e-300 },
        { width: 10, height: 10 },
        { width: 163, height: 280 },
        { width: 820, height: 55 },
        // Huge dimensions whose rounded labelUnits falls below minimum positive floor
        { width: 1_000_000, height: 1_000_000 },
      ];
      for (const bad of badRects) {
        const result = computePriceHistoryChartLabelUnits(bad);
        assert.equal(result, null, `Expected null for invalid rect`);
      }
      assert.ok(PRICE_HISTORY_MIN_LABEL_UNITS >= 1);
    });

    it('skips redundant setLabelUnits updates and updates only when scaled units change', () => {
      let currentRect = { width: 820, height: 280 };
      let rectReads = 0;
      const el: PriceHistoryChartElementLike = {
        getBoundingClientRect() {
          rectReads += 1;
          return currentRect;
        },
      };

      let observerCallback: (() => void) | null = null;
      let observeCount = 0;
      let disconnectCount = 0;
      class MockResizeObserver implements PriceHistoryResizeObserverLike {
        constructor(cb: () => void) {
          observerCallback = cb;
        }
        observe(target: unknown) {
          assert.equal(target, el);
          observeCount += 1;
        }
        disconnect() {
          disconnectCount += 1;
        }
      }

      const observerRef = {
        current: null as PriceHistoryResizeObserverLike | null,
      };
      const mountedRef = { current: true };
      const lastUnitsRef = { current: PRICE_HISTORY_DEFAULT_LABEL_UNITS };
      const updates: number[] = [];

      const cleanup = attachPriceHistoryChartResizeObserver(el, {
        observerRef,
        mountedRef,
        lastUnitsRef,
        setLabelUnits: (next) => updates.push(next),
        ResizeObserverCtor:
          MockResizeObserver as PriceHistoryResizeObserverCtor,
      });

      assert.equal(rectReads, 1);
      assert.equal(observeCount, 1);
      assert.ok(observerRef.current !== null);
      assert.deepEqual(
        updates,
        [] as number[],
        'Initial 820x280 measurement equals default 13 and must skip redundant setLabelUnits'
      );

      // Resize to 410x140 -> 26 units
      currentRect = { width: 410, height: 140 };
      observerCallback!();
      assert.deepEqual(updates, [26]);
      assert.equal(lastUnitsRef.current, 26);

      // Same size callback -> must skip redundant state update
      observerCallback!();
      assert.deepEqual(updates, [26]);

      // Non-finite measurement -> ignored, keeps 26
      currentRect = { width: Number.NaN, height: 140 };
      observerCallback!();
      assert.deepEqual(updates, [26]);
      assert.equal(lastUnitsRef.current, 26);

      // Resize back to 820x280 -> updates back to 13
      currentRect = { width: 820, height: 280 };
      observerCallback!();
      assert.deepEqual(updates, [26, 13]);
      assert.equal(lastUnitsRef.current, 13);

      // Unmount guard: callback after cleanup must not read layout or set state
      const readsBeforeCleanup = rectReads;
      cleanup();
      assert.equal(disconnectCount, 1);
      assert.equal(observerRef.current, null);

      currentRect = { width: 580, height: 198 };
      observerCallback!();
      assert.equal(rectReads, readsBeforeCleanup);
      assert.deepEqual(updates, [26, 13]);

      // Second cleanup is idempotent
      cleanup();
      assert.equal(disconnectCount, 1);
    });

    it('guards unmount via mountedRef and survives throwing disconnect, getBoundingClientRect, constructor, observe, and setter', () => {
      // 1. Throwing previous disconnect() still clears ref and proceeds cleanly
      let oldDisconnectCalls = 0;
      const oldObserver: PriceHistoryResizeObserverLike = {
        disconnect() {
          oldDisconnectCalls += 1;
          throw new Error('disconnect boom');
        },
      };
      const observerRef = {
        current: oldObserver as PriceHistoryResizeObserverLike | null,
      };
      disconnectPriceHistoryChartObserver(observerRef);
      assert.equal(oldDisconnectCalls, 1);
      assert.equal(observerRef.current, null);

      // 2. Null element or unmounted ref returns safe cleanup without constructing observer
      let constructed = 0;
      class CountingObserver implements PriceHistoryResizeObserverLike {
        constructor() {
          constructed += 1;
        }
        observe() {}
        disconnect() {}
      }
      const mountedRef = { current: false };
      const lastUnitsRef = { current: 13 };
      const updates: number[] = [];
      const el: PriceHistoryChartElementLike = {
        getBoundingClientRect: () => ({ width: 410, height: 140 }),
      };

      const noop1 = attachPriceHistoryChartResizeObserver(el, {
        observerRef,
        mountedRef,
        lastUnitsRef,
        setLabelUnits: (n) => updates.push(n),
        ResizeObserverCtor: CountingObserver as PriceHistoryResizeObserverCtor,
      });
      noop1();
      assert.equal(constructed, 0);
      assert.deepEqual(updates, [] as number[]);

      // 3. Throwing getBoundingClientRect() does not prevent observer attachment or crash
      mountedRef.current = true;
      let rectCall = 0;
      let capturedCb: (() => void) | null = null;
      class CaptureObserver implements PriceHistoryResizeObserverLike {
        constructor(cb: () => void) {
          capturedCb = cb;
        }
        observe() {}
        disconnect() {}
      }
      const flakyEl: PriceHistoryChartElementLike = {
        getBoundingClientRect() {
          rectCall += 1;
          if (rectCall === 1) throw new Error('layout blocked');
          return { width: 410, height: 140 };
        },
      };
      const cleanupFlaky = attachPriceHistoryChartResizeObserver(flakyEl, {
        observerRef,
        mountedRef,
        lastUnitsRef,
        setLabelUnits: (n) => updates.push(n),
        ResizeObserverCtor: CaptureObserver as PriceHistoryResizeObserverCtor,
      });
      assert.deepEqual(updates, [] as number[]);
      capturedCb!();
      assert.deepEqual(updates, [26]);

      // Setting mountedRef.current = false blocks subsequent ResizeObserver callbacks
      mountedRef.current = false;
      capturedCb!();
      assert.deepEqual(updates, [26]);
      cleanupFlaky();

      // 4. Throwing new ResizeObserver() leaves observerRef null
      mountedRef.current = true;
      class ThrowingCtorObserver implements PriceHistoryResizeObserverLike {
        constructor() {
          throw new Error('ResizeObserver constructor failed');
        }
      }
      const cleanupThrowCtor = attachPriceHistoryChartResizeObserver(el, {
        observerRef,
        mountedRef,
        lastUnitsRef: { current: 13 },
        setLabelUnits: () => {},
        ResizeObserverCtor:
          ThrowingCtorObserver as unknown as PriceHistoryResizeObserverCtor,
      });
      assert.equal(observerRef.current, null);
      cleanupThrowCtor();

      // 5. Throwing observe() AND throwing disconnect() cleans up observerRef with zero leak
      let hostileDisconnectCalls = 0;
      class ThrowingObserveObserver implements PriceHistoryResizeObserverLike {
        observe() {
          throw new Error('observe failed');
        }
        disconnect() {
          hostileDisconnectCalls += 1;
          throw new Error('disconnect also failed');
        }
      }
      const cleanupThrowObserve = attachPriceHistoryChartResizeObserver(el, {
        observerRef,
        mountedRef,
        lastUnitsRef: { current: 13 },
        setLabelUnits: () => {},
        ResizeObserverCtor:
          ThrowingObserveObserver as unknown as PriceHistoryResizeObserverCtor,
      });
      assert.equal(hostileDisconnectCalls, 1);
      assert.equal(observerRef.current, null);
      cleanupThrowObserve();

      // 6. Throwing setLabelUnits rolls back lastUnitsRef so future resize still retries
      const rollbackUnitsRef = { current: 13 };
      let shouldThrowSetter = true;
      const recoveredUpdates: number[] = [];
      let retryCb: (() => void) | null = null;
      class RetryObserver implements PriceHistoryResizeObserverLike {
        constructor(cb: () => void) {
          retryCb = cb;
        }
        observe() {}
        disconnect() {}
      }
      const cleanupRollback = attachPriceHistoryChartResizeObserver(el, {
        observerRef,
        mountedRef,
        lastUnitsRef: rollbackUnitsRef,
        setLabelUnits: (n) => {
          if (shouldThrowSetter) throw new Error('setter failed');
          recoveredUpdates.push(n);
        },
        ResizeObserverCtor: RetryObserver as PriceHistoryResizeObserverCtor,
      });
      assert.equal(rollbackUnitsRef.current, 13);
      shouldThrowSetter = false;
      retryCb!();
      assert.deepEqual(recoveredUpdates, [26]);
      assert.equal(rollbackUnitsRef.current, 26);
      cleanupRollback();

      // 7. Missing ResizeObserverCtor returns safe cleanup without throwing
      const cleanupMissingCtor = attachPriceHistoryChartResizeObserver(el, {
        observerRef,
        mountedRef,
        lastUnitsRef: { current: 13 },
        setLabelUnits: () => {},
        ResizeObserverCtor: null,
      });
      assert.equal(observerRef.current, null);
      cleanupMissingCtor();
    });
  });

  describe('clipboard copy guards, races, and timer cleanup', () => {
    it('feature-checks navigator.clipboard.writeText safely against missing or hostile objects', () => {
      const validClipboard: PriceHistoryClipboardLike = {
        writeText: async () => {},
      };
      assert.equal(
        readSafePriceHistoryClipboard({ clipboard: validClipboard }),
        validClipboard
      );

      const throwingClipboardNav = {};
      Object.defineProperty(throwingClipboardNav, 'clipboard', {
        get() {
          throw new DOMException('Blocked clipboard', 'SecurityError');
        },
      });
      const throwingWriteTextClipboard = {};
      Object.defineProperty(throwingWriteTextClipboard, 'writeText', {
        get() {
          throw new Error('Blocked writeText');
        },
      });

      const badNavs: unknown[] = [
        null,
        undefined,
        'nav',
        [],
        makeRevokedProxy({}),
        {},
        { clipboard: null },
        { clipboard: [] },
        { clipboard: makeRevokedProxy({}) },
        { clipboard: {} },
        { clipboard: { writeText: 'not-a-function' } },
        throwingClipboardNav,
        { clipboard: throwingWriteTextClipboard },
      ];
      for (const bad of badNavs) {
        assert.equal(readSafePriceHistoryClipboard(bad), null);
      }
    });

    it('writes clipboard text with preserved receiver, handles sync throws/rejections, and bounds hung promises', async () => {
      const written: string[] = [];
      const clipboard = {
        tag: 'ok',
        async writeText(text: string) {
          assert.equal(this, clipboard, 'writeText must preserve receiver');
          written.push(text);
        },
      };
      const timers = makeTimerHarness();

      assert.equal(
        await writePriceHistoryTextToClipboard(clipboard, '### Rate', 1000, {
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: timers.clearTimeoutFn,
        }),
        true
      );
      assert.deepEqual(written, ['### Rate']);
      assert.equal(
        timers.scheduled.size,
        0,
        'Write timeout timer must be cleared once promise resolves'
      );

      // Empty text / invalid clipboard
      assert.equal(
        await writePriceHistoryTextToClipboard(clipboard, ''),
        false
      );
      assert.equal(await writePriceHistoryTextToClipboard(null, 'hi'), false);
      assert.equal(await writePriceHistoryTextToClipboard([], 'hi'), false);

      // Synchronous throw
      assert.equal(
        await writePriceHistoryTextToClipboard(
          {
            writeText() {
              throw new Error('sync fail');
            },
          },
          'hi'
        ),
        false
      );

      // Rejected promise
      assert.equal(
        await writePriceHistoryTextToClipboard(
          {
            writeText() {
              return Promise.reject(new Error('denied'));
            },
          },
          'hi'
        ),
        false
      );

      // Hung promise resolves false when timeout fires
      const hungTimers = makeTimerHarness();
      const hungPromise = writePriceHistoryTextToClipboard(
        {
          writeText() {
            return new Promise<void>(() => {});
          },
        },
        'hi',
        250,
        {
          setTimeoutFn: hungTimers.setTimeoutFn,
          clearTimeoutFn: hungTimers.clearTimeoutFn,
        }
      );
      assert.equal(hungTimers.scheduled.size, 1);
      hungTimers.fireAll();
      assert.equal(await hungPromise, false);
    });

    it('prevents overlapping copy races and cancels reset timers cleanly on unmount', async () => {
      const timers = makeTimerHarness();
      const mountedRef = { current: true };
      const seqRef = { current: 0 };
      const timerRef = {
        current: null as ReturnType<typeof setTimeout> | null,
      };
      const copiedStates: boolean[] = [];

      let resolveFirst!: (val: boolean) => void;
      const firstPromise = new Promise<boolean>((resolve) => {
        resolveFirst = resolve;
      });
      let resolveSecond!: (val: boolean) => void;
      const secondPromise = new Promise<boolean>((resolve) => {
        resolveSecond = resolve;
      });

      // Click 1 starts and hangs
      const run1 = runGuardedPriceHistoryCopy(() => firstPromise, {
        mountedRef,
        seqRef,
        timerRef,
        setCopied: (v) => copiedStates.push(v),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      // Click 2 overlaps Click 1 and succeeds quickly
      const run2 = runGuardedPriceHistoryCopy(() => secondPromise, {
        mountedRef,
        seqRef,
        timerRef,
        setCopied: (v) => copiedStates.push(v),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      resolveSecond(true);
      assert.equal(await run2, true);
      assert.deepEqual(copiedStates, [true]);
      assert.equal(timers.scheduled.size, 1);
      const activeTimerId = Array.from(timers.scheduled.keys())[0]!;
      assert.equal(
        timers.scheduled.get(activeTimerId)!.ms,
        PRICE_HISTORY_COPIED_RESET_DELAY_MS
      );

      // Stale Click 1 now fails (or succeeds) -> must NOT clobber Click 2 state or timer
      resolveFirst(false);
      assert.equal(await run1, false);
      assert.deepEqual(copiedStates, [true]);
      assert.equal(timers.scheduled.size, 1);

      // Click 3 throws (e.g. buildPriceHistoryMarkdown failure) -> cancels Click 2 timer and resets copied to false
      const run3 = await runGuardedPriceHistoryCopy(
        async () => {
          throw new Error('markdown build exploded');
        },
        {
          mountedRef,
          seqRef,
          timerRef,
          setCopied: (v) => copiedStates.push(v),
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: timers.clearTimeoutFn,
        }
      );
      assert.equal(run3, false);
      assert.deepEqual(copiedStates, [true, false]);
      assert.equal(timers.scheduled.size, 0);
      assert.equal(timerRef.current, null);

      // Click 4 succeeds, schedules reset timer, then component unmounts before timer fires
      const run4 = await runGuardedPriceHistoryCopy(async () => true, {
        mountedRef,
        seqRef,
        timerRef,
        setCopied: (v) => copiedStates.push(v),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });
      assert.equal(run4, true);
      assert.deepEqual(copiedStates, [true, false, true]);
      assert.equal(timers.scheduled.size, 1);

      // Unmount cleanup cancels timer and bumps seqRef
      mountedRef.current = false;
      seqRef.current += 1;
      clearPriceHistoryCopyTimer(timerRef, timers.clearTimeoutFn);
      assert.equal(timers.scheduled.size, 0);
      assert.equal(timerRef.current, null);

      // Post-unmount copy attempt is rejected immediately
      let invokedAfterUnmount = false;
      const run5 = await runGuardedPriceHistoryCopy(
        async () => {
          invokedAfterUnmount = true;
          return true;
        },
        {
          mountedRef,
          seqRef,
          timerRef,
          setCopied: (v) => copiedStates.push(v),
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: timers.clearTimeoutFn,
        }
      );
      assert.equal(run5, false);
      assert.equal(invokedAfterUnmount, false);
      assert.deepEqual(copiedStates, [true, false, true]);

      // Unmount while async copy is in flight does not update state or schedule timers
      mountedRef.current = true;
      let resolveInFlight!: (v: boolean) => void;
      const inFlight = runGuardedPriceHistoryCopy(
        () =>
          new Promise<boolean>((r) => {
            resolveInFlight = r;
          }),
        {
          mountedRef,
          seqRef,
          timerRef,
          setCopied: (v) => copiedStates.push(v),
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: timers.clearTimeoutFn,
        }
      );
      mountedRef.current = false;
      resolveInFlight(true);
      assert.equal(await inFlight, false);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(copiedStates, [true, false, true]);

      // Synchronous timer execution does not leave stale timerRef handle
      mountedRef.current = true;
      const syncStates: boolean[] = [];
      const syncTimerRef = {
        current: null as ReturnType<typeof setTimeout> | null,
      };
      const syncOk = await runGuardedPriceHistoryCopy(async () => true, {
        mountedRef,
        seqRef,
        timerRef: syncTimerRef,
        setCopied: (v) => syncStates.push(v),
        setTimeoutFn: (cb) => {
          cb();
          return 999 as unknown as ReturnType<typeof setTimeout>;
        },
      });
      assert.equal(syncOk, true);
      assert.deepEqual(syncStates, [true, false]);
      assert.equal(syncTimerRef.current, null);
    });
  });

  describe('CSV/JSON download hardening and deferred object URL revocation', () => {
    it('serializes valid JSON safely and fails closed on circular, BigInt, throwing, or undefined payloads', () => {
      assert.equal(
        serializePriceHistoryJsonExport({ ok: true, count: 2 }),
        '{\n  "ok": true,\n  "count": 2\n}'
      );
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      assert.equal(serializePriceHistoryJsonExport(circular), null);
      assert.equal(serializePriceHistoryJsonExport({ n: BigInt(1) }), null);
      assert.equal(
        serializePriceHistoryJsonExport({
          toJSON() {
            throw new Error('toJSON boom');
          },
        }),
        null
      );
      assert.equal(serializePriceHistoryJsonExport(undefined), null);
    });

    it('formats export date stamps safely with deterministic fallback on invalid dates', () => {
      assert.equal(
        formatPriceHistoryExportDateStamp(new Date('2026-12-27T10:00:00Z')),
        '2026-12-27'
      );
      assert.equal(
        formatPriceHistoryExportDateStamp(new Date(Number.NaN)),
        'export'
      );
    });

    it('defers object URL revocation, caps pending URLs, and flushes all timers on unmount', () => {
      const timers = makeTimerHarness();
      const revoked: string[] = [];
      const revoker = createPriceHistoryDeferredObjectUrlRevoker({
        delayMs: PRICE_HISTORY_OBJECT_URL_REVOKE_DELAY_MS,
        maxPending: 2,
        revokeObjectURL: (url) => revoked.push(url),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      revoker.schedule('blob:rate-1');
      revoker.schedule('blob:rate-2');
      assert.equal(revoker.pendingCount(), 2);
      assert.deepEqual(revoked, [] as string[]);

      // Scheduling a 3rd URL evicts and immediately revokes the oldest (blob:rate-1)
      revoker.schedule('blob:rate-3');
      assert.equal(revoker.pendingCount(), 2);
      assert.deepEqual(revoked, ['blob:rate-1']);

      // Unmount flush clears remaining timers and revokes all pending URLs
      revoker.flushAll();
      assert.equal(revoker.pendingCount(), 0);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(revoked, ['blob:rate-1', 'blob:rate-2', 'blob:rate-3']);

      // Throwing setTimeoutFn falls back to immediate revocation without leaking
      const immediateRevoked: string[] = [];
      const fallbackRevoker = createPriceHistoryDeferredObjectUrlRevoker({
        revokeObjectURL: (url) => immediateRevoked.push(url),
        setTimeoutFn: () => {
          throw new Error('timers blocked');
        },
      });
      fallbackRevoker.schedule('blob:rate-fallback');
      assert.equal(fallbackRevoker.pendingCount(), 0);
      assert.deepEqual(immediateRevoked, ['blob:rate-fallback']);
      assert.ok(MAX_PENDING_PRICE_HISTORY_OBJECT_URLS >= 1);
    });

    it('appends/removes anchor, defers revocation on success, handles null body, and never leaks on errors', () => {
      const timers = makeTimerHarness();
      const revoked: string[] = [];
      const revoker = createPriceHistoryDeferredObjectUrlRevoker({
        revokeObjectURL: (url) => revoked.push(url),
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      });

      // 1. Happy path with document.body present
      const attached = new Set<PriceHistoryDownloadAnchorLike>();
      let clickCount = 0;
      let createdAnchor: PriceHistoryDownloadAnchorLike | null = null;
      const mockDoc: PriceHistoryDownloadDocumentLike = {
        createElement(tag: string) {
          assert.equal(tag, 'a');
          createdAnchor = {
            href: '',
            download: '',
            rel: '',
            click() {
              assert.equal(
                attached.has(createdAnchor!),
                true,
                'anchor must be attached to body before click()'
              );
              clickCount += 1;
            },
          };
          return createdAnchor;
        },
        body: {
          appendChild(node) {
            attached.add(node);
            return node;
          },
          removeChild(node) {
            attached.delete(node);
            return node;
          },
        },
      };

      const ok = triggerPriceHistoryBlobDownload(
        '\uFEFFcol1,col2\r\na,b',
        'text/csv;charset=utf-8;',
        'rate-price-history-2026-12-27.csv',
        {
          document: mockDoc,
          createObjectURL: () => 'blob:csv-1',
          revoker,
        }
      );
      assert.equal(ok, true);
      assert.equal(clickCount, 1);
      assert.equal(attached.size, 0, 'anchor must be removed from body');
      assert.equal(createdAnchor!.href, 'blob:csv-1');
      assert.equal(
        createdAnchor!.download,
        'rate-price-history-2026-12-27.csv'
      );
      assert.equal(createdAnchor!.rel, 'noopener');
      assert.deepEqual(
        revoked,
        [] as string[],
        'object URL must not be revoked synchronously right after click()'
      );
      assert.equal(revoker.pendingCount(), 1);

      timers.fireAll();
      assert.deepEqual(revoked, ['blob:csv-1']);
      assert.equal(revoker.pendingCount(), 0);

      // 2. Null document.body still clicks cleanly and schedules deferred revoke
      let nullBodyClicks = 0;
      const nullBodyDoc: PriceHistoryDownloadDocumentLike = {
        createElement() {
          return {
            href: '',
            download: '',
            click() {
              nullBodyClicks += 1;
            },
          };
        },
        body: null,
      };
      const okNullBody = triggerPriceHistoryBlobDownload(
        '{"ok":true}',
        'application/json;charset=utf-8;',
        'rate-price-history-2026-12-27.json',
        {
          document: nullBodyDoc,
          createObjectURL: () => 'blob:json-null-body',
          revoker,
        }
      );
      assert.equal(okNullBody, true);
      assert.equal(nullBodyClicks, 1);
      assert.equal(revoker.pendingCount(), 1);
      revoker.flushAll();
      assert.deepEqual(revoked, ['blob:csv-1', 'blob:json-null-body']);

      // 3. anchor.click() throws -> anchor removed in finally AND object URL revoked immediately
      const clickErrAttached = new Set<PriceHistoryDownloadAnchorLike>();
      const clickErrDoc: PriceHistoryDownloadDocumentLike = {
        createElement() {
          return {
            href: '',
            download: '',
            click() {
              throw new Error('click blocked');
            },
          };
        },
        body: {
          appendChild(node) {
            clickErrAttached.add(node);
            return node;
          },
          removeChild(node) {
            clickErrAttached.delete(node);
            return node;
          },
        },
      };
      const okClickErr = triggerPriceHistoryBlobDownload(
        'a,b',
        'text/csv;charset=utf-8;',
        'test.csv',
        {
          document: clickErrDoc,
          createObjectURL: () => 'blob:click-err',
          revoker,
        }
      );
      assert.equal(okClickErr, false);
      assert.equal(
        clickErrAttached.size,
        0,
        'anchor must be removed in finally when click() throws'
      );
      assert.equal(revoker.pendingCount(), 0);
      assert.deepEqual(revoked, [
        'blob:csv-1',
        'blob:json-null-body',
        'blob:click-err',
      ]);

      // 4. appendChild throws -> removeChild NOT called AND object URL revoked immediately
      let removeCallsOnAppendErr = 0;
      const appendErrDoc: PriceHistoryDownloadDocumentLike = {
        createElement() {
          return {
            href: '',
            download: '',
            click() {},
          };
        },
        body: {
          appendChild() {
            throw new Error('appendChild failed');
          },
          removeChild() {
            removeCallsOnAppendErr += 1;
          },
        },
      };
      const okAppendErr = triggerPriceHistoryBlobDownload(
        'a,b',
        'text/csv;charset=utf-8;',
        'test.csv',
        {
          document: appendErrDoc,
          createObjectURL: () => 'blob:append-err',
          revoker,
        }
      );
      assert.equal(okAppendErr, false);
      assert.equal(removeCallsOnAppendErr, 0);
      assert.equal(revoked[revoked.length - 1], 'blob:append-err');

      // 5. removeChild throws -> falls back to anchor.remove() without failing download
      let fallbackAnchorRemoves = 0;
      const removeFallbackDoc: PriceHistoryDownloadDocumentLike = {
        createElement() {
          return {
            href: '',
            download: '',
            click() {},
            remove() {
              fallbackAnchorRemoves += 1;
            },
          };
        },
        body: {
          appendChild(node) {
            return node;
          },
          removeChild() {
            throw new Error('removeChild failed');
          },
        },
      };
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv;charset=utf-8;',
          'test.csv',
          {
            document: removeFallbackDoc,
            createObjectURL: () => 'blob:remove-fallback',
            revoker,
          }
        ),
        true
      );
      assert.equal(fallbackAnchorRemoves, 1);
      revoker.flushAll();

      // 6. Throwing document.body getter -> revokes object URL immediately
      const throwingBodyDoc: PriceHistoryDownloadDocumentLike = {
        createElement() {
          return { href: '', download: '', click() {} };
        },
      };
      Object.defineProperty(throwingBodyDoc, 'body', {
        get() {
          throw new Error('body getter blocked');
        },
      });
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv;charset=utf-8;',
          'test.csv',
          {
            document: throwingBodyDoc,
            createObjectURL: () => 'blob:body-getter-err',
            revoker,
          }
        ),
        false
      );
      assert.equal(revoked[revoked.length - 1], 'blob:body-getter-err');

      // 7. Throwing new Blob, createObjectURL, createElement, revoker.schedule, and invalid inputs
      class ThrowingBlob {
        constructor() {
          throw new Error('Blob failed');
        }
      }
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv;charset=utf-8;',
          'test.csv',
          {
            document: nullBodyDoc,
            BlobCtor: ThrowingBlob as unknown as typeof Blob,
            createObjectURL: () => 'blob:never',
            revoker,
          }
        ),
        false
      );
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv;charset=utf-8;',
          'test.csv',
          {
            document: nullBodyDoc,
            createObjectURL: () => {
              throw new Error('createObjectURL failed');
            },
            revoker,
          }
        ),
        false
      );
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv;charset=utf-8;',
          'test.csv',
          {
            document: {
              createElement() {
                throw new Error('createElement failed');
              },
            },
            createObjectURL: () => 'blob:create-el-err',
            revoker,
          }
        ),
        false
      );
      assert.equal(revoked[revoked.length - 1], 'blob:create-el-err');

      const scheduleErrRevoked: string[] = [];
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv;charset=utf-8;',
          'test.csv',
          {
            document: nullBodyDoc,
            createObjectURL: () => 'blob:sched-err',
            revoker: {
              schedule() {
                throw new Error('schedule failed');
              },
              revokeNow(u) {
                scheduleErrRevoked.push(u);
              },
              flushAll() {},
              pendingCount: () => 0,
            },
          }
        ),
        false
      );
      assert.deepEqual(scheduleErrRevoked, ['blob:sched-err']);

      // Invalid filenames / mime / options
      assert.equal(
        triggerPriceHistoryBlobDownload('a,b', '', 'test.csv', {
          document: nullBodyDoc,
          createObjectURL: () => 'blob:x',
        }),
        false
      );
      assert.equal(
        triggerPriceHistoryBlobDownload('a,b', 'text/csv', 'bad\nname.csv', {
          document: nullBodyDoc,
          createObjectURL: () => 'blob:x',
        }),
        false
      );
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv',
          'bad\uD800name.csv',
          {
            document: nullBodyDoc,
            createObjectURL: () => 'blob:x',
          }
        ),
        false
      );
      assert.equal(
        triggerPriceHistoryBlobDownload(
          'a,b',
          'text/csv',
          'test.csv',
          makeRevokedProxy({})
        ),
        false
      );
    });
  });

  describe('SSR rendering smoke check', () => {
    it('renders PriceHistorySection cleanly across vi and en with preserved test hooks', () => {
      const history: MasterProductPriceHistorySummary = {
        points: [
          {
            id: 1,
            product_id: 'offer-1',
            merchant_name: 'Shop Official',
            platform: 'shopee',
            is_official: true,
            price: 20_990_000,
            price_original: 23_990_000,
            recorded_at: '2026-11-01T00:00:00Z',
            source: 'crawler',
          },
          {
            id: 2,
            product_id: 'offer-1',
            merchant_name: 'Shop Official',
            platform: 'shopee',
            is_official: true,
            price: 19_990_000,
            price_original: 23_990_000,
            recorded_at: '2026-11-28T00:00:00Z',
            source: 'crawler',
          },
        ],
        byOffer: {
          'offer-1': {
            product_id: 'offer-1',
            merchant_name: 'Shop Official',
            platform: 'shopee',
            price_current: 19_990_000,
            price_original: 23_990_000,
            claimed_discount_pct: 16.7,
            real_discount_vs_median_pct: 8.5,
            historical_min_price: 19_990_000,
            historical_max_price: 21_990_000,
            historical_median_price: 21_500_000,
            observation_count: 10,
            verdict: 'genuine_deal',
            badge_label: 'Genuine Deal',
            explanation: 'Lower than 90d median.',
          },
        },
        lowestEverPrice: 19_990_000,
        lowestEverDate: '2026-11-28T00:00:00Z',
        lowestEverMerchant: 'Shop Official',
        highestEverPrice: 23_990_000,
        currentMinPrice: 19_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
      };

      for (const locale of ['vi', 'en'] as const) {
        const messages = pickClientMessages(
          (locale === 'en' ? enMessages : viMessages) as unknown as Record<
            string,
            unknown
          >,
          'productDetail'
        );
        const html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(PriceHistorySection, {
              productName: 'iPhone 16 Pro 256GB',
              categorySlug: 'smartphones',
              history,
            })
          )
        );
        assert.ok(html.includes('id="price-history-section"'));
        assert.ok(html.includes('data-testid="copy-price-history-md-btn"'));
        assert.ok(
          html.includes('data-testid="download-price-history-csv-btn"')
        );
        assert.ok(
          html.includes('data-testid="download-price-history-json-btn"')
        );
        assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(html), false);
      }
    });
  });
});
