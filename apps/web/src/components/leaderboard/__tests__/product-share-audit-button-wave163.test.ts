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
import { EMPTY_RADAR_SIGNAL, type RadarSignal } from '@/lib/deal-radar-format';
import ProductShareAuditButton, {
  CLIPBOARD_WRITE_TIMEOUT_MS,
  COPIED_MD_RESET_DELAY_MS,
  COPIED_URL_RESET_DELAY_MS,
  OBJECT_URL_REVOKE_DELAY_MS,
  buildShareAuditCsvContent,
  buildShareAuditJsonPayload,
  buildShareAuditMarkdown,
  createDeferredObjectUrlRevoker,
  normalizeShareAuditCurrency,
  readSafeClipboard,
  readSafeCurrentShareAuditUrl,
  readSafeWindowLocation,
  resolveShareAuditOgDownloadUrl,
  runGuardedShareAuditCopy,
  safeShareAuditTranslate,
  sanitizeShareAuditCodeSpan,
  sanitizeShareAuditRadarSignal,
  sanitizeShareAuditText,
  serializeShareAuditJson,
  triggerShareAuditAnchorDownload,
  triggerShareAuditBlobDownload,
  writeTextToClipboardWithTimeout,
  type ClipboardWriteLike,
  type GuardedShareAuditCopyController,
  type ShareAuditCsvTranslatorKey,
  type ShareAuditDownloadAnchorLike,
  type ShareAuditDownloadDocumentLike,
  type ShareAuditMarkdownTranslatorKey,
} from '../ProductShareAuditButton';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'ProductShareAuditButton.tsx');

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

