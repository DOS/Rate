import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import { pickClientMessages } from '../../../lib/client-messages';
import MerchantShareAuditButton, {
  CLIPBOARD_WRITE_TIMEOUT_MS,
  COPIED_MD_RESET_DELAY_MS,
  COPIED_URL_RESET_DELAY_MS,
  OBJECT_URL_REVOKE_DELAY_MS,
  createDeferredObjectUrlRevoker,
  createMerchantAuditTranslatorCache,
  createRetryableMerchantAuditExportLoader,
  normalizeMerchantShareAuditLabels,
  readSafeClipboard,
  readSafeRuntimeProfileUrl,
  runGuardedAuditCopy,
  serializeMerchantAuditJson,
  triggerBlobDownload,
  writeLazyTextToClipboard,
  writeSyncTextToClipboard,
  type ClipboardWriteLike,
  type DownloadAnchorLike,
  type DownloadDocumentLike,
  type GuardedAuditCopyController,
  type MerchantAuditLocaleModuleLike,
  type MerchantShareAuditButtonProps,
  type MerchantShareAuditLabelsTuple,
} from '../MerchantShareAuditButton';
import * as merchantAuditExportModule from '../merchant-audit-export';
import { merchantAuditMessages as enAuditMessages } from '../merchant-audit-locale-en';
import { merchantAuditMessages as viAuditMessages } from '../merchant-audit-locale-vi';

const HERE = dirname(fileURLToPath(import.meta.url));
const BUTTON_PATH = join(HERE, '..', 'MerchantShareAuditButton.tsx');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const BASE_PROPS: MerchantShareAuditButtonProps = {
  merchantName: 'Alpha Mobile',
  platform: 'shopee',
  platformShopId: 'alpha-1',
  isOfficial: true,
  trustScore: 88,
  trustLevelLabel: 'High trust',
  dosafeRiskScore: 5,
  reviewSeedingRiskScore: 10,
  authenticReviews: 90,
  totalReviews: 100,
  flaggedReviews: 10,
  productCount: 42,
  locale: 'en',
};

const VALID_LABELS: MerchantShareAuditLabelsTuple = [
  'Copy Markdown audit',
  'Copy Markdown',
  'Copied Markdown',
  'Copy URL',
  'Copy link',
  'Copied link',
];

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

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

