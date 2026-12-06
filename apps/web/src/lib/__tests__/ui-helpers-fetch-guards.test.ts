import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cancelUnreadResponseBody } from '../fetch-response';
import {
  inertOutside,
  tabFromSpot,
  tabbableIn,
  wrapFocusTarget,
} from '../focus-trap';
import { merchantRiskTone } from '../merchant-risk-tone';
import { formatSliderNumber, sliderValueText } from '../slider-value-text';
import {
  STATIC_PAGE_LAST_MODIFIED,
  staticPageLastModified,
} from '../static-page-lastmod';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('ui-helpers and fetch-response guards (DOS/Rate#3183)', () => {
  it('stays client-safe (zero node:* imports) and free of non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../slider-value-text.ts',
      '../focus-trap.ts',
      '../merchant-risk-tone.ts',
      '../static-page-lastmod.ts',
      '../fetch-response.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /['"]node:/,
        `${rel} must not import any node:* module`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash (U+2014)`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash (U+2013)`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }
    assert.equal(Object.getPrototypeOf(STATIC_PAGE_LAST_MODIFIED), null);
    assert.equal(Object.isFrozen(STATIC_PAGE_LAST_MODIFIED), true);
  });

  it('resists Object.prototype throwing accessors and unsafe keys across all 5 modules', () => {
    const plainSparse = new Array<string>(10_000_000);
    plainSparse[0] = 'first';
    plainSparse[9_999_999] = 'last';

    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'body',
      'cancel',
      'then',
      'tabIndex',
      'closest',
      'getClientRects',
      'parentElement',
      'children',
      'inert',
      'polluted',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted Object.prototype.${key} getter`);
        },
        set() {
          throw new Error(`polluted Object.prototype.${key} setter`);
        },
      });
    }

    let sliderSci!: string;
    let sliderText!: string;
    let wrapped!: string | null;
    let toneNum!: string;
    let toneStr!: string;
    let lastmodValid!: Date | undefined;
    let lastmodUnsafe!: Date | undefined;
    let cancelCalled = 0;

    try {
      // slider-value-text: 1e-7 has no '.' so split('.')[1] would hit Object.prototype['1']
      sliderSci = formatSliderNumber(1e-7, 'en');
      sliderText = sliderValueText(0.5, 'million VND', 'en');

      // focus-trap: sparse array without hole scanning or Object.prototype['0'] writes
      wrapped = wrapFocusTarget(plainSparse, 'last', false);

      // merchant-risk-tone
      toneNum = merchantRiskTone(10);
      toneStr = merchantRiskTone('55.5');

      // static-page-lastmod
      lastmodValid = staticPageLastModified('/faq');
      lastmodUnsafe = staticPageLastModified('__proto__');

      // fetch-response: plain empty objects must not hit polluted Object.prototype.body/cancel/then
      cancelUnreadResponseBody({});
      cancelUnreadResponseBody({ body: {} });
      cancelUnreadResponseBody({
        body: {
          cancel() {
            cancelCalled += 1;
            return {};
          },
        },
      });
    } finally {
      for (const [key, desc] of saved.entries()) {
        if (desc) {
          defineRaw(Object.prototype, key, desc);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }

    assert.equal(sliderSci, '0.0');
    assert.equal(sliderText, '0.5 million VND');
    assert.equal(wrapped, 'first');
    assert.equal(toneNum, 'good');
    assert.equal(toneStr, 'bad');
    assert.ok(lastmodValid instanceof Date);
    assert.equal(lastmodUnsafe, undefined);
    assert.equal(cancelCalled, 1);
  });

  describe('merchantRiskTone', () => {
    it('preserves valid numeric and decimal string scores including -0', () => {
      assert.equal(merchantRiskTone(0), 'good');
      assert.equal(merchantRiskTone(-0), 'good');
      assert.equal(merchantRiskTone(-5), 'good');
      assert.equal(merchantRiskTone(19.99), 'good');
      assert.equal(merchantRiskTone(20), 'warn');
      assert.equal(merchantRiskTone(49.99), 'warn');
      assert.equal(merchantRiskTone(50), 'bad');
      assert.equal(merchantRiskTone(100), 'bad');

      // Valid decimal string scores (consecutive calls verify stateless regex)
      for (let round = 0; round < 3; round += 1) {
        assert.equal(merchantRiskTone('0'), 'good');
        assert.equal(merchantRiskTone('-0'), 'good');
        assert.equal(merchantRiskTone(' 12.5 '), 'good');
        assert.equal(merchantRiskTone('.5'), 'good');
        assert.equal(merchantRiskTone('+15'), 'good');
        assert.equal(merchantRiskTone('1e1'), 'good');
        assert.equal(merchantRiskTone('20'), 'warn');
        assert.equal(merchantRiskTone('49.5'), 'warn');
        assert.equal(merchantRiskTone('50'), 'bad');
        assert.equal(merchantRiskTone('88.25'), 'bad');
      }
    });

    it('returns warn safely for Symbol, BigInt, booleans, empty strings, arrays, radix strings, non-plain instances, throwing valueOf, and revoked Proxies', () => {
      const throwingValueOf = {
        valueOf() {
          throw new Error('boom valueOf');
        },
        toString() {
          throw new Error('boom toString');
        },
        [Symbol.toPrimitive]() {
          throw new Error('boom toPrimitive');
        },
      };
      const revoked = makeRevokedProxy({ valueOf: () => 0 });

      const adversarial: unknown[] = [
        null,
        undefined,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        '',
        '   ',
        'NaN',
        'Infinity',
        '-Infinity',
        '1e309',
        '0x0',
        '0x10',
        '0X10',
        '0b0',
        '0b101',
        '0B101',
        '0o0',
        '0o17',
        '0O17',
        '1_000',
        '10px',
        false,
        true,
        [],
        [0],
        [5],
        {},
        Symbol('risk'),
        0n,
        10n,
        new Number(5),
        new String('5'),
        new Date(0),
        new Map(),
        throwingValueOf,
        revoked,
      ];

      for (const input of adversarial) {
        assert.equal(merchantRiskTone(input), 'warn');
      }
    });
  });

  describe('focus-trap helpers', () => {
    it('hardens wrapFocusTarget against non-arrays, huge sparse arrays, throwing getters, and revoked Proxies', () => {
      const revokedArray = makeRevokedProxy(['a', 'b']);
      const throwingOwnKeys = new Proxy(['a'], {
        ownKeys() {
          throw new Error('boom ownKeys');
        },
      });
      const nonArrays: unknown[] = [
        null,
        undefined,
        42,
        'abc',
        true,
        Symbol('items'),
        { 0: 'a', length: 10_000_000 },
        new Set(['a']),
        revokedArray,
        throwingOwnKeys,
      ];
      for (const bad of nonArrays) {
        assert.equal(
          wrapFocusTarget(bad as readonly string[], 'a', false),
          null
        );
      }

      // Huge sparse arrays: zero hole scanning
      const watch = createHoleWatch();
      const sparseEmpty = watch.track(new Array<string>(10_000_000));
      assert.equal(wrapFocusTarget(sparseEmpty, 'a', false), null);

      const sparse = new Array<string>(10_000_000);
      sparse[0] = 'start';
      sparse[5_000_000] = 'mid';
      sparse[9_999_999] = 'end';
      const tracked = watch.track(sparse);

      assert.equal(wrapFocusTarget(tracked, 'end', false), 'start');
      assert.equal(wrapFocusTarget(tracked, 'start', true), 'end');
      assert.equal(wrapFocusTarget(tracked, 'mid', false), null);
      assert.equal(wrapFocusTarget(tracked, null, true), 'end');
      watch.assertNoHoleScan();

      // Array with a throwing getter at index 1 skips it cleanly
      const withThrowingSlot: string[] = ['a', 'placeholder', 'c'];
      defineRaw(withThrowingSlot, '1', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('slot getter boom');
        },
      });
      assert.equal(wrapFocusTarget(withThrowingSlot, 'c', false), 'a');
      assert.equal(wrapFocusTarget(withThrowingSlot, 'a', true), 'c');
    });

    it('hardens tabbableIn against non-objects, revoked Proxies, sparse arrays, and throwing DOM getters', () => {
      assert.deepEqual(tabbableIn(null as unknown as HTMLElement), []);
      assert.deepEqual(tabbableIn(undefined as unknown as HTMLElement), []);
      assert.deepEqual(tabbableIn(makeRevokedProxy({} as HTMLElement)), []);

      const throwingQsaRoot = {
        get querySelectorAll() {
          throw new Error('boom qsa');
        },
      } as unknown as HTMLElement;
      assert.deepEqual(tabbableIn(throwingQsaRoot), []);

      const origGetComputedStyle = globalThis.getComputedStyle;
      defineRaw(globalThis, 'getComputedStyle', {
        configurable: true,
        writable: true,
        value: (el: { _visibility?: string; _throwStyle?: boolean }) => {
          if (el._throwStyle) throw new Error('boom style');
          return { visibility: el._visibility ?? 'visible' };
        },
      });

      try {
        const goodEl = {
          id: 'good',
          tabIndex: 0,
          closest: () => null,
          getClientRects: () => [{ width: 10 }],
        };
        const hiddenEl = {
          id: 'hidden',
          tabIndex: 0,
          closest: () => null,
          getClientRects: () => [{ width: 10 }],
          _visibility: 'hidden',
        };
        const throwingTabIndex = {
          get tabIndex() {
            throw new Error('boom tabIndex');
          },
        };
        const throwingClosest = {
          tabIndex: 0,
          closest() {
            throw new Error('boom closest');
          },
        };
        const throwingRects = {
          tabIndex: 0,
          closest: () => null,
          getClientRects() {
            throw new Error('boom rects');
          },
        };
        const throwingStyle = {
          tabIndex: 0,
          closest: () => null,
          getClientRects: () => [{ width: 10 }],
          _throwStyle: true,
        };
        const revokedEl = makeRevokedProxy({});

        const watch = createHoleWatch();
        const sparseCandidates = new Array<unknown>(10_000_000);
        sparseCandidates[0] = throwingTabIndex;
        sparseCandidates[1] = throwingClosest;
        sparseCandidates[2] = throwingRects;
        sparseCandidates[3] = throwingStyle;
        sparseCandidates[4] = hiddenEl;
        sparseCandidates[5] = revokedEl;
        sparseCandidates[9_999_999] = goodEl;
        const trackedCandidates = watch.track(sparseCandidates);

        const root = {
          querySelectorAll: () => trackedCandidates,
        } as unknown as HTMLElement;

        const result = tabbableIn(root);
        watch.assertNoHoleScan();
        assert.deepEqual(result, [goodEl]);
      } finally {
        if (origGetComputedStyle) {
          defineRaw(globalThis, 'getComputedStyle', {
            configurable: true,
            writable: true,
            value: origGetComputedStyle,
          });
        } else {
          delete (globalThis as { getComputedStyle?: unknown })
            .getComputedStyle;
        }
      }
    });

    it('hardens tabFromSpot against non-arrays, huge sparse arrays, revoked Proxies, and throwing DOM methods', () => {
      const revokedSpot = makeRevokedProxy({} as Node);
      assert.equal(tabFromSpot([], revokedSpot, false), null);
      assert.equal(
        tabFromSpot(null as unknown as HTMLElement[], {} as Node, false),
        null
      );

      const elBefore = {
        id: 'before',
        contains: () => false,
      } as unknown as HTMLElement;
      const elAfter = {
        id: 'after',
        contains: () => false,
      } as unknown as HTMLElement;
      const revokedEl = makeRevokedProxy({} as HTMLElement);

      const spot = {
        contains: () => false,
        compareDocumentPosition: (target: unknown) =>
          target === elAfter ? 4 : 2,
      } as unknown as Node;

      const watch = createHoleWatch();
      const sparse = new Array<HTMLElement>(10_000_000);
      sparse[0] = elBefore;
      sparse[5_000_000] = revokedEl;
      sparse[9_999_999] = elAfter;
      const tracked = watch.track(sparse);

      assert.equal(tabFromSpot(tracked, spot, false), elAfter);
      assert.equal(tabFromSpot(tracked, spot, true), elBefore);
      watch.assertNoHoleScan();

      const throwingSpot = {
        contains() {
          throw new Error('boom contains');
        },
        compareDocumentPosition() {
          throw new Error('boom compare');
        },
      } as unknown as Node;
      assert.equal(
        tabFromSpot([elBefore, elAfter], throwingSpot, false),
        elBefore
      );
      assert.equal(
        tabFromSpot([elBefore, elAfter], throwingSpot, true),
        elAfter
      );
    });

    it('hardens inertOutside against non-arrays, huge sparse arrays, revoked Proxies, and throwing DOM getters', () => {
      // Safe no-op in Node when DOM globals are absent
      const noopUndo = inertOutside(null as unknown as HTMLElement[]);
      assert.doesNotThrow(() => noopUndo());

      const origHtmlElement = globalThis.HTMLElement;
      const origMutationObserver = globalThis.MutationObserver;
      const origDocument = globalThis.document;

      let capturedCallback:
        | ((records: MutationRecord[], observer: MutationObserver) => void)
        | null = null;
      let disconnects = 0;

      class FakeHTMLElement {
        parentElement: FakeHTMLElement | null = null;
        children: FakeHTMLElement[] = [];
        inert = false;
        contains(target: unknown): boolean {
          return target === this;
        }
      }

      class FakeMutationObserver {
        constructor(
          cb: (records: MutationRecord[], observer: MutationObserver) => void
        ) {
          capturedCallback = cb;
        }
        observe(): void {}
        disconnect(): void {
          disconnects += 1;
        }
        takeRecords(): MutationRecord[] {
          return [];
        }
      }

      const body = new FakeHTMLElement();
      const kept = new FakeHTMLElement();
      const sibling = new FakeHTMLElement();
      const throwingSibling = new FakeHTMLElement();
      defineRaw(throwingSibling, 'inert', {
        configurable: true,
        get() {
          throw new Error('boom inert getter');
        },
        set() {
          throw new Error('boom inert setter');
        },
      });
      kept.parentElement = body;
      sibling.parentElement = body;
      throwingSibling.parentElement = body;
      body.children = [kept, sibling, throwingSibling];

      defineRaw(globalThis, 'HTMLElement', {
        configurable: true,
        writable: true,
        value: FakeHTMLElement,
      });
      defineRaw(globalThis, 'MutationObserver', {
        configurable: true,
        writable: true,
        value: FakeMutationObserver,
      });
      defineRaw(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: { body },
      });

      try {
        const watch = createHoleWatch();
        const sparseKeep = new Array<HTMLElement>(10_000_000);
        sparseKeep[0] = makeRevokedProxy({} as HTMLElement);
        sparseKeep[9_999_999] = kept as unknown as HTMLElement;
        const trackedKeep = watch.track(sparseKeep);

        const undo = inertOutside(trackedKeep);
        watch.assertNoHoleScan();
        assert.equal(sibling.inert, true);
        assert.equal(kept.inert, false);

        // Adversarial mutation callback records must not throw
        assert.ok(capturedCallback !== null);
        const invokeCallback = capturedCallback as (
          records: MutationRecord[],
          observer: MutationObserver
        ) => void;
        assert.doesNotThrow(() =>
          invokeCallback(
            [
              makeRevokedProxy({} as MutationRecord),
              {
                get type() {
                  throw new Error('boom record.type');
                },
              } as unknown as MutationRecord,
              {
                type: 'childList',
                removedNodes: [makeRevokedProxy({} as Node)],
              } as unknown as MutationRecord,
              {
                type: 'attributes',
                get target() {
                  throw new Error('boom record.target');
                },
              } as unknown as MutationRecord,
            ],
            {} as MutationObserver
          )
        );

        undo();
        assert.equal(sibling.inert, false);
        assert.ok(disconnects >= 2);
      } finally {
        if (origHtmlElement) {
          defineRaw(globalThis, 'HTMLElement', {
            configurable: true,
            writable: true,
            value: origHtmlElement,
          });
        } else {
          delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
        }
        if (origMutationObserver) {
          defineRaw(globalThis, 'MutationObserver', {
            configurable: true,
            writable: true,
            value: origMutationObserver,
          });
        } else {
          delete (globalThis as { MutationObserver?: unknown })
            .MutationObserver;
        }
        if (origDocument) {
          defineRaw(globalThis, 'document', {
            configurable: true,
            writable: true,
            value: origDocument,
          });
        } else {
          delete (globalThis as { document?: unknown }).document;
        }
      }
    });
  });

  describe('staticPageLastModified', () => {
    it('guards against non-strings, UNSAFE_KEYS, revoked Proxies, and keeps stateless regex behavior', () => {
      const revoked = makeRevokedProxy({});
      const throwingToString = {
        toString() {
          throw new Error('boom toString');
        },
      };
      const invalidInputs: unknown[] = [
        null,
        undefined,
        123,
        true,
        Symbol('/faq'),
        10n,
        {},
        ['/faq'],
        revoked,
        throwingToString,
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        '/unknown',
      ];
      for (const bad of invalidInputs) {
        assert.equal(staticPageLastModified(bad as string), undefined);
      }

      // Consecutive calls return identical timestamps (stateless regex)
      for (let i = 0; i < 3; i += 1) {
        const d = staticPageLastModified('/inspect');
        assert.ok(d instanceof Date);
        assert.equal(
          d.toISOString(),
          `${STATIC_PAGE_LAST_MODIFIED['/inspect']}T00:00:00.000Z`
        );
      }
    });
  });

  describe('formatSliderNumber and sliderValueText', () => {
    it('normalizes -0, handles non-finite and non-number inputs, and strips lone surrogates', () => {
      assert.equal(formatSliderNumber(-0, 'vi'), '0');
      assert.equal(formatSliderNumber(-0, 'en'), '0');
      assert.equal(formatSliderNumber(-0, 'cs'), '0');
      assert.equal(formatSliderNumber(Number.NaN, 'en'), 'NaN');
      assert.equal(
        formatSliderNumber(Number.POSITIVE_INFINITY, 'en'),
        'Infinity'
      );
      assert.equal(
        formatSliderNumber(Number.NEGATIVE_INFINITY, 'en'),
        '-Infinity'
      );

      for (const badValue of [
        null,
        undefined,
        '5',
        true,
        Symbol('v'),
        5n,
        {},
        makeRevokedProxy({}),
      ]) {
        assert.equal(formatSliderNumber(badValue as number, 'en'), 'NaN');
      }

      // Lone surrogates in unitSuffix and locale are sanitized; valid emoji pairs remain
      for (let i = 0; i < 3; i += 1) {
        const cleaned = sliderValueText(
          0.5,
          `unit\uD800bad\uDC00\uD83D\uDE00`,
          `en\uD800`
        );
        assert.equal(LONE_SURROGATE_RE.test(cleaned), false);
        assert.equal(cleaned, '0.5 unitbad\uD83D\uDE00');
      }

      // Lone-surrogate-only suffix produces no trailing space
      assert.equal(sliderValueText(2, '\uD800\uD800', 'vi'), '2');

      // Non-string unitSuffix or locale does not throw
      assert.equal(
        sliderValueText(
          2,
          makeRevokedProxy({}) as unknown as string,
          Symbol('loc') as unknown as string
        ),
        '2'
      );
    });
  });

  describe('cancelUnreadResponseBody', () => {
    it('guards against revoked Proxies, throwing getters, one-shot then getters, and preserves non-plain instances', async () => {
      let unhandledRejection: unknown = null;
      const onUnhandled = (reason: unknown) => {
        unhandledRejection = reason;
      };
      process.once('unhandledRejection', onUnhandled);

      try {
        // Revoked Proxies at every level
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody(makeRevokedProxy({}))
        );
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({ body: makeRevokedProxy({}) })
        );
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({
            body: { cancel: makeRevokedProxy(() => {}) },
          })
        );
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({
            body: { cancel: () => makeRevokedProxy({}) },
          })
        );

        // Throwing getters
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({
            get body(): never {
              throw new Error('boom body');
            },
          })
        );
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({
            body: {
              get cancel(): never {
                throw new Error('boom cancel');
              },
            },
          })
        );
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({
            body: {
              cancel() {
                return {
                  get then() {
                    throw new Error('boom then getter');
                  },
                };
              },
            },
          })
        );

        // One-shot then getter: proves .then is read only once and throwing then() is caught
        let thenReads = 0;
        let thenCalls = 0;
        assert.doesNotThrow(() =>
          cancelUnreadResponseBody({
            body: {
              cancel() {
                return {
                  get then() {
                    thenReads += 1;
                    if (thenReads > 1) {
                      throw new Error('then read twice');
                    }
                    return () => {
                      thenCalls += 1;
                      throw new Error('sync throw inside then');
                    };
                  },
                };
              },
            },
          })
        );
        assert.equal(thenReads, 1);
        assert.equal(thenCalls, 1);

        // Non-plain class instance (Response-like prototype chain) still calls cancel()
        let protoCancelCalls = 0;
        class FakeStream {
          cancel() {
            protoCancelCalls += 1;
            return Promise.reject(new Error('closed'));
          }
        }
        class FakeResponse {
          #stream = new FakeStream();
          get body() {
            return this.#stream;
          }
        }
        assert.doesNotThrow(() => cancelUnreadResponseBody(new FakeResponse()));
        assert.equal(protoCancelCalls, 1);

        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        assert.equal(unhandledRejection, null);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });
});