async function withMockedGlobal<T>(
  key: 'ClipboardItem',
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

const VALID_RADAR_FLOOR: RadarSignal = {
  verdict: 'genuine_deal',
  currency: 'VND',
  savingsPct: 14.5,
  fakeMarkupPct: 0,
  spreadPct: 21.3,
  genuineDeal: {
    verdict: 'genuine_all_time_low',
    merchantName: 'CellphoneS',
    platform: 'cellphones',
  } as unknown as RadarSignal['genuineDeal'],
  fakeSaleTrap: null,
  priceSpread: null,
};

describe('ProductShareAuditButton Wave 163 clipboard & location guards (DOS/Rate#5572)', () => {
  it('exports expected bounded delay and timeout constants', () => {
    assert.equal(CLIPBOARD_WRITE_TIMEOUT_MS, 5_000);
    assert.equal(COPIED_MD_RESET_DELAY_MS, 2_200);
    assert.equal(COPIED_URL_RESET_DELAY_MS, 2_000);
    assert.equal(OBJECT_URL_REVOKE_DELAY_MS, 1_000);
  });

  it('readSafeClipboard guards throwing getters, non-objects, and revoked Proxies', () => {
    const validClipboard: ClipboardWriteLike = {
      writeText: async () => {},
    };
    assert.equal(
      readSafeClipboard({ clipboard: validClipboard }),
      validClipboard
    );
    assert.equal(readSafeClipboard(null), null);
    assert.equal(readSafeClipboard(undefined), null);
    assert.equal(readSafeClipboard('nav'), null);
    assert.equal(readSafeClipboard({ clipboard: null }), null);
    assert.equal(readSafeClipboard({ clipboard: 'bad' }), null);
    assert.equal(
      readSafeClipboard(makeThrowingGetterObject(['clipboard'])),
      null
    );
    assert.equal(readSafeClipboard(makeRevokedProxy({})), null);
  });

  it('readSafeWindowLocation and readSafeCurrentShareAuditUrl survive throwing getters and unsafe URLs', () => {
    assert.deepEqual(
      readSafeWindowLocation({
        location: {
          href: 'https://rate.vn/smartphones/iphone-16?v=256gb',
          pathname: '/smartphones/iphone-16',
          search: '?v=256gb',
        },
      }),
      {
        href: 'https://rate.vn/smartphones/iphone-16?v=256gb',
        pathname: '/smartphones/iphone-16',
        search: '?v=256gb',
      }
    );

    // Partial throwing getter on search still preserves href & pathname
    const partialLoc: Record<string, unknown> = {
      href: 'https://rate.vn/smartphones/iphone-16',
      pathname: '/smartphones/iphone-16',
    };
    Object.defineProperty(partialLoc, 'search', {
      get() {
        throw new Error('blocked search');
      },
    });
    assert.deepEqual(readSafeWindowLocation({ location: partialLoc }), {
      href: 'https://rate.vn/smartphones/iphone-16',
      pathname: '/smartphones/iphone-16',
      search: null,
    });

    // Hostile window / throwing location getter / revoked Proxy
    assert.deepEqual(
      readSafeWindowLocation(makeThrowingGetterObject(['location'])),
      { href: null, pathname: null, search: null }
    );
    assert.deepEqual(readSafeWindowLocation(makeRevokedProxy({})), {
      href: null,
      pathname: null,
      search: null,
    });
    assert.deepEqual(
      readSafeWindowLocation({
        location: { href: 123, pathname: null, search: Symbol('s') },
      }),
      { href: null, pathname: null, search: null }
    );

    assert.equal(
      readSafeCurrentShareAuditUrl({
        location: { href: 'https://rate.vn/smartphones/iphone-16' },
      }),
      'https://rate.vn/smartphones/iphone-16'
    );
    assert.equal(
      readSafeCurrentShareAuditUrl(makeThrowingGetterObject(['location'])),
      'https://rate.vn'
    );
    assert.equal(
      readSafeCurrentShareAuditUrl({
        location: { href: 'javascript:alert(1)' },
      }),
      'https://rate.vn'
    );
  });

  it('writeTextToClipboardWithTimeout bounds hanging writes, absorbs late rejections, and handles throwing clipboards', async () => {
    const written: string[] = [];
    const okClipboard: ClipboardWriteLike = {
      writeText: async (text) => {
        written.push(text);
      },
    };
    assert.equal(
      await writeTextToClipboardWithTimeout(okClipboard, 'hello audit', 200),
      true
    );
    assert.deepEqual(written, ['hello audit']);

    // Rejects empty text and invalid clipboard objects
    assert.equal(await writeTextToClipboardWithTimeout(okClipboard, ''), false);
    assert.equal(
      await writeTextToClipboardWithTimeout(
        okClipboard,
        null as unknown as string
      ),
      false
    );
    assert.equal(await writeTextToClipboardWithTimeout(null, 'hi'), false);
    assert.equal(
      await writeTextToClipboardWithTimeout(makeRevokedProxy({}), 'hi'),
      false
    );
    assert.equal(
      await writeTextToClipboardWithTimeout(
        makeThrowingGetterObject(['writeText', 'write']),
        'hi'
      ),
      false
    );

    // Synchronous throw and async rejection return false cleanly
    assert.equal(
      await writeTextToClipboardWithTimeout(
        {
          writeText: () => {
            throw new Error('sync denied');
          },
        },
        'hi',
        100
      ),
      false
    );
    assert.equal(
      await writeTextToClipboardWithTimeout(
        {
          writeText: () => Promise.reject(new Error('async denied')),
        },
        'hi',
        100
      ),
      false
    );

    // Hanging writeText times out cleanly and late rejection does not cause unhandledRejection
    const hanging = deferred<void>();
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await writeTextToClipboardWithTimeout(
        { writeText: () => hanging.promise },
        'hanging payload',
        25
      );
      assert.equal(result, false);
      hanging.reject(new Error('late clipboard rejection'));
      await waitMs(20);
      assert.equal(unhandled, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // Falls back to ClipboardItem + clipboard.write when writeText is unavailable
    const writePayloads: unknown[] = [];
    class FakeClipboardItem {
      readonly data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    await withMockedGlobal(
      'ClipboardItem',
      { value: FakeClipboardItem, writable: true },
      async () => {
        const res = await writeTextToClipboardWithTimeout(
          {
            write: async (items: unknown) => {
              writePayloads.push(items);
            },
          },
          'fallback text',
          100
        );
        assert.equal(res, true);
        assert.equal(writePayloads.length, 1);
      }
    );
  });

  it('runGuardedShareAuditCopy prevents overlapping click races and cleans up on unmount', async () => {
    const states: boolean[] = [];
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
    const controller: GuardedShareAuditCopyController = {
      mountedRef,
      seqRef,
      timerRef,
      setCopied: (v) => states.push(v),
      clearTimer,
      resetDelayMs: 30,
    };

    // Click 1 starts slow, click 2 finishes fast; late click 1 must not clobber click 2
    const click1 = deferred<boolean>();
    const click2 = deferred<boolean>();
    const p1 = runGuardedShareAuditCopy(() => click1.promise, controller);
    const p2 = runGuardedShareAuditCopy(() => click2.promise, controller);

    click2.resolve(true);
    assert.equal(await p2, true);
    assert.deepEqual(states, [true]);

    // Click 1 fails late -> ignored because seq mismatch
    click1.resolve(false);
    assert.equal(await p1, false);
    assert.deepEqual(states, [true]);

    // Wait for click 2 reset timer
    await waitMs(45);
    assert.deepEqual(states, [true, false]);

    // Latest click throwing clears copied state to false cleanly
    const resFail = await runGuardedShareAuditCopy(async () => {
      throw new Error('copy boom');
    }, controller);
    assert.equal(resFail, false);
    assert.deepEqual(states, [true, false, false]);

    // Unmount while copy is in-flight suppresses state updates and timer scheduling
    const click3 = deferred<boolean>();
    const p3 = runGuardedShareAuditCopy(() => click3.promise, controller);
    mountedRef.current = false;
    click3.resolve(true);
    assert.equal(await p3, false);
    assert.deepEqual(states, [true, false, false]);
    assert.equal(timerRef.current, null);
  });
});

describe('ProductShareAuditButton Wave 163 blob & PNG anchor download guards (DOS/Rate#5572)', () => {
  it('appends <a> with rel="noopener", removes in finally, and defers URL.revokeObjectURL via revoker', async () => {
    const events: string[] = [];
    const revoked: string[] = [];
    let createdAnchor: ShareAuditDownloadAnchorLike | null = null;

    const fakeDoc: ShareAuditDownloadDocumentLike = {
      createElement: () => {
        const anchor: ShareAuditDownloadAnchorLike = {
          href: '',
          download: '',
          rel: '',
          click: () => {
            events.push(`click:${anchor.download}:${anchor.rel}`);
          },
          remove: () => {
            events.push('remove');
          },
        };
        createdAnchor = anchor;
        return anchor;
      },
      body: {
        appendChild: (node) => {
          events.push(`append:${node.rel}`);
          return node;
        },
      },
    };

    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 30,
      revokeObjectURL: (u) => {
        revoked.push(u);
        events.push(`revoke:${u}`);
      },
    });

    const blob = new Blob(['a,b\n1,2'], { type: 'text/csv;charset=utf-8;' });
    const ok = triggerShareAuditBlobDownload(blob, 'rate-product-iphone.csv', {
      document: fakeDoc,
      createObjectURL: () => 'blob:https://rate.vn/csv-1',
      revoker,
    });

    assert.equal(ok, true);
    assert.ok(createdAnchor);
    assert.equal(
      (createdAnchor as ShareAuditDownloadAnchorLike).rel,
      'noopener'
    );
    assert.equal(
      (createdAnchor as ShareAuditDownloadAnchorLike).download,
      'rate-product-iphone.csv'
    );
    // Anchor appended before click and removed synchronously in finally,
    // while object URL revocation is deferred via tracked timer!
    assert.deepEqual(events, [
      'append:noopener',
      'click:rate-product-iphone.csv:noopener',
      'remove',
    ]);
    assert.equal(revoked.length, 0);
    assert.equal(revoker.pendingCount(), 1);

    await waitMs(45);
    assert.deepEqual(revoked, ['blob:https://rate.vn/csv-1']);
    assert.equal(revoker.pendingCount(), 0);
  });

  it('revoker.flushAll cancels pending timers and revokes all URLs immediately on unmount', () => {
    const revoked: string[] = [];
    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 10_000,
      revokeObjectURL: (u) => {
        revoked.push(u);
        if (u === 'blob:throw') {
          throw new Error('revoke fail');
        }
      },
    });

    revoker.schedule('blob:one');
    revoker.schedule('blob:throw');
    revoker.schedule('blob:two');
    revoker.schedule('');
    assert.equal(revoker.pendingCount(), 3);

    revoker.flushAll();
    assert.equal(revoker.pendingCount(), 0);
    assert.deepEqual(revoked, ['blob:one', 'blob:throw', 'blob:two']);

    // Idempotent second flush
    revoker.flushAll();
    assert.deepEqual(revoked, ['blob:one', 'blob:throw', 'blob:two']);
  });

  it('removes anchor and immediately revokes object URL when anchor.click() throws', () => {
    const events: string[] = [];
    const revoked: string[] = [];
    const fakeDoc: ShareAuditDownloadDocumentLike = {
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        click: () => {
          events.push('click-throw');
          throw new Error('click blocked');
        },
        remove: () => {
          events.push('remove');
        },
      }),
      body: {
        appendChild: (node) => {
          events.push(`append:${node.rel}`);
          return node;
        },
      },
    };
    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 5_000,
      revokeObjectURL: (u) => revoked.push(`deferred:${u}`),
    });

    const ok = triggerShareAuditBlobDownload(
      new Blob(['{}'], { type: 'application/json' }),
      'rate-product-test.json',
      {
        document: fakeDoc,
        createObjectURL: () => 'blob:https://rate.vn/json-err',
        revokeObjectURL: (u) => {
          revoked.push(`immediate:${u}`);
        },
        revoker,
      }
    );

    assert.equal(ok, false);
    assert.deepEqual(events, ['append:noopener', 'click-throw', 'remove']);
    assert.deepEqual(revoked, ['immediate:blob:https://rate.vn/json-err']);
    assert.equal(revoker.pendingCount(), 0);
  });

  it('returns false without leaking when document.body is missing or appendChild throws', () => {
    const revoked: string[] = [];
    const noBodyDoc: ShareAuditDownloadDocumentLike = {
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        click: () => {},
      }),
      body: null,
    };
    assert.equal(
      triggerShareAuditBlobDownload(new Blob(['x']), 'a.csv', {
        document: noBodyDoc,
        createObjectURL: () => 'blob:never',
        revokeObjectURL: (u) => revoked.push(u),
      }),
      false
    );
    assert.deepEqual(revoked, []);

    let removed = false;
    const throwingAppendDoc: ShareAuditDownloadDocumentLike = {
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        click: () => {},
        remove: () => {
          removed = true;
        },
      }),
      body: {
        appendChild: () => {
          throw new Error('append denied');
        },
      },
    };
    const revokedOnAppend: string[] = [];
    assert.equal(
      triggerShareAuditBlobDownload(new Blob(['x']), 'a.csv', {
        document: throwingAppendDoc,
        createObjectURL: () => 'blob:append-err',
        revokeObjectURL: (u) => revokedOnAppend.push(u),
      }),
      false
    );
    assert.equal(removed, false);
    assert.deepEqual(revokedOnAppend, ['blob:append-err']);
  });

  it('triggerShareAuditAnchorDownload guards Truth Card PNG downloads in try/finally and rejects unsafe URLs', () => {
    const events: string[] = [];
    const fakeDoc: ShareAuditDownloadDocumentLike = {
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        click: () => {
          events.push('click');
          throw new Error('click failed');
        },
        remove: () => {
          events.push('remove');
        },
      }),
      body: {
        appendChild: (node) => {
          events.push(`append:${node.rel}:${node.href}:${node.download}`);
          return node;
        },
      },
    };

    const ogUrl = resolveShareAuditOgDownloadUrl({
      slug: 'iphone-16-pro',
      pathname: null,
      search: null,
      locale: 'en',
    });
    assert.ok(ogUrl);

    // Even when click throws, remove() runs in finally so no orphan <a> leaks
    const failedOk = triggerShareAuditAnchorDownload(
      ogUrl,
      'rate-truth-card-iphone-16-pro-4x5.png',
      { document: fakeDoc }
    );
    assert.equal(failedOk, false);
    assert.equal(events.length, 3);
    assert.match(events[0]!, /^append:noopener:\/api\/v1\/rate\/og\?/);
    assert.equal(events[1], 'click');
    assert.equal(events[2], 'remove');

    // Happy path appends with rel=noopener, clicks, and removes in finally
    const okEvents: string[] = [];
    const okDoc: ShareAuditDownloadDocumentLike = {
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        click: () => {
          okEvents.push('click');
        },
        remove: () => {
          okEvents.push('remove');
        },
      }),
      body: {
        appendChild: (node) => {
          okEvents.push(`append:${node.rel}:${node.download}`);
          return node;
        },
      },
    };
    assert.equal(
      triggerShareAuditAnchorDownload(
        ogUrl,
        'rate-truth-card-iphone-16-pro-4x5.png',
        { document: okDoc }
      ),
      true
    );
    assert.deepEqual(okEvents, [
      'append:noopener:rate-truth-card-iphone-16-pro-4x5.png',
      'click',
      'remove',
    ]);

    // Rejects unsafe download URLs and blank filenames
    for (const badUrl of [
      'javascript:alert(1)',
      'data:image/png;base64,abc',
      '//evil.example/card.png',
      '/../secret.png',
      'https://user:pass@rate.vn/card.png',
      '',
      null,
      undefined,
    ]) {
      assert.equal(
        triggerShareAuditAnchorDownload(badUrl, 'card.png', {
          document: fakeDoc,
        }),
        false
      );
    }
    assert.equal(
      triggerShareAuditAnchorDownload(ogUrl, '   ', { document: fakeDoc }),
      false
    );
  });
});

