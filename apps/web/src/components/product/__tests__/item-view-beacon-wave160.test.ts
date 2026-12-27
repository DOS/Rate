import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ITEM_VIEW_BEACON_ENDPOINT,
  ITEM_VIEW_FETCH_TIMEOUT_MS,
  buildItemViewSessionKey,
  dispatchItemViewBeaconOnce,
  normalizeItemViewBeaconInput,
  scheduleIdleItemViewBeacon,
  type IdleSchedulerWindowLike,
  type ItemViewDispatchEnv,
  type ItemViewStorageLike,
  type VisibilityDocumentLike,
} from '../ItemViewBeacon';

const BASE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `aaaaaaaa-bbbb-4ccc-8ddd-${hex}`;
}

function withObjectPrototypeKey<T>(
  key: string,
  value: unknown,
  run: () => T
): T {
  const proto = Object.prototype as Record<string, unknown>;
  const hadOwn = Object.hasOwn(proto, key);
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(proto, key) : null;
  Object.defineProperty(proto, key, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  try {
    return run();
  } finally {
    if (prevDesc) {
      Object.defineProperty(proto, key, prevDesc);
    } else {
      delete proto[key];
    }
  }
}

test('normalizeItemViewBeaconInput rejects control chars, lone surrogates, non-ASCII whitespace, and > 128 char inputs while preserving ASCII space trimming', () => {
  assert.deepEqual(
    normalizeItemViewBeaconInput(
      `   ${BASE_UUID.toUpperCase()}  `,
      '  Smart-Phones  '
    ),
    {
      itemId: BASE_UUID,
      categorySlug: 'smart-phones',
    }
  );

  // Exact 128-char boundary passes when padded with ASCII spaces.
  const paddedUuid128 = `${' '.repeat(46)}${BASE_UUID}${' '.repeat(46)}`;
  assert.equal(paddedUuid128.length, 128);
  const paddedSlug128 = `${' '.repeat(58)}smartphones${' '.repeat(59)}`;
  assert.equal(paddedSlug128.length, 128);
  assert.deepEqual(normalizeItemViewBeaconInput(paddedUuid128, paddedSlug128), {
    itemId: BASE_UUID,
    categorySlug: 'smartphones',
  });

  // 129-char inputs are rejected even if trimmed value would be valid.
  assert.equal(
    normalizeItemViewBeaconInput(`${paddedUuid128} `, 'smartphones'),
    null
  );
  assert.equal(
    normalizeItemViewBeaconInput(BASE_UUID, `${paddedSlug128} `),
    null
  );

  // Control characters (\p{Cc}), including leading/trailing tabs and newlines.
  const controlSamples = [
    `\t${BASE_UUID}`,
    `${BASE_UUID}\n`,
    `\r${BASE_UUID}`,
    `${BASE_UUID}\0`,
    `\x1b${BASE_UUID}`,
    `${BASE_UUID}\x7f`,
    `\u0085${BASE_UUID}`,
  ];
  for (const sample of controlSamples) {
    assert.equal(normalizeItemViewBeaconInput(sample, 'smartphones'), null);
  }
  for (const badSlug of [
    '\tsmartphones',
    'smartphones\r\n',
    'smart\0phones',
    'smartphones\x7f',
  ]) {
    assert.equal(normalizeItemViewBeaconInput(BASE_UUID, badSlug), null);
  }

  // Non-ASCII whitespace (NBSP / BOM) is not trimmed and is rejected.
  assert.equal(
    normalizeItemViewBeaconInput(`\u00A0${BASE_UUID}`, 'smartphones'),
    null
  );
  assert.equal(
    normalizeItemViewBeaconInput(BASE_UUID, '\uFEFFsmartphones'),
    null
  );

  // Lone surrogates are rejected in either parameter.
  assert.equal(
    normalizeItemViewBeaconInput(`${BASE_UUID}\uD800`, 'smartphones'),
    null
  );
  assert.equal(
    normalizeItemViewBeaconInput(BASE_UUID, 'smartphones\uDFFF'),
    null
  );
});

test('dispatchItemViewBeaconOnce ignores Object.prototype env hijacking and non-plain env objects', () => {
  let hijackedFetchCalls = 0;
  let realFetchCalls = 0;

  withObjectPrototypeKey(
    'fetchImpl',
    () => {
      hijackedFetchCalls += 1;
      return Promise.resolve(new Response(null, { status: 202 }));
    },
    () => {
      withObjectPrototypeKey('isAutomated', true, () => {
        withObjectPrototypeKey('maxMemoryEntries', 1, () => {
          const memorySeen = new Set<string>();
          const sent = dispatchItemViewBeaconOnce(makeUuid(1), 'smartphones', {
            storage: null,
            memorySeen,
            fetchImpl: async () => {
              realFetchCalls += 1;
              return new Response(null, { status: 202 });
            },
          });
          assert.equal(sent, true);
          assert.equal(realFetchCalls, 1);
          assert.equal(hijackedFetchCalls, 0);

          // Second item proves inherited maxMemoryEntries: 1 was ignored.
          const sentSecond = dispatchItemViewBeaconOnce(
            makeUuid(2),
            'smartphones',
            {
              storage: null,
              memorySeen,
              fetchImpl: async () => {
                realFetchCalls += 1;
                return new Response(null, { status: 202 });
              },
            }
          );
          assert.equal(sentSecond, true);
          assert.equal(memorySeen.size, 2);
        });
      });

      // When env omits fetchImpl and globalThis.fetch is unavailable, polluted Object.prototype.fetchImpl is never called.
      const prevFetch = globalThis.fetch;
      Object.defineProperty(globalThis, 'fetch', {
        value: undefined,
        writable: true,
        configurable: true,
      });
      try {
        const skipped = dispatchItemViewBeaconOnce(makeUuid(3), 'smartphones', {
          storage: null,
          memorySeen: new Set(),
        });
        assert.equal(skipped, false);
        assert.equal(hijackedFetchCalls, 0);
      } finally {
        Object.defineProperty(globalThis, 'fetch', {
          value: prevFetch,
          writable: true,
          configurable: true,
        });
      }
    }
  );

  // Non-plain env (prototype-delegated object) is rejected by isPlainRecord.
  const delegatedEnv = Object.create({
    fetchImpl: () => {
      hijackedFetchCalls += 1;
      return Promise.resolve(new Response(null, { status: 202 }));
    },
  }) as ItemViewDispatchEnv;

  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'fetch', {
    value: undefined,
    writable: true,
    configurable: true,
  });
  try {
    assert.equal(
      dispatchItemViewBeaconOnce(makeUuid(4), 'smartphones', delegatedEnv),
      false
    );
    assert.equal(hijackedFetchCalls, 0);
  } finally {
    Object.defineProperty(globalThis, 'fetch', {
      value: prevFetch,
      writable: true,
      configurable: true,
    });
  }
});

