import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  fetchPlaceGooglePhotosGallery,
  MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES,
  parsePlaceGooglePhotosPayload,
  PLACE_GOOGLE_PHOTOS_TIMEOUT_MS,
} from '../PlaceGooglePhotos';

const here = dirname(fileURLToPath(import.meta.url));
const componentSourcePath = join(here, '..', 'PlaceGooglePhotos.tsx');

const VALID_MASTER_ID = '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d';
const FALLBACK_MAPS_URI = 'https://maps.google.com/?cid=123';
const OVERRIDE_MAPS_URI = 'https://maps.google.com/?cid=999';
const PHOTO_URI = 'https://lh3.googleusercontent.com/places/w154=s1200';

function createJsonStreamResponse(
  chunks: readonly Uint8Array[],
  options: {
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly onCancel?: () => void;
  } = {}
): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      options.onCancel?.();
    },
  });

  return new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...options.headers,
    },
  });
}

function createSyntheticJsonResponse(options: {
  readonly status?: number;
  readonly ok?: unknown;
  readonly type?: unknown;
  readonly headers?: Record<string, string | null> | null;
  readonly body?: unknown;
  readonly bodyUsed?: unknown;
  readonly text?: unknown;
  readonly json?: unknown;
  readonly onCancel?: () => void;
}): Response {
  const headerMap = options.headers ?? { 'content-type': 'application/json' };
  const headers =
    headerMap === null
      ? null
      : ({
          get: (name: string) => {
            const lower = name.toLowerCase();
            for (const [k, v] of Object.entries(headerMap)) {
              if (k.toLowerCase() === lower) {
                return v;
              }
            }
            return null;
          },
        } as unknown as Headers);

  const res: Record<string, unknown> = {
    ok: options.ok !== undefined ? options.ok : true,
    status: options.status !== undefined ? options.status : 200,
    headers,
    body:
      options.body !== undefined
        ? options.body
        : {
            cancel: async () => {
              options.onCancel?.();
            },
          },
  };
  if (options.type !== undefined) {
    res.type = options.type;
  }
  if (options.bodyUsed !== undefined) {
    res.bodyUsed = options.bodyUsed;
  }
  if (options.text !== undefined) {
    res.text = options.text;
  }
  if (options.json !== undefined) {
    res.json = options.json;
  }
  return res as unknown as Response;
}

function withDescriptorPrototypePollution(fn: () => void): void {
  const proto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ['value', 'get', 'set']) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  const makeNullDesc = (val: unknown): PropertyDescriptor => {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = val;
    desc.configurable = true;
    desc.writable = true;
    return desc;
  };
  try {
    Object.defineProperty(proto, 'value', makeNullDesc('polluted-value'));
    Object.defineProperty(
      proto,
      'get',
      makeNullDesc(() => 'polluted-getter')
    );
    Object.defineProperty(
      proto,
      'set',
      makeNullDesc(() => {})
    );
    fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        const cleanDesc = Object.assign(Object.create(null), desc);
        Object.defineProperty(proto, key, cleanDesc);
      } else {
        delete proto[key];
      }
    }
  }
}

