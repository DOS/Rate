import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '@/lib/client-messages';
import type { CatalogToolbarRow } from '@/lib/catalog-toolbar-row';
import type { RadarSignal } from '@/lib/deal-radar-client';
import { assertLinearTime } from '@/lib/__tests__/timing';

const extMap = (
  Module as unknown as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
  }
)._extensions;
if (extMap && !extMap['.css']) {
  extMap['.css'] = (mod) => {
    mod.exports = {};
  };
}

import CategoryCatalogToolbar, {
  CATALOG_CLIPBOARD_WRITE_TIMEOUT_MS,
  CATALOG_COPIED_MD_RESET_DELAY_MS,
  CATALOG_OBJECT_URL_REVOKE_DELAY_MS,
  buildCatalogCsvRow,
  buildCatalogItemSlugMap,
  buildCatalogJsonProductEntry,
  buildCatalogMarkdown,
  collectSafeCatalogProducts,
  createCatalogDeferredObjectUrlRevoker,
  filterSelectableCatalogProductsA,
  filterValidCatalogVersusCandidates,
  isValidCatalogVersusPair,
  lookupCatalogOwnSlug,
  readSafeCatalogClipboard,
  resolveCatalogCsvCurrencyMode,
  resolveCatalogExportSlug,
  runGuardedCatalogCopy,
  sanitizeCatalogCount,
  sanitizeCatalogDownloadSlug,
  sanitizeCatalogPriceVnd,
  sanitizeCatalogToolbarText,
  triggerCatalogBlobDownload,
  writeCatalogTextToClipboardWithTimeout,
  type CatalogClipboardWriteLike,
  type CatalogDownloadAnchorLike,
  type CatalogDownloadDocumentLike,
  type CatalogMarkdownKey,
  type GuardedCatalogCopyController,
} from '../CategoryCatalogToolbar';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'CategoryCatalogToolbar.tsx');
const SELF_PATH = fileURLToPath(import.meta.url);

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

function makeProduct(
  slug: string,
  overrides: Record<string, unknown> = {}
): CatalogToolbarRow {
  return {
    slug,
    item_slug: overrides.item_slug as string | undefined,
    name: `Device ${slug}`,
    brand: 'Acme',
    category_id: 'smartphones',
    min_price: 12_990_000,
    max_price: 15_490_000,
    merchant_count: 5,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    total_reviews: 120,
    authentic_review_count: 85,
    expert_rating: 8.8,
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    ...overrides,
  } as unknown as CatalogToolbarRow;
}

