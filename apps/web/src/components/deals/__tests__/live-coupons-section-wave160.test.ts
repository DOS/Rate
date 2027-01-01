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
import type { LiveCouponItem } from '../../../lib/live-coupons';
import LiveCouponsSsrFacade from '../LiveCouponsSsrFacade';
import LiveCouponsSection, {
  CLIPBOARD_WRITE_TIMEOUT_MS,
  COPIED_RESET_DELAY_MS,
  MAX_COUPON_SCAN_ENTRIES,
  MAX_NORMALIZED_COUPONS,
  applyInitialCopiedEffect,
  normalizeLiveCouponsList,
  resolveEffectiveCouponDomain,
  runGuardedCouponCopy,
  writeCouponCodeToClipboardWithTimeout,
  type ClipboardWriteLike,
  type GuardedCouponCopyController,
} from '../LiveCouponsSection';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIVE_COUPONS_PATH = join(HERE, '..', 'LiveCouponsSection.tsx');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function messagesFor(locale: 'vi' | 'en'): Record<string, unknown> {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'deals'
  ) as unknown as Record<string, unknown>;
}

function renderWithIntl(
  locale: 'vi' | 'en',
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale,
        timeZone: 'Asia/Ho_Chi_Minh',
        messages: messagesFor(locale),
      },
      element
    )
  );
}

function makeCoupon(overrides: Partial<LiveCouponItem> = {}): LiveCouponItem {
  return {
    id: 'coupon-1',
    domain: 'shopee.vn',
    storeName: 'Shopee',
    code: 'SAVE10K',
    description: 'Save 10K VND on verified Shopee orders',
    outboundUrl: 'https://shopee.vn/voucher-1',
    expiresDateLabel: '31/12/2026',
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withMockedNavigator(
  descriptor: PropertyDescriptor | undefined,
  run: () => Promise<void> | void
): Promise<void> {
  const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, 'navigator');
  const origDesc = hadOwn
    ? Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    : undefined;
  return Promise.resolve()
    .then(() => {
      if (descriptor === undefined) {
        Object.defineProperty(globalThis, 'navigator', {
          value: undefined,
          configurable: true,
          writable: true,
        });
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          ...descriptor,
          configurable: true,
        });
      }
      return run();
    })
    .finally(() => {
      if (origDesc) {
        Object.defineProperty(globalThis, 'navigator', origDesc);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    });
}

