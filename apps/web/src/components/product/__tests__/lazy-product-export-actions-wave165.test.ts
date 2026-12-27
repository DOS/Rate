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
import type { RadarSignal } from '@/lib/deal-radar-format';
import {
  LAZY_CLIPBOARD_WRITE_TIMEOUT_MS,
  LAZY_OBJECT_URL_REVOKE_DELAY_MS,
  LazyProductShareAuditButton,
  LazyProductSpecsExportToolbar,
  SHARE_COPIED_MD_RESET_DELAY_MS,
  SHARE_COPIED_URL_RESET_DELAY_MS,
  SPECS_COPIED_MD_RESET_DELAY_MS,
  createDeferredObjectUrlRevoker,
  createValidatedModuleLoader,
  normalizeLazyExportCurrency,
  parseSafeExportDownloadUrl,
  readSafeLazyClipboard,
  readSafeLazyWindowLocation,
  resolveSafeCopyLinkUrl,
  runGuardedLazyCopy,
  runGuardedLazyDownload,
  safeInvokeClose,
  sanitizeExportFilename,
  sanitizeLazyExportRadarSignal,
  serializeLazyExportJson,
  triggerAnchorDownload,
  triggerTextDownload,
  validateShareAuditModules,
  validateSpecsExportModules,
  writeLazyTextToClipboardWithTimeout,
  type GuardedLazyCopyController,
  type LazyClipboardWriteLike,
  type LazyDownloadAnchorLike,
  type LazyDownloadDocumentLike,
} from '../LazyProductExportActions';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'LazyProductExportActions.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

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

function makeThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`hostile getter: ${key}`);
      },
    });
  }
  return obj;
}

function createMockAnchor(options?: {
  readonly onClick?: () => void;
  readonly onRemove?: () => void;
  readonly omitRemove?: boolean;
  readonly useParentNodeRemoveChild?: boolean;
  readonly throwingStyle?: boolean;
}): {
  readonly anchor: LazyDownloadAnchorLike;
  readonly state: {
    clicked: number;
    removed: number;
    parentRemoved: number;
  };
} {
  const state = { clicked: 0, removed: 0, parentRemoved: 0 };
  const anchor: LazyDownloadAnchorLike = {
    href: '',
    download: '',
    rel: '',
    style: options?.throwingStyle ? undefined : {},
    parentNode: options?.useParentNodeRemoveChild
      ? {
          removeChild: () => {
            state.parentRemoved += 1;
          },
        }
      : null,
    click: () => {
      state.clicked += 1;
      options?.onClick?.();
    },
    ...(options?.omitRemove
      ? {}
      : {
          remove: () => {
            state.removed += 1;
            options?.onRemove?.();
          },
        }),
  };
  if (options?.throwingStyle) {
    Object.defineProperty(anchor, 'style', {
      get() {
        throw new Error('hostile style getter');
      },
    });
  }
  return { anchor, state };
}

function createMockDocument(
  anchor: LazyDownloadAnchorLike,
  options?: {
    readonly onAppend?: (node: LazyDownloadAnchorLike) => void;
    readonly onBodyRemoveChild?: (node: LazyDownloadAnchorLike) => void;
  }
): {
  readonly doc: LazyDownloadDocumentLike;
  readonly state: { appended: number; bodyRemoved: number };
} {
  const state = { appended: 0, bodyRemoved: 0 };
  const doc: LazyDownloadDocumentLike = {
    createElement: (tag: 'a') => {
      assert.equal(tag, 'a');
      return anchor;
    },
    body: {
      appendChild: (node) => {
        state.appended += 1;
        options?.onAppend?.(node);
        return node;
      },
      removeChild: (node) => {
        state.bodyRemoved += 1;
        options?.onBodyRemoveChild?.(node);
        return node;
      },
    },
  };
  return { doc, state };
}

function createCopyController(resetDelayMs = 30): {
  readonly controller: GuardedLazyCopyController;
  readonly history: boolean[];
  readonly clearCalls: { count: number };
} {
  const history: boolean[] = [];
  const clearCalls = { count: 0 };
  const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
    current: null,
  };
  const clearTimer = () => {
    clearCalls.count += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const controller: GuardedLazyCopyController = {
    mountedRef: { current: true },
    seqRef: { current: 0 },
    timerRef,
    setCopied: (val) => {
      history.push(val);
    },
    clearTimer,
    resetDelayMs,
  };
  return { controller, history, clearCalls };
}