function makeCatalogTranslator(
  overrides: Partial<Record<CatalogMarkdownKey, string>> = {}
) {
  const base: Record<CatalogMarkdownKey, string> = {
    'toolbar.mdTitle': '### {title} ({count})',
    'toolbar.mdColModel': 'Item',
    'toolbar.mdColBrand': 'Brand',
    'toolbar.mdColUserRating': 'User rating',
    'toolbar.mdColExpertScore': 'Expert score',
    'toolbar.mdColAutomatedBenchmarkScore': 'Automated benchmark',
    'toolbar.mdColAuthenticReviews': 'Authentic reviews',
    'toolbar.mdColMinPrice': 'Min price (VND)',
    'toolbar.mdColPriceSignal': 'Price signal',
    'toolbar.unratedText': 'Unrated',
    ...overrides,
  };
  return (
    key: CatalogMarkdownKey,
    values?: Record<string, string | number>
  ): string => {
    let text = base[key] ?? key;
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        text = text.replace(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

function createCopyController(resetDelayMs = 40) {
  const events: boolean[] = [];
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
  const controller: GuardedCatalogCopyController = {
    mountedRef,
    seqRef,
    timerRef,
    setCopied: (v) => events.push(v),
    clearTimer,
    resetDelayMs,
  };
  return { controller, events, mountedRef, seqRef, timerRef, clearTimer };
}

function createMockDownloadEnv(options?: {
  readonly useRemoveChildOnly?: boolean;
  readonly throwOnClick?: boolean;
  readonly throwOnCreateElement?: boolean;
  readonly throwOnCreateObjectURL?: boolean;
  readonly emptyObjectUrl?: boolean;
}) {
  const anchors: CatalogDownloadAnchorLike[] = [];
  const appended: CatalogDownloadAnchorLike[] = [];
  const removed: CatalogDownloadAnchorLike[] = [];
  const createdBlobs: Blob[] = [];
  const revokedUrls: string[] = [];
  let urlSeq = 0;

  const doc: CatalogDownloadDocumentLike = {
    createElement: () => {
      if (options?.throwOnCreateElement) {
        throw new Error('createElement failed');
      }
      const anchor: CatalogDownloadAnchorLike = {
        href: '',
        download: '',
        rel: '',
        click() {
          if (options?.throwOnClick) {
            throw new Error('click blocked');
          }
        },
        ...(options?.useRemoveChildOnly
          ? {}
          : {
              remove() {
                removed.push(anchor);
              },
            }),
      };
      anchors.push(anchor);
      return anchor;
    },
    body: {
      appendChild(node) {
        appended.push(node);
        return node;
      },
      removeChild(node) {
        removed.push(node);
        return node;
      },
    },
  };

  const createObjectURL = (blob: Blob) => {
    if (options?.throwOnCreateObjectURL) {
      throw new Error('createObjectURL failed');
    }
    createdBlobs.push(blob);
    urlSeq += 1;
    return options?.emptyObjectUrl ? '' : `blob:rate-test-${urlSeq}`;
  };

  const revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  return {
    doc,
    anchors,
    appended,
    removed,
    createdBlobs,
    revokedUrls,
    createObjectURL,
    revokeObjectURL,
  };
}

describe('CategoryCatalogToolbar Wave 164 clipboard and timer lifecycle (DOS/Rate#5584)', () => {
  it('exports expected bounded timeout and delay constants', () => {
    assert.equal(CATALOG_CLIPBOARD_WRITE_TIMEOUT_MS, 5_000);
    assert.equal(CATALOG_COPIED_MD_RESET_DELAY_MS, 2_500);
    assert.equal(CATALOG_OBJECT_URL_REVOKE_DELAY_MS, 1_000);
  });

  it('readSafeCatalogClipboard guards missing, non-object, throwing getter, and revoked Proxy inputs', () => {
    const valid: CatalogClipboardWriteLike = { writeText: async () => {} };
    assert.equal(readSafeCatalogClipboard({ clipboard: valid }), valid);
    assert.equal(readSafeCatalogClipboard(null), null);
    assert.equal(readSafeCatalogClipboard(undefined), null);
    assert.equal(readSafeCatalogClipboard('navigator'), null);
    assert.equal(readSafeCatalogClipboard({ clipboard: null }), null);
    assert.equal(readSafeCatalogClipboard({ clipboard: 'bad' }), null);
    assert.equal(
      readSafeCatalogClipboard(makeThrowingGetterObject(['clipboard'])),
      null
    );
    assert.equal(readSafeCatalogClipboard(makeRevokedProxy({})), null);
  });

  it('writeCatalogTextToClipboardWithTimeout bounds hanging writes and absorbs late rejections', async () => {
    const written: string[] = [];
    const okClipboard: CatalogClipboardWriteLike = {
      writeText: async (text) => {
        written.push(text);
      },
    };
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(
        okClipboard,
        '# Catalog',
        200
      ),
      true
    );
    assert.deepEqual(written, ['# Catalog']);

    // Empty / invalid inputs fail closed
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(okClipboard, ''),
      false
    );
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(
        okClipboard,
        null as unknown as string
      ),
      false
    );
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(null, 'hi'),
      false
    );
    assert.equal(await writeCatalogTextToClipboardWithTimeout({}, 'hi'), false);
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(
        makeThrowingGetterObject(['writeText']),
        'hi'
      ),
      false
    );
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(makeRevokedProxy({}), 'hi'),
      false
    );

    // Sync throw and rejected promise return false
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(
        {
          writeText: () => {
            throw new Error('sync denied');
          },
        },
        'hi'
      ),
      false
    );
    assert.equal(
      await writeCatalogTextToClipboardWithTimeout(
        {
          writeText: () => Promise.reject(new Error('async denied')),
        },
        'hi'
      ),
      false
    );

    // Hanging write times out cleanly and late rejection does not crash process
    const hanging = deferred<void>();
    const timedOut = await writeCatalogTextToClipboardWithTimeout(
      { writeText: () => hanging.promise },
      'slow-copy',
      25
    );
    assert.equal(timedOut, false);
    hanging.reject(new Error('late clipboard failure'));
    await waitMs(15);
  });

  it('runGuardedCatalogCopy clears timers on rapid re-click, ignores stale completions, and respects unmount', async () => {
    // 1. Normal copy sets copied=true and resets after delay
    {
      const state = createCopyController(30);
      const ok = await runGuardedCatalogCopy(
        async () => true,
        state.controller
      );
      assert.equal(ok, true);
      assert.deepEqual(state.events, [true]);
      assert.notEqual(state.timerRef.current, null);
      await waitMs(60);
      assert.deepEqual(state.events, [true, false]);
      assert.equal(state.timerRef.current, null);
    }

    // 2. Rapid re-click: slow click 1 followed by fast click 2 ignores click 1 late resolve
    {
      const state = createCopyController(50);
      const d1 = deferred<boolean>();
      const d2 = deferred<boolean>();

      const p1 = runGuardedCatalogCopy(() => d1.promise, state.controller);
      const p2 = runGuardedCatalogCopy(() => d2.promise, state.controller);
      assert.equal(state.seqRef.current, 2);

      d2.resolve(true);
      assert.equal(await p2, true);
      assert.deepEqual(state.events, [true]);

      // Click 1 resolves late and must be discarded
      d1.resolve(true);
      assert.equal(await p1, false);
      assert.deepEqual(state.events, [true]);

      await waitMs(80);
      assert.deepEqual(state.events, [true, false]);
    }

    // 3. Rapid re-click clears timer from click 1 so it does not prematurely reset click 2
    {
      const state = createCopyController(60);
      assert.equal(
        await runGuardedCatalogCopy(async () => true, state.controller),
        true
      );
      await waitMs(35);
      // Click 2 before click 1's 60ms timer expires
      assert.equal(
        await runGuardedCatalogCopy(async () => true, state.controller),
        true
      );
      // At t=70ms (past click 1's 60ms deadline, before click 2's 60ms deadline), still copied!
      await waitMs(35);
      assert.deepEqual(state.events, [true, true]);
      await waitMs(50);
      assert.deepEqual(state.events, [true, true, false]);
    }

    // 4. Unmount during in-flight copy suppresses state update and timer creation
    {
      const state = createCopyController(40);
      const d = deferred<boolean>();
      const pending = runGuardedCatalogCopy(() => d.promise, state.controller);
      state.mountedRef.current = false;
      state.seqRef.current += 1;
      state.clearTimer();
      d.resolve(true);
      assert.equal(await pending, false);
      assert.deepEqual(state.events, []);
      assert.equal(state.timerRef.current, null);
    }

    // 5. Copy failure/throw clears timer and sets copied=false
    {
      const state = createCopyController(100);
      assert.equal(
        await runGuardedCatalogCopy(async () => true, state.controller),
        true
      );
      assert.notEqual(state.timerRef.current, null);
      assert.equal(
        await runGuardedCatalogCopy(async () => {
          throw new Error('markdown threw');
        }, state.controller),
        false
      );
      assert.equal(state.timerRef.current, null);
      assert.deepEqual(state.events, [true, false]);
    }
  });
});