describe('ProductShareAuditButton Wave 163 currency, radar, translator, and locale guards (DOS/Rate#5572)', () => {
  it('normalizeShareAuditCurrency strictly normalizes to VND | PCT', () => {
    assert.equal(normalizeShareAuditCurrency('VND'), 'VND');
    assert.equal(normalizeShareAuditCurrency('PCT'), 'PCT');
    assert.equal(normalizeShareAuditCurrency('  pct  '), 'PCT');
    for (const raw of [
      'USD',
      'EUR',
      'BTC',
      'PCT\u0000',
      'PCT\n',
      '\uD800PCT',
      '',
      '   ',
      null,
      undefined,
      123,
      true,
      Symbol('currency'),
      {},
      makeRevokedProxy({}),
    ]) {
      assert.equal(
        normalizeShareAuditCurrency(raw),
        'VND',
        `expected VND for ${String(typeof raw)}`
      );
    }
  });

  it('sanitizeShareAuditRadarSignal rejects non-plain records, inherited prototypes, revoked Proxies, and all-throwing getters', () => {
    for (const invalid of [
      null,
      undefined,
      '',
      'genuine_deal',
      123,
      true,
      Symbol('radar'),
      [],
      new Date(),
      new Map(),
      {},
      makeRevokedProxy(VALID_RADAR_FLOOR),
      Object.create(VALID_RADAR_FLOOR),
      makeThrowingGetterObject([
        'verdict',
        'currency',
        'savingsPct',
        'fakeMarkupPct',
        'spreadPct',
        'genuineDeal',
        'fakeSaleTrap',
        'priceSpread',
      ]),
    ]) {
      assert.equal(
        sanitizeShareAuditRadarSignal(invalid),
        null,
        `expected null for hostile radarSignal (${String(typeof invalid)})`
      );
    }

    // Valid signals pass through cleanly as detached plain snapshots
    const validSnap = sanitizeShareAuditRadarSignal(VALID_RADAR_FLOOR);
    assert.ok(validSnap);
    assert.equal(validSnap.verdict, 'genuine_deal');
    assert.equal(validSnap.savingsPct, 14.5);
    assert.equal(validSnap.spreadPct, 21.3);
    assert.equal(validSnap.genuineDeal?.verdict, 'genuine_all_time_low');

    // EMPTY_RADAR_SIGNAL remains accepted
    const emptySnap = sanitizeShareAuditRadarSignal(EMPTY_RADAR_SIGNAL);
    assert.ok(emptySnap);
    assert.equal(emptySnap.verdict, 'none');

    // Inherited genuineDeal.verdict cannot spoof multi-platform floor
    const spoofedFloor = sanitizeShareAuditRadarSignal({
      verdict: 'genuine_deal',
      savingsPct: 12,
      fakeMarkupPct: 0,
      spreadPct: 15,
      genuineDeal: Object.create({ verdict: 'genuine_all_time_low' }),
      fakeSaleTrap: null,
      priceSpread: null,
    });
    assert.ok(spoofedFloor);
    assert.equal(spoofedFloor.genuineDeal, null);

    // Partial throwing getter survives cleanly without throwing
    const partialThrowing: Record<string, unknown> = {
      spreadPct: 18.5,
      genuineDeal: makeThrowingGetterObject(['verdict']),
    };
    Object.defineProperty(partialThrowing, 'verdict', {
      enumerable: true,
      get() {
        throw new Error('hostile verdict getter');
      },
    });
    const partialSnap = sanitizeShareAuditRadarSignal(partialThrowing);
    assert.ok(partialSnap);
    assert.equal(partialSnap.verdict, 'none');
    assert.equal(partialSnap.spreadPct, 18.5);
    assert.equal(partialSnap.genuineDeal, null);
  });

  it('guards JSON export currency, hostile radarSignal, throwing getters, and preserves expertScore10 machine field', () => {
    const payload = buildShareAuditJsonPayload({
      name: '  iPhone 16 Pro\u0000  ',
      brand: 'Apple',
      modelKey: 'apple-iphone-16-pro',
      userScore5: 4.7,
      expertScore10: 8.6,
      authenticReviews: 40,
      minPriceVnd: 25_990_000,
      currency: 'USD' as unknown as string,
      offerCount: 5,
      keySpecLine: '  A18 Pro   OLED  ',
      radarSignal: Object.create(VALID_RADAR_FLOOR) as RadarSignal,
      locale: 'en',
      exportedAt: '2026-12-27T00:00:00.000Z',
    });

    assert.equal(payload.product.currency, 'VND');
    assert.equal(payload.product.expertScore10, 8.6);
    assert.equal(payload.product.expertScoreOrigin, 'external_expert');
    assert.equal(payload.product.dealRadar, null);
    assert.equal(payload.product.name, 'iPhone 16 Pro');
    assert.equal(payload.product.keySpecLine, 'A18 Pro OLED');

    const pctPayload = buildShareAuditJsonPayload({
      name: 'Savings 12M',
      brand: 'Bank A',
      modelKey: 'bank-a-12m',
      userScore5: 4.2,
      expertScore10: 7.4,
      isAutomatedBenchmark: true,
      authenticReviews: 12,
      minPriceVnd: 5.45,
      currency: 'pct',
      offerCount: 2,
      radarSignal: VALID_RADAR_FLOOR,
      locale: 'vi',
    });
    assert.equal(pctPayload.product.currency, 'PCT');
    assert.equal(pctPayload.product.minPrice, 5.45);
    assert.equal(pctPayload.product.expertScoreOrigin, 'automated_benchmark');
    assert.deepEqual(pctPayload.product.dealRadar, {
      verdict: 'genuine_deal',
      savingsPct: 14.5,
      fakeMarkupPct: 0,
      spreadPct: 21.3,
    });

    // Hostile top-level params object (revoked Proxy) does not throw
    const revokedPayload = buildShareAuditJsonPayload(
      makeRevokedProxy({}) as unknown as Parameters<
        typeof buildShareAuditJsonPayload
      >[0]
    );
    assert.equal(revokedPayload.product.currency, 'VND');
    assert.equal(revokedPayload.product.dealRadar, null);

    // Circular object returns null from serializeShareAuditJson
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(serializeShareAuditJson(circular), null);
    assert.ok(serializeShareAuditJson(payload)?.includes('"currency": "VND"'));
  });

  it('guards CSV export against hostile radarSignal, throwing/non-string t(...), and preserves 5-star expert score', () => {
    const csvT = (key: ShareAuditCsvTranslatorKey) => key;

    // Invalid/inherited radarSignal omits radar columns completely
    const csvNoRadar = buildShareAuditCsvContent({
      name: 'iPhone 16 Pro',
      brand: 'Apple',
      modelKey: 'iphone-16-pro',
      userScore5: 4.6,
      expertScore10: 8.6,
      authenticReviews: 25,
      minPriceVnd: 24_990_000,
      currency: 'VND',
      offerCount: 4,
      keySpecLine: 'A18 Pro',
      radarSignal: Object.create(VALID_RADAR_FLOOR) as RadarSignal,
      locale: 'en',
      t: csvT,
    });
    assert.ok(csvNoRadar.startsWith('\uFEFF'));
    assert.equal(csvNoRadar.includes('RadarVerdict'), false);
    // Expert score in CSV is 5-star scale (8.6 -> 4.3), never 8.6
    assert.ok(csvNoRadar.includes(',4.3,'));
    assert.equal(csvNoRadar.includes(',8.6,'), false);

    // Valid radarSignal appends radar columns
    const csvWithRadar = buildShareAuditCsvContent({
      name: 'iPhone 16 Pro',
      brand: 'Apple',
      modelKey: 'iphone-16-pro',
      userScore5: 4.6,
      expertScore10: 8.6,
      authenticReviews: 25,
      minPriceVnd: 24_990_000,
      currency: 'VND',
      offerCount: 4,
      radarSignal: VALID_RADAR_FLOOR,
      locale: 'en',
      t: csvT,
    });
    assert.ok(csvWithRadar.includes('RadarVerdict'));
    assert.ok(csvWithRadar.includes('genuine_deal,14.5,0.0,21.3'));

    // Throwing / non-string translator never crashes CSV generation
    const hostileCsv = buildShareAuditCsvContent({
      name: 'Phone',
      brand: 'Brand',
      modelKey: 'model-1',
      userScore5: 4.5,
      expertScore10: 8,
      authenticReviews: 10,
      minPriceVnd: 10_000_000,
      offerCount: 2,
      locale: 'vi',
      t: ((key: ShareAuditCsvTranslatorKey) => {
        if (key === 'shareAuditCsvColDevice') {
          throw new Error('missing key');
        }
        if (key === 'shareAuditCsvColBrand') {
          return Symbol('bad') as unknown as string;
        }
        return 123 as unknown as string;
      }) as (key: ShareAuditCsvTranslatorKey) => string,
    });
    assert.ok(hostileCsv.startsWith('\uFEFF'));
    assert.ok(hostileCsv.includes('Phone'));
  });

  it('safeShareAuditTranslate and buildShareAuditMarkdown guard throws/non-strings and pass locale consistently', () => {
    assert.equal(
      safeShareAuditTranslate(
        () => {
          throw new Error('boom');
        },
        'k',
        undefined,
        'fb'
      ),
      'fb'
    );
    assert.equal(
      safeShareAuditTranslate(() => Symbol('x'), 'k', undefined, 'fb'),
      'fb'
    );
    assert.equal(safeShareAuditTranslate(null, 'k', undefined, 'fb'), 'fb');
    assert.equal(
      safeShareAuditTranslate(() => 'ok', 'k'),
      'ok'
    );

    // Throwing translator in buildShareAuditMarkdown never throws and returns empty string
    const emptyMd = buildShareAuditMarkdown({
      name: 'Phone',
      brand: 'Brand',
      modelKey: 'k',
      userScore5: 4.5,
      expertScore10: 8.6,
      authenticReviews: 10,
      minPriceVnd: 10_000_000,
      offerCount: 2,
      url: 'https://rate.vn/smartphones/phone',
      locale: 'en',
      t: () => {
        throw new Error('i18n broken');
      },
    });
    assert.equal(emptyMd, '');

    // Partial non-string translator returns only valid string lines
    const partialMd = buildShareAuditMarkdown({
      name: 'Phone',
      brand: 'Brand',
      modelKey: 'a`b',
      userScore5: 4.5,
      expertScore10: 8.6,
      authenticReviews: 10,
      minPriceVnd: 10_000_000,
      offerCount: 2,
      radarSignal: Object.create(VALID_RADAR_FLOOR) as RadarSignal,
      url: 'https://rate.vn/smartphones/phone',
      locale: 'en',
      t: ((
        key: ShareAuditMarkdownTranslatorKey,
        values?: Record<string, string | number>
      ) => {
        if (key === 'shareAuditMdUserScore') {
          return null as unknown as string;
        }
        if (key === 'shareAuditMdMinPrice') {
          throw new Error('bad key');
        }
        return `${key}:${JSON.stringify(values ?? {})}`;
      }) as (
        key: ShareAuditMarkdownTranslatorKey,
        values?: Record<string, string | number>
      ) => string,
    });
    assert.ok(partialMd.includes('shareAuditMdTitle'));
    assert.ok(partialMd.includes('★ 4.3'));
    assert.equal(partialMd.includes('shareAuditMdRadar'), false);
    assert.equal(partialMd.includes('shareAuditMdUserScore:'), false);
    assert.equal(partialMd.includes('shareAuditMdMinPrice:'), false);

    // sanitizeShareAuditText & sanitizeShareAuditCodeSpan accept locale consistently
    assert.equal(
      sanitizeShareAuditText('  iPhone   16  ', 160, 'vi'),
      'iPhone 16'
    );
    assert.equal(
      sanitizeShareAuditCodeSpan('apple`iphone  16', 120, 'en'),
      "apple'iphone 16"
    );
  });
});

