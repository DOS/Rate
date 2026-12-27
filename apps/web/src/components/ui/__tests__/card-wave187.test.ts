import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cardVariants } from '../card';

const HERE = dirname(fileURLToPath(import.meta.url));
const CARD_PATH = join(HERE, '..', 'card.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Card Wave 187 sanitizeCardClassValue DoS hardening (DOS/Rate#5886)', () => {
  describe('static hygiene and RSC invariants', () => {
    it('keeps card.tsx and card-wave187.test.ts free of em/en-dashes, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [CARD_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero Unicode em-dashes, en-dashes, or HTML dash entities`
        );
        assert.equal(
          tenScaleRe.test(src),
          false,
          `${filePath} must contain zero 10-point rating strings`
        );
      }

      const cardSrc = readFileSync(CARD_PATH, 'utf8');
      assert.doesNotMatch(
        cardSrc,
        /['"]use client['"]/,
        'card.tsx must stay strictly RSC-safe without a use client directive'
      );
      assert.doesNotMatch(
        cardSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'card.tsx must not invoke React hooks'
      );
      assert.match(
        cardSrc,
        /Object\.getOwnPropertyNames\(/,
        'sanitizeCardClassValue must scan dense own array indices via Object.getOwnPropertyNames'
      );
      assert.doesNotMatch(
        cardSrc,
        /for\s*\(\s*let\s+\w+\s*=\s*0;\s*\w+\s*<\s*value\.length/,
        'sanitizeCardClassValue must not iterate sparse arrays using value.length'
      );
    });
  });

  describe('cyclic array and mutual cycle breaking', () => {
    it('breaks 3-element self-referential array [x, a, a] immediately with bounded output', () => {
      const cyclic: unknown[] = ['x'];
      cyclic.push(cyclic, cyclic);

      const start = performance.now();
      const result = cardVariants({
        tone: 'surface',
        className: cyclic as unknown as string,
      });
      const elapsedMs = performance.now() - start;

      assert.equal(result, 'rounded-[14px] bg-surface x');
      assert.ok(
        elapsedMs < 250,
        `cyclic array must terminate immediately (took ${elapsedMs.toFixed(2)}ms)`
      );

      const viaClass = cardVariants({
        tone: 'elevated',
        class: cyclic as unknown as string,
      });
      assert.equal(viaClass, 'rounded-[14px] bg-elevated x');
    });

    it('breaks mutual cycles (A -> B -> A) while preserving non-cyclic entries', () => {
      const a: unknown[] = ['alpha'];
      const b: unknown[] = ['beta', a];
      a.push(b, 'gamma');

      assert.equal(
        cardVariants({
          tone: 'surface',
          className: a as unknown as string,
        }),
        'rounded-[14px] bg-surface alpha beta gamma'
      );
    });

    it('still resolves legitimate shared DAG subtrees without false-positive cycle pruning', () => {
      const sharedLeaf = ['px-2', 'py-1'];
      const sharedDict = { 'shadow-sm': true, hidden: false };
      const dag = [sharedLeaf, sharedDict, sharedLeaf, sharedDict];

      assert.equal(
        cardVariants({
          tone: 'elevated',
          className: dag as unknown as string,
        }),
        'rounded-[14px] bg-elevated px-2 py-1 shadow-sm px-2 py-1 shadow-sm'
      );
    });

    it('caps exponential non-cyclic DAGs via the shared mutable traversal budget', () => {
      let dag: unknown[] = ['x'];
      for (let i = 0; i < 14; i += 1) {
        dag = [dag, dag];
      }

      const start = performance.now();
      const result = cardVariants({
        tone: 'surface',
        className: dag as unknown as string,
      });
      const elapsedMs = performance.now() - start;

      assert.ok(
        elapsedMs < 250,
        `exponential DAG must terminate within budget (took ${elapsedMs.toFixed(2)}ms)`
      );
      const tokens = result.split(' ');
      assert.equal(tokens[0], 'rounded-[14px]');
      assert.equal(tokens[1], 'bg-surface');
      const xCount = tokens.slice(2).filter((token) => token === 'x').length;
      assert.ok(
        xCount >= 1 && xCount <= 64,
        `emitted parts must be bounded by traversal budget (got ${xCount})`
      );
    });
  });

  describe('sparse arrays, ascending index order, and traversal budgets', () => {
    it('scans 10M-length sparse array with zero hole reads and ascending numeric index order', () => {
      const sparse = new Array<unknown>(10_000_000);
      sparse[9_999_999] = 'tail-cls';
      sparse[2] = 'second-cls';
      sparse[10] = 'tenth-cls';
      sparse[0] = 'first-cls';
      (sparse as unknown as Record<string, unknown>).nonIndexProp = 'ignored';
      (sparse as unknown as Record<string, unknown>)['01'] = 'leading-zero';
      (sparse as unknown as Record<string, unknown>)['4294967295'] =
        'uint32-max-not-index';

      const readKeys: (string | symbol)[] = [];
      const guardedSparse = new Proxy(sparse, {
        get(target, prop, receiver) {
          readKeys.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      });

      const start = performance.now();
      const result = cardVariants({
        tone: 'surface',
        className: guardedSparse as unknown as string,
      });
      const elapsedMs = performance.now() - start;

      assert.equal(
        result,
        'rounded-[14px] bg-surface first-cls second-cls tenth-cls tail-cls'
      );
      assert.deepEqual(
        readKeys,
        ['0', '2', '10', '9999999'],
        'sparse array must only read populated own array indices in ascending numeric order with zero hole reads'
      );
      assert.ok(
        elapsedMs < 250,
        `10M sparse array must complete immediately (took ${elapsedMs.toFixed(2)}ms)`
      );

      // Completely empty 10M-length sparse array triggers zero element reads.
      const emptyReads: (string | symbol)[] = [];
      const emptySparse = new Proxy(new Array<unknown>(10_000_000), {
        get(target, prop, receiver) {
          emptyReads.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.equal(
        cardVariants({
          tone: 'surface',
          className: emptySparse as unknown as string,
        }),
        'rounded-[14px] bg-surface'
      );
      assert.deepEqual(emptyReads, []);
    });

    it('sorts unsorted own array indices from exotic Proxy ownKeys traps in ascending numeric order', () => {
      const target = ['a', 'b', 'c'];
      target[10] = 'ten';
      const proxy = new Proxy(target, {
        ownKeys() {
          return ['10', '2', '0', 'length', '1', 'extra'];
        },
      });

      assert.equal(
        cardVariants({
          tone: 'surface',
          className: proxy as unknown as string,
        }),
        'rounded-[14px] bg-surface a b c ten'
      );
    });

    it('caps oversized dense arrays, throwing array getters, and oversized dictionaries via the traversal budget', () => {
      // Large dense array of strings.
      const hugeDense = Array.from({ length: 5_000 }, (_, i) => `cls-${i}`);
      let denseReads = 0;
      const trackedDense = new Proxy(hugeDense, {
        get(target, prop, receiver) {
          denseReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const denseResult = cardVariants({
        tone: 'surface',
        className: trackedDense as unknown as string,
      });
      const denseAdded = denseResult.split(' ').slice(2);
      assert.equal(denseAdded.length, 64);
      assert.equal(denseAdded[0], 'cls-0');
      assert.equal(denseAdded[63], 'cls-63');
      assert.ok(
        denseReads <= 128,
        `dense array reads must stop once budget is exhausted (got ${denseReads})`
      );

      // Large dense array of null values still stops at visitedNodes budget.
      const hugeNulls = Array.from({ length: 5_000 }, () => null);
      let nullReads = 0;
      const trackedNulls = new Proxy(hugeNulls, {
        get(target, prop, receiver) {
          nullReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.equal(
        cardVariants({
          tone: 'surface',
          className: trackedNulls as unknown as string,
        }),
        'rounded-[14px] bg-surface'
      );
      assert.ok(
        nullReads <= 128,
        `null-filled array must charge visitedNodes budget (got ${nullReads})`
      );

      // Large dense array of throwing getters charges budget and never throws.
      const hugeThrowing: unknown[] = [];
      let throwCount = 0;
      for (let i = 0; i < 500; i += 1) {
        Object.defineProperty(hugeThrowing, i, {
          enumerable: true,
          get() {
            throwCount += 1;
            throw new Error(`boom-${i}`);
          },
        });
      }
      assert.equal(
        cardVariants({
          tone: 'surface',
          className: hugeThrowing as unknown as string,
        }),
        'rounded-[14px] bg-surface'
      );
      assert.ok(
        throwCount <= 128,
        `throwing array getters must charge visitedNodes budget (got ${throwCount})`
      );

      // Large dictionary with falsy and truthy keys caps visited entries and emitted parts.
      const hugeDict: Record<string, boolean> = {};
      for (let i = 0; i < 5_000; i += 1) {
        hugeDict[`k-${i}`] = i % 2 === 0;
      }
      let dictReads = 0;
      const trackedDict = new Proxy(hugeDict, {
        get(target, prop, receiver) {
          dictReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const dictResult = cardVariants({
        tone: 'surface',
        className: trackedDict as unknown as string,
      });
      const dictAdded = dictResult.split(' ').slice(2);
      assert.ok(dictAdded.length >= 1 && dictAdded.length <= 64);
      assert.ok(
        dictReads <= 128,
        `dictionary reads must stop once budget is exhausted (got ${dictReads})`
      );

      // Revoked proxy inside a nested array does not crash and preserves sibling classes.
      assert.equal(
        cardVariants({
          tone: 'surface',
          className: [
            'keep-before',
            makeRevokedProxy(['secret']),
            'keep-after',
          ] as unknown as string,
        }),
        'rounded-[14px] bg-surface keep-before keep-after'
      );
    });

    it('skips scanning depth-16 arrays without element reads and skips empty-string dictionary key getters', () => {
      let depth16Reads = 0;
      const depth16Leaf = new Proxy(
        Array.from({ length: 500 }, (_, i) => `leaf-${i}`),
        {
          get(target, prop, receiver) {
            depth16Reads += 1;
            return Reflect.get(target, prop, receiver);
          },
        }
      );

      // Wrap 16 times so depth16Leaf sits at depth === 16 inside a depth-15 parent array.
      let nested: unknown = [depth16Leaf, depth16Leaf, depth16Leaf];
      for (let i = 0; i < 15; i += 1) {
        nested = [nested];
      }

      assert.equal(
        cardVariants({
          tone: 'surface',
          className: nested as unknown as string,
        }),
        'rounded-[14px] bg-surface'
      );
      assert.equal(
        depth16Reads,
        0,
        'depth-16 array must short-circuit before scanning or reading any elements'
      );

      // Empty-string dictionary key getter must never be invoked.
      let emptyKeyRead = false;
      const dictWithEmptyKey: Record<string, unknown> = { 'px-2': true };
      Object.defineProperty(dictWithEmptyKey, '', {
        enumerable: true,
        get() {
          emptyKeyRead = true;
          throw new Error('empty key getter must not run');
        },
      });
      assert.equal(
        cardVariants({
          tone: 'surface',
          className: dictWithEmptyKey as unknown as string,
        }),
        'rounded-[14px] bg-surface px-2'
      );
      assert.equal(emptyKeyRead, false);
    });
  });
});
