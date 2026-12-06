// Test helper (DOS/Rate#3111): prove "no hole scanning" without a clock.
//
// The sparse-array guard tests built `new Array(10_000_000)` with one entry and asserted the
// call ran under 200 ms to 2 s. On a loaded CI runner a correct own-key scan read 245 ms and the
// test failed, blocking a promotion. A scan of every hole is different: it reads one index key
// per hole, ten million of them, however fast the machine is.
//
// `track` wraps a sparse array in a Proxy that counts reads of index keys (`get`, `has`,
// `getOwnPropertyDescriptor`). A correct own-key scan reads a few keys per present entry; a loop
// over `0..length` reads millions. `assertNoHoleScan` fails on the count, so the result does not
// depend on the speed of the machine.

const INDEX_KEY = /^(?:0|[1-9]\d*)$/;

/** Index reads a correct own-key scan makes per tracked array (a few per present entry). */
const DEFAULT_MAX_INDEX_READS = 200;

export interface HoleWatch {
  /** Returns the array wrapped in a Proxy that counts index-key reads. */
  track<T extends unknown[]>(array: T): T;
  /** Index-key reads seen so far, over every tracked array. */
  readonly indexReads: number;
  /** Fails when a tracked array was read more than `maxIndexReads` times per array. */
  assertNoHoleScan(maxIndexReads?: number): void;
}

/**
 * Create the watch before a test pollutes `Object.prototype`: the handler is built here, so
 * `track` and the traps define no functions while a polluted `get` or `set` is in place (the
 * test transform wraps named functions in `Object.defineProperty`, which such a pollution breaks).
 */
export function createHoleWatch(): HoleWatch {
  let tracked = 0;
  let reads = 0;
  const count = (key: string | symbol): void => {
    if (typeof key === 'string' && INDEX_KEY.test(key)) reads += 1;
  };
  // A null-prototype handler: the prototype-pollution guard tests define `Object.prototype.get`
  // and `.set`, which a plain handler object would inherit as traps.
  const handler = Object.assign(
    Object.create(null) as ProxyHandler<unknown[]>,
    {
      get(target: unknown[], key: string | symbol, receiver: unknown) {
        count(key);
        return Reflect.get(target, key, receiver);
      },
      has(target: unknown[], key: string | symbol) {
        count(key);
        return Reflect.has(target, key);
      },
      getOwnPropertyDescriptor(target: unknown[], key: string | symbol) {
        count(key);
        const found = Reflect.getOwnPropertyDescriptor(target, key);
        if (found === undefined) return undefined;
        // A null-prototype copy: the engine reads `get` and `set` off the returned descriptor, and
        // a polluted `Object.prototype.get` would turn a data property into an accessor.
        const copy = Object.create(null) as PropertyDescriptor;
        if ('value' in found) copy.value = found.value;
        if ('writable' in found) copy.writable = found.writable;
        if ('get' in found) copy.get = found.get;
        if ('set' in found) copy.set = found.set;
        copy.enumerable = found.enumerable;
        copy.configurable = found.configurable;
        return copy;
      },
    }
  );
  const watch: HoleWatch = {
    track<T extends unknown[]>(array: T): T {
      tracked += 1;
      return new Proxy(array, handler as ProxyHandler<T>);
    },
    get indexReads() {
      return reads;
    },
    assertNoHoleScan(maxIndexReads = DEFAULT_MAX_INDEX_READS) {
      const limit = maxIndexReads * Math.max(tracked, 1);
      if (reads > limit) {
        throw new Error(
          `Expected an own-key scan of sparse arrays, saw ${reads} index reads (limit ${limit}): holes were scanned`
        );
      }
    },
  };
  return watch;
}
