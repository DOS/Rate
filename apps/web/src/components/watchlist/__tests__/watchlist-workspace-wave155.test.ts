import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  MAX_WATCHLIST_GET_RESPONSE_BYTES,
  MAX_WATCHLIST_POST_RESPONSE_BYTES,
  MAX_WATCHLIST_PRODUCT_RESPONSE_BYTES,
  WATCHLIST_GET_TIMEOUT_MS,
  WATCHLIST_POST_TIMEOUT_MS,
  isAbortError,
  parseWatchlistCloudSyncResponse,
  readSafeWatchlistStatus,
  readWatchlistJsonRecord,
  resolveWatchlistUnsubscribeResponseStatus,
  runWatchlistChooseSizeCloudSync,
  runWatchlistCloudAlertsSync,
  runWatchlistTargetUpdateCloudSync,
  runWatchlistUnsubscribeSubmit,
  startSizePickerLoad,
  startWatchlistLiveDealsRefresh,
  type LiveWatchlistDeal,
  type WatchlistCloudSyncStatus,
  type WatchlistFetchResponseLike,
  type WatchlistUnsubscribeBannerState,
} from '../WatchlistWorkspace';
import type { WatchlistItem } from '../watchlist-store';
import type { WatchlistSizeChoice } from '../../../lib/watchlist-sizes';

const testDir = dirname(fileURLToPath(import.meta.url));
const workspaceFilePath = join(testDir, '..', 'WatchlistWorkspace.tsx');
const workspaceSource = readFileSync(workspaceFilePath, 'utf8');
const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');

const ORIG_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIG_FETCH;
});

function makeItem(slug = 'iphone-16-256gb'): WatchlistItem {
  return {
    slug,
    name: 'iPhone 16 256GB',
    brand: 'Apple',
    categoryPath: '/smartphones',
    currency: 'VND',
    thumbnail: '/images/iphone.png',
    priceWhenAdded: 22_000_000,
    targetPrice: 20_000_000,
    addedAt: '2026-01-01T00:00:00.000Z',
  };
}

const SYNC_MESSAGES = {
  sizeRequiredTitle: 'Choose a size',
  cloudLoginRequired: 'Sign in required',
  cloudSavedAll: (saved: number) => `Saved ${saved}`,
  cloudSavedPartial: (saved: number, total: number, errorSuffix: string) =>
    `Saved ${saved}/${total}${errorSuffix}`,
  cloudSaveError: 'Cloud sync error',
} as const;

function splitUtf8Chunks(text: string, chunkSize = 16 * 1024): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, offset + chunkSize));
  }
  return chunks;
}

function makeStreamingJsonResponse(
  chunks: Uint8Array[],
  options: {
    status?: number;
    ok?: boolean;
    headers?: Record<string, string>;
  } = {}
) {
  let cancelCalls = 0;
  let readCalls = 0;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      readCalls += 1;
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelCalls += 1;
    },
  });
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    ...(options.headers ?? {}),
  });
  const response = new Response(stream, {
    status: options.status ?? 200,
    headers,
  });
  return {
    response,
    get cancelCalls() {
      return cancelCalls;
    },
    get readCalls() {
      return readCalls;
    },
  };
}