describe('PlaceGooglePhotos Wave 154 constants & bounded UTF-8 JSON reads (DOS/Rate#5452)', () => {
  it('exports MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES (256 KiB) and PLACE_GOOGLE_PHOTOS_TIMEOUT_MS (10s)', () => {
    assert.equal(MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES, 256 * 1024);
    assert.equal(PLACE_GOOGLE_PHOTOS_TIMEOUT_MS, 10_000);
  });

  it('rejects oversized and malformed Content-Length headers before reading the body and cancels unread streams', async () => {
    const badLengths = [
      String(MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES + 1),
      '999999999999999999999999',
      '-1',
      '12.5',
      '10, 10',
      'abc',
      '1e5',
      '0x10',
      '10\r\nX-Injected: 1',
      '10\uD800',
    ];

    for (const badLen of badLengths) {
      let cancelled = false;
      let getReaderCalled = false;
      let jsonCalled = false;
      const result = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          createSyntheticJsonResponse({
            headers: {
              'content-type': 'application/json',
              'content-length': badLen,
            },
            body: {
              locked: false,
              getReader: () => {
                getReaderCalled = true;
                throw new Error('getReader must not be called');
              },
              cancel: async () => {
                cancelled = true;
              },
            },
            json: async () => {
              jsonCalled = true;
              return { photos: [] };
            },
          })) as typeof fetch,
      });

      assert.deepEqual(
        result,
        { status: 'error', photos: [], mapsUri: FALLBACK_MAPS_URI },
        `Content-Length=${JSON.stringify(badLen)} must fail closed`
      );
      assert.equal(
        cancelled,
        true,
        `Content-Length=${JSON.stringify(badLen)} must cancel unread body`
      );
      assert.equal(getReaderCalled, false);
      assert.equal(jsonCalled, false);
    }
  });

  it('accepts an exact 256 KiB UTF-8 JSON stream and rejects a 256 KiB + 1 byte stream (including multi-byte UTF-8)', async () => {
    const encoder = new TextEncoder();
    const prefix = `{"mapsUri":"${OVERRIDE_MAPS_URI}","photos":[{"uri":"${PHOTO_URI}","width":800,"height":600,"attributions":[{"name":"`;
    const suffix = '","url":null}]}]}';
    const overhead = encoder.encode(prefix + suffix).byteLength;

    // Exact 256 KiB payload
    const exactPad = 'a'.repeat(
      MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES - overhead
    );
    const exactBytes = encoder.encode(prefix + exactPad + suffix);
    assert.equal(exactBytes.byteLength, MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES);

    const exactRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createJsonStreamResponse(
          [exactBytes.subarray(0, 65_536), exactBytes.subarray(65_536)],
          {
            headers: { 'Content-Length': String(exactBytes.byteLength) },
          }
        )) as typeof fetch,
    });
    assert.equal(exactRes.status, 'ok');
    assert.equal(exactRes.mapsUri, OVERRIDE_MAPS_URI);
    assert.equal(exactRes.photos.length, 1);

    // 256 KiB + 1 byte payload (even when Content-Length lies as "10")
    const overPad = 'a'.repeat(
      MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES - overhead + 1
    );
    const overBytes = encoder.encode(prefix + overPad + suffix);
    assert.equal(
      overBytes.byteLength,
      MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES + 1
    );

    let overCancelled = false;
    const overRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createJsonStreamResponse(
          [
            overBytes.subarray(0, 100_000),
            overBytes.subarray(100_000, 200_000),
            overBytes.subarray(200_000),
            encoder.encode('trailing-chunk'),
          ],
          {
            headers: { 'Content-Length': '10' },
            onCancel: () => {
              overCancelled = true;
            },
          }
        )) as typeof fetch,
    });
    assert.deepEqual(overRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(overCancelled, true);

    // Multi-byte UTF-8: JS string length < 256 KiB, but UTF-8 byte length > 256 KiB
    // Each Vietnamese character 'ệ' is 1 UTF-16 code unit and 3 UTF-8 bytes.
    const multiByteCharCount = Math.ceil(
      (MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES - overhead + 3) / 3
    );
    const multiByteJson = prefix + 'ệ'.repeat(multiByteCharCount) + suffix;
    assert.ok(multiByteJson.length < MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES);
    const multiByteEncoded = encoder.encode(multiByteJson);
    assert.ok(
      multiByteEncoded.byteLength > MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES
    );

    let multiByteCancelled = false;
    const multiByteRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createJsonStreamResponse(
          [
            multiByteEncoded.subarray(0, 100_000),
            multiByteEncoded.subarray(100_000, 200_000),
            multiByteEncoded.subarray(200_000),
            encoder.encode('trailing-chunk'),
          ],
          {
            onCancel: () => {
              multiByteCancelled = true;
            },
          }
        )) as typeof fetch,
    });
    assert.deepEqual(multiByteRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(multiByteCancelled, true);
  });

  it('guards locked streams, bodyUsed responses, and throwing body/text/json getters', async () => {
    // 1. Real Response with locked body stream
    const realLocked = new Response(JSON.stringify({ photos: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const heldReader = realLocked.body!.getReader();
    try {
      const lockedRes = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () => realLocked) as typeof fetch,
      });
      assert.deepEqual(lockedRes, {
        status: 'error',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
    } finally {
      heldReader.releaseLock();
      await realLocked.body?.cancel();
    }

    // 2. Synthetic locked stream cancels without calling getReader
    let syntheticLockedCancelled = false;
    let syntheticGetReaderCalled = false;
    const syntheticLocked = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          body: {
            locked: true,
            getReader: () => {
              syntheticGetReaderCalled = true;
              throw new Error('should not call getReader on locked stream');
            },
            cancel: async () => {
              syntheticLockedCancelled = true;
            },
          },
        })) as typeof fetch,
    });
    assert.deepEqual(syntheticLocked, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(syntheticGetReaderCalled, false);
    assert.equal(syntheticLockedCancelled, true);

    // 3. bodyUsed === true fails closed
    let bodyUsedCancelled = false;
    const bodyUsedRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          bodyUsed: true,
          onCancel: () => {
            bodyUsedCancelled = true;
          },
          json: async () => ({ photos: [] }),
        })) as typeof fetch,
    });
    assert.deepEqual(bodyUsedRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(bodyUsedCancelled, true);

    // 4. Throwing body / text / json / bodyUsed getters fail closed without throwing
    for (const throwingProp of ['body', 'text', 'json', 'bodyUsed'] as const) {
      const hostile: Record<string, unknown> = {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-type' ? 'application/json' : null,
        },
      };
      if (throwingProp !== 'body') {
        hostile.body = null;
      }
      Object.defineProperty(hostile, throwingProp, {
        get() {
          throw new Error(`${throwingProp} getter exploded`);
        },
      });
      const res = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () => hostile as unknown as Response) as typeof fetch,
      });
      assert.deepEqual(
        res,
        { status: 'error', photos: [], mapsUri: FALLBACK_MAPS_URI },
        `throwing response.${throwingProp} must fail closed`
      );
    }
  });

  it('enforces UTF-8 byte caps on text()-only and synthetic json()-only mocks and cancels unread bodies on overflow', async () => {
    // 1. text()-only mock with multi-byte UTF-8 overflow
    let textOverflowCancelled = false;
    const oversizedText = JSON.stringify({
      photos: [
        {
          uri: PHOTO_URI,
          attributions: [{ name: 'ệ'.repeat(90_000), url: null }],
        },
      ],
    });
    const textOverflow = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          onCancel: () => {
            textOverflowCancelled = true;
          },
          text: async () => oversizedText,
        })) as typeof fetch,
    });
    assert.deepEqual(textOverflow, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(textOverflowCancelled, true);

    // 2. Synthetic json()-only mock exceeding 256 KiB fails closed and cancels body
    let jsonOverflowCancelled = false;
    const jsonOverflow = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          onCancel: () => {
            jsonOverflowCancelled = true;
          },
          json: async () => ({
            photos: [
              {
                uri: PHOTO_URI,
                attributions: [{ name: 'x'.repeat(270_000), url: null }],
              },
            ],
          }),
        })) as typeof fetch,
    });
    assert.deepEqual(jsonOverflow, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(jsonOverflowCancelled, true);

    // 3. Synthetic json()-only mock with cyclic object fails closed and cancels body
    let cyclicCancelled = false;
    const cyclic: Record<string, unknown> = { photos: [] };
    cyclic.self = cyclic;
    const cyclicRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          onCancel: () => {
            cyclicCancelled = true;
          },
          json: async () => cyclic,
        })) as typeof fetch,
    });
    assert.deepEqual(cyclicRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(cyclicCancelled, true);
  });
});