describe('LazyProductExportActions Wave 165 filename, URL, and download hardening (DOS/Rate#5597)', () => {
  it('exports expected bounded timeout and delay constants', () => {
    assert.equal(LAZY_CLIPBOARD_WRITE_TIMEOUT_MS, 5_000);
    assert.equal(LAZY_OBJECT_URL_REVOKE_DELAY_MS, 1_000);
    assert.equal(SPECS_COPIED_MD_RESET_DELAY_MS, 2_500);
    assert.equal(SHARE_COPIED_MD_RESET_DELAY_MS, 2_200);
    assert.equal(SHARE_COPIED_URL_RESET_DELAY_MS, 2_000);
  });

  it('sanitizeExportFilename strips control chars, path separators, traversal, lone surrogates, and bounds length', () => {
    assert.equal(
      sanitizeExportFilename('rate-specs-iphone-16-pro.csv'),
      'rate-specs-iphone-16-pro.csv'
    );
    assert.equal(
      sanitizeExportFilename('rate-truth-card-iphone-16-4x5.png'),
      'rate-truth-card-iphone-16-4x5.png'
    );
    assert.equal(
      sanitizeExportFilename('../../etc/passwd\r\n\u0000.csv'),
      'etc-passwd.csv'
    );
    assert.equal(
      sanitizeExportFilename('a\\b/c:d*e?f"g<h>i|j.json'),
      'a-b-c-d-e-f-g-h-i-j.json'
    );
    assert.equal(
      sanitizeExportFilename(`rate-\uD800bad\uDC00-specs.csv`),
      'rate-bad-specs.csv'
    );
    assert.equal(sanitizeExportFilename('...', 'fallback.csv'), 'fallback.csv');
    assert.equal(
      sanitizeExportFilename('\u0000\u001f///\\\\\\', 'safe.json'),
      'safe.json'
    );
    assert.equal(sanitizeExportFilename(null, 'safe.csv'), 'safe.csv');
    assert.equal(sanitizeExportFilename(123, '///'), 'rate-export.txt');

    // Long filename preserves extension and avoids splitting UTF-16 surrogate pairs
    const longStem = 'a'.repeat(200);
    const bounded = sanitizeExportFilename(`${longStem}.csv`, 'x.csv', 40);
    assert.ok(bounded.length <= 40);
    assert.ok(bounded.endsWith('.csv'));

    const emojiStem = '\uD83D\uDE80'.repeat(30);
    const boundedEmoji = sanitizeExportFilename(
      `${emojiStem}.json`,
      'x.json',
      16
    );
    assert.ok(boundedEmoji.length <= 16);
    assert.ok(boundedEmoji.endsWith('.json'));
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(boundedEmoji),
      false
    );
  });

  it('parseSafeExportDownloadUrl allows safe relative and http(s) URLs and rejects unsafe schemes or traversal', () => {
    assert.equal(
      parseSafeExportDownloadUrl(
        '/api/og/product?slug=iphone-16&format=social&download=1'
      ),
      '/api/og/product?slug=iphone-16&format=social&download=1'
    );
    assert.equal(
      parseSafeExportDownloadUrl('https://rate.vn/smartphones/iphone-16?v=256'),
      'https://rate.vn/smartphones/iphone-16?v=256'
    );

    for (const bad of [
      '',
      '   ',
      null,
      undefined,
      123,
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'blob:https://rate.vn/1234',
      '//evil.example/a.png',
      '/\\evil.example/a.png',
      '/api/og/../secret',
      '/api/og/%2e%2e/secret',
      '/api/og/%5cevil',
      'https://user:pass@rate.vn/a.png',
      '/api/og/a\r\nb',
      `/api/og/\uD800bad`,
      `/${'a'.repeat(2100)}`,
    ]) {
      assert.equal(
        parseSafeExportDownloadUrl(bad),
        null,
        `expected unsafe URL to be rejected: ${String(bad)}`
      );
    }
  });

  it('triggerTextDownload enforces feature checks, rel=noopener, display=none, sanitized filename, finally cleanup, and deferred revoke', async () => {
    const revoked: string[] = [];
    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 30,
      revokeObjectURL: (u) => revoked.push(u),
    });
    const { anchor, state: anchorState } = createMockAnchor();
    const { doc, state: docState } = createMockDocument(anchor);

    const ok = triggerTextDownload(
      '../../specs\r\n/iphone.csv',
      'a,b\n1,2',
      'text/csv;charset=utf-8;',
      {
        document: doc,
        BlobCtor: Blob,
        createObjectURL: () => 'blob:https://rate.vn/test-1',
        revoker,
      }
    );
    assert.equal(ok, true);
    assert.equal(anchor.href, 'blob:https://rate.vn/test-1');
    assert.equal(anchor.download, 'specs-iphone.csv');
    assert.equal(anchor.rel, 'noopener');
    assert.equal(anchor.style?.display, 'none');
    assert.equal(docState.appended, 1);
    assert.equal(anchorState.clicked, 1);
    assert.equal(anchorState.removed, 1);

    // Must NOT revoke synchronously while browser starts download
    assert.deepEqual(revoked, []);
    assert.equal(revoker.pendingCount(), 1);

    await waitMs(60);
    assert.deepEqual(revoked, ['blob:https://rate.vn/test-1']);
    assert.equal(revoker.pendingCount(), 0);
  });

  it('createDeferredObjectUrlRevoker flushes pending URLs immediately on unmount and survives throwing revoke/options', () => {
    const revoked: string[] = [];
    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 10_000,
      revokeObjectURL: (u) => {
        revoked.push(u);
        if (u.includes('throw')) throw new Error('revoke failed');
      },
    });
    revoker.schedule('blob:https://rate.vn/a');
    revoker.schedule('blob:https://rate.vn/throw');
    revoker.schedule('');
    assert.equal(revoker.pendingCount(), 2);

    revoker.flushAll();
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, [
      'blob:https://rate.vn/a',
      'blob:https://rate.vn/throw',
    ]);

    // Revoked Proxy options do not throw
    const safeRevoker = createDeferredObjectUrlRevoker(
      makeRevokedProxy({}) as unknown as Parameters<
        typeof createDeferredObjectUrlRevoker
      >[0]
    );
    safeRevoker.flushAll();
    assert.equal(safeRevoker.pendingCount(), 0);
  });

  it('triggerTextDownload cleans up DOM and revokes immediately if click throws or revoker.schedule throws', () => {
    const revoked: string[] = [];
    const { anchor, state } = createMockAnchor({
      onClick: () => {
        throw new Error('click blocked');
      },
      throwingStyle: true,
    });
    const { doc } = createMockDocument(anchor);
    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 5_000,
      revokeObjectURL: (u) => revoked.push(u),
    });

    const ok = triggerTextDownload('test.json', '{}', 'application/json', {
      document: doc,
      BlobCtor: Blob,
      createObjectURL: () => 'blob:https://rate.vn/click-err',
      revokeObjectURL: (u) => revoked.push(u),
      revoker,
    });
    assert.equal(ok, false);
    assert.equal(state.removed, 1);
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, ['blob:https://rate.vn/click-err']);

    // Fallback when anchor.remove is missing: uses parentNode.removeChild or body.removeChild
    const { anchor: noRemoveAnchor, state: noRemoveState } = createMockAnchor({
      omitRemove: true,
      useParentNodeRemoveChild: true,
    });
    const { doc: doc2 } = createMockDocument(noRemoveAnchor);
    const fallbackRevoked: string[] = [];
    const ok2 = triggerTextDownload('ok.csv', 'a', 'text/csv', {
      document: doc2,
      BlobCtor: Blob,
      createObjectURL: () => 'blob:https://rate.vn/fallback',
      revokeObjectURL: (u) => fallbackRevoked.push(u),
      revoker: {
        schedule: () => {
          throw new Error('schedule failed');
        },
        flushAll: () => {},
        pendingCount: () => 0,
      },
    });
    assert.equal(ok2, true);
    assert.equal(noRemoveState.parentRemoved, 1);
    assert.deepEqual(fallbackRevoked, ['blob:https://rate.vn/fallback']);
  });

  it('triggerTextDownload fails closed on missing/hostile Blob, URL.createObjectURL, document, or document.body', () => {
    const { anchor } = createMockAnchor();
    const { doc } = createMockDocument(anchor);

    assert.equal(
      triggerTextDownload('a.csv', 123 as unknown as string, 'text/csv', {
        document: doc,
        BlobCtor: Blob,
        createObjectURL: () => 'blob:ok',
      }),
      false
    );
    assert.equal(
      triggerTextDownload('a.csv', 'x', '   ', {
        document: doc,
        BlobCtor: Blob,
        createObjectURL: () => 'blob:ok',
      }),
      false
    );
    assert.equal(
      triggerTextDownload('a.csv', 'x', 'text/csv', {
        document: doc,
        BlobCtor: undefined as unknown as typeof Blob,
        createObjectURL: () => 'blob:ok',
      }),
      false
    );
    assert.equal(
      triggerTextDownload('a.csv', 'x', 'text/csv', {
        document: doc,
        BlobCtor: Blob,
        createObjectURL: undefined as unknown as (b: Blob) => string,
      }),
      false
    );
    assert.equal(
      triggerTextDownload('a.csv', 'x', 'text/csv', {
        document: { createElement: () => anchor, body: null },
        BlobCtor: Blob,
        createObjectURL: () => 'blob:ok',
      }),
      false
    );
    assert.equal(
      triggerTextDownload('a.csv', 'x', 'text/csv', {
        document: makeThrowingGetterObject([
          'createElement',
          'body',
        ]) as unknown as LazyDownloadDocumentLike,
        BlobCtor: Blob,
        createObjectURL: () => 'blob:ok',
      }),
      false
    );
    assert.equal(
      triggerTextDownload('a.csv', 'x', 'text/csv', {
        document: doc,
        BlobCtor: Blob,
        createObjectURL: () => '',
      }),
      false
    );
  });

  it('triggerAnchorDownload validates URL, sets rel/display, cleans up anchor in finally, and checks document.body', () => {
    const { anchor, state } = createMockAnchor();
    const { doc, state: docState } = createMockDocument(anchor);

    const ok = triggerAnchorDownload(
      '/api/og/product?slug=iphone-16&download=1',
      '../evil\r\n.png',
      { document: doc }
    );
    assert.equal(ok, true);
    assert.equal(anchor.href, '/api/og/product?slug=iphone-16&download=1');
    assert.equal(anchor.download, 'evil.png');
    assert.equal(anchor.rel, 'noopener');
    assert.equal(anchor.style?.display, 'none');
    assert.equal(docState.appended, 1);
    assert.equal(state.clicked, 1);
    assert.equal(state.removed, 1);

    // Unsafe URL never touches document
    const { anchor: a2, state: s2 } = createMockAnchor();
    const { doc: d2, state: ds2 } = createMockDocument(a2);
    assert.equal(
      triggerAnchorDownload('javascript:alert(1)', 'card.png', {
        document: d2,
      }),
      false
    );
    assert.equal(ds2.appended, 0);
    assert.equal(s2.clicked, 0);

    // Throwing click still removes anchor in finally
    const { anchor: a3, state: s3 } = createMockAnchor({
      onClick: () => {
        throw new Error('click blocked');
      },
    });
    const { doc: d3 } = createMockDocument(a3);
    assert.equal(
      triggerAnchorDownload('/api/og/product?slug=ok', 'card.png', {
        document: d3,
      }),
      false
    );
    assert.equal(s3.removed, 1);

    // Missing document.body fails closed
    assert.equal(
      triggerAnchorDownload('/api/og/product?slug=ok', 'card.png', {
        document: { createElement: () => anchor, body: null },
      }),
      false
    );
  });
});