describe('CategoryCatalogToolbar Wave 164 blob downloads and deferred revoker (DOS/Rate#5584)', () => {
  it('createCatalogDeferredObjectUrlRevoker revokes on delay and flushes immediately on unmount', async () => {
    const revoked: string[] = [];
    const revoker = createCatalogDeferredObjectUrlRevoker({
      delayMs: 35,
      revokeObjectURL: (url) => revoked.push(url),
    });

    revoker.schedule('');
    assert.equal(revoker.pendingCount(), 0);

    revoker.schedule('blob:first');
    assert.equal(revoker.pendingCount(), 1);
    await waitMs(65);
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, ['blob:first']);

    // Schedule two URLs and flush immediately (simulating unmount)
    revoker.schedule('blob:second');
    revoker.schedule('blob:third');
    assert.equal(revoker.pendingCount(), 2);
    revoker.flushAll();
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, ['blob:first', 'blob:second', 'blob:third']);

    // Waiting past original timer does not double-revoke
    await waitMs(60);
    assert.deepEqual(revoked, ['blob:first', 'blob:second', 'blob:third']);

    // Revoke errors are swallowed cleanly
    const throwingRevoker = createCatalogDeferredObjectUrlRevoker({
      delayMs: 10,
      revokeObjectURL: () => {
        throw new Error('revoke error');
      },
    });
    throwingRevoker.schedule('blob:boom');
    assert.doesNotThrow(() => throwingRevoker.flushAll());
  });

  it('triggerCatalogBlobDownload sets rel=noopener, cleans up DOM anchor, and tracks deferred revoke', async () => {
    const env = createMockDownloadEnv();
    const revoker = createCatalogDeferredObjectUrlRevoker({
      delayMs: 40,
      revokeObjectURL: env.revokeObjectURL,
    });

    const ok = triggerCatalogBlobDownload(
      '\uFEFFRank,Slug\r\n1,iphone-16',
      'text/csv;charset=utf-8;',
      'rate-catalog-smartphones.csv',
      {
        document: env.doc,
        createObjectURL: env.createObjectURL,
        revokeObjectURL: env.revokeObjectURL,
        revoker,
      }
    );

    assert.equal(ok, true);
    assert.equal(env.anchors.length, 1);
    assert.equal(env.anchors[0]?.href, 'blob:rate-test-1');
    assert.equal(env.anchors[0]?.download, 'rate-catalog-smartphones.csv');
    assert.equal(env.anchors[0]?.rel, 'noopener');
    assert.equal(env.appended.length, 1);
    assert.equal(env.removed.length, 1);
    assert.equal(env.revokedUrls.length, 0);
    assert.equal(revoker.pendingCount(), 1);

    // Flush revokes deferred URL
    revoker.flushAll();
    assert.deepEqual(env.revokedUrls, ['blob:rate-test-1']);
    assert.equal(revoker.pendingCount(), 0);
  });

  it('triggerCatalogBlobDownload falls back to body.removeChild and revokes immediately on failure', () => {
    // removeChild fallback when anchor.remove is absent
    const fallbackEnv = createMockDownloadEnv({ useRemoveChildOnly: true });
    assert.equal(
      triggerCatalogBlobDownload(
        '{"ok":true}',
        'application/json;charset=utf-8;',
        'rate-catalog-smartphones.json',
        {
          document: fallbackEnv.doc,
          createObjectURL: fallbackEnv.createObjectURL,
          revokeObjectURL: fallbackEnv.revokeObjectURL,
        }
      ),
      true
    );
    assert.equal(fallbackEnv.removed.length, 1);
    assert.deepEqual(fallbackEnv.revokedUrls, ['blob:rate-test-1']);

    // Click throws: anchor still removed AND objectUrl immediately revoked (not leaked to deferred timer)
    const clickFailEnv = createMockDownloadEnv({ throwOnClick: true });
    const revoker = createCatalogDeferredObjectUrlRevoker({
      delayMs: 1_000,
      revokeObjectURL: clickFailEnv.revokeObjectURL,
    });
    assert.equal(
      triggerCatalogBlobDownload(
        '{}',
        'application/json',
        'rate-catalog-smartphones.json',
        {
          document: clickFailEnv.doc,
          createObjectURL: clickFailEnv.createObjectURL,
          revokeObjectURL: clickFailEnv.revokeObjectURL,
          revoker,
        }
      ),
      false
    );
    assert.equal(clickFailEnv.removed.length, 1);
    assert.deepEqual(clickFailEnv.revokedUrls, ['blob:rate-test-1']);
    assert.equal(revoker.pendingCount(), 0);

    // Missing feature checks fail closed without throwing
    assert.equal(
      triggerCatalogBlobDownload('x', 'text/csv', 'a.csv', {
        BlobCtor: null as unknown as typeof Blob,
        document: fallbackEnv.doc,
        createObjectURL: fallbackEnv.createObjectURL,
      }),
      false
    );
    assert.equal(
      triggerCatalogBlobDownload('x', 'text/csv', 'a.csv', {
        document: { createElement: fallbackEnv.doc.createElement, body: null },
        createObjectURL: fallbackEnv.createObjectURL,
      }),
      false
    );
    assert.equal(
      triggerCatalogBlobDownload('x', 'text/csv', '', {
        document: fallbackEnv.doc,
        createObjectURL: fallbackEnv.createObjectURL,
      }),
      false
    );
    const badCreateEnv = createMockDownloadEnv({
      throwOnCreateObjectURL: true,
    });
    assert.equal(
      triggerCatalogBlobDownload('x', 'text/csv', 'a.csv', {
        document: badCreateEnv.doc,
        createObjectURL: badCreateEnv.createObjectURL,
      }),
      false
    );
    const emptyUrlEnv = createMockDownloadEnv({ emptyObjectUrl: true });
    assert.equal(
      triggerCatalogBlobDownload('x', 'text/csv', 'a.csv', {
        document: emptyUrlEnv.doc,
        createObjectURL: emptyUrlEnv.createObjectURL,
      }),
      false
    );
    const throwingDoc = makeThrowingGetterObject([
      'createElement',
      'body',
    ]) as unknown as CatalogDownloadDocumentLike;
    assert.equal(
      triggerCatalogBlobDownload('x', 'text/csv', 'a.csv', {
        document: throwingDoc,
        createObjectURL: fallbackEnv.createObjectURL,
      }),
      false
    );
  });
});