function makeSyntheticJsonMock(options: {
  ok?: boolean;
  status?: number;
  type?: string;
  contentType?: string;
  contentLength?: string;
  jsonValue?: unknown;
  textValue?: string;
}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const headers = new Headers();
  headers.set('content-type', options.contentType ?? 'application/json');
  if (options.contentLength !== undefined) {
    headers.set('content-length', options.contentLength);
  }
  const base: Record<string, unknown> = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    headers,
    body: {
      cancel: () => {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
  };
  if (options.type !== undefined) {
    base.type = options.type;
  }
  if (options.textValue !== undefined) {
    base.text = async () => options.textValue!;
  } else {
    base.json = async () => {
      jsonCalls += 1;
      return options.jsonValue;
    };
  }
  return {
    response: base as unknown as Response,
    get cancelCalls() {
      return cancelCalls;
    },
    get jsonCalls() {
      return jsonCalls;
    },
  };
}

function makeHostileStatusResponse(mode: 'status' | 'ok') {
  let cancelCalls = 0;
  const obj: Record<string, unknown> = {
    headers: new Headers({ 'content-type': 'application/json' }),
    body: {
      cancel: () => {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
    json: async () => ({ ok: true, persistedInCloud: true }),
  };
  if (mode === 'status') {
    Object.defineProperty(obj, 'status', {
      get() {
        throw new Error('status getter boom');
      },
    });
    obj.ok = true;
  } else {
    obj.status = 200;
    Object.defineProperty(obj, 'ok', {
      get() {
        throw new Error('ok getter boom');
      },
    });
  }
  return {
    response: obj as unknown as Response,
    get cancelCalls() {
      return cancelCalls;
    },
  };
}

function makeHostileSignal(mode: 'aborted' | 'add' | 'remove'): AbortSignal {
  const signal: Record<string, unknown> = {};
  if (mode === 'aborted') {
    Object.defineProperty(signal, 'aborted', {
      get() {
        throw new Error('aborted getter boom');
      },
    });
    signal.addEventListener = () => {};
    signal.removeEventListener = () => {};
  } else if (mode === 'add') {
    signal.aborted = false;
    signal.addEventListener = () => {
      throw new Error('addEventListener boom');
    };
    signal.removeEventListener = () => {};
  } else {
    signal.aborted = false;
    signal.addEventListener = () => {};
    signal.removeEventListener = () => {
      throw new Error('removeEventListener boom');
    };
  }
  return signal as unknown as AbortSignal;
}

describe('WatchlistWorkspace Wave 155 constants, bounded reads, and hostile accessor guards', () => {
  it('exports explicit GET (512 KiB), product-detail (4 MiB), and POST (64 KiB) byte caps and positive timeouts', () => {
    assert.equal(MAX_WATCHLIST_GET_RESPONSE_BYTES, 512 * 1024);
    assert.equal(MAX_WATCHLIST_PRODUCT_RESPONSE_BYTES, 4 * 1024 * 1024);
    assert.equal(MAX_WATCHLIST_POST_RESPONSE_BYTES, 64 * 1024);
    assert.ok(WATCHLIST_GET_TIMEOUT_MS >= 1_000);
    assert.ok(WATCHLIST_POST_TIMEOUT_MS >= 1_000);
  });

  it('readWatchlistJsonRecord enforces streaming UTF-8 byte caps and cancels oversized streams', async () => {
    const encoder = new TextEncoder();
    const okPayload = JSON.stringify({ ok: true, data: 'x'.repeat(128) });
    const okStream = makeStreamingJsonResponse([encoder.encode(okPayload)]);
    const parsedOk = await readWatchlistJsonRecord(
      okStream.response,
      undefined,
      1024
    );
    assert.deepEqual(parsedOk, { ok: true, data: 'x'.repeat(128) });
    assert.equal(okStream.cancelCalls, 0);

    // Multi-chunk stream exceeding maxBytes must fail closed and cancel the reader.
    const bigChunk = encoder.encode('a'.repeat(400));
    const oversizeStream = makeStreamingJsonResponse([
      encoder.encode('{"ok":true,"pad":"'),
      bigChunk,
      bigChunk,
      bigChunk,
      encoder.encode('"}'),
    ]);
    const parsedOversize = await readWatchlistJsonRecord(
      oversizeStream.response,
      undefined,
      512
    );
    assert.equal(parsedOversize, null);
    assert.equal(oversizeStream.cancelCalls, 1);

    // Multi-byte UTF-8 overflow (char length < cap, byte length > cap).
    const utf8Str = '\u2603'.repeat(200); // 600 UTF-8 bytes, 200 UTF-16 code units
    const utf8Payload = JSON.stringify({ ok: true, s: utf8Str });
    const utf8Stream = makeStreamingJsonResponse(
      splitUtf8Chunks(utf8Payload, 200)
    );
    assert.equal(
      await readWatchlistJsonRecord(utf8Stream.response, undefined, 400),
      null
    );
    assert.equal(utf8Stream.cancelCalls, 1);

    // Declared Content-Length exceeding cap cancels immediately before reading.
    const declaredBig = makeStreamingJsonResponse(
      [encoder.encode('{"ok":true}')],
      {
        headers: {
          'content-length': String(MAX_WATCHLIST_POST_RESPONSE_BYTES + 1),
        },
      }
    );
    assert.equal(
      await readWatchlistJsonRecord(
        declaredBig.response,
        undefined,
        MAX_WATCHLIST_POST_RESPONSE_BYTES
      ),
      null
    );
    assert.equal(declaredBig.readCalls, 0);
    assert.equal(declaredBig.cancelCalls, 1);

    // Malformed Content-Length header fails closed.
    for (const badLen of ['-1', '123, 123', 'abc', '12\r\n34', '1e3']) {
      let cancelCalls = 0;
      let jsonCalls = 0;
      const mockRes: WatchlistFetchResponseLike = {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === 'content-type') return 'application/json';
            if (lower === 'content-length') return badLen;
            return null;
          },
        },
        body: {
          cancel: () => {
            cancelCalls += 1;
            return Promise.resolve();
          },
        },
        json: async () => {
          jsonCalls += 1;
          return { ok: true };
        },
      };
      assert.equal(await readWatchlistJsonRecord(mockRes), null);
      assert.equal(cancelCalls, 1);
      assert.equal(jsonCalls, 0);
    }
  });

  it('readWatchlistJsonRecord enforces bounded fallback on synthetic json() and text() mocks', async () => {
    const bigSynthetic = makeSyntheticJsonMock({
      jsonValue: { ok: true, pad: 'z'.repeat(2048) },
    });
    assert.equal(
      await readWatchlistJsonRecord(bigSynthetic.response, undefined, 512),
      null
    );
    assert.equal(bigSynthetic.cancelCalls, 1);

    // Circular object in synthetic json() mock is rejected.
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const circularMock = makeSyntheticJsonMock({ jsonValue: circular });
    assert.equal(
      await readWatchlistJsonRecord(circularMock.response, undefined, 1024),
      null
    );
    assert.equal(circularMock.cancelCalls, 1);

    // Write-only accessor in synthetic json() mock is rejected.
    const writeOnly: Record<string, unknown> = { ok: true };
    Object.defineProperty(writeOnly, 'secret', {
      enumerable: true,
      set() {},
    });
    const writeOnlyMock = makeSyntheticJsonMock({ jsonValue: writeOnly });
    assert.equal(
      await readWatchlistJsonRecord(writeOnlyMock.response, undefined, 1024),
      null
    );
    assert.equal(writeOnlyMock.cancelCalls, 1);

    // Synthetic text()-only mock enforces UTF-8 byte cap.
    const bigTextMock = makeSyntheticJsonMock({
      textValue: JSON.stringify({ ok: true, pad: '\u2603'.repeat(200) }),
    });
    assert.equal(
      await readWatchlistJsonRecord(bigTextMock.response, undefined, 300),
      null
    );
    assert.equal(bigTextMock.cancelCalls, 1);
  });

  it('readWatchlistJsonRecord rejects own __proto__ on both streaming and synthetic records', async () => {
    const encoder = new TextEncoder();
    const topLevelProto = makeStreamingJsonResponse([
      encoder.encode('{"__proto__":{"polluted":true},"ok":true}'),
    ]);
    assert.equal(
      await readWatchlistJsonRecord(
        topLevelProto.response,
        undefined,
        MAX_WATCHLIST_POST_RESPONSE_BYTES
      ),
      null
    );

    const nestedProto = makeStreamingJsonResponse([
      encoder.encode('{"ok":true,"items":{"__proto__":{"polluted":true}}}'),
    ]);
    assert.equal(
      await readWatchlistJsonRecord(
        nestedProto.response,
        undefined,
        MAX_WATCHLIST_GET_RESPONSE_BYTES
      ),
      null
    );

    const synthProto: Record<string, unknown> = { ok: true };
    Object.defineProperty(synthProto, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    const synthMock = makeSyntheticJsonMock({ jsonValue: synthProto });
    assert.equal(
      await readWatchlistJsonRecord(synthMock.response, undefined, 1024),
      null
    );
    assert.equal(synthMock.cancelCalls, 1);

    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(200, synthProto),
      'error'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(200.5, {
        ok: true,
        unsubscribed: true,
      }),
      'error'
    );
  });

  it('guards hostile Response properties, locked/used bodies, and hostile AbortSignal methods', async () => {
    // Non-basic/cors/default Response.type fails closed.
    for (const badType of ['opaque', 'opaqueredirect', 'error']) {
      const mock = makeSyntheticJsonMock({
        type: badType,
        jsonValue: { ok: true },
      });
      assert.equal(readSafeWatchlistStatus(mock.response), null);
      assert.equal(await readWatchlistJsonRecord(mock.response), null);
      assert.equal(mock.cancelCalls, 1);
      assert.equal(mock.jsonCalls, 0);
    }

    // Throwing status getter fails closed.
    const badStatus = makeHostileStatusResponse('status');
    assert.equal(readSafeWatchlistStatus(badStatus.response), null);
    assert.equal(await readWatchlistJsonRecord(badStatus.response), null);
    assert.equal(badStatus.cancelCalls, 1);

    // bodyUsed === true or body.locked === true fails closed.
    let usedCancel = 0;
    const usedRes: WatchlistFetchResponseLike = {
      ok: true,
      status: 200,
      bodyUsed: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          usedCancel += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true }),
    };
    assert.equal(await readWatchlistJsonRecord(usedRes), null);
    assert.equal(usedCancel, 1);

    let lockedCancel = 0;
    const lockedRes: WatchlistFetchResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        locked: true,
        cancel: () => {
          lockedCancel += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true }),
    };
    assert.equal(await readWatchlistJsonRecord(lockedRes), null);
    assert.equal(lockedCancel, 1);

    // Hostile AbortSignal throwing on .aborted, .addEventListener, or .removeEventListener
    // never crashes on either streaming or synthetic paths.
    const encoder = new TextEncoder();
    for (const mode of ['aborted', 'add'] as const) {
      const streamRes = makeStreamingJsonResponse([
        encoder.encode('{"ok":true}'),
      ]);
      assert.equal(
        await readWatchlistJsonRecord(
          streamRes.response,
          makeHostileSignal(mode),
          1024
        ),
        null
      );
      assert.equal(streamRes.cancelCalls, 1);

      const synthRes = makeSyntheticJsonMock({ jsonValue: { ok: true } });
      assert.equal(
        await readWatchlistJsonRecord(
          synthRes.response,
          makeHostileSignal(mode),
          1024
        ),
        null
      );
      assert.equal(synthRes.cancelCalls, 1);
    }

    // Throwing removeEventListener during cleanup still resolves cleanly without throwing.
    const removeSignalStream = makeStreamingJsonResponse([
      encoder.encode('{"ok":true}'),
    ]);
    assert.deepEqual(
      await readWatchlistJsonRecord(
        removeSignalStream.response,
        makeHostileSignal('remove'),
        1024
      ),
      { ok: true }
    );
    const removeSignalSynth = makeSyntheticJsonMock({
      jsonValue: { ok: true },
    });
    assert.deepEqual(
      await readWatchlistJsonRecord(
        removeSignalSynth.response,
        makeHostileSignal('remove'),
        1024
      ),
      { ok: true }
    );

    // isAbortError catches throwing .name getter and Proxy traps.
    const hostileErr = {};
    Object.defineProperty(hostileErr, 'name', {
      get() {
        throw new Error('name getter boom');
      },
    });
    assert.equal(isAbortError(hostileErr), false);
    const hostileProxy = new Proxy(
      {},
      {
        has() {
          throw new Error('proxy has trap boom');
        },
      }
    );
    assert.equal(isAbortError(hostileProxy), false);
  });
});