describe('LazyProductExportActions Wave 165 clipboard, location, sequence, and unmount races (DOS/Rate#5597)', () => {
  it('readSafeLazyClipboard and readSafeLazyWindowLocation survive throwing getters and revoked Proxies', () => {
    const validClipboard: LazyClipboardWriteLike = {
      writeText: async () => {},
    };
    assert.equal(
      readSafeLazyClipboard({ clipboard: validClipboard }),
      validClipboard
    );
    assert.equal(readSafeLazyClipboard(null), null);
    assert.equal(
      readSafeLazyClipboard(makeThrowingGetterObject(['clipboard'])),
      null
    );
    assert.equal(readSafeLazyClipboard(makeRevokedProxy({})), null);

    assert.deepEqual(
      readSafeLazyWindowLocation({
        location: {
          href: 'https://rate.vn/smartphones/iphone-16',
          pathname: '/smartphones/iphone-16',
          search: '?v=256gb',
        },
      }),
      {
        href: 'https://rate.vn/smartphones/iphone-16',
        pathname: '/smartphones/iphone-16',
        search: '?v=256gb',
      }
    );

    const partialLoc: Record<string, unknown> = {
      pathname: '/smartphones/iphone-16',
      search: '?v=256gb',
    };
    Object.defineProperty(partialLoc, 'href', {
      get() {
        throw new Error('href blocked');
      },
    });
    assert.deepEqual(readSafeLazyWindowLocation({ location: partialLoc }), {
      href: null,
      pathname: '/smartphones/iphone-16',
      search: '?v=256gb',
    });
    assert.deepEqual(
      readSafeLazyWindowLocation(makeThrowingGetterObject(['location'])),
      { href: null, pathname: null, search: null }
    );
    assert.deepEqual(readSafeLazyWindowLocation(makeRevokedProxy({})), {
      href: null,
      pathname: null,
      search: null,
    });
  });

  it('resolveSafeCopyLinkUrl refuses empty, throwing, over-length, or unsafe URLs even with the real sanitizeShareAuditUrl', async () => {
    const { sanitizeShareAuditUrl } =
      await import('@/components/leaderboard/ProductShareAuditButton');
    const passThrough = (u: unknown) => u;
    assert.equal(
      resolveSafeCopyLinkUrl(
        'https://rate.vn/smartphones/iphone-16',
        passThrough
      ),
      'https://rate.vn/smartphones/iphone-16'
    );
    assert.equal(
      resolveSafeCopyLinkUrl(
        'https://rate.vn/smartphones/iphone-16?v=256gb',
        sanitizeShareAuditUrl
      ),
      'https://rate.vn/smartphones/iphone-16?v=256gb'
    );
    assert.equal(resolveSafeCopyLinkUrl('', sanitizeShareAuditUrl), null);
    assert.equal(resolveSafeCopyLinkUrl('   ', sanitizeShareAuditUrl), null);
    assert.equal(resolveSafeCopyLinkUrl(null, sanitizeShareAuditUrl), null);
    assert.equal(
      resolveSafeCopyLinkUrl('javascript:alert(1)', sanitizeShareAuditUrl),
      null
    );
    assert.equal(
      resolveSafeCopyLinkUrl(
        `https://rate.vn/smartphones/${'a'.repeat(2100)}`,
        sanitizeShareAuditUrl
      ),
      null
    );
    assert.equal(
      resolveSafeCopyLinkUrl(
        'https://rate.vn/smartphones/iphone?x=%2e%2e',
        sanitizeShareAuditUrl
      ),
      null
    );
    assert.equal(
      resolveSafeCopyLinkUrl(
        'https://rate.vn/smartphones/iphone?x=%5c',
        sanitizeShareAuditUrl
      ),
      null
    );
    assert.equal(
      resolveSafeCopyLinkUrl('https://rate.vn/a', () => ''),
      null
    );
    assert.equal(
      resolveSafeCopyLinkUrl('https://rate.vn/a', () => 'javascript:alert(1)'),
      null
    );
    assert.equal(
      resolveSafeCopyLinkUrl('https://rate.vn/a', () => {
        throw new Error('sanitizer failed');
      }),
      null
    );
  });

  it('writeLazyTextToClipboardWithTimeout bounds hanging writes and absorbs late rejections', async () => {
    const written: string[] = [];
    const okClipboard: LazyClipboardWriteLike = {
      writeText: async (text) => {
        written.push(text);
      },
    };
    assert.equal(
      await writeLazyTextToClipboardWithTimeout(okClipboard, 'hello', 200),
      true
    );
    assert.deepEqual(written, ['hello']);
    assert.equal(
      await writeLazyTextToClipboardWithTimeout(okClipboard, ''),
      false
    );
    assert.equal(
      await writeLazyTextToClipboardWithTimeout(
        makeThrowingGetterObject(['writeText']),
        'hello'
      ),
      false
    );
    assert.equal(
      await writeLazyTextToClipboardWithTimeout(
        {
          writeText: () => {
            throw new Error('sync fail');
          },
        },
        'hello'
      ),
      false
    );

    const hanging = deferred<void>();
    const timedOut = await writeLazyTextToClipboardWithTimeout(
      { writeText: () => hanging.promise },
      'slow text',
      20
    );
    assert.equal(timedOut, false);
    // Late rejection after timeout must be absorbed cleanly
    hanging.reject(new Error('late rejection'));
    await waitMs(10);
  });

  it('runGuardedLazyCopy aborts before clipboard write if unmounted during await loadModules()', async () => {
    const loadGate = deferred<string>();
    const { controller, history } = createCopyController(30);
    const writes: string[] = [];
    const clipboard: LazyClipboardWriteLike = {
      writeText: async (text) => {
        writes.push(text);
      },
    };

    const run = runGuardedLazyCopy(() => loadGate.promise, controller, {
      clipboard,
    });
    // Component unmounts while dynamic import is still pending
    (controller.mountedRef as { current: boolean }).current = false;
    loadGate.resolve('specs markdown');

    assert.equal(await run, false);
    assert.deepEqual(writes, []);
    assert.deepEqual(history, []);
  });

  it('runGuardedLazyCopy drops stale overlapping click before clipboard write and preserves latest copied timer', async () => {
    const load1 = deferred<string>();
    const load2 = deferred<string>();
    const { controller, history } = createCopyController(40);
    const writes: string[] = [];
    const clipboard: LazyClipboardWriteLike = {
      writeText: async (text) => {
        writes.push(text);
      },
    };

    const p1 = runGuardedLazyCopy(() => load1.promise, controller, {
      clipboard,
    });
    const p2 = runGuardedLazyCopy(() => load2.promise, controller, {
      clipboard,
    });

    load2.resolve('second click payload');
    assert.equal(await p2, true);
    assert.deepEqual(writes, ['second click payload']);
    assert.deepEqual(history, [true]);

    // Stale click 1 finishes later -> must NOT touch clipboard or flash state
    load1.resolve('stale first click payload');
    assert.equal(await p1, false);
    assert.deepEqual(writes, ['second click payload']);
    assert.deepEqual(history, [true]);

    await waitMs(70);
    assert.deepEqual(history, [true, false]);
  });

  it('runGuardedLazyCopy does not flash copied state when prepared URL/text is empty', async () => {
    const { controller, history } = createCopyController(30);
    const writes: string[] = [];
    const clipboard: LazyClipboardWriteLike = {
      writeText: async (text) => {
        writes.push(text);
      },
    };

    const ok = await runGuardedLazyCopy(async () => null, controller, {
      clipboard,
    });
    assert.equal(ok, false);
    assert.deepEqual(writes, []);
    assert.deepEqual(history, [false]);
  });

  it('runGuardedLazyDownload guards close() in try/catch, checks mountedRef after await, and serializes overlapping clicks', async () => {
    // safeInvokeClose handles non-functions and throwing callbacks
    assert.doesNotThrow(() => safeInvokeClose(undefined));
    assert.doesNotThrow(() =>
      safeInvokeClose(() => {
        throw new Error('close exploded');
      })
    );

    // Unmount during loadModules skips download and close
    const mountedRef = { current: true };
    const seqRef = { current: 0 };
    const gate = deferred<string>();
    let downloaded = 0;
    let closed = 0;
    const pUnmount = runGuardedLazyDownload(
      () => gate.promise,
      () => {
        downloaded += 1;
        return true;
      },
      {
        mountedRef,
        seqRef,
        close: () => {
          closed += 1;
        },
      }
    );
    mountedRef.current = false;
    gate.resolve('mods');
    assert.equal(await pUnmount, false);
    assert.equal(downloaded, 0);
    assert.equal(closed, 0);

    // Overlapping download clicks: only latest runs download and closes
    mountedRef.current = true;
    const g1 = deferred<string>();
    const g2 = deferred<string>();
    const ran: string[] = [];
    const d1 = runGuardedLazyDownload(
      () => g1.promise,
      (m) => {
        ran.push(m);
        return true;
      },
      {
        mountedRef,
        seqRef,
        close: () => {
          closed += 1;
          throw new Error('close threw');
        },
      }
    );
    const d2 = runGuardedLazyDownload(
      () => g2.promise,
      (m) => {
        ran.push(m);
        return true;
      },
      {
        mountedRef,
        seqRef,
        close: () => {
          closed += 1;
          throw new Error('close threw');
        },
      }
    );
    g2.resolve('second');
    g1.resolve('first');
    assert.equal(await d2, true);
    assert.equal(await d1, false);
    assert.deepEqual(ran, ['second']);
    assert.equal(closed, 1);

    // Independent formats use separate seqRefs so clicking CSV then JSON both download
    const csvSeqRef = { current: 0 };
    const jsonSeqRef = { current: 0 };
    const csvGate = deferred<string>();
    const jsonGate = deferred<string>();
    const formatsRan: string[] = [];
    const csvRun = runGuardedLazyDownload(
      () => csvGate.promise,
      (m) => {
        formatsRan.push(m);
        return true;
      },
      { mountedRef, seqRef: csvSeqRef }
    );
    const jsonRun = runGuardedLazyDownload(
      () => jsonGate.promise,
      (m) => {
        formatsRan.push(m);
        return true;
      },
      { mountedRef, seqRef: jsonSeqRef }
    );
    jsonGate.resolve('json');
    csvGate.resolve('csv');
    assert.equal(await csvRun, true);
    assert.equal(await jsonRun, true);
    assert.deepEqual(formatsRan.sort(), ['csv', 'json']);
  });
});