describe('ProductShareAuditButton Wave 163 SSR & source hygiene invariants (DOS/Rate#5572)', () => {
  it('preserves exact SSR markup, test IDs, and 5-star display across vi and en locales', () => {
    for (const [locale, messages] of [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: messages as unknown as Record<string, unknown>,
          },
          React.createElement(ProductShareAuditButton, {
            slug: 'iphone-16-pro',
            name: 'iPhone 16 Pro',
            brand: 'Apple',
            modelKey: 'iphone-16-pro',
            userScore5: 4.8,
            expertScore10: 8.6,
            authenticReviews: 42,
            minPriceVnd: 25_990_000,
            currency: 'VND',
            categorySlug: 'smartphones',
            offerCount: 5,
            radarSignal: VALID_RADAR_FLOOR,
          })
        )
      );
      assert.match(html, /class="inline-flex flex-wrap items-center gap-2"/);
      assert.match(html, /class="rate-export-menu"/);
      assert.match(html, /data-testid="product-export-og-png-btn"/);
      assert.match(html, /data-testid="product-export-csv-btn"/);
      assert.match(html, /data-testid="product-export-json-btn"/);
      assert.equal(/\/\s*10\b/.test(html), false);
    }
  });

  it('enforces Wave 163 lifecycle, rel=noopener, locale consistency, and dash hygiene in source', () => {
    const src = readFileSync(COMPONENT_PATH, 'utf8');
    assert.match(src, /copiedMdSeqRef\s*=\s*useRef\(0\)/);
    assert.match(src, /copiedUrlSeqRef\s*=\s*useRef\(0\)/);
    assert.match(src, /objectUrlRevokerRef\s*=\s*useRef</);
    assert.match(src, /objectUrlRevokerRef\.current\?\.flushAll\(\)/);
    assert.match(src, /anchor\.rel\s*=\s*'noopener'/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
  });
});