test('dispatchItemViewBeaconOnce handles throwing env getters and invalid memorySeen/storage shapes safely', () => {
  // Throwing fetchImpl getter must fail closed and never invoke globalThis.fetch.
  let globalFetchCalls = 0;
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'fetch', {
    value: async () => {
      globalFetchCalls += 1;
      return new Response(null, { status: 202 });
    },
    writable: true,
    configurable: true,
  });
  try {
    const throwingFetchEnv = {} as Record<string, unknown>;
    Object.defineProperty(throwingFetchEnv, 'fetchImpl', {
      enumerable: true,
      get() {
        throw new Error('hostile fetchImpl getter');
      },
    });
    assert.equal(
      dispatchItemViewBeaconOnce(
        makeUuid(10),
        'smartphones',
        throwingFetchEnv as ItemViewDispatchEnv
      ),
      false
    );
    assert.equal(globalFetchCalls, 0);
  } finally {
    Object.defineProperty(globalThis, 'fetch', {
      value: prevFetch,
      writable: true,
      configurable: true,
    });
  }

  // Throwing getters on optional env fields degrade without throwing.
  let calls = 0;
  const hostileOptionalEnv: Record<string, unknown> = {
    fetchImpl: async () => {
      calls += 1;
      return new Response(null, { status: 202 });
    },
  };
  for (const key of [
    'isAutomated',
    'memorySeen',
    'maxMemoryEntries',
    'storage',
    'timeoutMs',
  ]) {
    Object.defineProperty(hostileOptionalEnv, key, {
      enumerable: true,
      get() {
        throw new Error(`hostile ${key} getter`);
      },
    });
  }
  assert.equal(
    dispatchItemViewBeaconOnce(
      makeUuid(11),
      'smartphones',
      hostileOptionalEnv as ItemViewDispatchEnv
    ),
    true
  );
  assert.equal(calls, 1);

  // memorySeen must be an actual Set instance; fake Set-like objects are ignored.
  const fakeSet = {
    has: () => true,
    add: () => undefined,
    delete: () => true,
    size: 1,
  };
  assert.equal(
    dispatchItemViewBeaconOnce(makeUuid(12), 'smartphones', {
      storage: null,
      memorySeen: fakeSet as unknown as Set<string>,
      fetchImpl: async () => {
        calls += 1;
        return new Response(null, { status: 202 });
      },
    }),
    true
  );
  assert.equal(calls, 2);

  // Storage returning undefined from getItem is treated as unseen (not already seen).
  const written = new Map<string, string>();
  const undefinedReturningStorage = {
    getItem: () => undefined as unknown as string | null,
    setItem: (k: string, v: string) => {
      written.set(k, v);
    },
  };
  const item13 = makeUuid(13);
  assert.equal(
    dispatchItemViewBeaconOnce(item13, 'smartphones', {
      storage: undefinedReturningStorage,
      memorySeen: new Set(),
      fetchImpl: async () => {
        calls += 1;
        return new Response(null, { status: 202 });
      },
    }),
    true
  );
  assert.equal(calls, 3);
  assert.equal(written.get(buildItemViewSessionKey(item13)), '1');

  // Non-function storage methods and Object.prototype.getItem pollution on plain storage are ignored safely.
  withObjectPrototypeKey(
    'getItem',
    () => '1',
    () => {
      assert.equal(
        dispatchItemViewBeaconOnce(makeUuid(14), 'smartphones', {
          storage: {} as unknown as ItemViewStorageLike,
          memorySeen: new Set(),
          fetchImpl: async () => {
            calls += 1;
            return new Response(null, { status: 202 });
          },
        }),
        true
      );
      assert.equal(calls, 4);
    }
  );
});