describe('PlaceGooglePhotos Wave 154 linked timeout AbortController and abort separation (DOS/Rate#5452)', () => {
  it('links caller AbortSignal to a distinct per-request signal and removes the abort listener in finally', async () => {
    let addedListeners = 0;
    let removedListeners = 0;
    let capturedListener: (() => void) | null = null;
    const callerController = new AbortController();
    const trackedSignal = {
      get aborted() {
        return callerController.signal.aborted;
      },
      addEventListener(
        type: string,
        listener: () => void,
        options?: AddEventListenerOptions
      ) {
        if (type === 'abort') {
          addedListeners += 1;
          capturedListener = listener;
        }
        callerController.signal.addEventListener(type, listener, options);
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === 'abort' && listener === capturedListener) {
          removedListeners += 1;
        }
        callerController.signal.removeEventListener(type, listener);
      },
    } as unknown as AbortSignal;

    let seenSignal: AbortSignal | null | undefined;
    const okRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: trackedSignal,
      timeoutMs: 5_000,
      fetchImpl: (async (_input, init) => {
        seenSignal = init?.signal;
        return new Response(
          JSON.stringify({
            mapsUri: OVERRIDE_MAPS_URI,
            photos: [
              { uri: PHOTO_URI, width: 800, height: 600, attributions: [] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });

    assert.equal(okRes.status, 'ok');
    assert.ok(seenSignal instanceof AbortSignal);
    assert.notEqual(
      seenSignal,
      trackedSignal,
      'fetch must receive a linked per-request AbortSignal, not raw caller signal'
    );
    assert.equal(addedListeners, 1);
    assert.equal(
      removedListeners,
      1,
      'caller abort listener must be cleaned up deterministically in finally'
    );

    // Caller abort propagates immediately to the linked per-request signal
    const cancelController = new AbortController();
    let linkedSignal: AbortSignal | null | undefined;
    const inFlight = fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: cancelController.signal,
      timeoutMs: 5_000,
      fetchImpl: ((_input, init) => {
        linkedSignal = init?.signal;
        return new Promise<Response>(() => {});
      }) as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(linkedSignal?.aborted, false);
    cancelController.abort();
    const abortResult = await inFlight;
    assert.deepEqual(abortResult, { status: 'aborted' });
    assert.equal(linkedSignal?.aborted, true);
  });

  it('returns error (not aborted) on internal fetch timeout, aborts linked signal, and cancels late-resolving responses', async () => {
    const callerController = new AbortController();
    let linkedSignal: AbortSignal | null | undefined;
    let resolveLateFetch!: (res: Response) => void;
    let lateCancelled = false;

    const result = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: callerController.signal,
      timeoutMs: 25,
      fetchImpl: ((_input, init) => {
        linkedSignal = init?.signal;
        return new Promise<Response>((resolve) => {
          resolveLateFetch = resolve;
        });
      }) as typeof fetch,
    });

    assert.deepEqual(result, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(callerController.signal.aborted, false);
    assert.equal(linkedSignal?.aborted, true);

    resolveLateFetch(
      createSyntheticJsonResponse({
        onCancel: () => {
          lateCancelled = true;
        },
        json: async () => ({ photos: [] }),
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      lateCancelled,
      true,
      'late-resolving fetch Response after timeout must have unread body cancelled'
    );
  });

  it('returns error (not aborted) on internal timeout during stalled stream and synthetic json() reads', async () => {
    // 1. Stalled ReadableStream body
    let streamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamTimeoutRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      timeoutMs: 25,
      fetchImpl: (async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert.deepEqual(streamTimeoutRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(streamCancelled, true);

    // 2. Stalled synthetic json()-only read
    let jsonCancelled = false;
    const jsonTimeoutRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      timeoutMs: 25,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          onCancel: () => {
            jsonCancelled = true;
          },
          json: () => new Promise(() => {}),
        })) as typeof fetch,
    });
    assert.deepEqual(jsonTimeoutRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(jsonCancelled, true);
  });

  it('returns error (not aborted) on unsolicited AbortError from fetch or body read so openGallery never strands in loading', async () => {
    const callerController = new AbortController();

    // 1. Unsolicited AbortError from fetchImpl
    const fetchAbortErr = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: callerController.signal,
      timeoutMs: 5_000,
      fetchImpl: (async () => {
        throw new DOMException('The operation was aborted', 'AbortError');
      }) as typeof fetch,
    });
    assert.deepEqual(fetchAbortErr, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });

    // 2. Unsolicited AbortError from response.json()
    let jsonAbortCancelled = false;
    const jsonAbortErr = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: callerController.signal,
      timeoutMs: 5_000,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          onCancel: () => {
            jsonAbortCancelled = true;
          },
          json: async () => {
            throw new DOMException('The operation was aborted', 'AbortError');
          },
        })) as typeof fetch,
    });
    assert.deepEqual(jsonAbortErr, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(jsonAbortCancelled, true);

    // 3. Unsolicited AbortError from ReadableStream reader
    const erroringStream = new ReadableStream<Uint8Array>({
      pull() {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      },
    });
    const streamAbortErr = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: callerController.signal,
      timeoutMs: 5_000,
      fetchImpl: (async () =>
        new Response(erroringStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert.deepEqual(streamAbortErr, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
  });

  it('handles hostile caller AbortSignal implementations and invalid timeoutMs values safely', async () => {
    const throwingListenerSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('addEventListener blocked');
      },
      removeEventListener() {
        throw new Error('removeEventListener blocked');
      },
    } as unknown as AbortSignal;

    for (const invalidTimeout of [
      0,
      -10,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const okRes = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        signal: throwingListenerSignal,
        timeoutMs: invalidTimeout,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ photos: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      });
      assert.deepEqual(okRes, {
        status: 'ok',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
    }

    // Signal whose .aborted getter throws is treated as aborted
    const throwingAbortedSignal = {
      get aborted() {
        throw new Error('aborted getter failed');
      },
    } as unknown as AbortSignal;
    let fetchCalled = false;
    const abortedRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: throwingAbortedSignal,
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ photos: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    assert.deepEqual(abortedRes, { status: 'aborted' });
    assert.equal(fetchCalled, false);

    // isStale turning true without a caller signal still settles as aborted when timeout fires
    let staleWithoutSignal = false;
    let staleLinkedSignal: AbortSignal | null | undefined;
    const staleInFlight = fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      isStale: () => staleWithoutSignal,
      timeoutMs: 25,
      fetchImpl: ((_input, init) => {
        staleLinkedSignal = init?.signal;
        staleWithoutSignal = true;
        return new Promise<Response>(() => {});
      }) as typeof fetch,
    });
    const staleResult = await staleInFlight;
    assert.deepEqual(staleResult, { status: 'aborted' });
    assert.equal(staleLinkedSignal?.aborted, true);
  });
});

