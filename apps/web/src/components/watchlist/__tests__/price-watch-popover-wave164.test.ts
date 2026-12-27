import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import PriceWatchPopover, {
  MAX_PRICE_WATCH_DOM_ID_LENGTH,
  MAX_PRICE_WATCH_POPOVER_OFFSET_PX,
  alignPriceWatchPopover,
  buildPriceWatchInitialStyle,
  focusSafePriceWatchTrigger,
  invokeSafePriceWatchClose,
  normalizePriceWatchOffsetPx,
  readWatchedItemTargetPrice,
  sanitizePriceWatchDomId,
  subscribePriceWatchResize,
  type PriceWatchDocumentLike,
  type PriceWatchWindowLike,
} from '../PriceWatchPopover';
import type { WatchlistItem } from '../watchlist-store';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'PriceWatchPopover.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function renderWithZeroConsoleErrors(element: React.ReactElement): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(element);
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error warnings during SSR render (got ${errors.length})`
    );
  }
}

describe('PriceWatchPopover Wave 164 hardening (DOS/Rate#5585)', () => {
  it('alignPriceWatchPopover measures safely, clamps extreme offsets, normalizes -0, and falls back to window.innerWidth', () => {
    // Valid 320px phone alignment with proper `this` binding on getBoundingClientRect
    const style320 = { left: '', right: '' };
    const container320 = {
      leftVal: 24,
      rightVal: 180,
      getBoundingClientRect() {
        return { left: this.leftVal, right: this.rightVal };
      },
    };
    const popover320 = {
      widthVal: 288,
      style: style320,
      getBoundingClientRect() {
        return { width: this.widthVal };
      },
    };
    const left320 = alignPriceWatchPopover({
      containerRef: { current: container320 },
      popoverRef: { current: popover320 },
      doc: { documentElement: { clientWidth: 320 } },
      win: { innerWidth: 320 },
    });
    assert.equal(left320, -16);
    assert.equal(style320.left, '-16px');
    assert.equal(style320.right, 'auto');

    // Never emits -0px when aligned at 0
    const styleZero = { left: '', right: '' };
    const leftZero = alignPriceWatchPopover({
      containerRef: {
        current: { getBoundingClientRect: () => ({ left: 8, right: 8 }) },
      },
      popoverRef: {
        current: {
          getBoundingClientRect: () => ({ width: 300 }),
          style: styleZero,
        },
      },
      doc: { documentElement: { clientWidth: 360 } },
      win: { innerWidth: 360 },
    });
    assert.equal(leftZero, 0);
    assert.equal(Object.is(leftZero, -0), false);
    assert.equal(styleZero.left, '0px');
    assert.equal(styleZero.right, 'auto');

    // Extreme finite container coords are clamped before mutating style.left
    const styleExtreme = { left: '', right: '' };
    const leftExtreme = alignPriceWatchPopover({
      containerRef: {
        current: {
          getBoundingClientRect: () => ({ left: 1e30, right: 1e30 + 100 }),
        },
      },
      popoverRef: {
        current: {
          getBoundingClientRect: () => ({ width: 310 }),
          style: styleExtreme,
        },
      },
      doc: { documentElement: { clientWidth: 1280 } },
      win: { innerWidth: 1280 },
    });
    assert.equal(leftExtreme, -MAX_PRICE_WATCH_POPOVER_OFFSET_PX);
    assert.equal(styleExtreme.left, `-${MAX_PRICE_WATCH_POPOVER_OFFSET_PX}px`);
    assert.equal(styleExtreme.right, 'auto');

    // Falls back to window.innerWidth when documentElement.clientWidth is 0, null, or throws
    const fallbackDocs: Array<PriceWatchDocumentLike | null> = [
      null,
      { documentElement: null },
      { documentElement: { clientWidth: 0 } },
      { documentElement: { clientWidth: Number.NaN } },
      { documentElement: { clientWidth: -100 } },
      {
        documentElement: {
          get clientWidth(): number {
            throw new Error('clientWidth boom');
          },
        },
      },
      {
        get documentElement(): never {
          throw new Error('documentElement boom');
        },
      },
    ];
    for (const badDoc of fallbackDocs) {
      const st = { left: 'untouched', right: 'untouched' };
      const res = alignPriceWatchPopover({
        containerRef: {
          current: {
            getBoundingClientRect: () => ({ left: 900, right: 1080 }),
          },
        },
        popoverRef: {
          current: {
            getBoundingClientRect: () => ({ width: 310 }),
            style: st,
          },
        },
        doc: badDoc,
        win: { innerWidth: 1280 },
      });
      assert.equal(res, -130);
      assert.equal(st.left, '-130px');
      assert.equal(st.right, 'auto');
    }
  });

  it('alignPriceWatchPopover fails closed on throwing refs, DOM getters, invalid rects, and frozen/throwing style', () => {
    const untouched = { left: 'keep-left', right: 'keep-right' };
    const goodContainer = {
      current: { getBoundingClientRect: () => ({ left: 24, right: 180 }) },
    };
    const goodPopover = {
      current: {
        getBoundingClientRect: () => ({ width: 288 }),
        style: untouched,
      },
    };
    const goodDoc = { documentElement: { clientWidth: 320 } };
    const goodWin = { innerWidth: 320 };

    // Null / revoked params
    assert.equal(
      alignPriceWatchPopover(
        null as unknown as Parameters<typeof alignPriceWatchPopover>[0]
      ),
      null
    );
    assert.equal(
      alignPriceWatchPopover(
        makeRevokedProxy({
          containerRef: goodContainer,
          popoverRef: goodPopover,
          doc: goodDoc,
          win: goodWin,
        })
      ),
      null
    );

    // Throwing / null / revoked containerRef and popoverRef
    const badRefs: unknown[] = [
      null,
      undefined,
      42,
      { current: null },
      makeRevokedProxy({ current: goodContainer.current }),
      {
        get current() {
          throw new Error('ref.current boom');
        },
      },
    ];
    for (const badRef of badRefs) {
      assert.equal(
        alignPriceWatchPopover({
          containerRef: badRef,
          popoverRef: goodPopover,
          doc: goodDoc,
          win: goodWin,
        }),
        null
      );
      assert.equal(
        alignPriceWatchPopover({
          containerRef: goodContainer,
          popoverRef: badRef,
          doc: goodDoc,
          win: goodWin,
        }),
        null
      );
    }

    // Container getBoundingClientRect failure modes
    const badContainers: unknown[] = [
      {},
      { getBoundingClientRect: 'nope' },
      {
        getBoundingClientRect() {
          throw new Error('container rect boom');
        },
      },
      { getBoundingClientRect: () => null },
      { getBoundingClientRect: () => makeRevokedProxy({ left: 0, right: 10 }) },
      { getBoundingClientRect: () => ({ left: Number.NaN, right: 100 }) },
      {
        getBoundingClientRect: () => ({
          left: 10,
          right: Number.POSITIVE_INFINITY,
        }),
      },
      {
        getBoundingClientRect: () => ({
          get left() {
            throw new Error('left getter boom');
          },
          right: 100,
        }),
      },
    ];
    for (const badContainer of badContainers) {
      assert.equal(
        alignPriceWatchPopover({
          containerRef: { current: badContainer },
          popoverRef: goodPopover,
          doc: goodDoc,
          win: goodWin,
        }),
        null
      );
    }

    // Popover getBoundingClientRect failure modes
    const badPopovers: unknown[] = [
      { style: untouched },
      { getBoundingClientRect: 123, style: untouched },
      {
        getBoundingClientRect() {
          throw new Error('popover rect boom');
        },
        style: untouched,
      },
      { getBoundingClientRect: () => null, style: untouched },
      {
        getBoundingClientRect: () => makeRevokedProxy({ width: 288 }),
        style: untouched,
      },
      { getBoundingClientRect: () => ({ width: -5 }), style: untouched },
      {
        getBoundingClientRect: () => ({ width: Number.NaN }),
        style: untouched,
      },
      {
        getBoundingClientRect: () => ({
          get width() {
            throw new Error('width getter boom');
          },
        }),
        style: untouched,
      },
    ];
    for (const badPopover of badPopovers) {
      assert.equal(
        alignPriceWatchPopover({
          containerRef: goodContainer,
          popoverRef: { current: badPopover },
          doc: goodDoc,
          win: goodWin,
        }),
        null
      );
    }

    // Invalid viewport on both doc and win
    const badWins: Array<PriceWatchWindowLike | null> = [
      null,
      { innerWidth: 0 },
      { innerWidth: -320 },
      { innerWidth: Number.NaN },
      { innerWidth: Number.POSITIVE_INFINITY },
      {
        get innerWidth(): number {
          throw new Error('innerWidth boom');
        },
      },
      makeRevokedProxy({ innerWidth: 320 }),
    ];
    for (const badWin of badWins) {
      assert.equal(
        alignPriceWatchPopover({
          containerRef: goodContainer,
          popoverRef: goodPopover,
          doc: { documentElement: { clientWidth: 0 } },
          win: badWin,
        }),
        null
      );
    }

    // None of the invalid measurement cases mutated popover.style
    assert.equal(untouched.left, 'keep-left');
    assert.equal(untouched.right, 'keep-right');

    // Broken / frozen / throwing popover.style
    const brokenStylePopovers: unknown[] = [
      { getBoundingClientRect: () => ({ width: 288 }), style: null },
      {
        getBoundingClientRect: () => ({ width: 288 }),
        get style() {
          throw new Error('style getter boom');
        },
      },
      {
        getBoundingClientRect: () => ({ width: 288 }),
        style: Object.freeze({ left: '', right: '' }),
      },
      {
        getBoundingClientRect: () => ({ width: 288 }),
        style: {
          set left(_v: string) {
            throw new Error('style.left setter boom');
          },
          right: '',
        },
      },
      {
        getBoundingClientRect: () => ({ width: 288 }),
        style: makeRevokedProxy({ left: '', right: '' }),
      },
    ];
    for (const broken of brokenStylePopovers) {
      assert.equal(
        alignPriceWatchPopover({
          containerRef: goodContainer,
          popoverRef: { current: broken },
          doc: goodDoc,
          win: goodWin,
        }),
        null
      );
    }
  });

  it('subscribePriceWatchResize registers passive resize listener, isolates throws, and cleans up idempotently', () => {
    const added: Array<{
      type: string;
      fn: EventListenerOrEventListenerObject;
      options: AddEventListenerOptions | boolean | undefined;
    }> = [];
    const removed: Array<{
      type: string;
      fn: EventListenerOrEventListenerObject;
      options: EventListenerOptions | boolean | undefined;
    }> = [];

    const mockWin: PriceWatchWindowLike & { tag: string } = {
      tag: 'win',
      addEventListener(type, fn, options) {
        assert.equal(this.tag, 'win');
        added.push({ type, fn, options });
      },
      removeEventListener(type, fn, options) {
        assert.equal(this.tag, 'win');
        removed.push({ type, fn, options });
      },
    };

    let calls = 0;
    const unsub = subscribePriceWatchResize(mockWin, () => {
      calls += 1;
    });

    assert.equal(added.length, 1);
    assert.equal(added[0]?.type, 'resize');
    assert.deepEqual(added[0]?.options, { passive: true });

    (added[0]!.fn as EventListener)({} as Event);
    assert.equal(calls, 1);

    // Cleanup is idempotent and passes matching passive options
    unsub();
    unsub();
    assert.equal(removed.length, 1);
    assert.equal(removed[0]?.type, 'resize');
    assert.equal(removed[0]?.fn, added[0]?.fn);
    assert.deepEqual(removed[0]?.options, { passive: true });

    // Throwing resize callback never escapes dispatch
    let capturedListener: EventListener | null = null;
    const unsubThrow = subscribePriceWatchResize(
      {
        addEventListener(_type, fn) {
          capturedListener = fn as EventListener;
        },
        removeEventListener() {},
      },
      () => {
        throw new Error('resize handler crash');
      }
    );
    assert.ok(capturedListener);
    assert.doesNotThrow(() => {
      capturedListener!({} as Event);
    });
    unsubThrow();

    // Throwing addEventListener skips removeEventListener on teardown
    let removeCalledAfterFailedAdd = 0;
    const failedAddUnsub = subscribePriceWatchResize(
      {
        addEventListener() {
          throw new Error('add blocked');
        },
        removeEventListener() {
          removeCalledAfterFailedAdd += 1;
        },
      },
      () => {}
    );
    assert.doesNotThrow(() => failedAddUnsub());
    assert.equal(removeCalledAfterFailedAdd, 0);

    // Throwing removeEventListener is caught cleanly
    const failedRemoveUnsub = subscribePriceWatchResize(
      {
        addEventListener() {},
        removeEventListener() {
          throw new Error('remove blocked');
        },
      },
      () => {}
    );
    assert.doesNotThrow(() => failedRemoveUnsub());

    // Null / undefined / revoked window or non-function callback never throw
    assert.doesNotThrow(() => subscribePriceWatchResize(null, () => {})());
    assert.doesNotThrow(() => subscribePriceWatchResize(undefined, () => {})());
    assert.doesNotThrow(() =>
      subscribePriceWatchResize(
        makeRevokedProxy({ addEventListener() {}, removeEventListener() {} }),
        () => {}
      )()
    );
    assert.doesNotThrow(() => subscribePriceWatchResize(mockWin, null)());
  });

  it('readWatchedItemTargetPrice guards plain-record, Object.hasOwn, prototype pollution, throwing getters, and revoked proxies', () => {
    assert.equal(
      readWatchedItemTargetPrice({ targetPrice: 20_500_000 }, 'VND'),
      20_500_000
    );
    assert.equal(
      readWatchedItemTargetPrice({ targetPrice: 5.25 }, 'PCT'),
      5.25
    );

    // Null-prototype record is accepted
    const nullProtoItem = Object.create(null) as Record<string, unknown>;
    nullProtoItem.targetPrice = 18_000_000;
    assert.equal(readWatchedItemTargetPrice(nullProtoItem, 'VND'), 18_000_000);

    // -0 normalizes to +0
    const negZeroPrice = readWatchedItemTargetPrice({ targetPrice: -0 }, 'VND');
    assert.equal(negZeroPrice, 0);
    assert.equal(Object.is(negZeroPrice, -0), false);

    // Prototype-delegated object is rejected
    const protoBacked = Object.create({ targetPrice: 9_990_000 });
    assert.equal(readWatchedItemTargetPrice(protoBacked, 'VND'), null);

    // Object.prototype pollution is ignored when targetPrice is not an own property
    Object.defineProperty(Object.prototype, 'targetPrice', {
      value: 7_770_000,
      configurable: true,
      writable: true,
    });
    try {
      assert.equal(readWatchedItemTargetPrice({}, 'VND'), null);
      assert.equal(
        readWatchedItemTargetPrice({ targetPrice: 12_000_000 }, 'VND'),
        12_000_000
      );
    } finally {
      delete (Object.prototype as Record<string, unknown>).targetPrice;
    }

    // Throwing getter returns null
    const throwingItem = {
      get targetPrice(): number {
        throw new Error('targetPrice boom');
      },
    };
    assert.equal(readWatchedItemTargetPrice(throwingItem, 'VND'), null);

    // Revoked proxy and non-plain objects return null
    assert.equal(
      readWatchedItemTargetPrice(
        makeRevokedProxy({ targetPrice: 15_000_000 }),
        'VND'
      ),
      null
    );
    assert.equal(readWatchedItemTargetPrice(null, 'VND'), null);
    assert.equal(readWatchedItemTargetPrice(undefined, 'VND'), null);
    assert.equal(readWatchedItemTargetPrice([15_000_000], 'VND'), null);
    assert.equal(readWatchedItemTargetPrice(new Date(), 'VND'), null);
    assert.equal(readWatchedItemTargetPrice('15000000', 'VND'), null);
    assert.equal(
      readWatchedItemTargetPrice({ targetPrice: null }, 'VND'),
      null
    );
    assert.equal(
      readWatchedItemTargetPrice({ targetPrice: undefined }, 'VND'),
      null
    );

    // Invalid own values sanitize cleanly without throwing
    assert.equal(
      readWatchedItemTargetPrice({ targetPrice: Symbol('bad') }, 'VND'),
      0
    );
    assert.equal(
      readWatchedItemTargetPrice({ targetPrice: Number.NaN }, 'VND'),
      0
    );
  });

  it('invokeSafePriceWatchClose and focusSafePriceWatchTrigger guard non-functions, throwing refs, and focus errors', () => {
    let closed = 0;
    assert.equal(
      invokeSafePriceWatchClose(() => {
        closed += 1;
      }),
      true
    );
    assert.equal(closed, 1);

    assert.equal(
      invokeSafePriceWatchClose(() => {
        throw new Error('onClose crash');
      }),
      false
    );
    for (const nonFn of [
      null,
      undefined,
      'close',
      123,
      {},
      makeRevokedProxy(() => {}),
    ]) {
      assert.equal(invokeSafePriceWatchClose(nonFn), false);
    }

    // focusSafePriceWatchTrigger preserves `this` binding
    const focusTarget = {
      focused: false,
      focus() {
        this.focused = true;
      },
    };
    assert.equal(focusSafePriceWatchTrigger({ current: focusTarget }), true);
    assert.equal(focusTarget.focused, true);

    const badFocusRefs: unknown[] = [
      null,
      undefined,
      'ref',
      123,
      { current: null },
      { current: undefined },
      { current: 42 },
      { current: {} },
      { current: { focus: 'not-a-fn' } },
      {
        current: {
          focus() {
            throw new Error('focus boom');
          },
        },
      },
      {
        current: {
          get focus() {
            throw new Error('focus getter boom');
          },
        },
      },
      {
        get current() {
          throw new Error('triggerBtnRef.current boom');
        },
      },
      makeRevokedProxy({ current: focusTarget }),
      { current: makeRevokedProxy(focusTarget) },
    ];
    for (const badRef of badFocusRefs) {
      assert.equal(focusSafePriceWatchTrigger(badRef), false);
    }
  });

  it('normalizePriceWatchOffsetPx, buildPriceWatchInitialStyle, and sanitizePriceWatchDomId harden style and DOM IDs', () => {
    // -0 and sub-pixel negative zeros normalize to +0
    for (const zeroLike of [-0, 0, -0.4, -1e-20, 1e-20]) {
      const normalized = normalizePriceWatchOffsetPx(zeroLike);
      assert.equal(normalized, 0);
      assert.equal(Object.is(normalized, -0), false);
      assert.deepEqual(buildPriceWatchInitialStyle(zeroLike), {
        left: '0px',
        right: 'auto',
      });
    }

    // Extreme finite offsets clamp cleanly
    assert.equal(
      normalizePriceWatchOffsetPx(1e30),
      MAX_PRICE_WATCH_POPOVER_OFFSET_PX
    );
    assert.equal(
      normalizePriceWatchOffsetPx(-1e30),
      -MAX_PRICE_WATCH_POPOVER_OFFSET_PX
    );
    assert.equal(
      normalizePriceWatchOffsetPx(Number.MAX_VALUE),
      MAX_PRICE_WATCH_POPOVER_OFFSET_PX
    );
    assert.equal(
      normalizePriceWatchOffsetPx(-Number.MAX_VALUE),
      -MAX_PRICE_WATCH_POPOVER_OFFSET_PX
    );
    assert.deepEqual(buildPriceWatchInitialStyle(1e30), {
      left: `${MAX_PRICE_WATCH_POPOVER_OFFSET_PX}px`,
      right: 'auto',
    });
    assert.deepEqual(buildPriceWatchInitialStyle(-16), {
      left: '-16px',
      right: 'auto',
    });

    // Non-finite and non-number offsets return null / undefined
    for (const invalidOffset of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      '-16',
      {},
      makeRevokedProxy({ valueOf: () => 1 }),
    ]) {
      assert.equal(normalizePriceWatchOffsetPx(invalidOffset), null);
      assert.equal(buildPriceWatchInitialStyle(invalidOffset), undefined);
    }

    // sanitizePriceWatchDomId preserves React useId formats and strips control/surrogate/whitespace chars
    assert.equal(sanitizePriceWatchDomId('pw-en-editor'), 'pw-en-editor');
    assert.equal(sanitizePriceWatchDomId(':r0:-editor'), ':r0:-editor');
    assert.equal(
      sanitizePriceWatchDomId('«r0»-target-input'),
      '«r0»-target-input'
    );
    assert.equal(
      sanitizePriceWatchDomId('  pw\u0000-\uD800editor\u0007\n\t\uDC00  '),
      'pw-editor'
    );
    assert.equal(
      sanitizePriceWatchDomId('pw-\uD83D\uDD25-id'),
      'pw-\uD83D\uDD25-id'
    );

    // Length cap never splits trailing UTF-16 surrogate pair
    const longWithEmojiAtBoundary = `${'a'.repeat(MAX_PRICE_WATCH_DOM_ID_LENGTH - 1)}\uD83D\uDD25`;
    const capped = sanitizePriceWatchDomId(longWithEmojiAtBoundary);
    assert.ok(capped);
    assert.equal(capped.length, MAX_PRICE_WATCH_DOM_ID_LENGTH - 1);
    assert.equal(HAS_LONE_SURROGATE_RE.test(capped), false);
    assert.equal(HAS_CONTROL_CHAR_RE.test(capped), false);

    // Non-string or empty-after-sanitization returns undefined (including reversed/separated lone surrogates)
    for (const badId of [
      '',
      '   \t\n ',
      '\u0000\u0007\uDC00\uD800',
      '\uD800\u0000\uDC00',
      null,
      undefined,
      123,
      {},
      makeRevokedProxy({}),
    ]) {
      assert.equal(sanitizePriceWatchDomId(badId), undefined);
    }
  });

  it('renders PriceWatchPopover cleanly in SSR under adversarial props across vi and en', () => {
    const throwingWatched = {
      slug: 'iphone-16',
      name: 'iPhone 16',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 22_990_000,
      get targetPrice(): number {
        throw new Error('watchedItem.targetPrice boom');
      },
      currency: 'VND' as const,
      addedAt: '2026-12-27T00:00:00Z',
    };

    const protoWatched = Object.create({
      slug: 'iphone-16',
      targetPrice: 11_110_000,
    }) as WatchlistItem;

    for (const locale of ['vi', 'en'] as const) {
      const pdvMessages = pickClientMessages(
        localeCatalogs[locale],
        'productDetail'
      );

      // -0 initialLeftPx renders left:0px (never -0px), strips control/surrogate IDs, handles throwing watchedItem getter
      const htmlNegZero = renderWithZeroConsoleErrors(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pdvMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchPopover, {
              containerRef: makeRevokedProxy({ current: null }),
              triggerBtnRef: makeRevokedProxy({ current: null }),
              editorId: 'pw-\u0000\uD800editor\u0007',
              targetInputId: 'pw-\uDC00target\tinput',
              slug: 'apple-iphone-16-256gb',
              name: 'Apple iPhone 16 256GB',
              brand: 'Apple',
              categoryPath: '/smartphones',
              thumbnail: null,
              currentMinPrice: 20_000_000,
              currency: 'VND',
              priceUnit: null,
              watchedItem: throwingWatched,
              initialLeftPx: -0,
              onClose: null as unknown as () => void,
            })
          )
        )
      );

      assert.match(htmlNegZero, /id="pw-editor"/);
      assert.match(htmlNegZero, /for="pw-targetinput"/);
      assert.match(htmlNegZero, /id="pw-targetinput"/);
      assert.match(htmlNegZero, /style="left:0px;right:auto"/);
      assert.equal(htmlNegZero.includes('-0px'), false);
      assert.equal(HAS_CONTROL_CHAR_RE.test(htmlNegZero), false);
      assert.equal(HAS_LONE_SURROGATE_RE.test(htmlNegZero), false);
      // Falls back to 5% preset (19,000,000) when watchedItem.targetPrice getter throws
      assert.match(htmlNegZero, /value="19000000"/);

      // Extreme initialLeftPx clamps; non-string IDs omitted; prototype-backed and revoked watchedItem fail closed to unwatched
      for (const badWatched of [
        protoWatched,
        makeRevokedProxy({
          slug: 'apple-iphone-16-256gb',
          targetPrice: 12_000_000,
        }) as unknown as WatchlistItem,
      ]) {
        const htmlAdversarial = renderWithZeroConsoleErrors(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: pdvMessages,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(PriceWatchPopover, {
                containerRef: { current: null },
                triggerBtnRef: { current: null },
                editorId: 12345 as unknown as string,
                targetInputId: '\u0000\uD800',
                slug: 'apple-iphone-16-256gb',
                name: 'Apple iPhone 16 256GB',
                brand: 'Apple',
                categoryPath: '/smartphones',
                thumbnail: null,
                currentMinPrice: 20_000_000,
                currency: 'VND',
                priceUnit: null,
                watchedItem: badWatched,
                initialLeftPx: 1e30,
                onClose: () => {
                  throw new Error('boom');
                },
              })
            )
          )
        );

        assert.match(
          htmlAdversarial,
          new RegExp(
            `style="left:${MAX_PRICE_WATCH_POPOVER_OFFSET_PX}px;right:auto"`
          )
        );
        assert.equal(htmlAdversarial.includes('id=""'), false);
        assert.equal(htmlAdversarial.includes('for=""'), false);
        assert.match(htmlAdversarial, /<a\b[^>]*data-slot="link"/);
        assert.match(htmlAdversarial, /value="19000000"/);
      }
    }
  });

  it('preserves architectural constraints in PriceWatchPopover.tsx and this test file', () => {
    const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
    const testSrc = readFileSync(TEST_PATH, 'utf8');

    assert.doesNotMatch(componentSrc, /from\s+['"]@\/lib\/rate-domain['"]/);
    assert.doesNotMatch(
      componentSrc,
      /from\s+['"]react-icons(?:\/[^'"]+)?['"]/
    );
    assert.ok(componentSrc.includes('useLayoutEffect'));
    assert.ok(componentSrc.includes('computeClampedPriceWatchPopoverLeft'));
    assert.ok(componentSrc.includes('handlePriceWatchInputKeyDown'));
    assert.ok(componentSrc.includes('upsertWatchlistItem'));
    assert.ok(componentSrc.includes('removeWatchlistItem'));
    assert.ok(componentSrc.includes('ProductUiIcon'));
    assert.ok(componentSrc.includes('IntentLink'));
    assert.ok(componentSrc.includes('readSafeOwnProp'));
    assert.ok(componentSrc.includes('passive: true'));

    assert.equal(
      /\/10\b/.test(componentSrc),
      false,
      'PriceWatchPopover.tsx must not contain /10 score strings'
    );
    for (const [name, src] of [
      ['PriceWatchPopover.tsx', componentSrc],
      ['price-watch-popover-wave164.test.ts', testSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${name} must contain zero em-dashes or en-dashes`
      );
    }
  });
});
