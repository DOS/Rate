import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import {
  DEAL_RADAR_FETCH_TIMEOUT_MS,
  MAX_DEAL_RADAR_RESPONSE_BYTES,
  fetchDealRadar,
  resetDealRadarCacheForTests,
} from '../use-deal-radar';

const SAMPLE_PAYLOAD = {
  generatedAt: '2026-12-27T00:00:00.000Z',
  genuineDeals: [],
  fakeSaleTraps: [],
  priceSpreadLeaders: [],
};

function makeJsonStream(chunks: readonly Uint8Array[]): {
  stream: ReadableStream<Uint8Array>;
  getPulledCount: () => number;
  wasCancelled: () => boolean;
} {
  let index = 0;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]!);
      index += 1;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    getPulledCount: () => pulled,
    wasCancelled: () => cancelled,
  };
}

function makeStreamingResponse(
  chunks: readonly Uint8Array[],
  headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
  },
  status = 200
) {
  const { stream, getPulledCount, wasCancelled } = makeJsonStream(chunks);
  const res = new Response(stream, { status, headers });
  return { res, getPulledCount, wasCancelled };
}

function makeCancelTracker() {
  let cancelled = false;
  return {
    body: {
      cancel: () => {
        cancelled = true;
        return Promise.resolve();
      },
    },
    wasCancelled: () => cancelled,
  };
}