describe('PlaceGooglePhotos Wave 154 strict Response validation (DOS/Rate#5452)', () => {
  it('rejects null, primitives, functions, revoked proxies, non-boolean ok, invalid statuses, and opaque response types', async () => {
    const revoked = Proxy.revocable(
      createSyntheticJsonResponse({ json: async () => ({ photos: [] }) }),
      {}
    );
    revoked.revoke();

    for (const invalidRes of [
      null,
      undefined,
      '200',
      200,
      true,
      () => {},
      revoked.proxy,
    ]) {
      const res = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          invalidRes as unknown as Response) as typeof fetch,
      });
      assert.deepEqual(res, {
        status: 'error',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
    }

    const badMetaCases: Array<{
      readonly label: string;
      readonly ok: unknown;
      readonly status: unknown;
      readonly type?: unknown;
    }> = [
      { label: 'truthy number ok=1', ok: 1, status: 200 },
      { label: 'truthy string ok="true"', ok: 'true', status: 200 },
      { label: 'truthy object ok={}', ok: {}, status: 200 },
      { label: 'negative zero status', ok: true, status: -0 },
      { label: 'fractional status 200.5', ok: true, status: 200.5 },
      { label: 'string status "200"', ok: true, status: '200' },
      { label: 'NaN status', ok: true, status: Number.NaN },
      { label: '204 No Content', ok: true, status: 204 },
      { label: '205 Reset Content', ok: true, status: 205 },
      { label: 'opaque response type', ok: true, status: 200, type: 'opaque' },
      {
        label: 'opaqueredirect response type',
        ok: true,
        status: 200,
        type: 'opaqueredirect',
      },
      { label: 'error response type', ok: true, status: 200, type: 'error' },
    ];

    for (const tc of badMetaCases) {
      let cancelled = false;
      let jsonCalled = false;
      const res = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          createSyntheticJsonResponse({
            ok: tc.ok,
            status: tc.status as number,
            type: tc.type,
            onCancel: () => {
              cancelled = true;
            },
            json: async () => {
              jsonCalled = true;
              return { photos: [] };
            },
          })) as typeof fetch,
      });
      assert.deepEqual(
        res,
        { status: 'error', photos: [], mapsUri: FALLBACK_MAPS_URI },
        `${tc.label} must fail closed`
      );
      assert.equal(cancelled, true, `${tc.label} must cancel unread body`);
      assert.equal(jsonCalled, false, `${tc.label} must skip reading body`);
    }
  });
});