async function withMockedGlobal<T>(
  key: 'navigator' | 'window' | 'ClipboardItem',
  descriptor: PropertyDescriptor | undefined,
  run: () => Promise<T> | T
): Promise<T> {
  const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, key);
  const origDesc = hadOwn
    ? Object.getOwnPropertyDescriptor(globalThis, key)
    : undefined;
  try {
    if (descriptor === undefined) {
      Object.defineProperty(globalThis, key, {
        value: undefined,
        configurable: true,
        writable: true,
      });
    } else {
      Object.defineProperty(globalThis, key, {
        ...descriptor,
        configurable: true,
      });
    }
    return await run();
  } finally {
    if (origDesc) {
      Object.defineProperty(globalThis, key, origDesc);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

describe('MerchantShareAuditButton Wave 161 sparse labels validation (DOS/Rate#5546)', () => {
  it('rejects sparse arrays, polluted Array.prototype holes, invalid lengths, hostile getters, and non-strings', () => {
    // Classic sparse-array bypass: new Array(6).every(...) === true
    const fullSparse = new Array<string>(6);
    assert.equal(normalizeMerchantShareAuditLabels(fullSparse), null);

    // Partial sparse array with polluted Array.prototype[2]
    const partialSparse: unknown[] = ['a', 'b', 'c', 'd', 'e', 'f'];
    delete partialSparse[2];
    Object.defineProperty(Array.prototype, '2', {
      configurable: true,
      get() {
        return 'polluted-label';
      },
    });
    try {
      assert.equal(normalizeMerchantShareAuditLabels(partialSparse), null);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['2'];
    }

    // Wrong lengths, non-arrays, blank strings, non-strings
    for (const invalid of [
      null,
      undefined,
      'not-an-array',
      { 0: 'a', 1: 'b', 2: 'c', 3: 'd', 4: 'e', 5: 'f', length: 6 },
      [],
      ['a', 'b', 'c', 'd', 'e'],
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      ['a', 'b', '   ', 'd', 'e', 'f'],
      ['a', 'b', '', 'd', 'e', 'f'],
      ['a', 'b', 123, 'd', 'e', 'f'],
      makeRevokedProxy([...VALID_LABELS]),
    ]) {
      assert.equal(normalizeMerchantShareAuditLabels(invalid), null);
    }

    // Throwing index getter and throwing length getter
    const throwingIdx = [...VALID_LABELS];
    Object.defineProperty(throwingIdx, 3, {
      configurable: true,
      get() {
        throw new Error('hostile index getter');
      },
    });
    assert.equal(normalizeMerchantShareAuditLabels(throwingIdx), null);

    const throwingLen = new Proxy([...VALID_LABELS], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('hostile length');
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.equal(normalizeMerchantShareAuditLabels(throwingLen), null);

    // Valid tuple returns a fresh snapshot immune to subsequent caller mutation
    let getterReads = 0;
    const mutable = [...VALID_LABELS];
    Object.defineProperty(mutable, 0, {
      enumerable: true,
      configurable: true,
      get() {
        getterReads += 1;
        return 'Copy Markdown audit';
      },
    });
    const normalized = normalizeMerchantShareAuditLabels(mutable);
    assert.deepEqual(normalized, VALID_LABELS);
    assert.equal(getterReads, 1);
    mutable[1] = 'Mutated';
    assert.equal(normalized?.[1], 'Copy Markdown');
  });

  it('falls back to NextIntlClientProvider translations when sparse labels are passed to MerchantShareAuditButton', () => {
    const sparseLabels = new Array<string>(
      6
    ) as unknown as MerchantShareAuditLabelsTuple;

    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: pickClientMessages(
            enMessages as unknown as Record<string, unknown>,
            'merchants'
          ),
        },
        React.createElement(MerchantShareAuditButton, {
          ...BASE_PROPS,
          labels: sparseLabels,
        })
      )
    );

    assert.ok(html.includes(enMessages.merchants.shareCopyMd));
    assert.ok(html.includes(enMessages.merchants.shareCopyUrl));

    // Valid 6-tuple renders without needing NextIntlClientProvider
    const leanHtml = renderToStaticMarkup(
      React.createElement(MerchantShareAuditButton, {
        ...BASE_PROPS,
        labels: VALID_LABELS,
      })
    );
    assert.ok(leanHtml.includes('Copy Markdown'));
    assert.ok(leanHtml.includes('Copy link'));
  });
});