describe('WatchlistWorkspace Wave 155 GET executors (timeout, unsolicited AbortError, caps)', () => {
  it('startWatchlistLiveDealsRefresh aborts on timeout, cancels late response, and rejects >512 KiB', async () => {
    let seenSignal: AbortSignal | null | undefined;
    let resolveStalled!: (res: Response) => void;
    let lateCancelCalls = 0;
    const delivered: Array<Record<string, LiveWatchlistDeal>> = [];

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveStalled = resolve;
      });
    }) as typeof fetch;

    const cleanup = startWatchlistLiveDealsRefresh({
      slugs: 'iphone-16',
      locale: 'vi',
      timeoutMs: 25,
      onDeals: (deals) => delivered.push(deals),
    });

    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, false);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(seenSignal.aborted, true);

    // Late resolution after timeout must cancel unread body and never deliver deals.
    resolveStalled({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          lateCancelCalls += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true, items: { 'iphone-16': {} } }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    cleanup();

    assert.equal(lateCancelCalls, 1);
    assert.equal(delivered.length, 0);

    // Oversized (>512 KiB) streaming response is rejected and cancelled.
    const bigBody = JSON.stringify({
      ok: true,
      items: {
        'iphone-16': {
          pad: 'x'.repeat(MAX_WATCHLIST_GET_RESPONSE_BYTES + 40 * 1024),
        },
      },
    });
    const bigStream = makeStreamingJsonResponse(splitUtf8Chunks(bigBody));
    globalThis.fetch = (async () => bigStream.response) as typeof fetch;

    const cleanupBig = startWatchlistLiveDealsRefresh({
      slugs: 'iphone-16',
      locale: 'vi',
      onDeals: (deals) => delivered.push(deals),
    });
    await new Promise((r) => setTimeout(r, 30));
    cleanupBig();

    assert.equal(bigStream.cancelCalls, 1);
    assert.equal(delivered.length, 0);

    // Throwing res.ok and res.status both fail closed and cancel unread body.
    for (const mode of ['status', 'ok'] as const) {
      const hostile = makeHostileStatusResponse(mode);
      globalThis.fetch = (async () => hostile.response) as typeof fetch;
      const stop = startWatchlistLiveDealsRefresh({
        slugs: 'iphone-16',
        locale: 'vi',
        onDeals: (deals) => delivered.push(deals),
      });
      await new Promise((r) => setTimeout(r, 20));
      stop();
      assert.equal(hostile.cancelCalls, 1);
      assert.equal(delivered.length, 0);
    }
  });

  it('startSizePickerLoad invokes onFail() on timeout and unsolicited AbortError, but not on genuine caller abort', async () => {
    const abortRef: { current: AbortController | null } = { current: null };
    let seenSignal: AbortSignal | null | undefined;
    let resolveStalled!: (res: Response) => void;
    let lateCancelCalls = 0;
    let failCount = 0;
    const delivered: WatchlistSizeChoice[][] = [];

    // 1. Stalled fetch times out -> invokes onFail(), cancels late response, clears abortRef.
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveStalled = resolve;
      });
    }) as typeof fetch;

    await startSizePickerLoad({
      slug: 'iphone-16',
      locale: 'vi',
      abortRef,
      timeoutMs: 25,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => delivered.push(choices),
      onFail: () => {
        failCount += 1;
      },
    });

    assert.equal(seenSignal?.aborted, true);
    assert.equal(failCount, 1);
    assert.equal(abortRef.current, null);
    assert.equal(delivered.length, 0);

    resolveStalled({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          lateCancelCalls += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true, data: { variants: [] } }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateCancelCalls, 1);

    // 2. Unsolicited AbortError while caller did NOT abort -> invokes onFail().
    globalThis.fetch = (async () => {
      throw new DOMException('Upstream proxy aborted', 'AbortError');
    }) as typeof fetch;

    await startSizePickerLoad({
      slug: 'iphone-16',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => delivered.push(choices),
      onFail: () => {
        failCount += 1;
      },
    });
    assert.equal(failCount, 2);
    assert.equal(abortRef.current, null);

    // 3. Genuine caller/unmount abort -> suppresses onFail().
    const callerAbortRef: { current: AbortController | null } = {
      current: null,
    };
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Caller aborted', 'AbortError'));
        });
      })) as typeof fetch;

    const pAbort = startSizePickerLoad({
      slug: 'iphone-16',
      locale: 'vi',
      abortRef: callerAbortRef,
      timeoutMs: 5_000,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => delivered.push(choices),
      onFail: () => {
        failCount += 1;
      },
    });
    callerAbortRef.current?.abort();
    await pAbort;
    assert.equal(failCount, 2);
    assert.equal(callerAbortRef.current, null);

    // 4. Hostile throwing res.ok / res.status -> cancels unread body and invokes onFail().
    for (const mode of ['status', 'ok'] as const) {
      const hostile = makeHostileStatusResponse(mode);
      globalThis.fetch = (async () => hostile.response) as typeof fetch;
      await startSizePickerLoad({
        slug: 'iphone-16',
        locale: 'vi',
        abortRef,
        formatStorage: (gb) => `${gb}GB`,
        onChoices: (choices) => delivered.push(choices),
        onFail: () => {
          failCount += 1;
        },
      });
      assert.equal(hostile.cancelCalls, 1);
    }
    assert.equal(failCount, 4);

    // 5. Valid product-detail response over 512 KiB (under 4 MiB cap) succeeds and calls onChoices.
    const largeValidProduct = JSON.stringify({
      ok: true,
      data: {
        offers: 'o'.repeat(MAX_WATCHLIST_GET_RESPONSE_BYTES + 64 * 1024),
        variants: [
          {
            slug: 'iphone-16-256gb',
            name: 'iPhone 16 256GB',
            variant_key: '256gb',
            storage_gb: 256,
            min_price: 20_000_000,
          },
        ],
      },
    });
    const largeValidStream = makeStreamingJsonResponse(
      splitUtf8Chunks(largeValidProduct, 64 * 1024)
    );
    globalThis.fetch = (async () => largeValidStream.response) as typeof fetch;
    await startSizePickerLoad({
      slug: 'iphone-16',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => delivered.push(choices),
      onFail: () => {
        failCount += 1;
      },
    });
    assert.equal(failCount, 4);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.[0]?.slug, 'iphone-16-256gb');

    // 6. Oversized product-detail response (>4 MiB) fails closed, cancels stream, and calls onFail.
    const hugeProduct = JSON.stringify({
      ok: true,
      data: {
        offers: 'x'.repeat(MAX_WATCHLIST_PRODUCT_RESPONSE_BYTES + 128 * 1024),
        variants: [],
      },
    });
    const hugeStream = makeStreamingJsonResponse(
      splitUtf8Chunks(hugeProduct, 64 * 1024)
    );
    globalThis.fetch = (async () => hugeStream.response) as typeof fetch;
    await startSizePickerLoad({
      slug: 'iphone-16',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => delivered.push(choices),
      onFail: () => {
        failCount += 1;
      },
    });
    assert.equal(hugeStream.cancelCalls, 1);
    assert.equal(failCount, 5);
  });
});