describe('LazyProductExportActions Wave 165 currency, radar, JSON, and dynamic module validation (DOS/Rate#5597)', () => {
  it('normalizeLazyExportCurrency restricts values to VND | PCT', () => {
    assert.equal(normalizeLazyExportCurrency('VND'), 'VND');
    assert.equal(normalizeLazyExportCurrency('PCT'), 'PCT');
    assert.equal(normalizeLazyExportCurrency(' pct '), 'PCT');
    assert.equal(normalizeLazyExportCurrency('USD'), 'VND');
    assert.equal(normalizeLazyExportCurrency(''), 'VND');
    assert.equal(normalizeLazyExportCurrency(undefined), 'VND');
    assert.equal(normalizeLazyExportCurrency(null), 'VND');
    assert.equal(normalizeLazyExportCurrency('PCT\u0000'), 'VND');
    assert.equal(normalizeLazyExportCurrency('PCT\uD800'), 'VND');
    assert.equal(normalizeLazyExportCurrency({}), 'VND');
  });

  it('sanitizeLazyExportRadarSignal enforces plain-record own-prop guards and bounds percentages', () => {
    const valid = sanitizeLazyExportRadarSignal({
      verdict: 'genuine_deal',
      currency: 'PCT',
      savingsPct: 14.5,
      fakeMarkupPct: -5,
      spreadPct: 25_000,
      genuineDeal: {
        verdict: 'genuine_all_time_low',
        merchantName: 'CellphoneS',
      },
      fakeSaleTrap: { hostile: true },
      priceSpread: { hostile: true },
    });
    assert.deepEqual(valid, {
      verdict: 'genuine_deal',
      currency: 'PCT',
      savingsPct: 14.5,
      fakeMarkupPct: 0,
      spreadPct: 10_000,
      genuineDeal: { verdict: 'genuine_all_time_low' },
      fakeSaleTrap: null,
      priceSpread: null,
    });

    // Rejects non-plain, null, array, Date, revoked Proxy, empty, or prototype-only records
    assert.equal(sanitizeLazyExportRadarSignal(null), null);
    assert.equal(sanitizeLazyExportRadarSignal(undefined), null);
    assert.equal(sanitizeLazyExportRadarSignal([]), null);
    assert.equal(sanitizeLazyExportRadarSignal(new Date()), null);
    assert.equal(sanitizeLazyExportRadarSignal({}), null);
    assert.equal(sanitizeLazyExportRadarSignal(makeRevokedProxy({})), null);
    const inherited = Object.create({
      verdict: 'genuine_deal',
      savingsPct: 20,
    });
    assert.equal(sanitizeLazyExportRadarSignal(inherited), null);

    // Rejects hex/octal/binary/NaN/Infinity/-0 and survives throwing getters
    const hostile = {
      verdict: 'fake_sale_trap',
      savingsPct: '0x10',
      fakeMarkupPct: '0b101',
      spreadPct: -0,
      genuineDeal: { verdict: 'other' },
    };
    Object.defineProperty(hostile, 'currency', {
      enumerable: true,
      get() {
        throw new Error('hostile currency');
      },
    });
    const cleaned = sanitizeLazyExportRadarSignal(hostile);
    assert.deepEqual(cleaned, {
      verdict: 'fake_sale_trap',
      savingsPct: 0,
      fakeMarkupPct: 0,
      spreadPct: 0,
      genuineDeal: null,
      fakeSaleTrap: null,
      priceSpread: null,
    });
    assert.equal(Object.is(cleaned?.spreadPct, -0), false);
  });

  it('serializeLazyExportJson fails closed on circular, BigInt, undefined, or throwing toJSON payloads', () => {
    assert.equal(serializeLazyExportJson({ ok: true }), '{\n  "ok": true\n}');
    assert.equal(serializeLazyExportJson(undefined), null);
    assert.equal(serializeLazyExportJson({ big: BigInt(1) }), null);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(serializeLazyExportJson(circular), null);
    assert.equal(
      serializeLazyExportJson({
        toJSON() {
          throw new Error('toJSON boom');
        },
      }),
      null
    );
  });

  it('validateSpecsExportModules and validateShareAuditModules accept real modules and reject malformed exports', async () => {
    const [toolbarMod, shareMod, radarMod, csvMod, ratingMod] =
      await Promise.all([
        import('@/components/leaderboard/ProductSpecsExportToolbar'),
        import('@/components/leaderboard/ProductShareAuditButton'),
        import('@/lib/deal-radar-format'),
        import('@/lib/csv-safe'),
        import('@/lib/rating-display'),
      ]);

    assert.ok(validateSpecsExportModules([toolbarMod, radarMod]) !== null);
    assert.ok(
      validateShareAuditModules([shareMod, radarMod, csvMod, ratingMod]) !==
        null
    );

    // Reject malformed shapes, missing exports, revoked Proxies, sparse/non-string RADAR_CSV_HEADERS
    assert.equal(validateSpecsExportModules(null), null);
    assert.equal(validateSpecsExportModules([toolbarMod]), null);
    assert.equal(
      validateSpecsExportModules([
        { sanitizeSpecExportText: () => '' },
        radarMod,
      ]),
      null
    );
    assert.equal(
      validateSpecsExportModules([toolbarMod, makeRevokedProxy({})]),
      null
    );
    assert.equal(
      validateSpecsExportModules([
        makeThrowingGetterObject(['sanitizeSpecExportText']),
        radarMod,
      ]),
      null
    );

    assert.equal(validateShareAuditModules(null), null);
    assert.equal(validateShareAuditModules([shareMod, radarMod, csvMod]), null);
    assert.equal(
      validateShareAuditModules([
        shareMod,
        {
          RADAR_CSV_HEADERS: ['ok', 123],
          radarCsvCells: () => [],
          radarExportFields: () => ({}),
        },
        csvMod,
        ratingMod,
      ]),
      null
    );
    const sparseHeaders = new Array(100);
    sparseHeaders[0] = 'ok';
    assert.equal(
      validateShareAuditModules([
        shareMod,
        {
          RADAR_CSV_HEADERS: sparseHeaders,
          radarCsvCells: () => [],
          radarExportFields: () => ({}),
        },
        csvMod,
        ratingMod,
      ]),
      null
    );
    assert.equal(
      validateShareAuditModules([
        shareMod,
        radarMod,
        { escapeCsvCell: 'not-a-fn' },
        ratingMod,
      ]),
      null
    );
  });

  it('createValidatedModuleLoader caches valid modules and retries after rejection or malformed exports', async () => {
    let attempts = 0;
    const loader = createValidatedModuleLoader(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('chunk load failed');
        if (attempts === 2) return { bad: true };
        return { ok: true };
      },
      (raw) =>
        raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true
          ? { ok: true as const }
          : null
    );

    await assert.rejects(() => loader(), /chunk load failed/);
    await assert.rejects(() => loader(), /Malformed lazy export module/);
    const firstValid = await loader();
    const secondValid = await loader();
    assert.deepEqual(firstValid, { ok: true });
    assert.equal(firstValid, secondValid);
    assert.equal(attempts, 3);
  });
});