describe('use-deal-radar Wave 158 hardening', () => {
  const originalFetchDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'fetch'
  );

  afterEach(() => {
    resetDealRadarCacheForTests();
    if (originalFetchDesc) {
      Object.defineProperty(globalThis, 'fetch', originalFetchDesc);
    } else {
      delete (globalThis as { fetch?: unknown }).fetch;
    }
  });

  test('exports expected default timeout and 1 MB byte-cap constants', () => {
    assert.equal(DEAL_RADAR_FETCH_TIMEOUT_MS, 10_000);
    assert.equal(MAX_DEAL_RADAR_RESPONSE_BYTES, 1_048_576);
  });

  test('passes redirect: error, cache: no-store, and AbortSignal on fetch', async () => {
    let capturedUrl: unknown;
    let capturedInit: RequestInit | undefined;
    const bytes = new TextEncoder().encode(
      JSON.stringify({ data: SAMPLE_PAYLOAD })
    );
    const { res } = makeStreamingResponse([bytes]);

    const result = await fetchDealRadar({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = url;
        capturedInit = init;
        return res;
      }) as typeof fetch,
    });

    assert.equal(capturedUrl, '/api/v1/rate/deals?category=all&limit=50');
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(capturedInit?.cache, 'no-store');
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    assert.deepEqual(result, SAMPLE_PAYLOAD);
  });

  test('aborts stalled fetch on timeout without poisoning singleton and allows clean retry', async () => {
    let signalAborted = false;
    let calls = 0;

    const first = await fetchDealRadar({
      timeoutMs: 25,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            signalAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as typeof fetch,
    });

    assert.equal(first, null);
    assert.equal(signalAborted, true);
    assert.equal(calls, 1);

    const bytes = new TextEncoder().encode(
      JSON.stringify({ data: SAMPLE_PAYLOAD })
    );
    const second = await fetchDealRadar({
      timeoutMs: 1_000,
      fetchImpl: (async () => {
        calls += 1;
        return makeStreamingResponse([bytes]).res;
      }) as typeof fetch,
    });

    assert.equal(calls, 2);
    assert.deepEqual(second, SAMPLE_PAYLOAD);
  });

  test('times out fetch that ignores AbortSignal and cancels late-resolving unread body', async () => {
    let resolveLateFetch!: (res: Response) => void;
    const tracker = makeCancelTracker();

    const result = await fetchDealRadar({
      timeoutMs: 20,
      fetchImpl: (() =>
        new Promise<Response>((resolve) => {
          resolveLateFetch = resolve;
        })) as typeof fetch,
    });

    assert.equal(result, null);

    resolveLateFetch({
      ok: true,
      status: 200,
      body: tracker.body,
      json: async () => ({ data: SAMPLE_PAYLOAD }),
    } as unknown as Response);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(tracker.wasCancelled(), true);
  });

  test('times out stalled stream reader, cancels reader, and allows retry', async () => {
    let readerCancelled = false;
    let lockReleased = false;

    const stalledResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        locked: false,
        getReader: () => ({
          read: () => new Promise(() => {}),
          cancel: () => {
            readerCancelled = true;
            return Promise.resolve();
          },
          releaseLock: () => {
            lockReleased = true;
          },
        }),
      },
    } as unknown as Response;

    const first = await fetchDealRadar({
      timeoutMs: 25,
      fetchImpl: (async () => stalledResponse) as typeof fetch,
    });

    assert.equal(first, null);
    assert.equal(readerCancelled, true);
    assert.equal(lockReleased, true);

    const second = await fetchDealRadar({
      fetchImpl: (async () =>
        ({
          ok: true,
          json: async () => ({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.deepEqual(second, SAMPLE_PAYLOAD);
  });

  test('times out stalled res.text() and res.json() fallbacks and cancels body', async () => {
    const textTracker = makeCancelTracker();
    const resText = await fetchDealRadar({
      timeoutMs: 20,
      fetchImpl: (async () =>
        ({
          ok: true,
          body: textTracker.body,
          text: () => new Promise(() => {}),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(resText, null);
    assert.equal(textTracker.wasCancelled(), true);

    const jsonTracker = makeCancelTracker();
    const resJson = await fetchDealRadar({
      timeoutMs: 20,
      fetchImpl: (async () =>
        ({
          ok: true,
          body: jsonTracker.body,
          json: () => new Promise(() => {}),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(resJson, null);
    assert.equal(jsonTracker.wasCancelled(), true);
  });

  test('always calls clearTimeout in finally on success and failure', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let scheduled = 0;
    let cleared = 0;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      scheduled += 1;
      return origSetTimeout(...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      cleared += 1;
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const okPayload = await fetchDealRadar({
        fetchImpl: (async () =>
          ({
            ok: true,
            json: async () => ({ data: SAMPLE_PAYLOAD }),
          }) as unknown as Response) as typeof fetch,
      });
      assert.deepEqual(okPayload, SAMPLE_PAYLOAD);
      assert.equal(scheduled, 1);
      assert.equal(cleared, 1);

      resetDealRadarCacheForTests();
      const failed = await fetchDealRadar({
        fetchImpl: (async () => {
          throw new Error('network error');
        }) as typeof fetch,
      });
      assert.equal(failed, null);
      assert.equal(scheduled, 2);
      assert.equal(cleared, 2);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test('rejects status 204, 205, non-2xx, NaN, -0, float, string, and undefined status while cancelling unread body', async () => {
    const badStatuses: unknown[] = [
      204,
      205,
      Number.NaN,
      -0,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      200.5,
      0,
      199,
      300,
      302,
      304,
      400,
      404,
      500,
      '200',
      null,
      undefined,
    ];

    for (const status of badStatuses) {
      resetDealRadarCacheForTests();
      const tracker = makeCancelTracker();
      const result = await fetchDealRadar({
        fetchImpl: (async () =>
          ({
            ok: true,
            status,
            body: tracker.body,
            json: async () => ({ data: SAMPLE_PAYLOAD }),
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(
        result,
        null,
        `expected status ${String(status)} to be rejected`
      );
      assert.equal(
        tracker.wasCancelled(),
        true,
        `expected status ${String(status)} to cancel unread body`
      );
    }

    // Write-only status accessor
    resetDealRadarCacheForTests();
    const woTracker = makeCancelTracker();
    const woRes: Record<string, unknown> = {
      ok: true,
      body: woTracker.body,
      json: async () => ({ data: SAMPLE_PAYLOAD }),
    };
    Object.defineProperty(woRes, 'status', {
      enumerable: true,
      set() {},
    });
    const woResult = await fetchDealRadar({
      fetchImpl: (async () => woRes as unknown as Response) as typeof fetch,
    });
    assert.equal(woResult, null);
    assert.equal(woTracker.wasCancelled(), true);
  });

  test('rejects opaque, opaqueredirect, error, and non-string response types while cancelling body', async () => {
    for (const type of ['opaque', 'opaqueredirect', 'error', 123, null]) {
      resetDealRadarCacheForTests();
      const tracker = makeCancelTracker();
      const result = await fetchDealRadar({
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type,
            body: tracker.body,
            json: async () => ({ data: SAMPLE_PAYLOAD }),
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(result, null, `expected type ${String(type)} rejected`);
      assert.equal(tracker.wasCancelled(), true);
    }
  });

  test('rejects non-JSON content-type and malformed headers while accepting valid JSON media types', async () => {
    const badContentTypes: Array<string | null> = [
      null,
      '',
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      'application/json\uD800',
      `application/json; a=${'x'.repeat(600)}`,
    ];

    for (const ct of badContentTypes) {
      resetDealRadarCacheForTests();
      const tracker = makeCancelTracker();
      const result = await fetchDealRadar({
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-type' ? ct : null,
            },
            body: tracker.body,
            json: async () => ({ data: SAMPLE_PAYLOAD }),
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(
        result,
        null,
        `expected content-type ${String(ct)} rejected`
      );
      assert.equal(tracker.wasCancelled(), true);
    }

    // Malformed headers (null, missing .get, throwing .get)
    for (const badHeaders of [
      null,
      {},
      {
        get() {
          throw new Error('header boom');
        },
      },
    ]) {
      resetDealRadarCacheForTests();
      const tracker = makeCancelTracker();
      const result = await fetchDealRadar({
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: badHeaders,
            body: tracker.body,
            json: async () => ({ data: SAMPLE_PAYLOAD }),
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(result, null);
      assert.equal(tracker.wasCancelled(), true);
    }

    // Valid JSON content-types
    const bytes = new TextEncoder().encode(
      JSON.stringify({ data: SAMPLE_PAYLOAD })
    );
    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; CHARSET=UTF-8',
      'application/problem+json; charset=utf-8',
      'application/vnd.rate.deals+json',
    ]) {
      resetDealRadarCacheForTests();
      const { res } = makeStreamingResponse([bytes], {
        'content-type': validCt,
      });
      const result = await fetchDealRadar({
        fetchImpl: (async () => res) as typeof fetch,
      });
      assert.deepEqual(
        result,
        SAMPLE_PAYLOAD,
        `expected valid content-type ${validCt} accepted`
      );
    }
  });

  test('pre-checks Content-Length before reading stream and rejects oversized or malformed values', async () => {
    const badLengths = [
      '1025',
      '-1',
      '12.5',
      '0x10',
      '100, 100',
      '99999999999999999999999',
      '100\r\n',
      '100\uD800',
    ];

    for (const len of badLengths) {
      resetDealRadarCacheForTests();
      let readerRequested = false;
      let bodyCancelled = false;
      const result = await fetchDealRadar({
        maxBytes: 1024,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: {
              get: (name: string) => {
                const lower = name.toLowerCase();
                if (lower === 'content-type') return 'application/json';
                if (lower === 'content-length') return len;
                return null;
              },
            },
            body: {
              locked: false,
              getReader() {
                readerRequested = true;
                throw new Error('must not acquire reader');
              },
              cancel() {
                bodyCancelled = true;
                return Promise.resolve();
              },
            },
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(result, null, `expected Content-Length=${len} rejected`);
      assert.equal(readerRequested, false);
      assert.equal(bodyCancelled, true);
    }
  });

  test('reads multi-chunk UTF-8 stream including split multi-byte chars and Uint8Array subarrays', async () => {
    const payload = {
      generatedAt: '2026-12-27T00:00:00.000Z',
      genuineDeals: [
        {
          id: 'd1',
          productSlug: 'iphone-16',
          merchantName: 'Điện Thoại Việt 🚀',
          savingsVsMedianPct: 12,
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    };
    const encoded = new TextEncoder().encode(JSON.stringify({ data: payload }));
    // Find the multi-byte 'Đ' (0xC4 0x90) and split right between its two bytes
    const splitIdx = encoded.indexOf(0xc4);
    assert.ok(splitIdx > 0);
    const backing = new Uint8Array(encoded.byteLength + 16);
    backing.fill(0x41);
    backing.set(encoded, 8);
    const chunk1 = backing.subarray(8, 8 + splitIdx + 1);
    const chunk2 = backing.subarray(8 + splitIdx + 1, 8 + encoded.byteLength);

    const { res } = makeStreamingResponse([chunk1, chunk2], {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(encoded.byteLength),
    });

    const result = await fetchDealRadar({
      maxBytes: encoded.byteLength,
      fetchImpl: (async () => res) as typeof fetch,
    });

    assert.deepEqual(result, payload);
  });

  test('cancels stream reader immediately on byte-cap overflow across chunks', async () => {
    const chunks = Array.from({ length: 6 }, () =>
      new Uint8Array(64).fill(0x20)
    );
    const { res, getPulledCount, wasCancelled } = makeStreamingResponse(chunks);

    const result = await fetchDealRadar({
      maxBytes: 100,
      fetchImpl: (async () => res) as typeof fetch,
    });

    assert.equal(result, null);
    assert.equal(wasCancelled(), true);
    assert.ok(getPulledCount() <= 3);
  });

  test('rejects invalid UTF-8 bytes mid-stream and truncated UTF-8 at EOF while cancelling reader', async () => {
    // Invalid byte sequence mid-stream (0xFF 0xFE)
    const badChunk = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const extraChunk = new Uint8Array([0x20, 0x20]);
    const midStream = makeStreamingResponse([badChunk, extraChunk]);

    const midRes = await fetchDealRadar({
      fetchImpl: (async () => midStream.res) as typeof fetch,
    });
    assert.equal(midRes, null);
    assert.equal(midStream.wasCancelled(), true);

    // Truncated 3-byte UTF-8 sequence at EOF (0xE2 0x82 without 3rd byte)
    resetDealRadarCacheForTests();
    const truncated = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0xe2, 0x82]);
    const eofStream = makeStreamingResponse([truncated]);

    const eofRes = await fetchDealRadar({
      fetchImpl: (async () => eofStream.res) as typeof fetch,
    });
    assert.equal(eofRes, null);
  });

  test('rejects locked streams, bodyUsed responses, and non-Uint8Array or spoofed stream chunks', async () => {
    // Locked stream
    const lockedRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        locked: true,
        getReader() {
          throw new Error('already locked');
        },
        cancel: () => Promise.resolve(),
      },
      json: async () => ({ data: SAMPLE_PAYLOAD }),
    } as unknown as Response;
    assert.equal(
      await fetchDealRadar({
        fetchImpl: (async () => lockedRes) as typeof fetch,
      }),
      null
    );

    // bodyUsed === true
    resetDealRadarCacheForTests();
    const usedRes = {
      ok: true,
      status: 200,
      bodyUsed: true,
      json: async () => ({ data: SAMPLE_PAYLOAD }),
    } as unknown as Response;
    assert.equal(
      await fetchDealRadar({
        fetchImpl: (async () => usedRes) as typeof fetch,
      }),
      null
    );

    // Non-Uint8Array chunk and spoofed prototype chunk
    for (const badChunk of [
      '{"data":{}}',
      Object.create(Uint8Array.prototype),
    ]) {
      resetDealRadarCacheForTests();
      let readerCancelled = false;
      const badStreamRes = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          locked: false,
          getReader: () => ({
            read: async () => ({ done: false, value: badChunk }),
            cancel: () => {
              readerCancelled = true;
              return Promise.resolve();
            },
            releaseLock: () => {},
          }),
        },
      } as unknown as Response;
      assert.equal(
        await fetchDealRadar({
          fetchImpl: (async () => badStreamRes) as typeof fetch,
        }),
        null
      );
      assert.equal(readerCancelled, true);
    }
  });

  test('bounds res.text() and res.json() fallbacks for minimal mocks lacking body.getReader', async () => {
    // res.text() within limit succeeds
    const textOk = await fetchDealRadar({
      maxBytes: 256,
      fetchImpl: (async () =>
        ({
          ok: true,
          text: async () => JSON.stringify({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.deepEqual(textOk, SAMPLE_PAYLOAD);

    // res.text() exceeding limit fails
    resetDealRadarCacheForTests();
    const textTooBig = await fetchDealRadar({
      maxBytes: 32,
      fetchImpl: (async () =>
        ({
          ok: true,
          text: async () => JSON.stringify({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(textTooBig, null);

    // res.text() containing lone surrogate fails
    resetDealRadarCacheForTests();
    const textLoneSurrogate = await fetchDealRadar({
      fetchImpl: (async () =>
        ({
          ok: true,
          text: async () =>
            `{"data":{"genuineDeals":[{"productSlug":"a\uD800"}]}}`,
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(textLoneSurrogate, null);

    // minimal res.json() mock within limit succeeds
    resetDealRadarCacheForTests();
    const jsonOk = await fetchDealRadar({
      maxBytes: 256,
      fetchImpl: (async () =>
        ({
          ok: true,
          json: async () => ({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.deepEqual(jsonOk, SAMPLE_PAYLOAD);

    // minimal res.json() mock exceeding maxBytes fails
    resetDealRadarCacheForTests();
    const jsonTooBig = await fetchDealRadar({
      maxBytes: 32,
      fetchImpl: (async () =>
        ({
          ok: true,
          json: async () => ({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(jsonTooBig, null);

    // minimal res.json() mock with cycle fails
    resetDealRadarCacheForTests();
    const cyclic: Record<string, unknown> = { genuineDeals: [] };
    cyclic.self = cyclic;
    const jsonCycle = await fetchDealRadar({
      fetchImpl: (async () =>
        ({
          ok: true,
          json: async () => ({ data: cyclic }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(jsonCycle, null);
  });

  test('guards radarRequest clearing with identity check against singleton reset race', async () => {
    let rejectFirst!: (err: Error) => void;
    let calls = 0;

    const p1 = fetchDealRadar({
      fetchImpl: (() => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }) as typeof fetch,
    });

    // Reset cache while p1 is still in-flight, then launch p2
    resetDealRadarCacheForTests();

    const p2 = fetchDealRadar({
      fetchImpl: (async () => {
        calls += 1;
        return {
          ok: true,
          json: async () => ({ data: SAMPLE_PAYLOAD }),
        } as unknown as Response;
      }) as typeof fetch,
    });

    assert.notEqual(p1, p2);
    const res2 = await p2;
    assert.deepEqual(res2, SAMPLE_PAYLOAD);

    // Now fail p1 after p2 has already populated radarRequest
    rejectFirst(new Error('stale request failed'));
    const res1 = await p1;
    assert.equal(res1, null);

    // p1's failure MUST NOT have cleared p2 from radarRequest
    const p3 = fetchDealRadar({
      fetchImpl: (async () => {
        calls += 1;
        throw new Error('must not issue third fetch when p2 is cached');
      }) as typeof fetch,
    });
    assert.equal(p3, p2);
    assert.equal(calls, 2);
  });

  test('wraps global fetch access in try/catch and handles adversarial options safely', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      get() {
        throw new Error('global fetch getter exploded');
      },
    });

    // Global fetch getter throws -> returns null without poisoning cache
    assert.equal(await fetchDealRadar(), null);

    // Explicit fetchImpl still succeeds even when globalThis.fetch getter throws
    const viaOverride = await fetchDealRadar({
      fetchImpl: (async () =>
        ({
          ok: true,
          json: async () => ({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.deepEqual(viaOverride, SAMPLE_PAYLOAD);

    // Adversarial options (revoked Proxy, non-function fetchImpl, write-only accessor)
    resetDealRadarCacheForTests();
    const { proxy: revokedOpts, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(
      await fetchDealRadar(revokedOpts as Parameters<typeof fetchDealRadar>[0]),
      null
    );

    assert.equal(
      await fetchDealRadar({
        fetchImpl: 'not-a-fn' as unknown as typeof fetch,
      }),
      null
    );

    const woOpts: Record<string, unknown> = {};
    Object.defineProperty(woOpts, 'timeoutMs', {
      enumerable: true,
      set() {},
    });
    assert.equal(
      await fetchDealRadar(woOpts as Parameters<typeof fetchDealRadar>[0]),
      null
    );

    // Invalid timeoutMs / maxBytes fall back cleanly to defaults
    const fallbackOk = await fetchDealRadar({
      timeoutMs: Number.NaN,
      maxBytes: -0,
      fetchImpl: (async () =>
        ({
          ok: true,
          json: async () => ({ data: SAMPLE_PAYLOAD }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.deepEqual(fallbackOk, SAMPLE_PAYLOAD);
  });
});