test('dispatchItemViewBeaconOnce clamps maxMemoryEntries to [1, 10_000] and rejects Infinity/NaN/non-positive values', () => {
  const noopFetch = async () => new Response(null, { status: 202 });

  // Infinity must fall back to default 256, not allow unbounded growth.
  const infSeen = new Set<string>();
  for (let i = 1; i <= 260; i += 1) {
    assert.equal(
      dispatchItemViewBeaconOnce(makeUuid(1000 + i), 'smartphones', {
        storage: null,
        memorySeen: infSeen,
        maxMemoryEntries: Number.POSITIVE_INFINITY,
        fetchImpl: noopFetch,
      }),
      true
    );
  }
  assert.equal(infSeen.size, 256);
  assert.equal(infSeen.has(makeUuid(1001)), false);
  assert.equal(infSeen.has(makeUuid(1260)), true);

  // Fractional positive value < 1 clamps to 1.
  const fracSeen = new Set<string>();
  dispatchItemViewBeaconOnce(makeUuid(2001), 'smartphones', {
    storage: null,
    memorySeen: fracSeen,
    maxMemoryEntries: 0.5,
    fetchImpl: noopFetch,
  });
  dispatchItemViewBeaconOnce(makeUuid(2002), 'smartphones', {
    storage: null,
    memorySeen: fracSeen,
    maxMemoryEntries: 0.5,
    fetchImpl: noopFetch,
  });
  assert.equal(fracSeen.size, 1);
  assert.equal(fracSeen.has(makeUuid(2002)), true);

  // Values above 10_000 are clamped to 10_000.
  const cappedSeen = new Set<string>();
  for (let i = 0; i < 10_000; i += 1) {
    cappedSeen.add(makeUuid(20_000 + i));
  }
  assert.equal(
    dispatchItemViewBeaconOnce(makeUuid(40_000), 'smartphones', {
      storage: null,
      memorySeen: cappedSeen,
      maxMemoryEntries: 99_999,
      fetchImpl: noopFetch,
    }),
    true
  );
  assert.equal(cappedSeen.size, 10_000);
  assert.equal(cappedSeen.has(makeUuid(20_000)), false);
  assert.equal(cappedSeen.has(makeUuid(40_000)), true);

  // Hostile Set subclass with no-op delete terminates cleanly without hanging.
  class BrokenDeleteSet extends Set<string> {
    override delete(): boolean {
      return false;
    }
  }
  const brokenSet = new BrokenDeleteSet([makeUuid(50_001), makeUuid(50_002)]);
  assert.equal(
    dispatchItemViewBeaconOnce(makeUuid(50_003), 'smartphones', {
      storage: null,
      memorySeen: brokenSet,
      maxMemoryEntries: 1,
      fetchImpl: noopFetch,
    }),
    true
  );
  assert.equal(brokenSet.has(makeUuid(50_003)), true);
});