describe('WatchlistWorkspace Wave 155 POST executors (timeouts, 64 KiB caps, unmount invariant)', () => {
  it('runWatchlistUnsubscribeSubmit aborts on timeout, rejects >64 KiB, guards throwing status, and never aborts on unmount', async () => {
    const submittingRef = { current: false };
    const isMountedRef = { current: true };
    const banners: WatchlistUnsubscribeBannerState[] = [];
    let cleared = 0;
    let seenSignal: AbortSignal | null | undefined;
    let resolveStalled!: (res: Response) => void;
    let lateCancelCalls = 0;

    // 1. Timeout aborts signal, sets error banner, clears lock, cancels late response.
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveStalled = resolve;
      });
    }) as typeof fetch;

    await runWatchlistUnsubscribeSubmit({
      banner: { token: 'v1.payload.sig', status: 'ready' },
      submittingRef,
      isMountedRef,
      timeoutMs: 25,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        cleared += 1;
      },
    });

    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, true);
    assert.equal(submittingRef.current, false);
    assert.equal(cleared, 0);
    assert.equal(banners[banners.length - 1]?.status, 'error');

    resolveStalled({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          lateCancelCalls += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true, unsubscribed: true }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateCancelCalls, 1);

    // 2. Oversized (>64 KiB) POST response fails closed to error and cancels stream.
    const bigPost = makeStreamingJsonResponse(
      splitUtf8Chunks(
        JSON.stringify({
          ok: true,
          unsubscribed: true,
          pad: 'a'.repeat(MAX_WATCHLIST_POST_RESPONSE_BYTES + 40 * 1024),
        })
      )
    );
    globalThis.fetch = (async () => bigPost.response) as typeof fetch;
    await runWatchlistUnsubscribeSubmit({
      banner: { token: 'v1.payload.sig', status: 'error' },
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        cleared += 1;
      },
    });
    assert.equal(bigPost.cancelCalls, 1);
    assert.equal(cleared, 0);
    assert.equal(banners[banners.length - 1]?.status, 'error');

    // 3. Throwing res.status cancels unread body and resolves to error.
    const hostileStatus = makeHostileStatusResponse('status');
    globalThis.fetch = (async () => hostileStatus.response) as typeof fetch;
    await runWatchlistUnsubscribeSubmit({
      banner: { token: 'v1.payload.sig', status: 'error' },
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        cleared += 1;
      },
    });
    assert.equal(hostileStatus.cancelCalls, 1);
    assert.equal(banners[banners.length - 1]?.status, 'error');
  });

  it('runWatchlistChooseSizeCloudSync and runWatchlistTargetUpdateCloudSync enforce timeouts and 64 KiB cap without aborting on unmount', async () => {
    // 1. chooseSize times out cleanly and cancels late response.
    let chooseSignal: AbortSignal | null | undefined;
    let resolveChoose!: (res: Response) => void;
    let chooseLateCancel = 0;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      chooseSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveChoose = resolve;
      });
    }) as typeof fetch;

    await runWatchlistChooseSizeCloudSync({
      slug: 'iphone-16-256gb',
      targetPrice: 20_000_000,
      locale: 'vi',
      timeoutMs: 25,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
    });
    assert.ok(chooseSignal instanceof AbortSignal);
    assert.equal(chooseSignal.aborted, true);
    resolveChoose({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          chooseLateCancel += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(chooseLateCancel, 1);

    // 2. targetUpdate times out cleanly, never opens size picker, and cancels late response.
    const isMountedRef = { current: true };
    const openedPickers: string[] = [];
    let targetSignal: AbortSignal | null | undefined;
    let resolveTarget!: (res: Response) => void;
    let targetLateCancel = 0;

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      targetSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveTarget = resolve;
      });
    }) as typeof fetch;

    await runWatchlistTargetUpdateCloudSync({
      slug: 'iphone-16',
      targetPrice: 19_000_000,
      locale: 'vi',
      timeoutMs: 25,
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      openSizePicker: (slug) => openedPickers.push(slug),
    });
    assert.ok(targetSignal instanceof AbortSignal);
    assert.equal(targetSignal.aborted, true);
    assert.equal(openedPickers.length, 0);

    resolveTarget({
      ok: false,
      status: 422,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          targetLateCancel += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: false, code: 'SIZE_REQUIRED' }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(targetLateCancel, 1);
    assert.equal(openedPickers.length, 0);

    // 3. targetUpdate rejects >64 KiB 422 payload and guards throwing res.status.
    const big422 = makeStreamingJsonResponse(
      splitUtf8Chunks(
        JSON.stringify({
          ok: false,
          code: 'SIZE_REQUIRED',
          pad: 'x'.repeat(MAX_WATCHLIST_POST_RESPONSE_BYTES + 40 * 1024),
        })
      ),
      { status: 422 }
    );
    globalThis.fetch = (async () => big422.response) as typeof fetch;
    await runWatchlistTargetUpdateCloudSync({
      slug: 'iphone-16',
      targetPrice: 19_000_000,
      locale: 'vi',
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      openSizePicker: (slug) => openedPickers.push(slug),
    });
    assert.equal(big422.cancelCalls, 1);
    assert.equal(openedPickers.length, 0);

    const hostileStatus = makeHostileStatusResponse('status');
    globalThis.fetch = (async () => hostileStatus.response) as typeof fetch;
    await runWatchlistTargetUpdateCloudSync({
      slug: 'iphone-16',
      targetPrice: 19_000_000,
      locale: 'vi',
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      openSizePicker: (slug) => openedPickers.push(slug),
    });
    assert.equal(hostileStatus.cancelCalls, 1);
    assert.equal(openedPickers.length, 0);
  });

  it('runWatchlistCloudAlertsSync isolates per-item timeouts, enforces 64 KiB cap, and guards throwing status/ok', async () => {
    const syncingRef = { current: false };
    const isMountedRef = { current: true };
    const statuses: Array<WatchlistCloudSyncStatus | null> = [];
    const loadingStates: boolean[] = [];
    const seenSignals: AbortSignal[] = [];
    let resolveSlow!: (res: Response) => void;
    let slowLateCancel = 0;

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) seenSignals.push(init.signal);
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (bodyStr.includes('slow-item')) {
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, persistedInCloud: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
    }) as typeof fetch;

    await runWatchlistCloudAlertsSync({
      items: [makeItem('fast-item'), makeItem('slow-item')],
      productBySlug: new Map<string, MasterProduct>(),
      locale: 'vi',
      timeoutMs: 30,
      syncingRef,
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: (v) => loadingStates.push(v),
      openSizePicker: () => {},
      messages: SYNC_MESSAGES,
    });

    assert.equal(seenSignals.length, 2);
    assert.equal(seenSignals[0]?.aborted, false);
    assert.equal(seenSignals[1]?.aborted, true);
    assert.equal(syncingRef.current, false);
    assert.deepEqual(loadingStates, [true, false]);
    assert.equal(statuses[statuses.length - 1]?.ok, false);
    assert.equal(statuses[statuses.length - 1]?.message, 'Saved 1/2');

    resolveSlow({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          slowLateCancel += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(slowLateCancel, 1);

    // parseWatchlistCloudSyncResponse guards throwing res.status / res.ok and >64 KiB cap.
    for (const mode of ['status', 'ok'] as const) {
      const hostile = makeHostileStatusResponse(mode);
      const parsed = await parseWatchlistCloudSyncResponse(
        'fast-item',
        hostile.response,
        SYNC_MESSAGES.sizeRequiredTitle
      );
      assert.equal(parsed.saved, false);
      assert.equal(parsed.unauthorized, false);
      assert.equal(hostile.cancelCalls, 1);
    }

    const bigCloudRes = makeStreamingJsonResponse(
      splitUtf8Chunks(
        JSON.stringify({
          ok: true,
          persistedInCloud: true,
          pad: 'z'.repeat(MAX_WATCHLIST_POST_RESPONSE_BYTES + 40 * 1024),
        })
      )
    );
    const bigParsed = await parseWatchlistCloudSyncResponse(
      'fast-item',
      bigCloudRes.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(bigParsed.saved, false);
    assert.equal(bigCloudRes.cancelCalls, 1);

    // When every per-item POST fails due to network rejection (offline), surface cloudSaveError.
    const offlineStatuses: Array<WatchlistCloudSyncStatus | null> = [];
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await runWatchlistCloudAlertsSync({
      items: [makeItem('offline-a'), makeItem('offline-b')],
      productBySlug: new Map<string, MasterProduct>(),
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      setCloudSyncStatus: (s) => offlineStatuses.push(s),
      setIsSyncingCloud: () => {},
      openSizePicker: () => {},
      messages: SYNC_MESSAGES,
    });
    assert.equal(syncingRef.current, false);
    assert.equal(offlineStatuses[offlineStatuses.length - 1]?.ok, false);
    assert.equal(
      offlineStatuses[offlineStatuses.length - 1]?.message,
      SYNC_MESSAGES.cloudSaveError
    );

    // When every per-item POST times out, surface cloudSaveError as well.
    const timeoutStatuses: Array<WatchlistCloudSyncStatus | null> = [];
    globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
    await runWatchlistCloudAlertsSync({
      items: [makeItem('timeout-a'), makeItem('timeout-b')],
      productBySlug: new Map<string, MasterProduct>(),
      locale: 'vi',
      timeoutMs: 25,
      syncingRef,
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      setCloudSyncStatus: (s) => timeoutStatuses.push(s),
      setIsSyncingCloud: () => {},
      openSizePicker: () => {},
      messages: SYNC_MESSAGES,
    });
    assert.equal(syncingRef.current, false);
    assert.equal(timeoutStatuses[timeoutStatuses.length - 1]?.ok, false);
    assert.equal(
      timeoutStatuses[timeoutStatuses.length - 1]?.message,
      SYNC_MESSAGES.cloudSaveError
    );

    // Hanging getHeaders() times out, releases syncingRef lock, and surfaces cloudSaveError.
    const hangingHeaderStatuses: Array<WatchlistCloudSyncStatus | null> = [];
    const hangingHeaderLoading: boolean[] = [];
    let fetchCalled = 0;
    globalThis.fetch = (async () => {
      fetchCalled += 1;
      return new Response(
        JSON.stringify({ ok: true, persistedInCloud: true }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }) as typeof fetch;
    await runWatchlistCloudAlertsSync({
      items: [makeItem('hung-header-item')],
      productBySlug: new Map<string, MasterProduct>(),
      locale: 'vi',
      timeoutMs: 25,
      syncingRef,
      isMountedRef,
      getHeaders: () => new Promise<Record<string, string>>(() => {}),
      setCloudSyncStatus: (s) => hangingHeaderStatuses.push(s),
      setIsSyncingCloud: (v) => hangingHeaderLoading.push(v),
      openSizePicker: () => {},
      messages: SYNC_MESSAGES,
    });
    assert.equal(fetchCalled, 0);
    assert.equal(syncingRef.current, false);
    assert.deepEqual(hangingHeaderLoading, [true, false]);
    assert.equal(
      hangingHeaderStatuses[hangingHeaderStatuses.length - 1]?.ok,
      false
    );
    assert.equal(
      hangingHeaderStatuses[hangingHeaderStatuses.length - 1]?.message,
      SYNC_MESSAGES.cloudSaveError
    );
  });
});

describe('WatchlistWorkspace Wave 155 source contracts', () => {
  it('uses readBoundedJsonResponse, guards all 7 fetch calls with timeoutGuard.signal, and has zero em/en-dashes', () => {
    assert.equal(/[\u2013\u2014]/.test(workspaceSource), false);
    assert.equal(/[\u2013\u2014]/.test(testSource), false);

    assert.match(
      workspaceSource,
      /import\s*\{[\s\S]*?\breadBoundedJsonResponse\b[\s\S]*?\}\s*from\s*['"]@\/lib\/fetch-response['"]/
    );

    const signalMatches = workspaceSource.match(
      /signal:\s*timeoutGuard\.signal/g
    );
    assert.equal(
      signalMatches?.length,
      7,
      `Expected all 7 fetch() calls to pass timeoutGuard.signal, found ${signalMatches?.length ?? 0}`
    );
  });
});