describe('LazyProductExportActions Wave 165 SSR DOM, lazy boundary, and repo rules preservation (DOS/Rate#5597)', () => {
  it('preserves exact SSR DOM and data-testid triggers across vi and en even with hostile props', () => {
    const hostileRadar = makeRevokedProxy({}) as unknown as RadarSignal;

    for (const [locale, messages] of [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const) {
      const specsHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: messages as unknown as Record<string, unknown>,
          },
          React.createElement(LazyProductSpecsExportToolbar, {
            productName: 'iPhone 16 Pro Max 256GB',
            productSlug: 'iphone-16-pro-max-256gb',
            brand: 'Apple',
            specifications: {},
            keySpecs: {},
            categorySlug: 'smartphones',
            radarSignal: hostileRadar,
          })
        )
      );
      assert.match(specsHtml, /data-testid="copy-specs-md-btn"/);
      assert.match(specsHtml, /data-testid="download-specs-csv-btn"/);
      assert.match(specsHtml, /data-testid="download-specs-json-btn"/);
      assert.match(specsHtml, /class="rate-export-menu"/);
      assert.doesNotMatch(specsHtml, /\/10(?![0-9])/);

      const shareHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: messages as unknown as Record<string, unknown>,
          },
          React.createElement(LazyProductShareAuditButton, {
            slug: 'iphone-16-pro-max-256gb',
            name: 'iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            modelKey: 'iphone-16-pro-max-256gb',
            userScore5: 4.8,
            expertScore10: 9.2,
            authenticReviews: 42,
            minPriceVnd: 29_990_000,
            currency: 'USD' as unknown as 'VND',
            categorySlug: 'smartphones',
            offerCount: 5,
            radarSignal: hostileRadar,
          })
        )
      );
      assert.match(shareHtml, /data-testid="product-export-og-png-btn"/);
      assert.match(shareHtml, /data-testid="product-export-csv-btn"/);
      assert.match(shareHtml, /data-testid="product-export-json-btn"/);
      assert.match(shareHtml, /class="rate-export-menu"/);
      assert.doesNotMatch(shareHtml, /\/10(?![0-9])/);
    }
  });

  it('preserves lazy dynamic import() boundary with zero static runtime imports of heavy export modules or shared-data rules', () => {
    const src = readFileSync(COMPONENT_PATH, 'utf8');
    const staticRuntimeImports = src
      .split('\n')
      .filter((line) => /^\s*import\s+(?!type\b)/.test(line))
      .join('\n');

    assert.doesNotMatch(staticRuntimeImports, /@repo\/shared-data/);
    assert.doesNotMatch(staticRuntimeImports, /ProductSpecsExportToolbar/);
    assert.doesNotMatch(staticRuntimeImports, /ProductShareAuditButton/);
    assert.doesNotMatch(staticRuntimeImports, /deal-radar-format/);
    assert.doesNotMatch(staticRuntimeImports, /csv-safe/);
    assert.doesNotMatch(staticRuntimeImports, /rating-display/);

    // Dynamic imports remain intact
    assert.match(
      src,
      /import\('@\/components\/leaderboard\/ProductSpecsExportToolbar'\)/
    );
    assert.match(
      src,
      /import\('@\/components\/leaderboard\/ProductShareAuditButton'\)/
    );
    assert.match(src, /import\('@\/lib\/deal-radar-format'\)/);
    assert.match(src, /import\('@\/lib\/csv-safe'\)/);
    assert.match(src, /import\('@\/lib\/rating-display'\)/);
  });

  it('contains zero Unicode em-dashes, en-dashes, or /10 display strings', () => {
    for (const [label, path] of [
      ['LazyProductExportActions.tsx', COMPONENT_PATH],
      ['lazy-product-export-actions-wave165.test.ts', TEST_PATH],
    ] as const) {
      const content = readFileSync(path, 'utf8');
      assert.equal(
        content.includes('\u2014'),
        false,
        `${label} must not contain em-dash`
      );
      assert.equal(
        content.includes('\u2013'),
        false,
        `${label} must not contain en-dash`
      );
    }
  });
});