test('dispatchItemViewBeaconOnce attaches bounded AbortController timeout, clears timer on settle, and survives missing/throwing AbortController', async () => {
  // 1. Real timeout aborts a hanging fetch request.
  let observedSignal: AbortSignal | undefined;
  let abortedEventFired = false;
  const sent = dispatchItemViewBeaconOnce(makeUuid(301), 'smartphones', {
    storage: null,
    memorySeen: new Set(),
    timeoutMs: 100,
    fetchImpl: (_url, init) => {
      observedSignal = init.signal ?? undefined;
      observedSignal?.addEventListener('abort', () => {
        abortedEventFired = true;
      });
      return new Promise(() => {
        // Intentionally never settles until aborted.
      });
    },
  });
  assert.equal(sent, true);
  assert.ok(observedSignal instanceof AbortSignal);
  assert.equal(observedSignal.aborted, false);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(observedSignal.aborted, true);
  assert.equal(abortedEventFired, true);

  // 2. Verify clamping [100, 30_000], default 8_000, and .finally() timer cleanup.
  const scheduledDelays: number[] = [];
  let clearedCount = 0;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let nextHandle = 1;
  Object.defineProperty(globalThis, 'setTimeout', {
    value: (_fn: () => void, ms?: number) => {
      scheduledDelays.push(Number(ms));
      const h = nextHandle;
      nextHandle += 1;
      return h as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'clearTimeout', {
    value: () => {
      clearedCount += 1;
    },
    writable: true,
    configurable: true,
  });
  try {
    const cases: Array<[unknown, number]> = [
      [undefined, ITEM_VIEW_FETCH_TIMEOUT_MS],
      [Number.POSITIVE_INFINITY, ITEM_VIEW_FETCH_TIMEOUT_MS],
      [Number.NaN, ITEM_VIEW_FETCH_TIMEOUT_MS],
      [0, ITEM_VIEW_FETCH_TIMEOUT_MS],
      [-50, ITEM_VIEW_FETCH_TIMEOUT_MS],
      [1, 100],
      [50, 100],
      [500, 500],
      [60_000, 30_000],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const [rawTimeout] = cases[i]!;
      dispatchItemViewBeaconOnce(makeUuid(400 + i), 'smartphones', {
        storage: null,
        memorySeen: new Set(),
        timeoutMs: rawTimeout as number | undefined,
        fetchImpl: async () => new Response(null, { status: 202 }),
      });
    }
    // Also verify rejected fetch still clears timer in .finally() and preserves sync dedup.
    const rejectSeen = new Set<string>();
    const rejectId = makeUuid(499);
    const rejectDispatched = dispatchItemViewBeaconOnce(
      rejectId,
      'smartphones',
      {
        storage: null,
        memorySeen: rejectSeen,
        timeoutMs: 250,
        fetchImpl: async () => {
          throw new Error('async network failure');
        },
      }
    );
    assert.equal(rejectDispatched, true);
    assert.equal(rejectSeen.has(rejectId), true);

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(scheduledDelays, [
      ...cases.map(([, expected]) => expected),
      250,
    ]);
    assert.equal(clearedCount, cases.length + 1);
  } finally {
    Object.defineProperty(globalThis, 'setTimeout', {
      value: origSetTimeout,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'clearTimeout', {
      value: origClearTimeout,
      writable: true,
      configurable: true,
    });
  }

  // 3. Guard when AbortController is unavailable or throws, and when response body throws.
  const origAbortController = globalThis.AbortController;
  for (const replacement of [
    undefined,
    class ThrowingAbortController {
      constructor() {
        throw new Error('AbortController disabled');
      }
    },
  ]) {
    Object.defineProperty(globalThis, 'AbortController', {
      value: replacement,
      writable: true,
      configurable: true,
    });
    try {
      let calledUrl = '';
      let hadSignalProp = true;
      const ok = dispatchItemViewBeaconOnce(makeUuid(501), 'smartphones', {
        storage: null,
        memorySeen: new Set(),
        fetchImpl: async (url, init) => {
          calledUrl = url;
          hadSignalProp = 'signal' in init;
          return {
            get body() {
              throw new Error('hostile response body getter');
            },
          };
        },
      });
      assert.equal(ok, true);
      assert.equal(calledUrl, ITEM_VIEW_BEACON_ENDPOINT);
      assert.equal(hadSignalProp, false);
    } finally {
      Object.defineProperty(globalThis, 'AbortController', {
        value: origAbortController,
        writable: true,
        configurable: true,
      });
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test('scheduleIdleItemViewBeacon enforces single-fire latch, cancelled/fired listener guards, and ranSync handle tracking', () => {
  // 1. Single-fire latch prevents duplicate fires from buggy double-invoking scheduler.
  let idleCb: (() => void) | null = null;
  let fireCount = 0;
  const doubleWin: IdleSchedulerWindowLike = {
    requestIdleCallback: (cb) => {
      idleCb = cb;
      return 11;
    },
    cancelIdleCallback: () => undefined,
    setTimeout: () => 1 as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout: () => undefined,
  };
  const cleanup1 = scheduleIdleItemViewBeacon(() => {
    fireCount += 1;
  }, doubleWin);
  const invokeIdle = idleCb as (() => void) | null;
  assert.equal(typeof invokeIdle, 'function');
  invokeIdle?.();
  invokeIdle?.();
  assert.equal(fireCount, 1);
  cleanup1();

  // 2. Synchronous requestIdleCallback does not leak or cancel its handle on cleanup.
  const cancelledIdleHandles: number[] = [];
  let syncIdleFires = 0;
  const syncIdleWin: IdleSchedulerWindowLike = {
    requestIdleCallback: (cb) => {
      cb();
      return 77;
    },
    cancelIdleCallback: (h) => {
      cancelledIdleHandles.push(h);
    },
    setTimeout: () => 2 as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout: () => undefined,
  };
  const cleanupSyncIdle = scheduleIdleItemViewBeacon(() => {
    syncIdleFires += 1;
  }, syncIdleWin);
  assert.equal(syncIdleFires, 1);
  cleanupSyncIdle();
  assert.deepEqual(cancelledIdleHandles, []);

  // 3. Synchronous setTimeout does not leak or clear its handle on cleanup.
  const clearedTimerHandles: unknown[] = [];
  let syncTimerFires = 0;
  const syncTimerWin: IdleSchedulerWindowLike = {
    setTimeout: (cb) => {
      cb();
      return 88 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (h) => {
      clearedTimerHandles.push(h);
    },
  };
  const cleanupSyncTimer = scheduleIdleItemViewBeacon(() => {
    syncTimerFires += 1;
  }, syncTimerWin);
  assert.equal(syncTimerFires, 1);
  cleanupSyncTimer();
  assert.deepEqual(clearedTimerHandles, []);

  // 4. Async handle 0 is tracked and cancelled cleanly on unmount.
  let asyncZeroCancelled = false;
  const zeroHandleWin: IdleSchedulerWindowLike = {
    requestIdleCallback: () => 0,
    cancelIdleCallback: (h) => {
      if (h === 0) asyncZeroCancelled = true;
    },
    setTimeout: () => 3 as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout: () => undefined,
  };
  const cleanupZero = scheduleIdleItemViewBeacon(
    () => undefined,
    zeroHandleWin
  );
  cleanupZero();
  assert.equal(asyncZeroCancelled, true);

  // 5. onPrerenderChange and onVisibilityChange respect cancelled || fired.
  const capturedListeners = new Map<string, () => void>();
  let scheduledAfterCancel = 0;
  const doc: VisibilityDocumentLike = {
    visibilityState: 'hidden',
    prerendering: true,
    addEventListener: (type, fn) => {
      capturedListeners.set(type, fn);
    },
    removeEventListener: () => undefined,
  };
  const spyWin: IdleSchedulerWindowLike = {
    requestIdleCallback: () => {
      scheduledAfterCancel += 1;
      return 99;
    },
    cancelIdleCallback: () => undefined,
    setTimeout: () => {
      scheduledAfterCancel += 1;
      return 99 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: () => undefined,
  };
  const cleanupPrerender = scheduleIdleItemViewBeacon(
    () => undefined,
    spyWin,
    doc
  );
  const prerenderListener = capturedListeners.get('prerenderingchange');
  assert.equal(typeof prerenderListener, 'function');
  cleanupPrerender();
  (doc as { prerendering: boolean; visibilityState: string }).prerendering =
    false;
  (doc as { prerendering: boolean; visibilityState: string }).visibilityState =
    'visible';
  prerenderListener?.();
  assert.equal(scheduledAfterCancel, 0);

  // Visibilitychange listener fired after cleanup must not schedule.
  capturedListeners.clear();
  (doc as { visibilityState: string }).visibilityState = 'hidden';
  const cleanupVis = scheduleIdleItemViewBeacon(() => undefined, spyWin, doc);
  const visListener = capturedListeners.get('visibilitychange');
  assert.equal(typeof visListener, 'function');
  cleanupVis();
  (doc as { visibilityState: string }).visibilityState = 'visible';
  visListener?.();
  assert.equal(scheduledAfterCancel, 0);

  // Listeners replayed after already firing must not re-schedule or re-fire.
  capturedListeners.clear();
  let replayFires = 0;
  let replaySchedules = 0;
  const replayDoc: VisibilityDocumentLike = {
    visibilityState: 'hidden',
    prerendering: true,
    addEventListener: (type, fn) => {
      capturedListeners.set(type, fn);
    },
    removeEventListener: () => undefined,
  };
  const replayWin: IdleSchedulerWindowLike = {
    requestIdleCallback: (cb) => {
      replaySchedules += 1;
      cb();
      return 101;
    },
    cancelIdleCallback: () => undefined,
    setTimeout: () =>
      101 as unknown as ReturnType<typeof globalThis.setTimeout>,
    clearTimeout: () => undefined,
  };
  const cleanupReplay = scheduleIdleItemViewBeacon(
    () => {
      replayFires += 1;
    },
    replayWin,
    replayDoc
  );
  const savedPrerender = capturedListeners.get('prerenderingchange');
  (replayDoc as { prerendering: boolean }).prerendering = false;
  savedPrerender?.();
  const savedVis = capturedListeners.get('visibilitychange');
  (replayDoc as { visibilityState: string }).visibilityState = 'visible';
  savedVis?.();
  assert.equal(replayFires, 1);
  assert.equal(replaySchedules, 1);
  // Replaying stale listeners after fired === true is a no-op.
  savedPrerender?.();
  savedVis?.();
  assert.equal(replayFires, 1);
  assert.equal(replaySchedules, 1);
  cleanupReplay();
});

test('scheduleIdleItemViewBeacon falls back to setTimeout when requestIdleCallback throws and guards throwing win/doc APIs', () => {
  // 1. requestIdleCallback throws -> falls back to setTimeout.
  let fallbackCb: (() => void) | null = null;
  let fired = 0;
  const throwingIdleWin: IdleSchedulerWindowLike = {
    requestIdleCallback: () => {
      throw new Error('requestIdleCallback blocked');
    },
    setTimeout: (cb) => {
      fallbackCb = cb;
      return 55 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: () => undefined,
  };
  const cleanupFallback = scheduleIdleItemViewBeacon(() => {
    fired += 1;
  }, throwingIdleWin);
  assert.equal(typeof fallbackCb, 'function');
  (fallbackCb as (() => void) | null)?.();
  assert.equal(fired, 1);
  cleanupFallback();

  // 2. Throwing win/doc getters and methods never crash scheduling or cleanup.
  const hostileWin = {
    get requestIdleCallback() {
      throw new Error('getter boom');
    },
    setTimeout: () => {
      throw new Error('setTimeout boom');
    },
    clearTimeout: () => {
      throw new Error('clearTimeout boom');
    },
    cancelIdleCallback: () => {
      throw new Error('cancelIdleCallback boom');
    },
  } as unknown as IdleSchedulerWindowLike;

  const hostileDoc = {
    get prerendering() {
      throw new Error('prerendering boom');
    },
    get visibilityState() {
      throw new Error('visibilityState boom');
    },
    addEventListener: () => {
      throw new Error('addEventListener boom');
    },
    removeEventListener: () => {
      throw new Error('removeEventListener boom');
    },
  } as unknown as VisibilityDocumentLike;

  const cleanupHostile = scheduleIdleItemViewBeacon(
    () => undefined,
    hostileWin,
    hostileDoc
  );
  assert.doesNotThrow(() => cleanupHostile());

  // 3. Hidden doc with throwing addEventListener neither crashes nor fires while hidden.
  let hiddenFired = 0;
  let hiddenScheduled = 0;
  const hiddenThrowingDoc: VisibilityDocumentLike = {
    visibilityState: 'hidden',
    prerendering: false,
    addEventListener: () => {
      throw new Error('addEventListener denied');
    },
    removeEventListener: () => {
      throw new Error('removeEventListener denied');
    },
  };
  const trackingWin: IdleSchedulerWindowLike = {
    setTimeout: () => {
      hiddenScheduled += 1;
      return 1 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: () => {
      throw new Error('clearTimeout failed');
    },
  };
  const cleanupHidden = scheduleIdleItemViewBeacon(
    () => {
      hiddenFired += 1;
    },
    trackingWin,
    hiddenThrowingDoc
  );
  assert.equal(hiddenScheduled, 0);
  assert.equal(hiddenFired, 0);
  assert.doesNotThrow(() => cleanupHidden());

  // 4. Throwing onFire is swallowed and still sets the single-fire latch.
  let throwCount = 0;
  let cbRef: (() => void) | null = null;
  const retryWin: IdleSchedulerWindowLike = {
    setTimeout: (cb) => {
      cbRef = cb;
      return 9 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: () => {
      throw new Error('clearTimeout boom');
    },
  };
  const cleanupThrowFire = scheduleIdleItemViewBeacon(() => {
    throwCount += 1;
    throw new Error('telemetry callback threw');
  }, retryWin);
  assert.doesNotThrow(() => (cbRef as (() => void) | null)?.());
  assert.doesNotThrow(() => (cbRef as (() => void) | null)?.());
  assert.equal(throwCount, 1);
  assert.doesNotThrow(() => cleanupThrowFire());

  // 5. Synchronous requestIdleCallback that throws AFTER invoking callback must not double-schedule setTimeout.
  let syncThrowFires = 0;
  let extraTimeoutCalls = 0;
  const syncThenThrowWin: IdleSchedulerWindowLike = {
    requestIdleCallback: (cb) => {
      cb();
      throw new Error('post-callback failure');
    },
    setTimeout: () => {
      extraTimeoutCalls += 1;
      return 12 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: () => undefined,
  };
  const cleanupSyncThrow = scheduleIdleItemViewBeacon(() => {
    syncThrowFires += 1;
  }, syncThenThrowWin);
  assert.equal(syncThrowFires, 1);
  assert.equal(extraTimeoutCalls, 0);
  cleanupSyncThrow();

  // 6. Object.prototype pollution on plain win/doc is ignored.
  let pollutedIdleCalls = 0;
  let cleanTimerCb: (() => void) | null = null;
  let cleanFires = 0;
  withObjectPrototypeKey(
    'requestIdleCallback',
    () => {
      pollutedIdleCalls += 1;
      return 1;
    },
    () => {
      withObjectPrototypeKey('prerendering', true, () => {
        const plainWin: IdleSchedulerWindowLike = {
          setTimeout: (cb) => {
            cleanTimerCb = cb;
            return 13 as unknown as ReturnType<typeof globalThis.setTimeout>;
          },
          clearTimeout: () => undefined,
        };
        const plainDoc = {
          visibilityState: 'visible',
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        } as VisibilityDocumentLike;
        const cleanupPlain = scheduleIdleItemViewBeacon(
          () => {
            cleanFires += 1;
          },
          plainWin,
          plainDoc
        );
        assert.equal(pollutedIdleCalls, 0);
        assert.equal(typeof cleanTimerCb, 'function');
        (cleanTimerCb as (() => void) | null)?.();
        assert.equal(cleanFires, 1);
        cleanupPlain();
      });
    }
  );
});

test('ItemViewBeacon preserves client-directive, null render, displayName, and zero server imports', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, '..', 'ItemViewBeacon.tsx'), 'utf8');
  assert.equal(src.split('\n')[0], "'use client';");
  assert.ok(src.includes('return null;'));
  assert.ok(src.includes("ItemViewBeacon.displayName = 'ItemViewBeacon';"));
  assert.equal(src.includes('@/lib/rate-api'), false);
  assert.equal(src.includes('@/server/rate'), false);
});
