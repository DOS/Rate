import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';

type TimingModule = typeof import('../server-timing');

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function withMockedNow<T>(
  nowImpl: () => number,
  fn: () => Promise<T> | T
): Promise<T> {
  const original = performance.now;
  Object.defineProperty(performance, 'now', {
    value: nowImpl,
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    Object.defineProperty(performance, 'now', {
      value: original,
      configurable: true,
      writable: true,
    });
  }
}

async function withGlobalAsyncLocalStorage<T>(
  value: unknown,
  fn: () => Promise<T> | T
): Promise<T> {
  const hadOwn = Object.hasOwn(globalThis, 'AsyncLocalStorage');
  const prevDescriptor = hadOwn
    ? Object.getOwnPropertyDescriptor(globalThis, 'AsyncLocalStorage')
    : undefined;
  Object.defineProperty(globalThis, 'AsyncLocalStorage', {
    value,
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    if (hadOwn && prevDescriptor) {
      Object.defineProperty(globalThis, 'AsyncLocalStorage', prevDescriptor);
    } else {
      delete (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
    }
  }
}

function parseHeader(header: string): Map<string, number> {
  if (!header) return new Map();
  return new Map(
    header.split(', ').map((entry) => {
      const [name, dur] = entry.split(';dur=');
      return [name!, Number(dur)];
    })
  );
}

// Server-Timing breakdown for the products API (DOS/Rate#1353, #2941).
async function main() {
  // 1. Without globalThis.AsyncLocalStorage (a browser bundle), timing is off.
  const timing: TimingModule = await import('../server-timing');
  assert.deepEqual(
    await timing.collectServerTiming(async () =>
      timing.timeStep('rpc', async () => 3)
    ),
    { result: 3, header: '' }
  );

  // 2. Polluted Object.prototype.AsyncLocalStorage must be ignored and never cached.
  Object.defineProperty(Object.prototype, 'AsyncLocalStorage', {
    value: AsyncLocalStorage,
    configurable: true,
    writable: true,
  });
  try {
    assert.deepEqual(
      await timing.collectServerTiming(async () =>
        timing.timeStep('rpc', async () => 4)
      ),
      { result: 4, header: '' }
    );
  } finally {
    delete (Object.prototype as { AsyncLocalStorage?: unknown })
      .AsyncLocalStorage;
  }

  // 3. Throwing constructor / getter or incomplete store must not crash or cache.
  await withGlobalAsyncLocalStorage(
    class ThrowingStorage {
      constructor() {
        throw new Error('als constructor failed');
      }
    },
    async () => {
      assert.deepEqual(
        await timing.collectServerTiming(async () =>
          timing.timeStep('rpc', async () => 5)
        ),
        { result: 5, header: '' }
      );
    }
  );

  const hadOwnBeforeGetter = Object.hasOwn(globalThis, 'AsyncLocalStorage');
  const prevDescBeforeGetter = hadOwnBeforeGetter
    ? Object.getOwnPropertyDescriptor(globalThis, 'AsyncLocalStorage')
    : undefined;
  Object.defineProperty(globalThis, 'AsyncLocalStorage', {
    get() {
      throw new Error('als getter failed');
    },
    configurable: true,
  });
  try {
    assert.deepEqual(
      await timing.collectServerTiming(async () =>
        timing.timeStep('rpc', async () => 6)
      ),
      { result: 6, header: '' }
    );
  } finally {
    if (hadOwnBeforeGetter && prevDescBeforeGetter) {
      Object.defineProperty(
        globalThis,
        'AsyncLocalStorage',
        prevDescBeforeGetter
      );
    } else {
      delete (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
    }
  }

  await withGlobalAsyncLocalStorage(
    class BrokenStore {
      getStore() {
        return new Map();
      }
      // Missing run()
    },
    async () => {
      assert.deepEqual(
        await timing.collectServerTiming(async () =>
          timing.timeStep('rpc', async () => 7)
        ),
        { result: 7, header: '' }
      );
    }
  );

  // 4. Isolated module checks for throwing getStore(), non-Map store, and throwing run().
  let moduleBust = 0;
  const loadFresh = async (): Promise<TimingModule> =>
    import(`../server-timing?case=${++moduleBust}`);

  await withGlobalAsyncLocalStorage(
    class ThrowingGetStore {
      getStore() {
        throw new Error('getStore exploded');
      }
      run<R>(_store: Map<string, number>, cb: () => R): R {
        return cb();
      }
    },
    async () => {
      const fresh = await loadFresh();
      const res = await fresh.collectServerTiming(async () =>
        fresh.timeStep('rpc', async () => 'ok')
      );
      assert.equal(res.result, 'ok');
      assert.match(res.header, /^total;dur=\d+\.\d$/);
    }
  );

  await withGlobalAsyncLocalStorage(
    class NonMapStore {
      getStore() {
        return { not: 'a map' } as unknown as Map<string, number>;
      }
      run<R>(_store: Map<string, number>, cb: () => R): R {
        return cb();
      }
    },
    async () => {
      const fresh = await loadFresh();
      const res = await fresh.collectServerTiming(async () =>
        fresh.timeStep('rpc', async () => 'non-map-ok')
      );
      assert.equal(res.result, 'non-map-ok');
      assert.match(res.header, /^total;dur=\d+\.\d$/);
    }
  );

  await withGlobalAsyncLocalStorage(
    class ThrowingRunStore {
      getStore() {
        return undefined;
      }
      run(): never {
        throw new Error('run exploded before work');
      }
    },
    async () => {
      const fresh = await loadFresh();
      const res = await fresh.collectServerTiming(async () => 'fallback-ok');
      assert.deepEqual(res, { result: 'fallback-ok', header: '' });
    }
  );

  // 5. Install real AsyncLocalStorage on globalThis. Because broken stores above
  //    were never cached, timing now activates cleanly.
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage =
    AsyncLocalStorage;
  const { collectServerTiming, formatServerTiming, timeStep } = timing;

  // Outside a timed request, timeStep is a plain await.
  assert.equal(await timeStep('rpc', async () => 7), 7);

  // 6. Deterministic clock checks (zero timer jitter) for overlapping steps,
  //    repeated-step summing (offers-view), total >= search-rpc, and order.
  let now = 100;
  const rpcGate = createDeferred();
  const slugGate = createDeferred();

  const deterministic = await withMockedNow(
    () => now,
    () =>
      collectServerTiming(async () => {
        const pRpc = timeStep('search-rpc', async () => {
          await rpcGate.promise;
          now = 105.5;
          return 'rows';
        });
        now = 101;
        const pSlug = timeStep('slug-map', async () => {
          await slugGate.promise;
          now = 102.2;
          return 'slugs';
        });

        slugGate.resolve();
        await pSlug;
        rpcGate.resolve();
        const rows = await pRpc;

        now = 106;
        await timeStep('offers-view', async () => {
          now = 108.1;
        });
        now = 109;
        await timeStep('offers-view', async () => {
          now = 111.4;
        });
        now = 112;
        return rows;
      })
  );
  assert.equal(deterministic.result, 'rows');
  assert.equal(
    deterministic.header,
    'slug-map;dur=1.2, search-rpc;dur=5.5, offers-view;dur=4.5, total;dur=12.0'
  );
  const detSteps = parseHeader(deterministic.header);
  assert.deepEqual([...detSteps.keys()].sort(), [
    'offers-view',
    'search-rpc',
    'slug-map',
    'total',
  ]);
  assert.equal(detSteps.get('search-rpc'), 5.5);
  assert.equal(detSteps.get('slug-map'), 1.2);
  assert.equal(detSteps.get('offers-view'), 4.5);
  assert.ok(detSteps.get('total')! >= detSteps.get('search-rpc')!);

  // 7. Failing step is still timed deterministically and the error passes through.
  now = 200;
  const failed = await withMockedNow(
    () => now,
    () =>
      collectServerTiming(async () => {
        await assert.rejects(
          timeStep('category', async () => {
            now = 203.4;
            throw new Error('boom');
          }),
          /boom/
        );
        now = 205;
        return 'caught';
      })
  );
  assert.equal(failed.result, 'caught');
  assert.equal(failed.header, 'category;dur=3.4, total;dur=5.0');

  // Uncaught work error propagates out of collectServerTiming.
  await assert.rejects(
    collectServerTiming(async () => {
      throw new Error('outer boom');
    }),
    /outer boom/
  );

  // 8. Real async AsyncLocalStorage context propagation across Promise.all + setTimeout.
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const asyncCheck = await collectServerTiming(async () => {
    const [a] = await Promise.all([
      timeStep('search-rpc', async () => {
        await pause(1);
        return 'async-rows';
      }),
      timeStep('slug-map', async () => {
        await pause(1);
        return 'async-slugs';
      }),
    ]);
    await timeStep('offers-view', () => pause(1));
    await timeStep('offers-view', () => pause(1));
    return a;
  });
  assert.equal(asyncCheck.result, 'async-rows');
  const asyncSteps = parseHeader(asyncCheck.header);
  assert.deepEqual([...asyncSteps.keys()].sort(), [
    'offers-view',
    'search-rpc',
    'slug-map',
    'total',
  ]);
  for (const [name, dur] of asyncSteps) {
    assert.ok(
      Number.isFinite(dur) && dur >= 0,
      `expected finite >= 0 duration for ${name}, got ${dur}`
    );
  }

  // 9. Clock skew and non-finite / throwing performance.now() clamp to 0.0.
  let skewStep = 0;
  const skewValues = [50, 50, 40, 40];
  const skewed = await withMockedNow(
    () => skewValues[skewStep++] ?? 40,
    () => collectServerTiming(() => timeStep('rpc', async () => 'skew'))
  );
  assert.equal(skewed.result, 'skew');
  assert.equal(skewed.header, 'rpc;dur=0.0, total;dur=0.0');

  for (const badNow of [
    () => Number.NaN,
    () => Number.POSITIVE_INFINITY,
    () => Number.NEGATIVE_INFINITY,
    () => {
      throw new Error('timer broken');
    },
  ]) {
    const nonFinite = await withMockedNow(badNow, () =>
      collectServerTiming(() => timeStep('rpc', async () => 'clamped'))
    );
    assert.equal(nonFinite.result, 'clamped');
    assert.equal(nonFinite.header, 'rpc;dur=0.0, total;dur=0.0');
  }

  // 10. Invalid timeStep names (non-string, Symbol, null-proto, invalid token) still execute work().
  const badNames: unknown[] = [
    Symbol('step'),
    123,
    null,
    undefined,
    Object.create(null),
    {
      toString() {
        throw new Error('must not coerce');
      },
    },
    'Bad Name',
    'x;dur=1',
    '',
  ];
  const invalidNameResult = await withMockedNow(
    () => {
      now += 1;
      return now;
    },
    () =>
      collectServerTiming(async () => {
        const seen: number[] = [];
        for (let i = 0; i < badNames.length; i++) {
          const val = await timeStep(badNames[i] as string, async () => i);
          seen.push(val);
        }
        await timeStep('valid-step', async () => 'ok');
        return seen;
      })
  );
  assert.deepEqual(
    invalidNameResult.result,
    badNames.map((_, i) => i)
  );
  const invalidParsed = parseHeader(invalidNameResult.header);
  assert.deepEqual([...invalidParsed.keys()], ['valid-step', 'total']);

  // 11. Non-function callback handling rejects cleanly with TypeError.
  await assert.rejects(
    collectServerTiming(null as unknown as () => Promise<unknown>),
    TypeError
  );
  await assert.rejects(
    timeStep('rpc', undefined as unknown as () => Promise<unknown>),
    TypeError
  );

  // 12. formatServerTiming guards: non-Map inputs, throwing iterators, bad keys, bad durations.
  for (const badInput of [
    null,
    undefined,
    123,
    'rpc;dur=1.0',
    {},
    [['rpc', 1]],
    new Set([['rpc', 1]]),
    {
      [Symbol.iterator]() {
        throw new Error('must not iterate non-Map');
      },
    },
  ]) {
    assert.equal(
      formatServerTiming(badInput as unknown as ReadonlyMap<string, number>),
      ''
    );
  }

  const throwingMap = new Map<string, number>([['rpc', 1]]);
  Object.defineProperty(throwingMap, Symbol.iterator, {
    value() {
      throw new Error('iterator exploded');
    },
  });
  assert.equal(formatServerTiming(throwingMap), '');

  // Polluted Object.prototype property must not affect formatServerTiming or Map handling.
  Object.defineProperty(Object.prototype, 'extraStep', {
    value: 99,
    configurable: true,
    writable: true,
  });
  try {
    const mixed = new Map<unknown, unknown>([
      ['rpc', 1.234],
      ['zero', 0],
      ['neg-zero', -0],
      ['Bad Name', 2],
      ['x;dur=1', 3],
      ['__proto__', 4],
      [Symbol('sym'), 5],
      [Object.create(null), 6],
      [
        {
          toString() {
            throw new Error('key coerced');
          },
        },
        7,
      ],
      [123, 8],
      ['neg', -0.1],
      ['nan', Number.NaN],
      ['inf', Number.POSITIVE_INFINITY],
      ['ninf', Number.NEGATIVE_INFINITY],
      ['str-dur', '1.2'],
      ['null-dur', null],
    ]);
    assert.equal(
      formatServerTiming(mixed as unknown as ReadonlyMap<string, number>),
      'rpc;dur=1.2, zero;dur=0.0, neg-zero;dur=0.0'
    );
  } finally {
    delete (Object.prototype as { extraStep?: unknown }).extraStep;
  }

  // 13. Same-module regression: removing or replacing globalThis.AsyncLocalStorage
  //     after timing was already used invalidates the cached StepStore.
  await withGlobalAsyncLocalStorage(undefined, async () => {
    assert.deepEqual(
      await collectServerTiming(() => timeStep('rpc', async () => 'cleared')),
      { result: 'cleared', header: '' }
    );
  });

  delete (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
  assert.deepEqual(
    await collectServerTiming(() => timeStep('rpc', async () => 'deleted')),
    { result: 'deleted', header: '' }
  );

  let customConstructed = 0;
  let customRunCalls = 0;
  class CustomAsyncLocalStorage {
    private current: Map<string, number> | undefined;
    constructor() {
      customConstructed++;
    }
    getStore() {
      return this.current;
    }
    run<R>(store: Map<string, number>, callback: () => R): R {
      customRunCalls++;
      const prev = this.current;
      this.current = store;
      try {
        return callback();
      } finally {
        this.current = prev;
      }
    }
  }
  await withGlobalAsyncLocalStorage(CustomAsyncLocalStorage, async () => {
    const customRes = await collectServerTiming(() =>
      timeStep('custom-step', async () => 'via-custom')
    );
    assert.equal(customRes.result, 'via-custom');
    assert.match(
      customRes.header,
      /^custom-step;dur=\d+\.\d, total;dur=\d+\.\d$/
    );
  });
  assert.equal(customConstructed, 1);
  assert.equal(customRunCalls, 1);

  // Restoring AsyncLocalStorage after a custom constructor uses AsyncLocalStorage again.
  await withGlobalAsyncLocalStorage(AsyncLocalStorage, async () => {
    const restoredRes = await collectServerTiming(() =>
      timeStep('restored-step', async () => 'via-restored')
    );
    assert.equal(restoredRes.result, 'via-restored');
    assert.match(
      restoredRes.header,
      /^restored-step;dur=\d+\.\d, total;dur=\d+\.\d$/
    );
  });

  console.log('  ✅ Server-Timing steps for the products API (#1353)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
