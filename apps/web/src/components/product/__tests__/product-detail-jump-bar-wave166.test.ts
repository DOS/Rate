import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ProductDetailJumpBar, {
  JUMP_BAR_CLEARANCE_CSS_VAR,
  computeJumpScrollTop,
  computeJumpTabHorizontalScroll,
  executeJumpClick,
  focusJumpTarget,
  resolveActiveJumpSection,
  resolveJumpScrollBehavior,
  sanitizeJumpBarItems,
  scrollActiveJumpTabIntoView,
  setupActiveSectionTracking,
  setupJumpBarClearanceSync,
  setupScrollFadeFallback,
  setupStickyTopSync,
  setupStuckStateObserver,
  supportsScrollStateContainerQuery,
  type JumpBarClickEventLike,
  type JumpBarDocumentLike,
  type JumpBarElementLike,
  type JumpBarIntersectionEntryLike,
  type JumpBarIntersectionObserverConstructor,
  type JumpBarMutationObserverConstructor,
  type JumpBarResizeObserverConstructor,
  type JumpBarWindowLike,
  type JumpSectionIntersectionState,
} from '../ProductDetailJumpBar';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'ProductDetailJumpBar.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('ProductDetailJumpBar Wave 166 hardening (DOS/Rate#5610)', () => {
  it('hardens resolveActiveJumpSection against non-array, sparse, null, throwing, and non-finite inputs', () => {
    const validOrder = ['specs', 'reviews', 'offers'];

    // Non-array orderedIds returns null cleanly
    for (const badOrder of [
      null,
      undefined,
      'specs',
      123,
      {},
      makeRevokedProxy(['specs']),
    ]) {
      assert.equal(
        resolveActiveJumpSection(
          [{ id: 'specs', isIntersecting: true, top: 100 }],
          badOrder as unknown as readonly string[],
          'specs',
          140
        ),
        null
      );
    }

    // Sparse orderedIds with invalid entries and duplicates
    const sparseOrder: unknown[] = [];
    sparseOrder[50] = null;
    sparseOrder[100] = '';
    sparseOrder[150] = 'specs';
    sparseOrder[200] = 'specs';
    sparseOrder[250] = 'reviews';
    Object.defineProperty(sparseOrder, 300, {
      enumerable: true,
      get() {
        throw new Error('orderedIds getter boom');
      },
    });
    assert.equal(
      resolveActiveJumpSection(
        [{ id: 'reviews', isIntersecting: true, top: 120 }],
        sparseOrder as unknown as readonly string[],
        null,
        140
      ),
      'reviews'
    );

    // Non-array states falls back safely to valid currentActiveId or first orderedId
    for (const badStates of [
      null,
      undefined,
      'not-an-array',
      42,
      {},
      makeRevokedProxy([]),
    ]) {
      assert.equal(
        resolveActiveJumpSection(
          badStates as unknown as readonly JumpSectionIntersectionState[],
          validOrder,
          'reviews',
          140
        ),
        'reviews'
      );
      assert.equal(
        resolveActiveJumpSection(
          badStates as unknown as readonly JumpSectionIntersectionState[],
          validOrder,
          'unknown',
          140
        ),
        'specs'
      );
    }

    // Sparse states with null, throwing getters, non-finite top, non-boolean isIntersecting, revoked proxy
    const sparseStates: unknown[] = [];
    sparseStates[10] = null;
    sparseStates[20] = undefined;
    sparseStates[30] = makeRevokedProxy({
      id: 'specs',
      isIntersecting: true,
      top: 100,
    });
    sparseStates[40] = Object.defineProperty(
      { isIntersecting: true, top: 100 },
      'id',
      {
        enumerable: true,
        get() {
          throw new Error('id getter boom');
        },
      }
    );
    sparseStates[50] = Object.defineProperty(
      { id: 'specs', top: 100 },
      'isIntersecting',
      {
        enumerable: true,
        get() {
          throw new Error('isIntersecting getter boom');
        },
      }
    );
    sparseStates[60] = Object.defineProperty(
      { id: 'specs', isIntersecting: true },
      'top',
      {
        enumerable: true,
        get() {
          throw new Error('top getter boom');
        },
      }
    );
    sparseStates[70] = { id: 'specs', isIntersecting: true, top: Number.NaN };
    sparseStates[80] = {
      id: 'specs',
      isIntersecting: true,
      top: Number.POSITIVE_INFINITY,
    };
    sparseStates[90] = {
      id: 'specs',
      isIntersecting: false,
      top: Number.NEGATIVE_INFINITY,
    };
    sparseStates[100] = {
      id: 'offers',
      isIntersecting: 'yes',
      top: 140,
    };
    sparseStates[110] = {
      id: 'reviews',
      isIntersecting: true,
      top: 135,
    };
    assert.equal(
      resolveActiveJumpSection(
        sparseStates as unknown as readonly JumpSectionIntersectionState[],
        validOrder,
        'specs',
        140
      ),
      'reviews'
    );

    // Non-finite stickyThresholdPx falls back to default 140px
    for (const badThreshold of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '140' as unknown as number,
    ]) {
      assert.equal(
        resolveActiveJumpSection(
          [
            { id: 'specs', isIntersecting: true, top: -200 },
            { id: 'reviews', isIntersecting: true, top: 138 },
          ],
          validOrder,
          'specs',
          badThreshold
        ),
        'reviews'
      );
      assert.equal(
        resolveActiveJumpSection(
          [
            { id: 'specs', isIntersecting: false, top: 100 },
            { id: 'reviews', isIntersecting: false, top: 300 },
          ],
          validOrder,
          'offers',
          badThreshold
        ),
        'specs'
      );
    }

    // Prototype-delegated non-plain state objects are ignored
    const protoState = Object.create({
      id: 'offers',
      isIntersecting: true,
      top: 140,
    });
    assert.equal(
      resolveActiveJumpSection(
        [protoState as JumpSectionIntersectionState],
        validOrder,
        'specs',
        140
      ),
      'specs'
    );
  });

  it('hardens computeJumpTabHorizontalScroll, computeJumpScrollTop, resolveJumpScrollBehavior, and focusJumpTarget', () => {
    // Rejects negative tabWidth and non-finite or negative padPx
    assert.equal(computeJumpTabHorizontalScroll(200, -1, 0, 320), null);
    assert.equal(computeJumpTabHorizontalScroll(200, -50, 0, 320, 16), null);
    assert.equal(
      computeJumpTabHorizontalScroll(200, 80, 0, 320, Number.NaN),
      null
    );
    assert.equal(
      computeJumpTabHorizontalScroll(200, 80, 0, 320, Number.POSITIVE_INFINITY),
      null
    );
    assert.equal(
      computeJumpTabHorizontalScroll(200, 80, 0, 320, Number.NEGATIVE_INFINITY),
      null
    );
    assert.equal(computeJumpTabHorizontalScroll(200, 80, 0, 320, -1), null);
    assert.equal(
      computeJumpTabHorizontalScroll(
        200,
        80,
        0,
        320,
        '16' as unknown as number
      ),
      null
    );

    // Accepts zero tabWidth and zero padPx cleanly
    assert.equal(computeJumpTabHorizontalScroll(0, 0, 0, 320, 0), null);
    assert.equal(computeJumpTabHorizontalScroll(340, 0, 0, 320, 0), 180);
    assert.equal(computeJumpTabHorizontalScroll(340, 100, 0, 320, 0), 230);

    // Extreme finite values that overflow arithmetic return null instead of Infinity
    assert.equal(computeJumpTabHorizontalScroll(1e308, 1e308, 0, 320), null);

    // computeJumpScrollTop guards overflow and -0
    assert.equal(computeJumpScrollTop(1e308, 1e308, 0), 0);
    assert.equal(Object.is(computeJumpScrollTop(-0, -0, 0), 0), true);
    assert.equal(
      computeJumpScrollTop(Number.NaN, Number.POSITIVE_INFINITY, -20),
      0
    );

    // resolveJumpScrollBehavior uses strict boolean true
    assert.equal(resolveJumpScrollBehavior(true), 'auto');
    assert.equal(resolveJumpScrollBehavior(false), 'smooth');
    assert.equal(
      resolveJumpScrollBehavior('false' as unknown as boolean),
      'smooth'
    );

    // focusJumpTarget guards revoked proxy and throwing getters
    assert.equal(focusJumpTarget(makeRevokedProxy({} as HTMLElement)), false);
    const throwingFocusGetter = Object.defineProperty({}, 'focus', {
      get() {
        throw new Error('focus getter boom');
      },
    }) as unknown as HTMLElement;
    assert.equal(focusJumpTarget(throwingFocusGetter), false);
    const minimalFocusable = {
      tabIndex: 0,
      focus: () => {},
    } as unknown as HTMLElement;
    assert.equal(focusJumpTarget(minimalFocusable), true);
  });

  it('hardens setupStickyTopSync against throwing addEventListener, removeEventListener, and style mutations', () => {
    const props = new Map<string, string>();
    const shell: JumpBarElementLike = {
      style: {
        setProperty(name, value) {
          props.set(name, value);
        },
        removeProperty() {},
      },
    };
    let resizeHandler: (() => void) | null = null;
    let removeCalled = 0;
    const win: JumpBarWindowLike = {
      innerWidth: 1200,
      addEventListener(type, listener) {
        if (type === 'resize' && typeof listener === 'function') {
          resizeHandler = listener as () => void;
        }
      },
      removeEventListener() {
        removeCalled += 1;
        throw new Error('removeEventListener restricted');
      },
    };
    const doc: JumpBarDocumentLike = {
      querySelector: () => null,
    };

    const cleanup = setupStickyTopSync(shell, win, doc);
    assert.equal(props.get('--rate-pdv-jump-top'), '74px');
    assert.ok(resizeHandler);

    // Cleanup catches removeEventListener throw and prevents post-dispose updates
    assert.doesNotThrow(() => cleanup());
    assert.equal(removeCalled, 1);
    props.clear();
    (resizeHandler as () => void)();
    assert.equal(props.size, 0);

    // When addEventListener throws, cleanup does not call removeEventListener
    let badRemoveCalls = 0;
    const restrictedWin: JumpBarWindowLike = {
      innerWidth: 500,
      addEventListener() {
        throw new Error('addEventListener blocked');
      },
      removeEventListener() {
        badRemoveCalls += 1;
      },
    };
    const cleanup2 = setupStickyTopSync(shell, restrictedWin, doc);
    assert.equal(props.get('--rate-pdv-jump-top'), '68px');
    assert.doesNotThrow(() => cleanup2());
    assert.equal(badRemoveCalls, 0);
  });

  it('observes .header resize in setupStickyTopSync, updates --rate-pdv-jump-top, disconnects on cleanup, and aligns fallback constants (DOS/Rate#6996)', () => {
    const props = new Map<string, string>();
    const shell: JumpBarElementLike = {
      style: {
        setProperty(name, value) {
          props.set(name, value);
        },
        removeProperty() {},
      },
    };
    let headerHeight = 66;
    const headerEl: JumpBarElementLike = {
      getBoundingClientRect: () => ({ height: headerHeight }),
    };
    const doc: JumpBarDocumentLike = {
      querySelector: (selector) => (selector === '.header' ? headerEl : null),
    };
    let removedResize = 0;
    const win: JumpBarWindowLike = {
      innerWidth: 1200,
      addEventListener() {},
      removeEventListener(type) {
        if (type === 'resize') removedResize += 1;
      },
    };

    const observedTargets: unknown[] = [];
    let roCallback: (() => void) | null = null;
    let disconnectCalls = 0;
    const FakeRO: JumpBarResizeObserverConstructor = class {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe(target: unknown) {
        observedTargets.push(target);
      }
      disconnect() {
        disconnectCalls += 1;
      }
    };

    const cleanup = setupStickyTopSync(shell, win, doc, FakeRO);
    assert.equal(props.get('--rate-pdv-jump-top'), '66px');
    assert.deepEqual(observedTargets, [headerEl]);
    assert.ok(roCallback);

    // Header height changes after fonts/controls settle (e.g. auth menu or banner).
    headerHeight = 72;
    (roCallback as () => void)();
    assert.equal(props.get('--rate-pdv-jump-top'), '72px');

    // Cleanup disconnects ResizeObserver and prevents post-dispose writes.
    cleanup();
    assert.equal(disconnectCalls, 1);
    assert.equal(removedResize, 1);
    headerHeight = 84;
    (roCallback as () => void)();
    assert.equal(props.get('--rate-pdv-jump-top'), '72px');

    // When ro.observe throws, newly created ResizeObserver is immediately disconnected.
    let leakedDisconnects = 0;
    const ThrowingObserveRO: JumpBarResizeObserverConstructor = class {
      observe() {
        throw new Error('observe boom');
      }
      disconnect() {
        leakedDisconnects += 1;
      }
    };
    const cleanupThrowObserve = setupStickyTopSync(
      shell,
      win,
      doc,
      ThrowingObserveRO
    );
    assert.equal(leakedDisconnects, 1);
    assert.doesNotThrow(() => cleanupThrowObserve());

    // When ro.disconnect throws, window resize listener is still removed.
    let removedAfterThrow = 0;
    const win2: JumpBarWindowLike = {
      innerWidth: 1200,
      addEventListener() {},
      removeEventListener(type) {
        if (type === 'resize') removedAfterThrow += 1;
      },
    };
    const ThrowingDisconnectRO: JumpBarResizeObserverConstructor = class {
      observe() {}
      disconnect() {
        throw new Error('disconnect boom');
      }
    };
    const cleanupThrowDisconnect = setupStickyTopSync(
      shell,
      win2,
      doc,
      ThrowingDisconnectRO
    );
    assert.doesNotThrow(() => cleanupThrowDisconnect());
    assert.equal(removedAfterThrow, 1);

    // When ResizeObserver is unavailable (null/undefined), fallback still syncs cleanly.
    headerHeight = 68;
    const cleanupNoRO = setupStickyTopSync(shell, win, doc, null);
    assert.equal(props.get('--rate-pdv-jump-top'), '68px');
    assert.doesNotThrow(() => cleanupNoRO());

    // Fallback clearance for executeJumpClick aligns with _product.scss (68px mobile + 46px nav + 16px breathing = 130px).
    let scrolledToTop: number | null = null;
    const targetEl = {
      tabIndex: 0,
      getAttribute: () => '0',
      setAttribute: () => {},
      focus: () => {},
      getBoundingClientRect: () => ({ top: 400 }),
    } as unknown as HTMLElement & JumpBarElementLike;
    const handled = executeJumpClick({
      event: {
        defaultPrevented: false,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        button: 0,
        preventDefault() {},
      },
      id: 'specs-section',
      nav: null,
      setActiveId() {},
      doc: {
        querySelector: () => null,
        getElementById: (id) => (id === 'specs-section' ? targetEl : null),
      },
      win: {
        innerWidth: 375,
        scrollY: 100,
        scrollTo(opts) {
          scrolledToTop = opts.top ?? null;
        },
        dispatchEvent: () => true,
      },
    });
    assert.equal(handled, true);
    assert.equal(scrolledToTop, 370);
  });

  it('hardens setupStuckStateObserver against throwing CSS.supports, observe leaks, disconnect errors, and malformed entries', () => {
    // Throwing CSS.supports returns false safely
    assert.equal(
      supportsScrollStateContainerQuery({
        supports() {
          throw new Error('CSS.supports boom');
        },
      }),
      false
    );
    assert.equal(
      supportsScrollStateContainerQuery({
        supports: () => true,
      }),
      true
    );

    const shell: JumpBarElementLike = {};

    // When CSS.supports returns true, observer is not created
    let ctorCalls = 0;
    const NeverCalledIO: JumpBarIntersectionObserverConstructor = class {
      constructor() {
        ctorCalls += 1;
      }
      observe() {}
      disconnect() {}
    };
    const noopCleanup = setupStuckStateObserver({
      shell,
      setStuck: () => {},
      cssObj: { supports: () => true },
      IntersectionObserverCtor: NeverCalledIO,
    });
    assert.equal(ctorCalls, 0);
    noopCleanup();

    // When observer.observe throws, newly created observer is immediately disconnected (no leak)
    let leakedDisconnects = 0;
    const ThrowingObserveIO: JumpBarIntersectionObserverConstructor = class {
      observe() {
        throw new Error('observe failed');
      }
      disconnect() {
        leakedDisconnects += 1;
      }
    };
    const failCleanup = setupStuckStateObserver({
      shell,
      setStuck: () => {},
      cssObj: {
        supports() {
          throw new Error('CSS.supports failed');
        },
      },
      IntersectionObserverCtor: ThrowingObserveIO,
    });
    assert.equal(leakedDisconnects, 1);
    assert.doesNotThrow(() => failCleanup());

    // Callback guards null, non-iterable, throwing iterator, and throwing entry getters
    let capturedCb:
      ((entries: Iterable<JumpBarIntersectionEntryLike>) => void) | null = null;
    let disconnectAttempts = 0;
    const TestIO: JumpBarIntersectionObserverConstructor = class {
      constructor(
        cb: (entries: Iterable<JumpBarIntersectionEntryLike>) => void
      ) {
        capturedCb = cb;
      }
      observe() {}
      disconnect() {
        disconnectAttempts += 1;
        throw new Error('disconnect boom');
      }
    };
    const stuckEvents: boolean[] = [];
    const cleanup = setupStuckStateObserver({
      shell,
      setStuck: (val) => stuckEvents.push(val),
      win: { innerWidth: 1200 },
      doc: { querySelector: () => null },
      cssObj: { supports: () => false },
      IntersectionObserverCtor: TestIO,
    });
    assert.ok(capturedCb);

    const invoke = capturedCb as (entries: unknown) => void;
    for (const badEntries of [
      null,
      undefined,
      123,
      {},
      makeRevokedProxy([]),
      {
        [Symbol.iterator]() {
          throw new Error('iterator boom');
        },
      },
      {
        [Symbol.iterator]() {
          return {
            next() {
              throw new Error('next boom');
            },
          };
        },
      },
    ]) {
      assert.doesNotThrow(() => invoke(badEntries));
    }
    assert.deepEqual(stuckEvents, []);

    // Skips throwing entry and processes following valid entry
    const throwingRatioEntry = Object.defineProperty({}, 'intersectionRatio', {
      get() {
        throw new Error('ratio getter boom');
      },
    });
    const throwingRectEntry = {
      intersectionRatio: 0.5,
      get boundingClientRect() {
        throw new Error('rect getter boom');
      },
    };
    const nanEntry = {
      intersectionRatio: Number.NaN,
      boundingClientRect: { top: 70 },
    };
    const validStuckEntry = {
      intersectionRatio: 0.8,
      boundingClientRect: { top: 75 },
    };
    assert.doesNotThrow(() =>
      invoke([
        null,
        throwingRatioEntry,
        throwingRectEntry,
        nanEntry,
        validStuckEntry,
      ])
    );
    assert.deepEqual(stuckEvents, [true]);

    // When a batch contains multiple chronological entries, the latest valid entry wins
    invoke([
      { intersectionRatio: 0.8, boundingClientRect: { top: 75 } },
      { intersectionRatio: 1, boundingClientRect: { top: 200 } },
    ]);
    assert.deepEqual(stuckEvents, [true, false]);

    // Cleanup catches disconnect throw and ignores post-dispose callbacks
    assert.doesNotThrow(() => cleanup());
    assert.equal(disconnectAttempts, 1);
    invoke([{ intersectionRatio: 0.5, boundingClientRect: { top: 70 } }]);
    assert.deepEqual(stuckEvents, [true, false]);
  });

  it('reconfigures setupStuckStateObserver on header resize and safely handles missing/throwing ResizeObserver (DOS/Rate#7065)', () => {
    const shell: JumpBarElementLike = {};
    let headerHeight = 66;
    const headerEl: JumpBarElementLike = {
      getBoundingClientRect: () => ({ height: headerHeight }),
    };
    const doc: JumpBarDocumentLike = {
      querySelector: (selector) => (selector === '.header' ? headerEl : null),
    };

    const createdIO: Array<{
      cb: (entries: Iterable<JumpBarIntersectionEntryLike>) => void;
      options?: IntersectionObserverInit;
      disconnected: number;
      observed: unknown[];
    }> = [];
    const TestIO: JumpBarIntersectionObserverConstructor = class {
      private record;
      constructor(
        cb: (entries: Iterable<JumpBarIntersectionEntryLike>) => void,
        options?: IntersectionObserverInit
      ) {
        this.record = {
          cb,
          options,
          disconnected: 0,
          observed: [] as unknown[],
        };
        createdIO.push(this.record);
      }
      observe(target: unknown) {
        this.record.observed.push(target);
      }
      disconnect() {
        this.record.disconnected += 1;
      }
    };

    const roObserved: unknown[] = [];
    let roCallback: (() => void) | null = null;
    let roDisconnects = 0;
    const TestRO: JumpBarResizeObserverConstructor = class {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe(target: unknown) {
        roObserved.push(target);
      }
      disconnect() {
        roDisconnects += 1;
      }
    };

    let resizeListener: (() => void) | null = null;
    let resizeRemoved = 0;
    const win: JumpBarWindowLike = {
      innerWidth: 1200,
      addEventListener(type, listener) {
        if (type === 'resize' && typeof listener === 'function') {
          resizeListener = listener as () => void;
        }
      },
      removeEventListener(type, listener) {
        if (type === 'resize' && listener === resizeListener) {
          resizeRemoved += 1;
        }
      },
    };

    const ioAt = (index: number) => {
      const record = createdIO[index];
      assert.ok(record, `Expected IntersectionObserver at index ${index}`);
      return record;
    };

    const stuckEvents: boolean[] = [];
    const cleanup = setupStuckStateObserver({
      shell,
      setStuck: (val) => stuckEvents.push(val),
      win,
      doc,
      cssObj: { supports: () => false },
      IntersectionObserverCtor: TestIO,
      ResizeObserverCtor: TestRO,
    });

    assert.equal(createdIO.length, 1);
    assert.equal(ioAt(0).options?.rootMargin, '-67px 0px 0px 0px');
    assert.deepEqual(ioAt(0).observed, [shell]);
    assert.deepEqual(roObserved, [headerEl]);
    assert.ok(roCallback);
    assert.ok(resizeListener);

    // Same height resize does not recreate IntersectionObserver
    (roCallback as () => void)();
    assert.equal(createdIO.length, 1);

    // Dynamic header height change replaces IntersectionObserver with updated rootMargin and threshold
    headerHeight = 92;
    (roCallback as () => void)();
    assert.equal(createdIO.length, 2);
    assert.equal(ioAt(0).disconnected, 1);
    assert.equal(ioAt(1).options?.rootMargin, '-93px 0px 0px 0px');
    assert.deepEqual(ioAt(1).observed, [shell]);

    // Stale callback from disconnected previous observer is ignored
    ioAt(0).cb([{ intersectionRatio: 0.5, boundingClientRect: { top: 66 } }]);
    assert.deepEqual(stuckEvents, []);

    // New observer evaluates stuck state against updated 92px header height
    ioAt(1).cb([{ intersectionRatio: 0.5, boundingClientRect: { top: 93 } }]);
    assert.deepEqual(stuckEvents, [true]);

    // If reconfiguring IO throws on a subsequent header resize, failed observer is disconnected and previous IO stays live
    let failOnNextIO = false;
    let leakedReconfigDisconnects = 0;
    const FlakyIO: JumpBarIntersectionObserverConstructor = class {
      private record;
      private shouldFail: boolean;
      constructor(
        cb: (entries: Iterable<JumpBarIntersectionEntryLike>) => void,
        options?: IntersectionObserverInit
      ) {
        this.shouldFail = failOnNextIO;
        this.record = {
          cb,
          options,
          disconnected: 0,
          observed: [] as unknown[],
        };
        if (!this.shouldFail) {
          createdIO.push(this.record);
        }
      }
      observe(target: unknown) {
        if (this.shouldFail) {
          throw new Error('reconfig observe boom');
        }
        this.record.observed.push(target);
      }
      disconnect() {
        if (this.shouldFail) {
          leakedReconfigDisconnects += 1;
          return;
        }
        this.record.disconnected += 1;
      }
    };

    const startIO = createdIO.length;
    headerHeight = 60;
    let flakyRoCb: (() => void) | null = null;
    const FlakyRO: JumpBarResizeObserverConstructor = class {
      constructor(cb: () => void) {
        flakyRoCb = cb;
      }
      observe() {}
      disconnect() {}
    };
    const flakyStuckEvents: boolean[] = [];
    const cleanupFlaky = setupStuckStateObserver({
      shell,
      setStuck: (val) => flakyStuckEvents.push(val),
      win: { innerWidth: 1200 },
      doc,
      cssObj: { supports: () => false },
      IntersectionObserverCtor: FlakyIO,
      ResizeObserverCtor: FlakyRO,
    });
    assert.equal(createdIO.length, startIO + 1);
    failOnNextIO = true;
    headerHeight = 80;
    assert.doesNotThrow(() => (flakyRoCb as unknown as () => void)());
    assert.equal(leakedReconfigDisconnects, 1);
    assert.equal(ioAt(startIO).disconnected, 0);
    // Previous healthy IO still delivers stuck updates after failed reconfigure
    ioAt(startIO).cb([
      { intersectionRatio: 0.4, boundingClientRect: { top: 61 } },
    ]);
    assert.deepEqual(flakyStuckEvents, [true]);
    cleanupFlaky();
    assert.equal(ioAt(startIO).disconnected, 1);

    // Cleanup disconnects RO, IO, removes resize listener, and blocks post-dispose callbacks
    cleanup();
    assert.equal(roDisconnects, 1);
    assert.equal(ioAt(1).disconnected, 1);
    assert.equal(resizeRemoved, 1);
    headerHeight = 104;
    (roCallback as () => void)();
    (resizeListener as () => void)();
    assert.equal(createdIO.length, startIO + 1);

    // Missing ResizeObserver still falls back cleanly to window resize listener
    const fallbackStart = createdIO.length;
    let fallbackResizeCb: (() => void) | null = null;
    let fallbackRemoved = 0;
    headerHeight = 68;
    const cleanupNoRO = setupStuckStateObserver({
      shell,
      setStuck: () => {},
      win: {
        innerWidth: 375,
        addEventListener(type, listener) {
          if (type === 'resize' && typeof listener === 'function') {
            fallbackResizeCb = listener as () => void;
          }
        },
        removeEventListener(type) {
          if (type === 'resize') fallbackRemoved += 1;
        },
      },
      doc,
      cssObj: { supports: () => false },
      IntersectionObserverCtor: TestIO,
      ResizeObserverCtor: null,
    });
    assert.equal(createdIO.length, fallbackStart + 1);
    assert.equal(ioAt(fallbackStart).options?.rootMargin, '-69px 0px 0px 0px');
    headerHeight = 88;
    (fallbackResizeCb as unknown as () => void)();
    assert.equal(createdIO.length, fallbackStart + 2);
    assert.equal(ioAt(fallbackStart).disconnected, 1);
    assert.equal(
      ioAt(fallbackStart + 1).options?.rootMargin,
      '-89px 0px 0px 0px'
    );
    cleanupNoRO();
    assert.equal(ioAt(fallbackStart + 1).disconnected, 1);
    assert.equal(fallbackRemoved, 1);

    // Throwing ResizeObserver constructor, observe, and disconnect never throw or leak
    const ThrowingCtorRO: JumpBarResizeObserverConstructor = class {
      constructor() {
        throw new Error('RO ctor boom');
      }
      observe() {}
      disconnect() {}
    };
    const cleanupThrowCtor = setupStuckStateObserver({
      shell,
      setStuck: () => {},
      win: { innerWidth: 1200 },
      doc,
      cssObj: { supports: () => false },
      IntersectionObserverCtor: TestIO,
      ResizeObserverCtor: ThrowingCtorRO,
    });
    assert.doesNotThrow(() => cleanupThrowCtor());

    let leakedRoDisconnects = 0;
    const ThrowingObserveRO: JumpBarResizeObserverConstructor = class {
      observe() {
        throw new Error('RO observe boom');
      }
      disconnect() {
        leakedRoDisconnects += 1;
      }
    };
    const cleanupThrowObserve = setupStuckStateObserver({
      shell,
      setStuck: () => {},
      win: { innerWidth: 1200 },
      doc,
      cssObj: { supports: () => false },
      IntersectionObserverCtor: TestIO,
      ResizeObserverCtor: ThrowingObserveRO,
    });
    assert.equal(leakedRoDisconnects, 1);
    assert.doesNotThrow(() => cleanupThrowObserve());

    let removedAfterRoDisconnectThrow = 0;
    const ThrowingDisconnectRO: JumpBarResizeObserverConstructor = class {
      observe() {}
      disconnect() {
        throw new Error('RO disconnect boom');
      }
    };
    const cleanupThrowDisconnect = setupStuckStateObserver({
      shell,
      setStuck: () => {},
      win: {
        innerWidth: 1200,
        addEventListener() {},
        removeEventListener(type) {
          if (type === 'resize') removedAfterRoDisconnectThrow += 1;
        },
      },
      doc,
      cssObj: { supports: () => false },
      IntersectionObserverCtor: TestIO,
      ResizeObserverCtor: ThrowingDisconnectRO,
    });
    assert.doesNotThrow(() => cleanupThrowDisconnect());
    assert.equal(removedAfterRoDisconnectThrow, 1);
  });

  it('hardens setupJumpBarClearanceSync so ResizeObserver failures never leak or skip removeProperty cleanup', () => {
    const styleProps = new Map<string, string>();
    let removedProp: string | null = null;
    const rootStyle = {
      setProperty(name: string, value: string) {
        styleProps.set(name, value);
      },
      removeProperty(name: string) {
        removedProp = name;
        styleProps.delete(name);
      },
    };
    const doc: JumpBarDocumentLike = {
      documentElement: { style: rootStyle },
    };
    const nav: JumpBarElementLike = {
      getBoundingClientRect: () => ({ height: 44 }),
    };

    // Case 1: ResizeObserver.observe throws -> disconnects ro immediately, cleanup still removes CSS var
    let observeThrowDisconnects = 0;
    const ThrowingObserveRO: JumpBarResizeObserverConstructor = class {
      observe() {
        throw new Error('ro.observe boom');
      }
      disconnect() {
        observeThrowDisconnects += 1;
      }
    };
    const cleanup1 = setupJumpBarClearanceSync({
      orderedCount: 3,
      getNav: () => nav,
      doc,
      ResizeObserverCtor: ThrowingObserveRO,
    });
    assert.equal(observeThrowDisconnects, 1);
    assert.equal(styleProps.get(JUMP_BAR_CLEARANCE_CSS_VAR), '60px');
    cleanup1();
    assert.equal(removedProp, JUMP_BAR_CLEARANCE_CSS_VAR);
    assert.equal(styleProps.has(JUMP_BAR_CLEARANCE_CSS_VAR), false);

    // Case 2: ro.disconnect() throws -> root.style.removeProperty STILL runs
    removedProp = null;
    let roCallback: (() => void) | null = null;
    const ThrowingDisconnectRO: JumpBarResizeObserverConstructor = class {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe() {}
      disconnect() {
        throw new Error('ro.disconnect boom');
      }
    };
    const cleanup2 = setupJumpBarClearanceSync({
      orderedCount: 2,
      getNav: () => nav,
      doc,
      ResizeObserverCtor: ThrowingDisconnectRO,
    });
    assert.equal(styleProps.get(JUMP_BAR_CLEARANCE_CSS_VAR), '60px');
    assert.doesNotThrow(() => cleanup2());
    assert.equal(removedProp, JUMP_BAR_CLEARANCE_CSS_VAR);
    // Post-dispose resize callback does not re-set CSS var
    (roCallback as unknown as () => void)();
    assert.equal(styleProps.has(JUMP_BAR_CLEARANCE_CSS_VAR), false);

    // Case 3: throwing documentElement or throwing removeProperty never throws
    const throwingDoc: JumpBarDocumentLike = Object.defineProperty(
      {},
      'documentElement',
      {
        get() {
          throw new Error('documentElement boom');
        },
      }
    );
    assert.doesNotThrow(() => {
      const c = setupJumpBarClearanceSync({
        orderedCount: 2,
        getNav: () => nav,
        doc: throwingDoc,
      });
      c();
    });

    const throwingRemoveDoc: JumpBarDocumentLike = {
      documentElement: {
        style: {
          setProperty() {},
          removeProperty() {
            throw new Error('removeProperty boom');
          },
        },
      },
    };
    assert.doesNotThrow(() => {
      const c = setupJumpBarClearanceSync({
        orderedCount: 2,
        getNav: () => nav,
        doc: throwingRemoveDoc,
      });
      c();
    });
  });

  it('hardens setupActiveSectionTracking against observer/listener failures, throwing entries, and per-step cleanup throws', () => {
    const parentEl: JumpBarElementLike = { isConnected: true };
    const specsEl: HTMLElement & JumpBarElementLike = {
      id: 'specs',
      isConnected: true,
      parentElement: parentEl,
    } as unknown as HTMLElement & JumpBarElementLike;
    const reviewsEl: HTMLElement & JumpBarElementLike = {
      id: 'reviews',
      isConnected: true,
      parentElement: parentEl,
    } as unknown as HTMLElement & JumpBarElementLike;

    const cleanupLog: string[] = [];
    let ioCallback:
      ((entries: Iterable<JumpBarIntersectionEntryLike>) => void) | null = null;
    let moCallback: (() => void) | null = null;
    let scrollListener: (() => void) | null = null;

    const MockIO: JumpBarIntersectionObserverConstructor = class {
      constructor(
        cb: (entries: Iterable<JumpBarIntersectionEntryLike>) => void
      ) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        cleanupLog.push('io.disconnect');
        throw new Error('io.disconnect boom');
      }
    };
    const MockMO: JumpBarMutationObserverConstructor = class {
      constructor(cb: () => void) {
        moCallback = cb;
      }
      observe() {}
      disconnect() {
        cleanupLog.push('mo.disconnect');
        throw new Error('mo.disconnect boom');
      }
    };

    const doc: JumpBarDocumentLike = {
      querySelector: () => null,
      getElementById(id: string) {
        if (id === 'specs') return specsEl;
        if (id === 'reviews') return reviewsEl;
        throw new Error('getElementById boom');
      },
    };
    const win: JumpBarWindowLike = {
      innerWidth: 1200,
      location: { hash: '#reviews' },
      addEventListener(type, listener) {
        if (type === 'scroll' && typeof listener === 'function') {
          scrollListener = listener as () => void;
        }
      },
      removeEventListener() {
        cleanupLog.push('win.removeEventListener');
        throw new Error('removeEventListener boom');
      },
    };

    let active: string | null = 'specs';
    const states = new Map<string, JumpSectionIntersectionState>();
    const cleanup = setupActiveSectionTracking({
      orderedIds: ['specs', 'reviews', 'throws-on-lookup'],
      states,
      setActiveId(next) {
        active = typeof next === 'function' ? next(active) : next;
      },
      doc,
      win,
      IntersectionObserverCtor: MockIO,
      MutationObserverCtor: MockMO,
    });

    // Hash seeded initial active state
    assert.equal(active, 'reviews');
    assert.ok(ioCallback);
    assert.ok(moCallback);
    assert.ok(scrollListener);

    const invokeIO = ioCallback as (entries: unknown) => void;

    // Non-iterable / null / throwing iterator entries are ignored safely
    for (const bad of [
      null,
      undefined,
      42,
      {},
      makeRevokedProxy([]),
      {
        [Symbol.iterator]() {
          throw new Error('bad iterator');
        },
      },
    ]) {
      assert.doesNotThrow(() => invokeIO(bad));
    }

    // Throwing getters on entry.target.isConnected, entry.target.id, entry.boundingClientRect.top
    // do not abort processing of subsequent valid entries
    const throwingIsConnectedEntry = {
      target: Object.defineProperty({ id: 'specs' }, 'isConnected', {
        get() {
          throw new Error('isConnected boom');
        },
      }),
      isIntersecting: true,
      boundingClientRect: { top: 100 },
    };
    const throwingIdEntry = {
      target: Object.defineProperty({ isConnected: true }, 'id', {
        get() {
          throw new Error('id boom');
        },
      }),
      isIntersecting: true,
      boundingClientRect: { top: 100 },
    };
    const throwingTopEntry = {
      target: { id: 'reviews', isConnected: true },
      isIntersecting: true,
      boundingClientRect: Object.defineProperty({}, 'top', {
        get() {
          throw new Error('top boom');
        },
      }),
    };
    const validSpecsEntry = {
      target: { id: 'specs', isConnected: true },
      isIntersecting: true,
      boundingClientRect: { top: 130 },
    };
    assert.doesNotThrow(() =>
      invokeIO([
        null,
        throwingIsConnectedEntry,
        throwingIdEntry,
        throwingTopEntry,
        validSpecsEntry,
      ])
    );
    assert.equal(active, 'specs');
    assert.equal(states.size, 1);

    // Cleanup executes ALL steps even when every prior step throws
    assert.doesNotThrow(() => cleanup());
    assert.deepEqual(cleanupLog, [
      'win.removeEventListener',
      'mo.disconnect',
      'io.disconnect',
    ]);
    assert.equal(states.size, 0);

    // Post-dispose callbacks do not mutate states or activeId
    invokeIO([
      {
        target: { id: 'reviews', isConnected: true },
        isIntersecting: true,
        boundingClientRect: { top: 130 },
      },
    ]);
    assert.equal(states.size, 0);
    assert.equal(active, 'specs');

    // MutationObserver constructor throwing + scroll addEventListener throwing never leaks IntersectionObserver
    let ioDisconnectCount = 0;
    const TrackingIO: JumpBarIntersectionObserverConstructor = class {
      observe() {}
      unobserve() {}
      disconnect() {
        ioDisconnectCount += 1;
      }
    };
    const ThrowingMO: JumpBarMutationObserverConstructor = class {
      constructor() {
        throw new Error('MutationObserver unavailable');
      }
      observe() {}
      disconnect() {}
    };
    let scrollRemoveCount = 0;
    const cleanupPartial = setupActiveSectionTracking({
      orderedIds: ['specs'],
      states,
      setActiveId() {},
      doc,
      win: {
        innerWidth: 1200,
        addEventListener() {
          throw new Error('scroll listener blocked');
        },
        removeEventListener() {
          scrollRemoveCount += 1;
        },
      },
      IntersectionObserverCtor: TrackingIO,
      MutationObserverCtor: ThrowingMO,
    });
    cleanupPartial();
    assert.equal(ioDisconnectCount, 1);
    assert.equal(scrollRemoveCount, 0);
  });

  it('hardens scrollActiveJumpTabIntoView against throwing layout getters and scrollTo errors', () => {
    const throwingLink: JumpBarElementLike = Object.defineProperty(
      {},
      'offsetLeft',
      {
        get() {
          throw new Error('offsetLeft boom');
        },
      }
    );
    const nav: JumpBarElementLike = {
      scrollLeft: 0,
      clientWidth: 320,
      scrollTo() {},
    };
    assert.equal(scrollActiveJumpTabIntoView(nav, throwingLink), null);

    const throwingNav: JumpBarElementLike = Object.defineProperty(
      { scrollLeft: 0 },
      'clientWidth',
      {
        get() {
          throw new Error('clientWidth boom');
        },
      }
    );
    assert.equal(
      scrollActiveJumpTabIntoView(throwingNav, {
        offsetLeft: 340,
        offsetWidth: 100,
      }),
      null
    );

    // Null/undefined properties do not coerce to 0
    assert.equal(
      scrollActiveJumpTabIntoView(
        { scrollLeft: 0, clientWidth: 320 },
        {
          offsetLeft: null as unknown as number,
          offsetWidth: 100,
        }
      ),
      null
    );

    // Throwing nav.scrollTo is caught and returns computed scroll target
    let scrollCalled = false;
    const restrictedNav: JumpBarElementLike = {
      scrollLeft: 0,
      clientWidth: 320,
      scrollTo() {
        scrollCalled = true;
        throw new Error('scrollTo blocked');
      },
    };
    const nextLeft = scrollActiveJumpTabIntoView(
      restrictedNav,
      { offsetLeft: 340, offsetWidth: 100 },
      { matchMedia: () => ({ matches: true }) }
    );
    assert.equal(scrollCalled, true);
    assert.equal(nextLeft, 230);
  });

  it('hardens executeJumpClick so focusJumpTarget and hashchange still run when DOM/scroll/location/history APIs throw', () => {
    const baseEvent: JumpBarClickEventLike = {
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      button: 0,
      preventDefault() {},
    };

    // Throwing document.getElementById returns false safely
    assert.equal(
      executeJumpClick({
        event: baseEvent,
        id: 'specs-section',
        nav: null,
        setActiveId() {},
        doc: {
          getElementById() {
            throw new Error('getElementById boom');
          },
        },
        win: {},
      }),
      false
    );

    // When getBoundingClientRect, scrollY, scrollTo, location.hash = id, AND history.replaceState all throw,
    // focusJumpTarget(target) and hashchange dispatch STILL execute cleanly
    let focusedCount = 0;
    let hashChangeDispatched = 0;
    let hashWriteAttempted = 0;
    let activeSelected: string | null = null;

    const target = {
      tabIndex: -1,
      getAttribute: () => null,
      setAttribute: () => {},
      focus: () => {
        focusedCount += 1;
      },
      getBoundingClientRect() {
        throw new Error('target rect boom');
      },
    } as unknown as HTMLElement & JumpBarElementLike;

    const throwingNav: JumpBarElementLike = {
      getBoundingClientRect() {
        throw new Error('nav rect boom');
      },
    };

    const restrictedLocation = Object.defineProperty({}, 'hash', {
      get() {
        return '#other';
      },
      set() {
        hashWriteAttempted += 1;
        throw new Error('location.hash assignment blocked');
      },
    }) as { hash: string };

    const restrictedWin: JumpBarWindowLike = Object.defineProperty(
      {
        innerWidth: 1200,
        location: restrictedLocation,
        history: {
          replaceState() {
            throw new Error('SecurityError: replaceState blocked');
          },
        },
        scrollTo() {
          throw new Error('scrollTo blocked');
        },
        dispatchEvent(ev: Event) {
          if (ev.type === 'hashchange') {
            hashChangeDispatched += 1;
          }
          return true;
        },
      },
      'scrollY',
      {
        get() {
          throw new Error('scrollY getter boom');
        },
      }
    );

    const handled = executeJumpClick({
      event: baseEvent,
      id: 'specs-section',
      nav: throwingNav,
      setActiveId(nextId) {
        activeSelected = nextId;
      },
      doc: {
        querySelector: () => null,
        getElementById: (id) => (id === 'specs-section' ? target : null),
      },
      win: restrictedWin,
    });

    assert.equal(handled, true);
    assert.equal(activeSelected, 'specs-section');
    assert.equal(hashWriteAttempted, 1);
    assert.equal(focusedCount, 1);
    assert.equal(hashChangeDispatched, 1);

    // When window.scrollTo throws on an otherwise valid measurement, fallback hash write throw is caught
    // and both focusJumpTarget and hashchange still execute
    focusedCount = 0;
    hashChangeDispatched = 0;
    hashWriteAttempted = 0;
    const validTarget = {
      tabIndex: 0,
      getAttribute: () => '0',
      setAttribute: () => {},
      focus: () => {
        focusedCount += 1;
      },
      getBoundingClientRect: () => ({ top: 420 }),
    } as unknown as HTMLElement & JumpBarElementLike;

    const handledScrollThrow = executeJumpClick({
      event: baseEvent,
      id: 'reviews-section',
      nav: { getBoundingClientRect: () => ({ height: 48 }) },
      setActiveId() {},
      doc: {
        querySelector: () => null,
        getElementById: (id) => (id === 'reviews-section' ? validTarget : null),
      },
      win: {
        innerWidth: 1200,
        scrollY: 200,
        location: restrictedLocation,
        history: { replaceState: () => {} },
        scrollTo() {
          throw new Error('scrollTo unavailable');
        },
        dispatchEvent(ev) {
          if (ev.type === 'hashchange') {
            hashChangeDispatched += 1;
          }
          return true;
        },
      },
    });
    assert.equal(handledScrollThrow, true);
    assert.equal(hashWriteAttempted, 1);
    assert.equal(focusedCount, 1);
    assert.equal(hashChangeDispatched, 1);
  });

  it('preserves SSR contract, existing named exports, zero em/en-dashes, and zero /10 strings', () => {
    assert.equal(typeof focusJumpTarget, 'function');
    assert.equal(typeof sanitizeJumpBarItems, 'function');
    assert.equal(typeof resolveActiveJumpSection, 'function');
    assert.equal(typeof computeJumpScrollTop, 'function');
    assert.equal(typeof resolveJumpScrollBehavior, 'function');
    assert.equal(typeof computeJumpTabHorizontalScroll, 'function');
    assert.equal(JUMP_BAR_CLEARANCE_CSS_VAR, '--rate-pdv-jump-clearance');

    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
      origError(...args);
    };
    let html = '';
    try {
      html = renderToStaticMarkup(
        React.createElement(ProductDetailJumpBar, {
          ariaLabel: 'Jump to section',
          testId: 'pdv-jump-nav',
          items: [
            { id: 'specs-section', label: 'Specs' },
            { id: 'jreviews-section', label: 'Reviews' },
          ],
        })
      );
    } finally {
      console.error = origError;
    }

    assert.equal(errors.length, 0);
    assert.match(html, /data-testid="pdv-jump-nav"/);
    assert.match(html, /href="#specs-section"[^>]*aria-current="location"/);
    assert.match(html, /href="#jreviews-section"/);

    for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
      const src = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${filePath} must not contain em/en-dashes`
      );
    }
    const compSrc = readFileSync(COMPONENT_PATH, 'utf8');
    assert.equal(
      /\/\s*10\b|thang\s+10|10[- ]point|out\s+of\s+10/i.test(compSrc),
      false,
      'ProductDetailJumpBar.tsx must obey 5-star UI rule'
    );
  });
});

describe('ProductDetailJumpBar edge fade without scroll-driven animations (DOS/Rate#6924)', () => {
  function setup(supportsScrollTimeline: boolean, IOThrows = false) {
    const props = new Map<string, string>();
    const first = { id: 'first' };
    const last = { id: 'last' };
    const observed: unknown[] = [];
    let disconnected = 0;
    let emit: (entries: JumpBarIntersectionEntryLike[]) => void = () => {};
    let init: IntersectionObserverInit | undefined;
    class FakeIO {
      constructor(
        cb: (entries: Iterable<JumpBarIntersectionEntryLike>) => void,
        options?: IntersectionObserverInit
      ) {
        if (IOThrows) throw new Error('blocked');
        emit = cb;
        init = options;
      }
      observe(target: unknown) {
        observed.push(target);
      }
      disconnect() {
        disconnected += 1;
      }
    }
    const nav: JumpBarElementLike = {
      firstElementChild: first,
      lastElementChild: last,
      style: {
        setProperty: (name, value) => void props.set(name, value),
        removeProperty: (name) => void props.delete(name),
      },
    };
    const cleanup = setupScrollFadeFallback({
      nav,
      css: { supports: () => supportsScrollTimeline },
      IntersectionObserverCtor:
        FakeIO as unknown as JumpBarIntersectionObserverConstructor,
    });
    return {
      props,
      nav,
      first,
      last,
      observed,
      cleanup,
      emit: (entries: JumpBarIntersectionEntryLike[]) => emit(entries),
      init: () => init,
      disconnected: () => disconnected,
    };
  }

  it('fades only the edges that hide a tab, and clears on cleanup', () => {
    const h = setup(false);
    assert.deepEqual(h.observed, [h.first, h.last]);
    assert.equal(h.init()?.root, h.nav);

    h.emit([
      { target: h.first, intersectionRatio: 1 },
      { target: h.last, intersectionRatio: 0.4 },
    ]);
    assert.deepEqual([...h.props], [['--rate-scroll-fade-r', '24px']]);

    h.emit([{ target: h.first, intersectionRatio: 0 }]);
    assert.equal(h.props.get('--rate-scroll-fade-l'), '24px');

    h.emit([{ target: h.last, intersectionRatio: 1 }]);
    assert.deepEqual([...h.props], [['--rate-scroll-fade-l', '24px']]);

    h.cleanup();
    assert.equal(h.props.size, 0);
    assert.equal(h.disconnected(), 1);
  });

  it('is wired into the component', () => {
    assert.match(
      readFileSync(COMPONENT_PATH, 'utf8'),
      /return setupScrollFadeFallback\(\{ nav: navRef\.current \}\);/
    );
  });

  it('leaves the fade to CSS when supported and never throws', () => {
    assert.equal(setup(true).observed.length, 0);
    assert.doesNotThrow(() => setup(false, true).cleanup());
    assert.doesNotThrow(() => setupScrollFadeFallback({ nav: null })());
  });
});