describe('CategoryCatalogToolbar Wave 164 sanitizer hardening (DOS/Rate#5584)', () => {
  it('sanitizeCatalogDownloadSlug blocks dot-traversal, leading/trailing dots, and unsafe fallbacks', () => {
    assert.equal(sanitizeCatalogDownloadSlug('..'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('...'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('.'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('....'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('--..--'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('.-.'), 'catalog');
    assert.equal(
      sanitizeCatalogDownloadSlug('..', 'smartphones'),
      'smartphones'
    );
    assert.equal(sanitizeCatalogDownloadSlug('..', '..'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug('..', '...'), 'catalog');
    assert.equal(sanitizeCatalogDownloadSlug(null, '.env'), 'env');
    assert.equal(
      sanitizeCatalogDownloadSlug(null, null as unknown as string),
      'catalog'
    );

    // Leading/trailing dots and embedded dot-runs are stripped/collapsed safely
    const dotSamples = [
      '.env',
      '..secret',
      '...hidden',
      '../../../etc/passwd',
      'foo..bar',
      'foo...bar',
      'foo.',
      '.foo.',
      'smart\uD800phones',
      'a'.repeat(79) + '.b',
      'a'.repeat(79) + '-b',
    ];
    for (const sample of dotSamples) {
      const out = sanitizeCatalogDownloadSlug(sample);
      assert.ok(out.length > 0 && out.length <= 80, `bounded: ${sample}`);
      assert.equal(out.includes('..'), false, `no .. in ${out}`);
      assert.equal(out.startsWith('.'), false, `no leading dot in ${out}`);
      assert.equal(out.endsWith('.'), false, `no trailing dot in ${out}`);
      assert.equal(out.startsWith('-'), false, `no leading dash in ${out}`);
      assert.equal(out.endsWith('-'), false, `no trailing dash in ${out}`);
    }

    assert.equal(sanitizeCatalogDownloadSlug('v1.2-pro'), 'v1.2-pro');
    assert.equal(
      sanitizeCatalogDownloadSlug('  --Smartphones & Tablets!-- '),
      'smartphones-tablets'
    );

    // Linear time on adversarial dot/dash payload
    assertLinearTime(
      'sanitizeCatalogDownloadSlug(dots+dashes)',
      (count) => {
        const payload =
          '.-'.repeat(Math.floor(count / 4)) +
          'smartphones' +
          '-.'.repeat(Math.floor(count / 4));
        return () =>
          assert.equal(sanitizeCatalogDownloadSlug(payload), 'smartphones');
      },
      40_000
    );
  });

  it('sanitizeCatalogCount uses strict finite parsing and rejects Symbol, BigInt, booleans, and throwing valueOf', () => {
    assert.equal(sanitizeCatalogCount(42), 42);
    assert.equal(sanitizeCatalogCount(42.6), 43);
    assert.equal(sanitizeCatalogCount('42'), 42);
    assert.equal(sanitizeCatalogCount(' 42.4 '), 42);
    assert.equal(sanitizeCatalogCount(99_999_999), 10_000_000);

    const throwingValueOf = {
      valueOf() {
        throw new Error('hostile valueOf');
      },
    };
    const throwingToPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error('hostile toPrimitive');
      },
    };

    for (const bad of [
      Symbol('count'),
      10n,
      0n,
      true,
      false,
      null,
      undefined,
      NaN,
      Infinity,
      -Infinity,
      0,
      -0,
      -5,
      '',
      '   ',
      '0x10',
      '0b101',
      '0o77',
      '1e5',
      '12px',
      'Infinity',
      'NaN',
      '\u000012',
      '12\uD800',
      '1'.repeat(40),
      [],
      [5],
      {},
      throwingValueOf,
      throwingToPrimitive,
    ]) {
      assert.equal(
        sanitizeCatalogCount(bad),
        0,
        `expected 0 for ${typeof bad === 'symbol' ? 'Symbol' : typeof bad === 'object' && bad !== null ? 'object' : String(bad)}`
      );
    }
  });

  it('sanitizeCatalogToolbarText strips lone UTF-16 surrogates and preserves valid surrogate pairs across truncation', () => {
    assert.equal(sanitizeCatalogToolbarText('iPhone \uD800 16'), 'iPhone 16');
    assert.equal(sanitizeCatalogToolbarText('\uDC00Galaxy\uD800'), 'Galaxy');
    assert.equal(
      sanitizeCatalogToolbarText('\uD800\uDC01', 'Fallback'),
      '\uD800\uDC01'
    );
    assert.equal(sanitizeCatalogToolbarText('\uD800', 'Fallback'), 'Fallback');
    assert.equal(
      sanitizeCatalogToolbarText('\uD800', 'Safe\uD800Fallback'),
      'SafeFallback'
    );
    assert.equal(sanitizeCatalogToolbarText('A | B\u0000C'), 'A - B C');

    // Valid emoji pair preserved, and truncating mid-pair drops the split high surrogate
    const withEmoji = 'Phone 📱 Pro';
    assert.equal(sanitizeCatalogToolbarText(withEmoji, '', 20), 'Phone 📱 Pro');
    const truncated = sanitizeCatalogToolbarText('abc😀def', '', 4);
    assert.equal(truncated, 'abc');
    assert.equal(/[\uD800-\uDFFF]/.test(truncated), false);

    // Invalid maxLen falls back safely
    assert.equal(sanitizeCatalogToolbarText('Hello', '', Number.NaN), 'Hello');
    assert.equal(sanitizeCatalogToolbarText('Hello', '', -5), 'Hello');

    // sanitizeCatalogPriceVnd also rejects lone surrogates
    assert.equal(sanitizeCatalogPriceVnd('15000000\uD800', 'VND'), 0);
  });
});

describe('CategoryCatalogToolbar Wave 164 array, getter, prototype, radarFor, and O(N) hardening (DOS/Rate#5584)', () => {
  it('collectSafeCatalogProducts filters non-arrays, sparse holes, non-plain entries, and throwing slots', () => {
    for (const nonArr of [
      null,
      undefined,
      'products',
      123,
      { length: 2, 0: makeProduct('a') },
      makeRevokedProxy([]),
    ]) {
      assert.deepEqual(collectSafeCatalogProducts(nonArr), []);
    }

    const sparse = new Array<unknown>(6);
    sparse[1] = makeProduct('phone-1');
    sparse[2] = new Date();
    sparse[3] = ['nested'];
    sparse[4] = makeRevokedProxy({});
    Object.defineProperty(sparse, '5', {
      enumerable: true,
      get() {
        throw new Error('throwing index');
      },
    });
    const safe = collectSafeCatalogProducts(sparse);
    assert.equal(safe.length, 1);
    assert.equal(safe[0]?.slug, 'phone-1');
  });

  it('hardens buildCatalogItemSlugMap and lookupCatalogOwnSlug against hostile maps, getters, and unsafe keys', () => {
    // Non-array products + non-plain itemSlugBySlug
    assert.deepEqual(
      buildCatalogItemSlugMap(null as unknown as CatalogToolbarRow[], null),
      {}
    );
    assert.deepEqual(
      buildCatalogItemSlugMap(
        makeRevokedProxy([]) as unknown as CatalogToolbarRow[],
        makeRevokedProxy({}) as unknown as Record<string, string>
      ),
      {}
    );
    assert.deepEqual(
      buildCatalogItemSlugMap(
        [],
        new Date() as unknown as Record<string, string>
      ),
      {}
    );

    // Unsafe keys in itemSlugBySlug are skipped; throwing getters do not crash
    const hostileMap: Record<string, unknown> = {
      constructor: 'evil-ctor',
      prototype: 'evil-proto',
      'iphone-16-256gb': 'iphone-16',
    };
    Object.defineProperty(hostileMap, '__proto__', {
      value: 'evil-__proto__',
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(hostileMap, 'boom-slug', {
      enumerable: true,
      get() {
        throw new Error('getter explosion');
      },
    });
    const throwingRow = makeThrowingGetterObject(['slug', 'item_slug']);
    const built = buildCatalogItemSlugMap(
      [
        throwingRow as unknown as CatalogToolbarRow,
        makeProduct('galaxy-s25-256gb', { item_slug: 'galaxy-s25' }),
      ],
      hostileMap as unknown as Record<string, string>
    );

    assert.equal(Object.getPrototypeOf(built), Object.prototype);
    assert.equal(lookupCatalogOwnSlug(built, '__proto__'), undefined);
    assert.equal(lookupCatalogOwnSlug(built, 'constructor'), undefined);
    assert.equal(lookupCatalogOwnSlug(built, 'prototype'), undefined);
    assert.equal(lookupCatalogOwnSlug(built, 'boom-slug'), undefined);
    assert.equal(lookupCatalogOwnSlug(built, 'iphone-16-256gb'), 'iphone-16');
    assert.equal(lookupCatalogOwnSlug(built, 'galaxy-s25-256gb'), 'galaxy-s25');

    // lookupCatalogOwnSlug survives revoked Proxy and throwing property getters
    assert.equal(
      lookupCatalogOwnSlug(
        makeRevokedProxy({}) as unknown as Record<string, string>,
        'iphone-16'
      ),
      undefined
    );
    assert.equal(
      lookupCatalogOwnSlug(
        makeThrowingGetterObject(['iphone-16']) as unknown as Record<
          string,
          string
        >,
        'iphone-16'
      ),
      undefined
    );
  });

  it('hardens buildCatalogMarkdown, CSV/JSON builders, and radarFor against throwing callbacks and hostile rows', () => {
    const throwingRow = makeThrowingGetterObject([
      'slug',
      'item_slug',
      'name',
      'brand',
      'min_price',
      'max_price',
      'merchant_count',
      'rating_score',
      'expert_rating',
      'metadata',
      'specifications',
      'category_id',
    ]) as unknown as CatalogToolbarRow;

    const validRow = makeProduct('iphone-16-256gb', {
      item_slug: 'iphone-16',
      name: 'iPhone \uD800 16',
      brand: 'Apple',
    });

    const sparse = new Array<CatalogToolbarRow>(4);
    sparse[0] = throwingRow;
    sparse[2] = validRow;
    sparse[3] = new Date() as unknown as CatalogToolbarRow;

    // radarFor throws on every call -> markdown still builds cleanly
    const md = buildCatalogMarkdown(
      sparse,
      'Smartphones \uD800',
      () => {
        throw new Error('radar exploded');
      },
      'en\uD800',
      makeCatalogTranslator(),
      'smartphones'
    );
    assert.match(md, /^### Smartphones \(2\)/);
    assert.match(md, /\| 1 \| Unknown \| - \|/);
    assert.match(md, /\| 2 \| iPhone 16 \| Apple \|/);

    // Throwing translator and non-array products still succeed cleanly
    const mdNonArray = buildCatalogMarkdown(
      null as unknown as CatalogToolbarRow[],
      'Smartphones',
      null as unknown as (slug: string) => RadarSignal | null,
      'en',
      (() => {
        throw new Error('i18n missing');
      }) as unknown as (key: CatalogMarkdownKey) => string,
      'smartphones'
    );
    assert.match(mdNonArray, /^### Smartphones \(0\)/);

    // CSV/JSON/currency helpers survive throwing rows and hostile radar objects
    const hostileRadar = makeThrowingGetterObject([
      'verdict',
      'savingsPct',
      'fakeMarkupPct',
      'spreadPct',
    ]) as unknown as RadarSignal;
    assert.equal(resolveCatalogCsvCurrencyMode(sparse, 'smartphones'), 'VND');
    assert.equal(resolveCatalogExportSlug(throwingRow), '');
    const csvRow = buildCatalogCsvRow(
      throwingRow,
      1,
      'smartphones',
      hostileRadar
    );
    assert.equal(csvRow[0], '1');
    assert.equal(csvRow[2], 'Unknown');
    const jsonEntry = buildCatalogJsonProductEntry(
      throwingRow,
      1,
      hostileRadar
    );
    assert.equal(jsonEntry.name, 'Unknown');
    assert.equal(jsonEntry.minPrice, 0);
  });

  it('filterSelectableCatalogProductsA matches brute-force O(N^2) exactly across edge cases and scales in O(N)', () => {
    const bruteForceA = (
      candidates: readonly CatalogToolbarRow[],
      slugMap: Readonly<Record<string, string>>
    ): string[] =>
      candidates
        .filter((pA) =>
          candidates.some((pB) =>
            isValidCatalogVersusPair(pA.slug, pB.slug, slugMap)
          )
        )
        .map((p) => p.slug);

    // 1. Hand-crafted adversarial scenarios
    const scenarios: Array<{
      name: string;
      rows: CatalogToolbarRow[];
      map?: Record<string, string>;
    }> = [
      {
        name: 'empty',
        rows: [],
      },
      {
        name: 'single product',
        rows: [makeProduct('iphone-16')],
      },
      {
        name: 'all variants of one item',
        rows: [
          makeProduct('iphone-16-128gb', { item_slug: 'iphone-16' }),
          makeProduct('iphone-16-256gb', { item_slug: 'iphone-16' }),
          makeProduct('iphone-16-512gb', { item_slug: 'iphone-16' }),
        ],
      },
      {
        name: 'both ending with -vs (unparseable pair)',
        rows: [makeProduct('alpha-vs'), makeProduct('beta-vs')],
      },
      {
        name: 'two -vs slugs plus one normal slug',
        rows: [
          makeProduct('alpha-vs'),
          makeProduct('beta-vs'),
          makeProduct('gamma'),
        ],
      },
      {
        name: 'unsafe rawItem collision between -vs and normal slug',
        rows: [makeProduct('alpha-vs'), makeProduct('gamma')],
        map: {
          'alpha-vs': 'bad..item',
          gamma: 'bad..item',
        },
      },
      {
        name: 'unsafe rawItem collision broken by third item',
        rows: [
          makeProduct('alpha-vs'),
          makeProduct('gamma'),
          makeProduct('delta'),
        ],
        map: {
          'alpha-vs': 'bad..item',
          gamma: 'bad..item',
          delta: 'delta-item',
        },
      },
      {
        name: 'mixed-case duplicate slugs plus prototype keys',
        rows: [
          makeProduct('__proto__'),
          makeProduct('constructor'),
          makeProduct('prototype'),
          makeProduct('toString'),
          makeProduct('iPhone-16'),
          makeProduct('iphone-16'),
          makeProduct('broken-a-vs-b'),
        ],
      },
      {
        name: 'case-insensitive duplicate plus valid partner',
        rows: [
          makeProduct('iPhone-16'),
          makeProduct('iphone-16'),
          makeProduct('galaxy-s25'),
        ],
      },
      {
        name: 'cross-colliding slug, side, and unsafe rawItem coordinates',
        rows: [
          makeProduct('a1'),
          makeProduct('a2'),
          makeProduct('a3'),
          makeProduct('a4'),
          makeProduct('b1'),
        ],
        map: {
          a1: 'item-x',
          a2: 'bad..r1',
          a3: 'bad..r1',
          a4: 'item-x',
          b1: 'item-y',
        },
      },
    ];

    for (const sc of scenarios) {
      const slugMap = buildCatalogItemSlugMap(sc.rows, sc.map);
      const valid = filterValidCatalogVersusCandidates(sc.rows, slugMap);
      const expected = bruteForceA(valid, slugMap);
      const actual = filterSelectableCatalogProductsA(valid, slugMap).map(
        (p) => p.slug
      );
      assert.deepEqual(actual, expected, `scenario failed: ${sc.name}`);
    }

    // 2. Deterministic pseudo-random fuzzing (150 graphs with overlapping slugs, items, unsafe rawItems, -vs endings)
    let seed = 0x5584_1640;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    const slugPool = [
      's1',
      'S1',
      's2',
      's3',
      's4',
      's5',
      'a-vs',
      'b-vs',
      'c-vs',
      'vs-d',
      'bad-a-vs-b',
      '__proto__',
      'constructor',
    ];
    const itemPool = [
      undefined,
      'item-1',
      'ITEM-1',
      'item-2',
      'item-3',
      'item-vs',
      'bad..shared-1',
      'bad..shared-2',
      'x-vs-y',
    ];

    for (let trial = 0; trial < 150; trial += 1) {
      const count = 1 + Math.floor(nextRand() * 14);
      const rows: CatalogToolbarRow[] = [];
      const extraMap: Record<string, string> = {};
      for (let i = 0; i < count; i += 1) {
        const slug = slugPool[Math.floor(nextRand() * slugPool.length)]!;
        const mapped = itemPool[Math.floor(nextRand() * itemPool.length)];
        rows.push(makeProduct(slug));
        if (mapped && slug !== '__proto__' && slug !== 'constructor') {
          extraMap[slug] = mapped;
        }
      }
      const slugMap = buildCatalogItemSlugMap(rows, extraMap);
      const valid = filterValidCatalogVersusCandidates(rows, slugMap);
      const expected = bruteForceA(valid, slugMap);
      const actual = filterSelectableCatalogProductsA(valid, slugMap).map(
        (p) => p.slug
      );
      assert.deepEqual(actual, expected, `fuzz trial ${trial} diverged`);
    }

    // 3. Linear O(N) scaling proof (worst-case: N-1 same-item variants + 1 distinct item at end)
    assertLinearTime(
      'filterSelectableCatalogProductsA(same-item-plus-one)',
      (count) => {
        const rows: CatalogToolbarRow[] = [];
        for (let i = 0; i < count - 1; i += 1) {
          rows.push(makeProduct(`same-var-${i}`, { item_slug: 'same-item' }));
        }
        rows.push(
          makeProduct('distinct-item-1', { item_slug: 'distinct-item' })
        );
        const slugMap = buildCatalogItemSlugMap(rows);
        return () => {
          const out = filterSelectableCatalogProductsA(rows, slugMap);
          assert.equal(out.length, count);
        };
      },
      8_000
    );

    // 4. Linear O(N) scaling proof (all-same-item, 0 selectable pairs)
    assertLinearTime(
      'filterSelectableCatalogProductsA(all-same-item)',
      (count) => {
        const rows: CatalogToolbarRow[] = [];
        for (let i = 0; i < count; i += 1) {
          rows.push(makeProduct(`only-var-${i}`, { item_slug: 'only-item' }));
        }
        const slugMap = buildCatalogItemSlugMap(rows);
        return () => {
          const out = filterSelectableCatalogProductsA(rows, slugMap);
          assert.equal(out.length, 0);
        };
      },
      8_000
    );
  });
});

describe('CategoryCatalogToolbar Wave 164 SSR resilience and preservation guards (DOS/Rate#5584)', () => {
  it('renders cleanly during SSR on hostile non-array, sparse, and throwing-getter product inputs', () => {
    const enCatalogMessages = pickClientMessages(
      enMessages as unknown as Record<string, unknown>,
      'catalog'
    );
    const viCatalogMessages = pickClientMessages(
      viMessages as unknown as Record<string, unknown>,
      'catalog'
    );

    // Non-array products renders empty markup without crashing
    const nonArrayHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: enCatalogMessages,
        },
        React.createElement(CategoryCatalogToolbar, {
          categorySlug: '../bad',
          categoryTitle: 'Smartphones \uD800',
          products: null as unknown as CatalogToolbarRow[],
        })
      )
    );
    assert.equal(nonArrayHtml, '');

    // Sparse array with throwing getter, unsafe slugs, and valid rows renders 1v1 picker cleanly
    const sparse = new Array<CatalogToolbarRow>(5);
    sparse[0] = makeThrowingGetterObject([
      'slug',
      'name',
    ]) as unknown as CatalogToolbarRow;
    sparse[1] = makeProduct('__proto__', { name: 'Bad Proto' });
    sparse[2] = makeProduct('iphone-16-256gb', {
      item_slug: 'iphone-16',
      name: 'iPhone 16',
    });
    sparse[4] = makeProduct('galaxy-s25-256gb', {
      item_slug: 'galaxy-s25',
      name: 'Galaxy S25',
    });

    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'vi',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: viCatalogMessages,
        },
        React.createElement(CategoryCatalogToolbar, {
          categorySlug: 'smartphones',
          categoryTitle: 'Smartphones',
          products: sparse,
        })
      )
    );
    assert.match(html, /data-testid="catalog-1v1-go-btn"/);
    assert.match(html, /galaxy-s25-vs-iphone-16/);
    assert.doesNotMatch(html, /__proto__/);
  });

  it('preserves zero em/en-dashes, zero 10-point denominators, and exact shell/radar-client imports', () => {
    const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
    const selfSrc = readFileSync(SELF_PATH, 'utf8');
    const dashRe = /[\u2013\u2014]|&[mn]dash;/i;

    assert.doesNotMatch(
      componentSrc,
      dashRe,
      'CategoryCatalogToolbar.tsx must contain zero em/en-dashes'
    );
    assert.doesNotMatch(
      selfSrc,
      dashRe,
      'category-catalog-toolbar-wave164.test.ts must contain zero em/en-dashes'
    );

    assert.match(componentSrc, /from '@\/lib\/rate-domain-shell'/);
    assert.match(componentSrc, /from '@\/lib\/deal-radar-client'/);
    assert.doesNotMatch(
      componentSrc,
      /^import\s+(?!type\b)[^;]*?from\s+['"]@\/lib\/(?:rate-domain|deal-radar)['"]/m
    );
  });
});