describe('LiveCouponsSection Wave 160 clipboard timeout and SecurityError hardening (DOS/Rate#5534)', () => {
  it('uses 5,000 ms default clipboard timeout and 2,000 ms reset delay', () => {
    assert.equal(CLIPBOARD_WRITE_TIMEOUT_MS, 5_000);
    assert.equal(COPIED_RESET_DELAY_MS, 2_000);
  });

  it('writes coupon code with preserved clipboard `this` binding and clears timeout timer in finally', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let created = 0;
    let cleared = 0;

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      created += 1;
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      cleared += 1;
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const writes: string[] = [];
      const mockClipboard: ClipboardWriteLike & { readonly tag: string } = {
        tag: 'bound-clipboard',
        writeText(this: { tag?: string }, text: string) {
          assert.equal(this.tag, 'bound-clipboard');
          writes.push(text);
          return Promise.resolve();
        },
      };

      const ok = await writeCouponCodeToClipboardWithTimeout('SAVE10K', {
        timeoutMs: 200,
        clipboard: mockClipboard,
      });

      assert.equal(ok, true);
      assert.deepEqual(writes, ['SAVE10K']);
      assert.equal(created, 1);
      assert.equal(cleared, 1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('bounds hung clipboard writes with timeout and absorbs late rejections without unhandledRejection', async () => {
    const pending = deferred<void>();
    let unhandled: unknown = null;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const start = Date.now();
      const ok = await writeCouponCodeToClipboardWithTimeout('HUNG50', {
        timeoutMs: 25,
        clipboard: {
          writeText: () => pending.promise,
        },
      });
      const elapsed = Date.now() - start;

      assert.equal(ok, false);
      assert.ok(
        elapsed >= 15,
        `expected bounded timeout wait, got ${elapsed}ms`
      );

      pending.reject(new Error('late clipboard failure after timeout'));
      await waitMs(15);
      assert.equal(unhandled, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('returns false and clears timeout timer when clipboard.writeText rejects or throws synchronously', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let created = 0;
    let cleared = 0;

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      created += 1;
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      cleared += 1;
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const asyncFailed = await writeCouponCodeToClipboardWithTimeout(
        'REJECT10',
        {
          timeoutMs: 250,
          clipboard: {
            writeText: () => Promise.reject(new Error('NotAllowedError')),
          },
        }
      );
      assert.equal(asyncFailed, false);
      assert.equal(created, 1);
      assert.equal(cleared, 1);

      const syncFailed = await writeCouponCodeToClipboardWithTimeout('SYNC10', {
        timeoutMs: 250,
        clipboard: {
          writeText: () => {
            throw new DOMException('Denied', 'NotAllowedError');
          },
        },
      });
      assert.equal(syncFailed, false);
      // Sync throw occurs before timer allocation, so no dangling timer is created.
      assert.equal(created, 1);
      assert.equal(cleared, 1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('catches restricted navigator.clipboard SecurityError getters without throwing or allocating timers', async () => {
    const origSetTimeout = globalThis.setTimeout;
    let timersCreated = 0;
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      timersCreated += 1;
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    try {
      // 1. navigator.clipboard getter throws SecurityError
      await withMockedNavigator(
        {
          value: Object.defineProperty({}, 'clipboard', {
            get() {
              throw new DOMException(
                'Clipboard access blocked by Permissions-Policy',
                'SecurityError'
              );
            },
          }),
        },
        async () => {
          const ok = await writeCouponCodeToClipboardWithTimeout('SAFE20');
          assert.equal(ok, false);
        }
      );

      // 2. globalThis.navigator getter itself throws
      await withMockedNavigator(
        {
          get() {
            throw new DOMException('Restricted origin', 'SecurityError');
          },
        },
        async () => {
          const ok = await writeCouponCodeToClipboardWithTimeout('SAFE20');
          assert.equal(ok, false);
        }
      );

      // 3. navigator.clipboard.writeText getter throws
      await withMockedNavigator(
        {
          value: {
            clipboard: Object.defineProperty({}, 'writeText', {
              get() {
                throw new TypeError('writeText getter denied');
              },
            }),
          },
        },
        async () => {
          const ok = await writeCouponCodeToClipboardWithTimeout('SAFE20');
          assert.equal(ok, false);
        }
      );

      // 4. navigator is undefined
      await withMockedNavigator(undefined, async () => {
        const ok = await writeCouponCodeToClipboardWithTimeout('SAFE20');
        assert.equal(ok, false);
      });

      assert.equal(timersCreated, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('rejects empty, non-string, or control-char-only codes without calling clipboard', async () => {
    let called = 0;
    const clipboard: ClipboardWriteLike = {
      writeText: () => {
        called += 1;
        return Promise.resolve();
      },
    };

    assert.equal(
      await writeCouponCodeToClipboardWithTimeout('', { clipboard }),
      false
    );
    assert.equal(
      await writeCouponCodeToClipboardWithTimeout('   ', { clipboard }),
      false
    );
    assert.equal(
      await writeCouponCodeToClipboardWithTimeout('\u0000\u0007\n', {
        clipboard,
      }),
      false
    );
    assert.equal(
      await writeCouponCodeToClipboardWithTimeout(null, { clipboard }),
      false
    );
    assert.equal(
      await writeCouponCodeToClipboardWithTimeout(12345, { clipboard }),
      false
    );
    assert.equal(called, 0);
  });
});

describe('LiveCouponsSection Wave 160 concurrent copy sequence and unmount guards (DOS/Rate#5534)', () => {
  function createController(
    overrides: Partial<GuardedCouponCopyController> = {}
  ) {
    let copiedId: string | null = null;
    const stateHistory: Array<string | null> = [];
    const mountedRef = { current: true };
    const copySeqRef = { current: 0 };
    const copyInFlightRef = { current: 0 };
    const copyTimerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: null,
    };
    const clearCopyTimer = () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
    const setCopiedId: GuardedCouponCopyController['setCopiedId'] = (next) => {
      copiedId = typeof next === 'function' ? next(copiedId) : next;
      stateHistory.push(copiedId);
    };

    const controller: GuardedCouponCopyController = {
      mountedRef,
      copySeqRef,
      copyInFlightRef,
      copyTimerRef,
      clearCopyTimer,
      setCopiedId,
      timeoutMs: 200,
      resetDelayMs: 40,
      ...overrides,
    };

    return {
      controller,
      mountedRef,
      copySeqRef,
      copyInFlightRef,
      copyTimerRef,
      clearCopyTimer,
      getCopiedId: () => copiedId,
      stateHistory,
    };
  }

  it('prevents an older slow copy resolution or failure from clobbering a newer fast copy', async () => {
    const slowA = deferred<void>();
    const fastB = deferred<void>();
    const harness = createController();

    const copyAPromise = runGuardedCouponCopy(
      { id: 'coupon-a', code: 'CODEA' },
      {
        ...harness.controller,
        clipboard: { writeText: () => slowA.promise },
      }
    );
    const copyBPromise = runGuardedCouponCopy(
      { id: 'coupon-b', code: 'CODEB' },
      {
        ...harness.controller,
        clipboard: { writeText: () => fastB.promise },
      }
    );

    // B finishes first and becomes active copied coupon.
    fastB.resolve();
    assert.equal(await copyBPromise, true);
    assert.equal(harness.getCopiedId(), 'coupon-b');
    const bTimer = harness.copyTimerRef.current;
    assert.notEqual(bTimer, null);

    // Slow A resolves afterward: stale seq must be completely ignored.
    slowA.resolve();
    assert.equal(await copyAPromise, false);
    assert.equal(harness.getCopiedId(), 'coupon-b');
    assert.equal(harness.copyTimerRef.current, bTimer);

    // Wait for B's reset timer to clear copied state naturally.
    await waitMs(65);
    assert.equal(harness.getCopiedId(), null);
    assert.equal(harness.copyTimerRef.current, null);
    assert.deepEqual(harness.stateHistory, ['coupon-b', null]);
  });

  it('prevents an older slow copy rejection from clearing a newer succeeded copy', async () => {
    const slowFail = deferred<void>();
    const fastOk = deferred<void>();
    const harness = createController();

    const p1 = runGuardedCouponCopy(
      { id: 'coupon-1', code: 'ONE' },
      {
        ...harness.controller,
        clipboard: { writeText: () => slowFail.promise },
      }
    );
    const p2 = runGuardedCouponCopy(
      { id: 'coupon-2', code: 'TWO' },
      {
        ...harness.controller,
        clipboard: { writeText: () => fastOk.promise },
      }
    );

    fastOk.resolve();
    assert.equal(await p2, true);
    assert.equal(harness.getCopiedId(), 'coupon-2');

    slowFail.reject(new Error('stale clipboard denial'));
    assert.equal(await p1, false);
    assert.equal(harness.getCopiedId(), 'coupon-2');

    harness.clearCopyTimer();
  });

  it('aborts state updates and timer scheduling when unmounted mid-flight', async () => {
    const pending = deferred<void>();
    const harness = createController();

    const copyPromise = runGuardedCouponCopy(
      { id: 'coupon-unmount', code: 'UNMOUNT' },
      {
        ...harness.controller,
        clipboard: { writeText: () => pending.promise },
      }
    );

    // Simulate unmount before clipboard write resolves.
    harness.mountedRef.current = false;
    harness.copySeqRef.current += 1;
    harness.clearCopyTimer();

    pending.resolve();
    assert.equal(await copyPromise, false);
    assert.equal(harness.getCopiedId(), null);
    assert.equal(harness.copyTimerRef.current, null);
    assert.deepEqual(harness.stateHistory, []);
  });

  it('clears prior timer and resets copiedId to null on active clipboard failure', async () => {
    const harness = createController({ resetDelayMs: 500 });

    const ok1 = await runGuardedCouponCopy(
      { id: 'coupon-1', code: 'OK1' },
      {
        ...harness.controller,
        clipboard: { writeText: () => Promise.resolve() },
      }
    );
    assert.equal(ok1, true);
    assert.equal(harness.getCopiedId(), 'coupon-1');
    assert.notEqual(harness.copyTimerRef.current, null);

    const ok2 = await runGuardedCouponCopy(
      { id: 'coupon-2', code: 'FAIL2' },
      {
        ...harness.controller,
        clipboard: { writeText: () => Promise.reject(new Error('denied')) },
      }
    );
    assert.equal(ok2, false);
    assert.equal(harness.getCopiedId(), null);
    assert.equal(harness.copyTimerRef.current, null);
    assert.equal(harness.copyInFlightRef.current, 0);
  });

  it('tracks copyInFlightRef across pending, overlapping, and rejected live copies so late initialCopiedId never cancels them', async () => {
    const pendingB = deferred<void>();
    const pendingC = deferred<void>();
    const harness = createController({ resetDelayMs: 40 });

    const copyBPromise = runGuardedCouponCopy(
      { id: 'coupon-b', code: 'CODEB' },
      {
        ...harness.controller,
        clipboard: { writeText: () => pendingB.promise },
      }
    );
    assert.equal(harness.copyInFlightRef.current, 1);

    const copyCPromise = runGuardedCouponCopy(
      { id: 'coupon-c', code: 'CODEC' },
      {
        ...harness.controller,
        clipboard: { writeText: () => pendingC.promise },
      }
    );
    assert.equal(harness.copyInFlightRef.current, 2);

    pendingC.resolve();
    assert.equal(await copyCPromise, true);
    assert.equal(harness.copyInFlightRef.current, 1);
    assert.equal(harness.getCopiedId(), 'coupon-c');

    pendingB.reject(new Error('late stale failure'));
    assert.equal(await copyBPromise, false);
    assert.equal(harness.copyInFlightRef.current, 0);
    assert.equal(harness.getCopiedId(), 'coupon-c');

    harness.clearCopyTimer();
  });

  it('cleans up initialCopiedId timer and resets copiedId when prop transitions from id to null before timeout', async () => {
    const harness = createController({ resetDelayMs: 120 });

    const cleanup = applyInitialCopiedEffect('coupon-a', {
      mountedRef: harness.mountedRef,
      copySeqRef: harness.copySeqRef,
      copyInFlightRef: harness.copyInFlightRef,
      copyTimerRef: harness.copyTimerRef,
      clearCopyTimer: harness.clearCopyTimer,
      setCopiedId: harness.controller.setCopiedId,
      resetDelayMs: 120,
    });

    assert.equal(typeof cleanup, 'function');
    assert.equal(harness.getCopiedId(), 'coupon-a');
    assert.notEqual(harness.copyTimerRef.current, null);

    // Rerender initialCopiedId: 'coupon-a' -> null before 2s window expires
    cleanup!();
    const nextCleanup = applyInitialCopiedEffect(null, {
      mountedRef: harness.mountedRef,
      copySeqRef: harness.copySeqRef,
      copyInFlightRef: harness.copyInFlightRef,
      copyTimerRef: harness.copyTimerRef,
      clearCopyTimer: harness.clearCopyTimer,
      setCopiedId: harness.controller.setCopiedId,
      resetDelayMs: 120,
    });
    assert.equal(nextCleanup, undefined);
    assert.equal(harness.copyTimerRef.current, null);
    assert.equal(harness.getCopiedId(), null);

    // Confirm no stray timer fires later
    await waitMs(150);
    assert.equal(harness.getCopiedId(), null);
  });

  it('skips late initialCopiedId while a live user copy is in flight and does not clear a newer live copy on cleanup', async () => {
    const pendingLive = deferred<void>();
    const harness = createController({ resetDelayMs: 120 });

    // 1. Start with initialCopiedId = 'coupon-a'
    const cleanupA = applyInitialCopiedEffect('coupon-a', {
      mountedRef: harness.mountedRef,
      copySeqRef: harness.copySeqRef,
      copyInFlightRef: harness.copyInFlightRef,
      copyTimerRef: harness.copyTimerRef,
      clearCopyTimer: harness.clearCopyTimer,
      setCopiedId: harness.controller.setCopiedId,
      resetDelayMs: 120,
    });
    assert.equal(harness.getCopiedId(), 'coupon-a');

    // 2. User triggers live copy 'coupon-b'
    const copyBPromise = runGuardedCouponCopy(
      { id: 'coupon-b', code: 'CODEB' },
      {
        ...harness.controller,
        clipboard: { writeText: () => pendingLive.promise },
      }
    );
    assert.equal(harness.copyInFlightRef.current, 1);

    // 3. While 'coupon-b' is in flight, a late facade result tries to apply 'coupon-late'
    const skippedCleanup = applyInitialCopiedEffect('coupon-late', {
      mountedRef: harness.mountedRef,
      copySeqRef: harness.copySeqRef,
      copyInFlightRef: harness.copyInFlightRef,
      copyTimerRef: harness.copyTimerRef,
      clearCopyTimer: harness.clearCopyTimer,
      setCopiedId: harness.controller.setCopiedId,
      resetDelayMs: 120,
    });
    assert.equal(skippedCleanup, undefined);

    // 4. Live copy 'coupon-b' resolves and takes ownership of copiedId & timer
    pendingLive.resolve();
    assert.equal(await copyBPromise, true);
    assert.equal(harness.getCopiedId(), 'coupon-b');

    // 5. Cleanup of earlier 'coupon-a' effect must not clear 'coupon-b' or its timer
    cleanupA!();
    assert.equal(harness.getCopiedId(), 'coupon-b');
    assert.notEqual(harness.copyTimerRef.current, null);

    // 6. Unmount suppresses any state update from cleanup
    harness.mountedRef.current = false;
    harness.copySeqRef.current += 1;
    harness.clearCopyTimer();
    const stateLenBeforeUnmountCleanup = harness.stateHistory.length;
    cleanupA!();
    assert.equal(harness.stateHistory.length, stateLenBeforeUnmountCleanup);
  });
});

describe('LiveCouponsSection Wave 160 defensive coupon normalization (DOS/Rate#5534)', () => {
  it('preserves valid coupons, emojis, and long affiliate URLs without alteration', () => {
    const longAffiliateUrl = `https://go.isclix.com/deep_link/123456789?url=${encodeURIComponent(
      `https://shopee.vn/product-${'a'.repeat(420)}?sp_atk=abc`
    )}&utm_source=rate_vn`;
    const input: LiveCouponItem[] = [
      makeCoupon({
        id: 'c-1',
        storeName: 'Shopee Mall 🎉',
        description: 'Giảm 50K 🎉 cho đơn từ 300K',
        outboundUrl: longAffiliateUrl,
        expiresDateLabel: '31/12/2026',
      }),
      makeCoupon({
        id: 'c-2',
        domain: 'tiki.vn',
        storeName: 'Tiki',
        code: 'TIKI30K',
        outboundUrl: 'https://tiki.vn',
        expiresDateLabel: null,
      }),
    ];

    const normalized = normalizeLiveCouponsList(input);
    assert.deepEqual(normalized, input);

    // Upstream offerId (128 chars) + '-' + code (48 chars) = 177 chars must not truncate or collide
    const longOfferPrefix = 'o'.repeat(128);
    const longIdCoupons: LiveCouponItem[] = [
      makeCoupon({
        id: `${longOfferPrefix}-CODEAAA1234567890`,
        code: 'CODEAAA1234567890',
      }),
      makeCoupon({
        id: `${longOfferPrefix}-CODEBBB1234567890`,
        code: 'CODEBBB1234567890',
      }),
    ];
    const normalizedLongIds = normalizeLiveCouponsList(longIdCoupons);
    assert.deepEqual(normalizedLongIds, longIdCoupons);
  });

  it('handles non-arrays, revoked proxies, and throwing length getters safely', () => {
    assert.deepEqual(normalizeLiveCouponsList(null), []);
    assert.deepEqual(normalizeLiveCouponsList(undefined), []);
    assert.deepEqual(normalizeLiveCouponsList('not-an-array'), []);
    assert.deepEqual(normalizeLiveCouponsList(42), []);
    assert.deepEqual(
      normalizeLiveCouponsList({ 0: makeCoupon(), length: 1 }),
      []
    );

    const { proxy, revoke } = Proxy.revocable([makeCoupon()], {});
    revoke();
    assert.deepEqual(normalizeLiveCouponsList(proxy), []);

    const throwingLen = new Proxy([makeCoupon()], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('length boom');
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.deepEqual(normalizeLiveCouponsList(throwingLen), []);
  });

  it('skips sparse holes without triggering inherited Array.prototype index getters and enforces bounded dense iteration', () => {
    let protoGetterCalls = 0;
    Object.defineProperty(Array.prototype, '1', {
      configurable: true,
      get() {
        protoGetterCalls += 1;
        return makeCoupon({ id: 'polluted-from-proto', code: 'POLLUTED' });
      },
    });

    try {
      const sparse: unknown[] = [];
      sparse[0] = makeCoupon({ id: 'sparse-0', code: 'ZERO' });
      sparse[3] = makeCoupon({ id: 'sparse-3', code: 'THREE' });
      // Huge sparse tail must be bounded in O(MAX_COUPON_SCAN_ENTRIES)
      sparse[500_000] = makeCoupon({ id: 'sparse-far', code: 'FAR' });

      const result = normalizeLiveCouponsList(sparse);
      assert.equal(protoGetterCalls, 0);
      assert.deepEqual(
        result.map((c) => c.id),
        ['sparse-0', 'sparse-3']
      );
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['1'];
    }

    // Oversized dense array is bounded by MAX_NORMALIZED_COUPONS / MAX_COUPON_SCAN_ENTRIES
    const huge = Array.from({ length: MAX_COUPON_SCAN_ENTRIES + 50 }, (_, i) =>
      makeCoupon({ id: `bulk-${i}`, code: `CODE${i}` })
    );
    const bounded = normalizeLiveCouponsList(huge);
    assert.equal(bounded.length, MAX_NORMALIZED_COUPONS);
    assert.equal(bounded[0]!.id, 'bulk-0');
    assert.equal(
      bounded[MAX_NORMALIZED_COUPONS - 1]!.id,
      `bulk-${MAX_NORMALIZED_COUPONS - 1}`
    );
  });

  it('filters hostile records, throwing getters, prototype-pollution keys, and duplicates while keeping valid null-proto records', () => {
    class CouponClass {
      id = 'class-1';
      domain = 'shopee.vn';
      storeName = 'Shopee';
      code = 'CLASS1';
      description = 'From class';
      outboundUrl = 'https://shopee.vn';
      expiresDateLabel = null;
    }

    const throwingPropRecord = Object.defineProperty(
      {
        id: 'throw-prop',
        domain: 'shopee.vn',
        storeName: 'Shopee',
        description: 'ok',
        outboundUrl: 'https://shopee.vn',
        expiresDateLabel: null,
      },
      'code',
      {
        enumerable: true,
        get() {
          throw new Error('code getter exploded');
        },
      }
    );

    const protoPollutedRecord = Object.defineProperty(
      makeCoupon({ id: 'polluted-own-proto' }),
      '__proto__',
      {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      }
    );

    const nullProtoRecord = Object.create(null) as Record<string, unknown>;
    nullProtoRecord.id = 'null-proto-ok';
    nullProtoRecord.domain = 'lazada.vn';
    nullProtoRecord.storeName = 'Lazada';
    nullProtoRecord.code = 'NULLOK';
    nullProtoRecord.description = 'Valid null-prototype record';
    nullProtoRecord.outboundUrl = 'https://lazada.vn/promo';
    nullProtoRecord.expiresDateLabel = '30/12/2026';

    const list: unknown[] = [
      null,
      'string',
      new Date(),
      new CouponClass(),
      throwingPropRecord,
      protoPollutedRecord,
      makeCoupon({ id: 'valid-dup', code: 'FIRST' }),
      makeCoupon({ id: 'valid-dup', code: 'SECOND' }),
      nullProtoRecord,
    ];

    // Add a throwing element getter at index 9
    Object.defineProperty(list, '9', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('element getter exploded');
      },
    });
    list[10] = makeCoupon({ id: 'after-throw', code: 'AFTER' });

    const normalized = normalizeLiveCouponsList(list);
    assert.deepEqual(
      normalized.map((c) => [c.id, c.code]),
      [
        ['valid-dup', 'FIRST'],
        ['null-proto-ok', 'NULLOK'],
        ['after-throw', 'AFTER'],
      ]
    );
  });

  it('sanitizes control chars and lone surrogates in text fields without repairing hostile outboundUrl values', () => {
    const normalized = normalizeLiveCouponsList([
      {
        id: 'clean\u0000-id\uD800',
        domain: 'shopee\r\n.vn\uDC00',
        storeName: 'Shopee\u001b Mall 🎉\uD800',
        code: 'SAVE\u000750K\u007f',
        description: 'Line1\nLine2\u0000\uDFFF 🎉',
        outboundUrl: 'https://shopee.vn/\uD800deal',
        expiresDateLabel: '31/12/\u00002026\uD800',
      },
      {
        id: 'bad-js-url',
        domain: 'tiki.vn',
        storeName: 'Tiki',
        code: 'TIKI10',
        description: 12345,
        outboundUrl: 'javascript:alert(1)',
        expiresDateLabel: '   \u0000  ',
      },
      {
        id: 'only-ctrl',
        domain: 'shopee.vn',
        storeName: 'Shopee',
        code: '\u0000\u0007\uD800',
        description: 'Dropped because sanitized code is empty',
        outboundUrl: 'https://shopee.vn',
        expiresDateLabel: null,
      },
    ]);

    assert.equal(normalized.length, 2);
    assert.deepEqual(normalized[0], {
      id: 'clean-id',
      domain: 'shopee.vn',
      storeName: 'Shopee Mall 🎉',
      code: 'SAVE50K',
      description: 'Line1Line2 🎉',
      // Lone surrogate URL must be rejected to '' rather than repaired into a valid URL
      outboundUrl: '',
      expiresDateLabel: '31/12/2026',
    });
    assert.deepEqual(normalized[1], {
      id: 'bad-js-url',
      domain: 'tiki.vn',
      storeName: 'Tiki',
      code: 'TIKI10',
      description: '',
      outboundUrl: '',
      expiresDateLabel: null,
    });
  });
});

describe('LiveCouponsSection Wave 160 stale domain fallback (DOS/Rate#5534)', () => {
  it('keeps selectedDomain when still present and falls back to all when it disappears', () => {
    const twoStores = [
      { domain: 'shopee.vn', storeName: 'Shopee' },
      { domain: 'tiki.vn', storeName: 'Tiki' },
    ];
    const oneStore = [{ domain: 'shopee.vn', storeName: 'Shopee' }];

    assert.equal(resolveEffectiveCouponDomain('all', twoStores), 'all');
    assert.equal(resolveEffectiveCouponDomain('tiki.vn', twoStores), 'tiki.vn');
    assert.equal(resolveEffectiveCouponDomain('tiki.vn', oneStore), 'all');
    assert.equal(resolveEffectiveCouponDomain('tiki.vn', []), 'all');
  });

  it('handles hostile or malformed domain and storeOptions inputs safely', () => {
    const throwingOption = Object.defineProperty({}, 'domain', {
      enumerable: true,
      get() {
        throw new Error('domain getter boom');
      },
    });
    assert.equal(resolveEffectiveCouponDomain(null, []), 'all');
    assert.equal(resolveEffectiveCouponDomain('', []), 'all');
    assert.equal(resolveEffectiveCouponDomain('tiki.vn', null), 'all');
    assert.equal(
      resolveEffectiveCouponDomain('tiki.vn', [throwingOption]),
      'all'
    );
    assert.equal(
      resolveEffectiveCouponDomain('tiki.vn', [
        throwingOption,
        { domain: 'tiki.vn', storeName: 'Tiki' },
      ]),
      'tiki.vn'
    );
  });
});

describe('LiveCouponsSection Wave 160 SSR parity, hostile prop safety, and source guards (DOS/Rate#5534)', () => {
  it('preserves byte-for-byte initial SSR HTML parity with LiveCouponsSsrFacade across vi and en', () => {
    const coupons = Array.from({ length: 8 }, (_, idx) =>
      makeCoupon({
        id: `parity-${idx + 1}`,
        domain: idx % 2 === 0 ? 'shopee.vn' : 'tiki.vn',
        storeName: idx % 2 === 0 ? 'Shopee' : 'Tiki',
        code: `CODE${idx + 1}`,
        expiresDateLabel: idx % 2 === 0 ? '31/12/2026' : null,
      })
    );

    for (const locale of ['vi', 'en'] as const) {
      const facadeHtml = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSsrFacade, { coupons })
      )
        .replace(' data-coupons-facade="true"', '')
        .replace(/\s+data-coupons-facade-copied-label="[^"]*"/g, '');
      const liveHtml = renderWithIntl(
        locale,
        React.createElement(LiveCouponsSection, {
          coupons,
          onStatusMessageChange: () => {},
        })
      );

      assert.equal(
        facadeHtml,
        liveHtml,
        `${locale}: LiveCouponsSection SSR output must remain byte-for-byte identical to LiveCouponsSsrFacade`
      );
    }
  });

  it('renders cleanly without throwing when passed hostile runtime coupons or initialCopiedId', () => {
    const hostileCoupons = [
      null,
      { id: 'bad' },
      makeCoupon({
        id: 'good-1',
        code: 'GOOD1',
        outboundUrl: 'https://shopee.vn/good',
      }),
    ] as unknown as readonly LiveCouponItem[];

    const html = renderWithIntl(
      'en',
      React.createElement(LiveCouponsSection, {
        coupons: hostileCoupons,
        initialCopiedId: 'good-1\u0000\uD800',
      })
    );
    assert.equal(html.includes('GOOD1'), true);
    assert.equal(html.includes('text-[12px] text-fg-secondary'), true);
    assert.equal(
      html.includes('rel="noopener noreferrer nofollow sponsored"'),
      true
    );

    const emptyHtml = renderWithIntl(
      'en',
      React.createElement(LiveCouponsSection, {
        coupons: null as unknown as readonly LiveCouponItem[],
      })
    );
    assert.equal(emptyHtml, '');
  });

  it('enforces required lifecycle, timeout, try/catch, contrast, link, and typography source guards', () => {
    const src = readFileSync(LIVE_COUPONS_PATH, 'utf8');

    assert.equal(src.includes('mountedRef'), true);
    assert.equal(src.includes('copySeqRef'), true);
    assert.equal(src.includes('copyInFlightRef'), true);
    assert.equal(
      src.includes(
        'if (controller.copyInFlightRef.current > 0) return undefined;'
      ),
      true
    );
    assert.equal(src.includes('CLIPBOARD_WRITE_TIMEOUT_MS = 5_000'), true);
    assert.equal(src.includes('effectiveSelectedDomain'), true);
    assert.equal(src.includes('normalizeLiveCouponsList'), true);
    assert.equal(src.includes('resolveEffectiveCouponDomain'), true);
    assert.equal(src.includes('writeCouponCodeToClipboardWithTimeout'), true);
    assert.equal(src.includes('isPlainRecord'), true);
    assert.equal(src.includes('readSafeOwnProp'), true);
    assert.equal(src.includes('safeExternalHttpUrl'), true);
    assert.equal(src.includes('text-[12px] text-fg-secondary'), true);
    assert.equal(src.includes('text-fg-muted'), false);
    assert.equal(src.includes('rate-eyebrow'), false);
    assert.equal(src.includes('couponsEyebrow'), false);
    const facadeSrc = readFileSync(
      join(HERE, '..', 'LiveCouponsSsrFacade.tsx'),
      'utf8'
    );
    assert.equal(facadeSrc.includes('rate-eyebrow'), false);
    assert.equal(facadeSrc.includes('couponsEyebrow'), false);
    assert.equal(
      src.includes('rel="noopener noreferrer nofollow sponsored"'),
      true
    );
    assert.match(src, /try\s*\{\s*onStatusMessageChange\(statusAnnouncement\)/);
    assert.match(src, /finally\s*\{\s*if\s*\(timerId !== null\)/);
    assert.equal(/\/10\b/.test(src), false, 'must not contain /10 scores');
    assert.equal(
      /[\u2014\u2013]|&[mn]dash;/i.test(src),
      false,
      'must not contain em-dashes or en-dashes'
    );
  });
});