describe('PlaceGooglePhotos Wave 154 own __proto__ and write-only accessor guards (DOS/Rate#5452)', () => {
  it('rejects own __proto__ on envelope, photo, and attribution records', async () => {
    const protoEnvelope = JSON.parse(
      `{"__proto__":{"polluted":true},"mapsUri":"${OVERRIDE_MAPS_URI}","photos":[{"uri":"${PHOTO_URI}","width":800,"height":600,"attributions":[]}]}`
    );
    assert.deepEqual(
      parsePlaceGooglePhotosPayload(protoEnvelope, FALLBACK_MAPS_URI),
      { photos: [], mapsUri: FALLBACK_MAPS_URI }
    );

    const fetchProtoEnvelope = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        new Response(
          `{"__proto__":{"polluted":true},"mapsUri":"${OVERRIDE_MAPS_URI}","photos":[{"uri":"${PHOTO_URI}","width":800,"height":600,"attributions":[]}]}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });
    assert.deepEqual(fetchProtoEnvelope, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });

    const protoPhotoAndAttr = JSON.parse(
      `{"mapsUri":"${OVERRIDE_MAPS_URI}","photos":[{"__proto__":{"polluted":true},"uri":"${PHOTO_URI}","width":800,"height":600,"attributions":[]},{"uri":"https://lh3.googleusercontent.com/places/clean=s1200","width":800,"height":600,"attributions":[{"__proto__":{"polluted":true},"name":"Bad Author","url":"https://maps.google.com/1"},{"name":"Good Author","url":"https://maps.google.com/2"}]}]}`
    );
    const parsed = parsePlaceGooglePhotosPayload(
      protoPhotoAndAttr,
      FALLBACK_MAPS_URI
    );
    assert.equal(parsed.mapsUri, OVERRIDE_MAPS_URI);
    assert.deepEqual(parsed.photos, [
      {
        uri: 'https://lh3.googleusercontent.com/places/clean=s1200',
        width: 800,
        height: 600,
        attributions: [
          { name: 'Good Author', url: 'https://maps.google.com/2' },
        ],
      },
    ]);
  });

  it('rejects write-only accessors on envelope, photo, and attribution records even under descriptor prototype pollution', async () => {
    // Prepare fixtures before polluting Object.prototype so Object.defineProperty
    // itself is not tripped by inherited descriptor keys.
    const writeOnlyEnvelopes = (['photos', 'mapsUri', 'extra'] as const).map(
      (field) => {
        const envelope: Record<string, unknown> = {
          mapsUri: OVERRIDE_MAPS_URI,
          photos: [
            { uri: PHOTO_URI, width: 800, height: 600, attributions: [] },
          ],
        };
        Object.defineProperty(envelope, field, {
          enumerable: true,
          configurable: true,
          set() {
            // write-only
          },
        });
        return { field, envelope };
      }
    );

    const writeOnlyPhotos = (
      ['uri', 'width', 'height', 'attributions', 'extra'] as const
    ).map((field) => {
      const badPhoto: Record<string, unknown> = {
        uri: PHOTO_URI,
        width: 800,
        height: 600,
        attributions: [],
      };
      Object.defineProperty(badPhoto, field, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      return { field, badPhoto };
    });

    const writeOnlyAttrs = (['name', 'url', 'extra'] as const).map((field) => {
      const badAttr: Record<string, unknown> = {
        name: 'Write Only Author',
        url: 'https://maps.google.com/1',
      };
      Object.defineProperty(badAttr, field, {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      return { field, badAttr };
    });

    const hiddenWriteOnlyEnvelope = new Proxy(
      { photos: [{ uri: PHOTO_URI, attributions: [] }] },
      {
        ownKeys() {
          return ['photos'];
        },
        getOwnPropertyDescriptor(target, prop) {
          if (prop === 'mapsUri') {
            const desc = Object.create(null) as PropertyDescriptor;
            desc.enumerable = true;
            desc.configurable = true;
            desc.set = () => {};
            return desc;
          }
          const base = Reflect.getOwnPropertyDescriptor(target, prop);
          return base ? Object.assign(Object.create(null), base) : undefined;
        },
      }
    );

    const hiddenReadableControl = new Proxy(
      { photos: [{ uri: PHOTO_URI, attributions: [] }] },
      {
        ownKeys() {
          return ['photos'];
        },
        getOwnPropertyDescriptor(target, prop) {
          const base = Reflect.getOwnPropertyDescriptor(target, prop);
          return base ? Object.assign(Object.create(null), base) : undefined;
        },
      }
    );

    withDescriptorPrototypePollution(() => {
      for (const { field, envelope } of writeOnlyEnvelopes) {
        assert.deepEqual(
          parsePlaceGooglePhotosPayload(envelope, FALLBACK_MAPS_URI),
          { photos: [], mapsUri: FALLBACK_MAPS_URI },
          `write-only envelope.${field} must reject envelope`
        );
      }

      for (const { field, badPhoto } of writeOnlyPhotos) {
        const parsed = parsePlaceGooglePhotosPayload(
          {
            mapsUri: OVERRIDE_MAPS_URI,
            photos: [
              badPhoto,
              {
                uri: 'https://lh3.googleusercontent.com/places/ok=s1200',
                width: 640,
                height: 480,
                attributions: [],
              },
            ],
          },
          FALLBACK_MAPS_URI
        );
        assert.deepEqual(
          parsed.photos,
          [
            {
              uri: 'https://lh3.googleusercontent.com/places/ok=s1200',
              width: 640,
              height: 480,
              attributions: [],
            },
          ],
          `write-only photo.${field} must drop photo record`
        );
      }

      for (const { field, badAttr } of writeOnlyAttrs) {
        const parsed = parsePlaceGooglePhotosPayload(
          {
            photos: [
              {
                uri: PHOTO_URI,
                width: 800,
                height: 600,
                attributions: [
                  badAttr,
                  { name: 'Valid Author', url: 'https://maps.google.com/2' },
                ],
              },
            ],
          },
          FALLBACK_MAPS_URI
        );
        assert.deepEqual(
          parsed.photos[0]?.attributions,
          [{ name: 'Valid Author', url: 'https://maps.google.com/2' }],
          `write-only attribution.${field} must drop attribution record`
        );
      }

      assert.equal(
        parsePlaceGooglePhotosPayload(hiddenReadableControl, FALLBACK_MAPS_URI)
          .photos.length,
        1
      );
      assert.deepEqual(
        parsePlaceGooglePhotosPayload(
          hiddenWriteOnlyEnvelope,
          FALLBACK_MAPS_URI
        ),
        { photos: [], mapsUri: FALLBACK_MAPS_URI }
      );
    });

    // Also verify fetchPlaceGooglePhotosGallery returns error for write-only envelope
    const writeOnlyEnvelope: Record<string, unknown> = {
      photos: [{ uri: PHOTO_URI, attributions: [] }],
    };
    Object.defineProperty(writeOnlyEnvelope, 'mapsUri', {
      enumerable: true,
      configurable: true,
      set() {},
    });
    const fetchRes = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createSyntheticJsonResponse({
          json: async () => writeOnlyEnvelope,
        })) as typeof fetch,
    });
    assert.deepEqual(fetchRes, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
  });

  it('keeps PlaceGooglePhotos.tsx free of em-dashes and en-dashes', () => {
    const src = readFileSync(componentSourcePath, 'utf8');
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