describe('MerchantShareAuditButton Wave 161 clipboard hardening (DOS/Rate#5546)', () => {
  it('exposes expected default timeout and timer constants', () => {
    assert.equal(CLIPBOARD_WRITE_TIMEOUT_MS, 5_000);
    assert.equal(COPIED_MD_RESET_DELAY_MS, 2_200);
    assert.equal(COPIED_URL_RESET_DELAY_MS, 2_000);
    assert.equal(OBJECT_URL_REVOKE_DELAY_MS, 1_000);
  });

  it('avoids unhandledRejection when clipboard.write rejects and writeText is absent or non-function', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => {
      unhandled.push(err);
    };
    process.on('unhandledRejection', onUnhandled);

    class MockClipboardItem {
      readonly items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }

    try {
      await withMockedGlobal(
        'ClipboardItem',
        { value: MockClipboardItem, writable: true },
        async () => {
          // 1. clipboard.write rejects, writeText is undefined, textPromise rejects later
          const lateFail1 = deferred<string>();
          const ok1 = await writeLazyTextToClipboard(
            {
              write: () => Promise.reject(new Error('NotAllowedError')),
            },
            lateFail1.promise,
            200
          );
          assert.equal(ok1, false);
          lateFail1.reject(new Error('chunk load failed'));
          await waitMs(15);

          // 2. clipboard.write rejects, writeText is a non-function truthy value
          const lateFail2 = deferred<string>();
          const ok2 = await writeLazyTextToClipboard(
            {
              write: () => Promise.reject(new Error('NotAllowedError')),
              writeText:
                'not-a-function' as unknown as ClipboardWriteLike['writeText'],
            },
            lateFail2.promise,
            200
          );
          assert.equal(ok2, false);
          lateFail2.reject(new Error('late failure with non-fn writeText'));
          await waitMs(15);

          // 3. clipboard.write throws synchronously, textPromise resolves to empty string
          const emptyText = deferred<string>();
          const ok3 = await writeLazyTextToClipboard(
            {
              write: () => {
                throw new DOMException('Denied', 'NotAllowedError');
              },
            },
            emptyText.promise,
            200
          );
          assert.equal(ok3, false);
          emptyText.resolve('');
          await waitMs(15);

          // 4. clipboard.write rejects -> falls back to typeof writeText === 'function' with preserved `this`
          const written: string[] = [];
          const clipboardWithThis: ClipboardWriteLike & { tag: string } = {
            tag: 'clip-this',
            write() {
              return Promise.reject(new Error('ClipboardItem unsupported'));
            },
            writeText(this: { tag?: string }, text: string) {
              assert.equal(this.tag, 'clip-this');
              written.push(text);
              return Promise.resolve();
            },
          };
          const ok4 = await writeLazyTextToClipboard(
            clipboardWithThis,
            Promise.resolve('# Audit Markdown'),
            200
          );
          assert.equal(ok4, true);
          assert.deepEqual(written, ['# Audit Markdown']);
        }
      );

      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('invokes clipboard.write synchronously on the call turn to preserve Safari transient user activation', async () => {
    let writeCalledSync = false;
    let receivedThisTag = '';

    class MockClipboardItem {
      readonly items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }

    await withMockedGlobal(
      'ClipboardItem',
      { value: MockClipboardItem, writable: true },
      async () => {
        const clip: ClipboardWriteLike & { tag: string } = {
          tag: 'safari-clip',
          write(this: { tag?: string }, items) {
            writeCalledSync = true;
            receivedThisTag = this.tag ?? '';
            const first = items[0] as unknown as MockClipboardItem;
            return Promise.resolve(first.items['text/plain']).then(() => {});
          },
        };
        const p = writeLazyTextToClipboard(
          clip,
          Promise.resolve('hello audit'),
          200
        );
        assert.equal(writeCalledSync, true);
        assert.equal(receivedThisTag, 'safari-clip');
        assert.equal(await p, true);
      }
    );
  });

  it('enforces bounded timeouts across hung clipboard.write, textPromise, and writeText without unhandledRejection or leaked timers', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => {
      unhandled.push(err);
    };
    process.on('unhandledRejection', onUnhandled);

    class MockClipboardItem {
      constructor(_items: Record<string, Blob | Promise<Blob>>) {}
    }

    try {
      await withMockedGlobal(
        'ClipboardItem',
        { value: MockClipboardItem, writable: true },
        async () => {
          // 1. Hung clipboard.write times out and does NOT fall back to writeText
          const hungWrite = deferred<void>();
          let fallbackCalled = false;
          const okWriteTimeout = await writeLazyTextToClipboard(
            {
              write: () => hungWrite.promise,
              writeText: () => {
                fallbackCalled = true;
                return Promise.resolve();
              },
            },
            Promise.resolve('markdown'),
            25
          );
          assert.equal(okWriteTimeout, false);
          assert.equal(fallbackCalled, false);
          hungWrite.reject(new Error('late write rejection'));
          await waitMs(15);

          // 2. Hung textPromise times out in writeText path
          const hungText = deferred<string>();
          const okTextTimeout = await writeLazyTextToClipboard(
            {
              writeText: () => Promise.resolve(),
            },
            hungText.promise,
            25
          );
          assert.equal(okTextTimeout, false);
          hungText.reject(new Error('late text rejection'));
          await waitMs(15);

          // 3. Hung writeText times out
          const hungWriteText = deferred<void>();
          const okWriteTextTimeout = await writeLazyTextToClipboard(
            {
              writeText: () => hungWriteText.promise,
            },
            Promise.resolve('ready text'),
            25
          );
          assert.equal(okWriteTextTimeout, false);
          hungWriteText.reject(new Error('late writeText rejection'));
          await waitMs(15);

          // 4. Hung writeSyncTextToClipboard times out
          const hungSync = deferred<void>();
          const okSyncTimeout = await writeSyncTextToClipboard(
            {
              writeText: () => hungSync.promise,
            },
            'sync text',
            25
          );
          assert.equal(okSyncTimeout, false);
          hungSync.reject(new Error('late sync rejection'));
          await waitMs(15);
        }
      );

      // 5. Fast resolve clears its timeout timer cleanly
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
        const okSync = await writeSyncTextToClipboard(
          { writeText: () => Promise.resolve() },
          'fast',
          200
        );
        assert.equal(okSync, true);
        assert.equal(created, 1);
        assert.equal(cleared, 1);
      } finally {
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      }

      // 6. Throwing clipboard.write getter still allows clipboard.writeText to succeed
      const hostileWriteGetter = {} as Record<string, unknown>;
      Object.defineProperty(hostileWriteGetter, 'write', {
        get() {
          throw new DOMException('Blocked', 'SecurityError');
        },
      });
      hostileWriteGetter.writeText = () => Promise.resolve();
      const okFallbackFromGetter = await writeLazyTextToClipboard(
        hostileWriteGetter as ClipboardWriteLike,
        Promise.resolve('text'),
        200
      );
      assert.equal(okFallbackFromGetter, true);

      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('MerchantShareAuditButton Wave 161 loader and Map translator cache hardening (DOS/Rate#5546)', () => {
  it('guards sync throws and non-object/malformed module objects in createRetryableMerchantAuditExportLoader', async () => {
    let attempt = 0;
    const loader = createRetryableMerchantAuditExportLoader(() => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('SyncChunkError');
      }
      if (attempt === 2) {
        return Promise.resolve(
          null as unknown as typeof merchantAuditExportModule
        );
      }
      if (attempt === 3) {
        return Promise.resolve(
          'not-an-object' as unknown as typeof merchantAuditExportModule
        );
      }
      if (attempt === 4) {
        return Promise.resolve(
          [] as unknown as typeof merchantAuditExportModule
        );
      }
      if (attempt === 5) {
        return Promise.resolve(
          {} as unknown as typeof merchantAuditExportModule
        );
      }
      if (attempt === 6) {
        const throwingMod = Object.defineProperty(
          {},
          'createMerchantAuditTranslator',
          {
            get() {
              throw new Error('hostile module getter');
            },
          }
        );
        return Promise.resolve(
          throwingMod as unknown as typeof merchantAuditExportModule
        );
      }
      if (attempt === 7) {
        return Promise.resolve(
          makeRevokedProxy({ ...merchantAuditExportModule })
        );
      }
      return Promise.resolve(merchantAuditExportModule);
    });

    await assert.rejects(() => loader.load(), /SyncChunkError/);
    assert.equal(loader.getCached(), null);

    for (let i = 2; i <= 6; i += 1) {
      await assert.rejects(
        () => loader.load(),
        /Invalid merchant audit export module/
      );
      assert.equal(loader.getCached(), null);
    }

    await assert.rejects(() => loader.load(), TypeError);
    assert.equal(loader.getCached(), null);

    // Retry recovers cleanly once valid module is returned
    const resolved = await loader.load();
    assert.equal(resolved, merchantAuditExportModule);
    assert.equal(loader.getCached(), merchantAuditExportModule);
    assert.equal(attempt, 8);

    // Invalid non-function importer returns rejected promise
    const badLoader = createRetryableMerchantAuditExportLoader(
      null as unknown as () => Promise<typeof merchantAuditExportModule>
    );
    await assert.rejects(() => badLoader.load(), /Invalid merchant audit/);
  });

  it('uses Map for translator cache with identity-checked .finally cleanup and prototype pollution immunity', async () => {
    // Pollute Object.prototype to prove Map is immune
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, 'en', {
      value: () => 'polluted',
      configurable: true,
      writable: true,
    });

    try {
      const exportLoader = createRetryableMerchantAuditExportLoader(() =>
        Promise.resolve(merchantAuditExportModule)
      );
      let loadCalls = 0;
      const staleDeferred = deferred<MerchantAuditLocaleModuleLike>();
      const freshDeferred = deferred<MerchantAuditLocaleModuleLike>();

      const cache = createMerchantAuditTranslatorCache(
        exportLoader,
        (locale) => {
          loadCalls += 1;
          if (loadCalls === 1) return staleDeferred.promise;
          if (loadCalls === 2) return freshDeferred.promise;
          return Promise.resolve({
            merchantAuditMessages:
              locale === 'en' ? enAuditMessages : viAuditMessages,
          });
        }
      );

      assert.equal(cache.getCached('en'), null);

      // Start stale load, then reset, then start fresh load for the same locale
      const stalePromise = cache.load('en');
      assert.equal(cache.getInflightSize(), 1);
      cache.reset();
      assert.equal(cache.getInflightSize(), 0);

      const freshPromise = cache.load('en');
      assert.equal(cache.getInflightSize(), 1);

      // Deduplication check while fresh is in flight
      assert.equal(cache.load('en'), freshPromise);
      assert.equal(loadCalls, 2);

      // Stale rejects -> identity-checked .finally must NOT delete fresh inflight
      staleDeferred.reject(new Error('stale locale chunk failed'));
      await assert.rejects(() => stalePromise, /stale locale chunk failed/);
      assert.equal(cache.getInflightSize(), 1);
      assert.equal(cache.load('en'), freshPromise);

      // Fresh resolves -> cached and inflight cleaned up
      freshDeferred.resolve({ merchantAuditMessages: enAuditMessages });
      const translator = await freshPromise;
      assert.equal(typeof translator, 'function');
      assert.equal(cache.getCached('en'), translator);
      assert.equal(cache.getInflightSize(), 0);

      // Stale resolution after reset must NOT clobber cached translator or fresh inflight
      const staleResolveDef = deferred<MerchantAuditLocaleModuleLike>();
      const freshResolveDef = deferred<MerchantAuditLocaleModuleLike>();
      let seq = 0;
      const raceCache = createMerchantAuditTranslatorCache(exportLoader, () => {
        seq += 1;
        return seq === 1 ? staleResolveDef.promise : freshResolveDef.promise;
      });
      const pStale = raceCache.load('vi');
      raceCache.reset();
      const pFresh = raceCache.load('vi');

      staleResolveDef.resolve({
        merchantAuditMessages: { mdHeading: 'STALE' },
      });
      await pStale;
      assert.equal(raceCache.getCached('vi'), null);
      assert.equal(raceCache.getInflightSize(), 1);
      assert.equal(raceCache.load('vi'), pFresh);

      freshResolveDef.resolve({ merchantAuditMessages: viAuditMessages });
      const freshFn = await pFresh;
      assert.equal(raceCache.getCached('vi'), freshFn);
      assert.equal(raceCache.getInflightSize(), 0);

      // Sync throw and malformed locale module reject cleanly without poisoning cache
      let badAttempt = 0;
      const guardedCache = createMerchantAuditTranslatorCache(
        exportLoader,
        () => {
          badAttempt += 1;
          if (badAttempt === 1) throw new Error('SyncLocaleThrow');
          if (badAttempt === 2) {
            return Promise.resolve(
              null as unknown as MerchantAuditLocaleModuleLike
            );
          }
          if (badAttempt === 3) {
            return Promise.resolve({
              merchantAuditMessages: null as unknown as Record<string, string>,
            });
          }
          return Promise.resolve({ merchantAuditMessages: enAuditMessages });
        }
      );

      await assert.rejects(() => guardedCache.load('en'), /SyncLocaleThrow/);
      assert.equal(guardedCache.getInflightSize(), 0);
      await assert.rejects(
        () => guardedCache.load('en'),
        /Invalid merchant audit locale module/
      );
      await assert.rejects(
        () => guardedCache.load('en'),
        /Invalid merchant audit locale module/
      );
      const recovered = await guardedCache.load('en');
      assert.equal(typeof recovered, 'function');
      assert.equal(guardedCache.getCached('en'), recovered);
    } finally {
      delete proto.en;
    }
  });
});

describe('MerchantShareAuditButton Wave 161 copy races, globals, JSON, and export timers (DOS/Rate#5546)', () => {
  it('guards navigator.clipboard and window.location throws cleanly', async () => {
    // 1. navigator.clipboard getter throws SecurityError
    await withMockedGlobal(
      'navigator',
      {
        value: Object.defineProperty({}, 'clipboard', {
          get() {
            throw new DOMException('Clipboard blocked', 'SecurityError');
          },
        }),
      },
      () => {
        assert.equal(readSafeClipboard(), null);
      }
    );

    // 2. globalThis.navigator getter itself throws
    await withMockedGlobal(
      'navigator',
      {
        get() {
          throw new DOMException('Navigator restricted', 'SecurityError');
        },
      },
      () => {
        assert.equal(readSafeClipboard(), null);
      }
    );

    // 3. window.location getter throws SecurityError
    await withMockedGlobal(
      'window',
      {
        value: Object.defineProperty({}, 'location', {
          get() {
            throw new DOMException('Location restricted', 'SecurityError');
          },
        }),
      },
      () => {
        assert.equal(readSafeRuntimeProfileUrl(), null);
      }
    );

    // 4. globalThis.window getter itself throws
    await withMockedGlobal(
      'window',
      {
        get() {
          throw new DOMException('Window restricted', 'SecurityError');
        },
      },
      () => {
        assert.equal(readSafeRuntimeProfileUrl(), null);
      }
    );

    // 5. Throwing origin/pathname getters, opaque 'null' origin, and normal URL
    assert.equal(
      readSafeRuntimeProfileUrl({
        location: Object.defineProperty({}, 'origin', {
          get() {
            throw new Error('origin denied');
          },
        }),
      }),
      null
    );
    assert.equal(
      readSafeRuntimeProfileUrl({
        location: { origin: 'null', pathname: '/merchants/shop-1' },
      }),
      '/merchants/shop-1'
    );
    assert.equal(
      readSafeRuntimeProfileUrl({
        location: { origin: 'https://rate.vn', pathname: '/merchants/shop-1' },
      }),
      'https://rate.vn/merchants/shop-1'
    );
  });

  it('prevents async copy sequence races and aborts updates after unmount', async () => {
    let copied = false;
    const history: boolean[] = [];
    const mountedRef = { current: true };
    const seqRef = { current: 0 };
    const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: null,
    };
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const controller: GuardedAuditCopyController = {
      mountedRef,
      seqRef,
      timerRef,
      setCopied: (next) => {
        copied = next;
        history.push(next);
      },
      clearTimer,
      resetDelayMs: 40,
    };

    // Older slow copy vs newer fast copy
    const slowA = deferred<boolean>();
    const fastB = deferred<boolean>();
    const pA = runGuardedAuditCopy(() => slowA.promise, controller);
    const pB = runGuardedAuditCopy(() => fastB.promise, controller);

    fastB.resolve(true);
    assert.equal(await pB, true);
    assert.equal(copied, true);
    const timerB = timerRef.current;
    assert.notEqual(timerB, null);

    // Stale A resolves false / throws -> must NOT touch copied or timerB
    slowA.resolve(false);
    assert.equal(await pA, false);
    assert.equal(copied, true);
    assert.equal(timerRef.current, timerB);

    await waitMs(65);
    assert.equal(copied, false);
    assert.equal(timerRef.current, null);

    // Unmount mid-flight aborts state update and timer creation
    const midFlight = deferred<boolean>();
    const pMid = runGuardedAuditCopy(() => midFlight.promise, controller);
    mountedRef.current = false;
    seqRef.current += 1;
    clearTimer();
    const lenBefore = history.length;
    midFlight.resolve(true);
    assert.equal(await pMid, false);
    assert.equal(history.length, lenBefore);
    assert.equal(timerRef.current, null);
  });

  it('guards JSON.stringify non-string outputs and circular/BigInt throws', () => {
    assert.equal(serializeMerchantAuditJson(undefined), null);
    assert.equal(
      serializeMerchantAuditJson(() => 'fn'),
      null
    );
    assert.equal(serializeMerchantAuditJson(Symbol('s')), null);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(serializeMerchantAuditJson(circular), null);
    assert.equal(serializeMerchantAuditJson({ count: BigInt(1) }), null);
    assert.equal(
      serializeMerchantAuditJson({
        toJSON() {
          throw new Error('toJSON exploded');
        },
      }),
      null
    );

    const valid = serializeMerchantAuditJson({ ok: true, count: 3 });
    assert.equal(typeof valid, 'string');
    assert.deepEqual(JSON.parse(valid!), { ok: true, count: 3 });
  });

  it('removes <a> even when a.click() throws and defers URL.revokeObjectURL via a tracked unmount-cleaned timer', async () => {
    const makeMockDom = (opts?: {
      throwOnClick?: boolean;
      throwOnAppend?: boolean;
      throwOnRemove?: boolean;
    }) => {
      const attached = new Set<DownloadAnchorLike>();
      let clickCalls = 0;
      let removeCalls = 0;
      const doc: DownloadDocumentLike = {
        createElement: () => {
          const anchor: DownloadAnchorLike = {
            href: '',
            download: '',
            click: () => {
              clickCalls += 1;
              if (opts?.throwOnClick) {
                throw new Error('click blocked');
              }
            },
            remove: () => {
              removeCalls += 1;
              attached.delete(anchor);
              if (opts?.throwOnRemove) {
                throw new Error('remove failed');
              }
            },
          };
          return anchor;
        },
        body: {
          appendChild: (node) => {
            if (opts?.throwOnAppend) {
              throw new Error('append failed');
            }
            attached.add(node);
            return node;
          },
        },
      };
      return {
        doc,
        getAttachedCount: () => attached.size,
        getClickCalls: () => clickCalls,
        getRemoveCalls: () => removeCalls,
      };
    };

    // 1. Happy path defers URL.revokeObjectURL via tracked timer (not same tick)
    const revoked1: string[] = [];
    const revoker1 = createDeferredObjectUrlRevoker({
      delayMs: 30,
      revokeObjectURL: (u) => revoked1.push(u),
    });
    const dom1 = makeMockDom();
    const ok1 = triggerBlobDownload(
      new Blob(['a,b'], { type: 'text/csv' }),
      'audit.csv',
      {
        document: dom1.doc,
        createObjectURL: () => 'blob:merchant-csv-1',
        revokeObjectURL: (u) => revoked1.push(u),
        revoker: revoker1,
      }
    );
    assert.equal(ok1, true);
    assert.equal(dom1.getClickCalls(), 1);
    assert.equal(dom1.getRemoveCalls(), 1);
    assert.equal(dom1.getAttachedCount(), 0);
    assert.deepEqual(revoked1, []);
    assert.equal(revoker1.pendingCount(), 1);

    await waitMs(55);
    assert.deepEqual(revoked1, ['blob:merchant-csv-1']);
    assert.equal(revoker1.pendingCount(), 0);

    // 2. Unmount flushAll clears all pending timers and revokes immediately without double-revoke
    const revoked2: string[] = [];
    const revoker2 = createDeferredObjectUrlRevoker({
      delayMs: 200,
      revokeObjectURL: (u) => revoked2.push(u),
    });
    const dom2 = makeMockDom();
    let seq = 0;
    for (const file of ['one.csv', 'two.json']) {
      seq += 1;
      assert.equal(
        triggerBlobDownload(new Blob([file]), file, {
          document: dom2.doc,
          createObjectURL: () => `blob:merchant-${seq}`,
          revokeObjectURL: (u) => revoked2.push(u),
          revoker: revoker2,
        }),
        true
      );
    }
    assert.equal(revoker2.pendingCount(), 2);
    assert.deepEqual(revoked2, []);

    revoker2.flushAll();
    assert.equal(revoker2.pendingCount(), 0);
    assert.deepEqual(revoked2, ['blob:merchant-1', 'blob:merchant-2']);

    await waitMs(230);
    assert.deepEqual(revoked2, ['blob:merchant-1', 'blob:merchant-2']);

    // 3. When a.click() throws, <a> is still removed and objectUrl is revoked immediately
    const revoked3: string[] = [];
    const revoker3 = createDeferredObjectUrlRevoker({
      delayMs: 200,
      revokeObjectURL: (u) => revoked3.push(u),
    });
    const dom3 = makeMockDom({ throwOnClick: true });
    const ok3 = triggerBlobDownload(new Blob(['{}']), 'audit.json', {
      document: dom3.doc,
      createObjectURL: () => 'blob:click-failed',
      revokeObjectURL: (u) => revoked3.push(u),
      revoker: revoker3,
    });
    assert.equal(ok3, false);
    assert.equal(dom3.getClickCalls(), 1);
    assert.equal(dom3.getRemoveCalls(), 1);
    assert.equal(dom3.getAttachedCount(), 0);
    assert.deepEqual(revoked3, ['blob:click-failed']);
    assert.equal(revoker3.pendingCount(), 0);

    // 4. Even when both a.click() and a.remove() throw, objectUrl is still revoked
    const revoked4: string[] = [];
    const dom4 = makeMockDom({ throwOnClick: true, throwOnRemove: true });
    assert.equal(
      triggerBlobDownload(new Blob(['{}']), 'audit.json', {
        document: dom4.doc,
        createObjectURL: () => 'blob:double-throw',
        revokeObjectURL: (u) => revoked4.push(u),
      }),
      false
    );
    assert.deepEqual(revoked4, ['blob:double-throw']);

    // 5. Synchronous setTimeout inside revoker does not leave stale map entry or throw TDZ
    const origSetTimeout = globalThis.setTimeout;
    const revokedSync: string[] = [];
    globalThis.setTimeout = ((fn: () => void) => {
      fn();
      return 999 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      const syncRevoker = createDeferredObjectUrlRevoker({
        delayMs: 50,
        revokeObjectURL: (u) => revokedSync.push(u),
      });
      syncRevoker.schedule('blob:sync-timer');
      assert.deepEqual(revokedSync, ['blob:sync-timer']);
      assert.equal(syncRevoker.pendingCount(), 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // 6. Throwing setTimeout falls back to immediate revokeObjectURL
    const revokedFallback: string[] = [];
    globalThis.setTimeout = (() => {
      throw new Error('timers disabled');
    }) as unknown as typeof setTimeout;
    try {
      const throwRevoker = createDeferredObjectUrlRevoker({
        delayMs: 50,
        revokeObjectURL: (u) => revokedFallback.push(u),
      });
      throwRevoker.schedule('blob:timer-threw');
      assert.deepEqual(revokedFallback, ['blob:timer-threw']);
      assert.equal(throwRevoker.pendingCount(), 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('uses Map for translator caches and preserves zero em/en-dashes and zero ten-point rating strings', () => {
    const src = readFileSync(BUTTON_PATH, 'utf8');
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.match(src, /cachedTranslators\s*=\s*new Map</);
    assert.match(src, /inflightTranslators\s*=\s*new Map</);
    assert.match(src, /inflightTranslators\.get\(locale\)\s*===\s*pending/);
    assert.doesNotMatch(src, /handleDownloadMerchantCsv/);
    assert.doesNotMatch(src, /handleDownloadMerchantJson/);
    assert.doesNotMatch(src, /merchant-export-csv-btn/);
    assert.doesNotMatch(src, /merchant-export-json-btn/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(selfSrc), false);
  });
});
