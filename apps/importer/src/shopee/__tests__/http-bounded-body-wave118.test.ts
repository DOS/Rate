/**
 * Deterministic bounded body reader, Content-Length pre-check, stream cancel,
 * stalled body timeout, and null/primitive JSON guard tests for Wave 118
 * importer HTTP clients (DOS/Rate#4967).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BoundedBodyLimitError,
  readBoundedJsonValue,
  readBoundedResponseText,
} from '../http-bounded-body.js';
import {
  MAX_GOOGLE_PLACE_DETAILS_BYTES,
  createGoogleIdCheck,
} from '../jobs/refresh-google-place-ids.js';
import {
  GoogleStopError,
  MAX_GOOGLE_ERROR_BODY_BYTES,
  MAX_GOOGLE_TEXT_SEARCH_BYTES,
  createGoogleSearch,
  type PlaceRow,
} from '../jobs/resolve-google-place-ids.js';
import {
  MAX_RESEND_RESPONSE_BYTES,
  fetchResendUnsubscribedEmails,
  sendPriceAlertEmail,
  type SendPriceAlertEmailInput,
} from '../alert-mailer.js';
import {
  DOS_AI_DEFAULT_BASE_URL,
  MAX_DOS_AI_RESPONSE_BYTES,
  dosAiReviewAiClient,
} from '../jobs/review-ai-points.js';

const PLACE_ID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const SAMPLE_PLACE: PlaceRow = {
  masterId: 'id-cafe-wave118',
  modelKey: 'cafe:wave118',
  name: 'Highlands Coffee',
  address: '1 Nguyen Hue, Quan 1',
  lat: 10.7769,
  lng: 106.7009,
};

const STUB_RESEND_KEY = ['re', 'wave118', 'bounded', 'stub'].join('_');
const VALID_UNSUB_TOKEN =
  'v1.eyJ2IjoxLCJhaWQiOiIxMTExMTExMS0yMjIyLTQzMzMtODQ0NC01NTU1NTU1NTU1NTUiLCJlbWFpbCI6ImJ1eWVyQGV4YW1wbGUuY29tIiwibWlkIjoiYWFhYWFhYWEtYmJiYi00Y2NjLThkZGQtZWVlZWVlZWVlZWVlIiwiaWF0IjoxNzk1MzkyMDAwLCJleHAiOjE4MDMxNjgwMDB9.haDExk57Wy2MRQQnS4OKsQE_aZSabI0M0vqP6EcnJT8';

const BASE_SEND_INPUT: SendPriceAlertEmailInput = {
  locale: 'vi',
  productName: 'iPhone 17 256GB',
  targetPrice: 25_000_000,
  bestPrice: 24_000_000,
  merchantName: 'ShopDunk',
  productUrl: 'https://rate.vn/smartphones/iphone-17-256gb',
  unsubscribeToken: VALID_UNSUB_TOKEN,
  toEmail: 'buyer@example.com',
  fromEmail: 'Rate.vn <alerts@rate.vn>',
  resendApiKey: STUB_RESEND_KEY,
  timeoutMs: 100,
};

function createOversizedContentLengthResponse(
  status: number,
  declaredBytes: number,
  sampleBody = '{"ok":true}'
): { response: Response; isCancelled: () => boolean; getPulls: () => number } {
  let cancelled = false;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode(sampleBody));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 }
  );
  return {
    response: new Response(stream, {
      status,
      headers: {
        'content-type': 'application/json',
        'content-length': String(declaredBytes),
      },
    }),
    isCancelled: () => cancelled,
    getPulls: () => pulls,
  };
}

function createChunkedOversizeResponse(
  status: number,
  chunkSize: number,
  chunkCount: number,
  prefixText?: string
): {
  response: Response;
  isCancelled: () => boolean;
  getChunksProduced: () => number;
} {
  let cancelled = false;
  let produced = 0;
  let sentPrefix = false;
  const prefixBytes = prefixText ? new TextEncoder().encode(prefixText) : null;
  // Reuse a single chunk buffer so even multi-megabyte cap tests stay low-memory.
  const sharedChunk = new Uint8Array(chunkSize).fill(0x61); // 'a'
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (prefixBytes && !sentPrefix) {
        sentPrefix = true;
        controller.enqueue(prefixBytes);
        return;
      }
      if (produced >= chunkCount) {
        controller.close();
        return;
      }
      produced += 1;
      controller.enqueue(sharedChunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status }),
    isCancelled: () => cancelled,
    getChunksProduced: () => produced,
  };
}

function createStalledStreamResponse(
  status: number,
  initialChunk = '{"partial":'
): { response: Response; isCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initialChunk) {
        controller.enqueue(new TextEncoder().encode(initialChunk));
      }
      // Never closes to simulate a stalled upstream response body.
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json' },
    }),
    isCancelled: () => cancelled,
  };
}

describe('shared http-bounded-body helpers (DOS/Rate#4967)', () => {
  it('decodes multi-chunk UTF-8 streams cleanly across multi-byte boundaries without cancelling', async () => {
    let cancelled = false;
    const full = new TextEncoder().encode(JSON.stringify({ name: 'Phở Hòa Nguyễn Huệ' }));
    const splitAt = 14; // intentionally inside a multi-byte UTF-8 sequence
    const parts = [full.subarray(0, splitAt), full.subarray(splitAt)];
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < parts.length) {
          controller.enqueue(parts[idx]!);
          idx += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const parsed = await readBoundedJsonValue(new Response(stream, { status: 200 }), {
      maxBytes: 1024,
    });
    assert.deepEqual(parsed, { name: 'Phở Hòa Nguyễn Huệ' });
    assert.equal(cancelled, false);
  });

  it('pre-checks Content-Length, rejects immediately, and cancels stream without pulling chunks', async () => {
    const tracked = createOversizedContentLengthResponse(200, 4096);
    await assert.rejects(
      readBoundedResponseText(tracked.response, { maxBytes: 512 }),
      BoundedBodyLimitError
    );
    assert.equal(tracked.isCancelled(), true);
    assert.equal(tracked.getPulls(), 0);
  });

  it('stops chunked streams without Content-Length on overflow and calls reader.cancel()', async () => {
    const tracked = createChunkedOversizeResponse(200, 100, 50);
    await assert.rejects(
      readBoundedResponseText(tracked.response, { maxBytes: 350 }),
      BoundedBodyLimitError
    );
    assert.equal(tracked.isCancelled(), true);
    assert.ok(
      tracked.getChunksProduced() <= 5,
      `expected bounded early cancel, got ${tracked.getChunksProduced()} chunks`
    );
  });

  it('truncates cleanly with truncateOnLimit=true and cancels remainder', async () => {
    const tracked = createChunkedOversizeResponse(502, 100, 40);
    const snippet = await readBoundedResponseText(tracked.response, {
      maxBytes: 250,
      truncateOnLimit: true,
    });
    assert.equal(snippet.length, 250);
    assert.equal(tracked.isCancelled(), true);
    assert.ok(tracked.getChunksProduced() <= 4);
  });

  it('aborts stalled stream on AbortSignal without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const controller = new AbortController();
    let rejectRead: ((err: Error) => void) | null = null;
    let cancelCalled = false;
    let lockReleased = false;
    const mockResponse = {
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_resolve, reject) => {
                rejectRead = reject;
              });
            },
            cancel() {
              cancelCalled = true;
              // Simulate a reader whose in-flight read() rejects after cancel().
              rejectRead?.(new Error('stream cancelled after abort'));
              return Promise.resolve();
            },
            releaseLock() {
              lockReleased = true;
            },
          };
        },
      },
    };
    const timer = setTimeout(() => controller.abort(), 20);
    try {
      await assert.rejects(
        readBoundedResponseText(mockResponse, { maxBytes: 1024, signal: controller.signal }),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(cancelCalled, true);
      assert.equal(lockReleased, true);
      assert.equal(unhandled.length, 0, 'must not emit unhandledRejection after abort race');
    } finally {
      clearTimeout(timer);
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('falls back safely to minimal mock text() and json() responses with maxBytes, signal, and cleanup', async () => {
    let cancelCallsText = 0;
    await assert.rejects(
      readBoundedResponseText(
        {
          text: async () => 'x'.repeat(200),
          body: {
            cancel() {
              cancelCallsText += 1;
            },
          },
        },
        { maxBytes: 64 }
      ),
      BoundedBodyLimitError
    );
    assert.equal(cancelCallsText, 1);

    let cancelCallsJson = 0;
    await assert.rejects(
      readBoundedJsonValue(
        {
          json: async () => ({ huge: 'y'.repeat(200) }),
          body: {
            cancel() {
              cancelCallsJson += 1;
            },
          },
        },
        { maxBytes: 64 }
      ),
      BoundedBodyLimitError
    );
    assert.equal(cancelCallsJson, 1);

    // Stalled minimal mock .json() without .body aborts cleanly on signal.
    const controller = new AbortController();
    let stalledCancelCalls = 0;
    const timer = setTimeout(() => controller.abort(), 20);
    try {
      await assert.rejects(
        readBoundedJsonValue(
          {
            json: () => new Promise(() => {}),
            body: {
              cancel() {
                stalledCancelCalls += 1;
              },
            },
          },
          { maxBytes: 1024, signal: controller.signal }
        ),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      assert.equal(stalledCancelCalls, 1);
    } finally {
      clearTimeout(timer);
    }
  });

  it('does not hang on never-settling ReadableStream cancel() during stalled abort, oversize, or truncation (DOS/Rate#4979)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const raceWithDeadline = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(() => {
              reject(new Error(`${label} hung waiting for reader.cancel()`));
            }, 500);
          }),
        ]);
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
    };

    try {
      // 1. Stalled-stream abort (30ms AbortController timeout) with never-settling cancel().
      let stalledCancelCalls = 0;
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        },
        cancel() {
          stalledCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      });
      const abortController = new AbortController();
      const abortTimer = setTimeout(() => abortController.abort(), 30);
      try {
        await assert.rejects(
          raceWithDeadline(
            readBoundedResponseText(new Response(stalledStream, { status: 200 }), {
              maxBytes: 1024,
              signal: abortController.signal,
            }),
            'stalled-stream abort'
          ),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assert.equal(stalledCancelCalls, 1);

      // 2. Oversized-stream abort with never-settling cancel().
      let oversizedCancelCalls = 0;
      let oversizedChunks = 0;
      const chunk100 = new Uint8Array(100).fill(0x61);
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (oversizedChunks >= 50) {
            controller.close();
            return;
          }
          oversizedChunks += 1;
          controller.enqueue(chunk100);
        },
        cancel() {
          oversizedCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      });
      await assert.rejects(
        raceWithDeadline(
          readBoundedResponseText(new Response(oversizedStream, { status: 200 }), {
            maxBytes: 250,
          }),
          'oversized-stream abort'
        ),
        BoundedBodyLimitError
      );
      assert.equal(oversizedCancelCalls, 1);
      assert.ok(oversizedChunks <= 4, `expected bounded chunks, got ${oversizedChunks}`);

      // 3. Truncated-stream read (truncateOnLimit: true) with never-settling cancel().
      let truncatedCancelCalls = 0;
      let truncatedChunks = 0;
      const truncatedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (truncatedChunks >= 40) {
            controller.close();
            return;
          }
          truncatedChunks += 1;
          controller.enqueue(chunk100);
        },
        cancel() {
          truncatedCancelCalls += 1;
          return new Promise<void>(() => {});
        },
      });
      const snippet = await raceWithDeadline(
        readBoundedResponseText(new Response(truncatedStream, { status: 502 }), {
          maxBytes: 250,
          truncateOnLimit: true,
        }),
        'truncated-stream read'
      );
      assert.equal(snippet, 'a'.repeat(250));
      assert.equal(truncatedCancelCalls, 1);
      assert.ok(truncatedChunks <= 4, `expected bounded chunks, got ${truncatedChunks}`);

      // 4. Rejecting cancel() must not surface as an unhandledRejection.
      let rejectingCancelCalls = 0;
      let rejectingChunks = 0;
      const rejectingStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (rejectingChunks >= 20) {
            controller.close();
            return;
          }
          rejectingChunks += 1;
          controller.enqueue(chunk100);
        },
        cancel() {
          rejectingCancelCalls += 1;
          return Promise.reject(new Error('transport cancel failed'));
        },
      });
      await assert.rejects(
        raceWithDeadline(
          readBoundedResponseText(new Response(rejectingStream, { status: 200 }), {
            maxBytes: 150,
          }),
          'rejecting cancel oversized-stream abort'
        ),
        BoundedBodyLimitError
      );
      assert.equal(rejectingCancelCalls, 1);

      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(unhandled.length, 0, 'non-blocking cancel() must not emit unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('refresh-google-place-ids bounded reads, timeouts, and null-JSON guards (DOS/Rate#4967)', () => {
  it('rejects oversized Content-Length on 200 and 404 and cancels stream', async () => {
    for (const status of [200, 404]) {
      const tracked = createOversizedContentLengthResponse(
        status,
        MAX_GOOGLE_PLACE_DETAILS_BYTES + 1
      );
      const check = createGoogleIdCheck(
        'test-key',
        (async () => tracked.response) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check(PLACE_ID), BoundedBodyLimitError);
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} body must be cancelled`);
    }
  });

  it('cancels oversized chunked 200 stream without Content-Length early', async () => {
    const tracked = createChunkedOversizeResponse(
      200,
      32 * 1024,
      Math.ceil(MAX_GOOGLE_PLACE_DETAILS_BYTES / (32 * 1024)) + 6
    );
    const check = createGoogleIdCheck(
      'test-key',
      (async () => tracked.response) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(check(PLACE_ID), BoundedBodyLimitError);
    assert.equal(tracked.isCancelled(), true);
    assert.ok(
      tracked.getChunksProduced() <= Math.ceil(MAX_GOOGLE_PLACE_DETAILS_BYTES / (32 * 1024)) + 2
    );
  });

  it('aborts stalled 200 and 404 body reads under AbortController timeout', async () => {
    for (const status of [200, 404]) {
      const stalled = createStalledStreamResponse(status);
      const check = createGoogleIdCheck(
        'test-key',
        (async () => stalled.response) as unknown as typeof fetch,
        { minIntervalMs: 0, timeoutMs: 25 }
      );
      await assert.rejects(
        check(PLACE_ID),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      assert.equal(stalled.isCancelled(), true, `stalled HTTP ${status} stream must be cancelled`);
    }
  });

  it('handles JSON null, primitive, and array payloads on 200 and 404 without TypeError', async () => {
    for (const payload of [null, true, 42, 'not-an-object', ['array'], { error: null }]) {
      const check200 = createGoogleIdCheck(
        'test-key',
        (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check200(PLACE_ID), (err: unknown) => {
        assert.ok(err instanceof Error && !(err instanceof TypeError));
        assert.match(err.message, /without a usable id/);
        return true;
      });

      const check404 = createGoogleIdCheck(
        'test-key',
        (async () =>
          new Response(JSON.stringify(payload), { status: 404 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(check404(PLACE_ID), (err: unknown) => {
        assert.ok(err instanceof Error && !(err instanceof TypeError));
        assert.match(err.message, /404 without NOT_FOUND/);
        return true;
      });
    }
  });
});

describe('resolve-google-place-ids bounded reads, timeouts, and null-JSON guards (DOS/Rate#4967)', () => {
  it('rejects oversized Content-Length on 200 and cancels stream', async () => {
    const tracked = createOversizedContentLengthResponse(200, MAX_GOOGLE_TEXT_SEARCH_BYTES + 1);
    const search = createGoogleSearch(
      'test-key',
      (async () => tracked.response) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(search(SAMPLE_PLACE), BoundedBodyLimitError);
    assert.equal(tracked.isCancelled(), true);
  });

  it('cancels oversized chunked 200 stream without Content-Length early', async () => {
    const chunkSize = 64 * 1024;
    const maxChunks = Math.ceil(MAX_GOOGLE_TEXT_SEARCH_BYTES / chunkSize);
    const tracked = createChunkedOversizeResponse(200, chunkSize, maxChunks + 6);
    const search = createGoogleSearch(
      'test-key',
      (async () => tracked.response) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(search(SAMPLE_PLACE), BoundedBodyLimitError);
    assert.equal(tracked.isCancelled(), true);
    assert.ok(tracked.getChunksProduced() <= maxChunks + 2);
  });

  it('bounds oversized 400 error streams, cancels remainder, and preserves API_KEY_INVALID stop', async () => {
    const chunkSize = 16 * 1024;
    const maxChunks = Math.ceil(MAX_GOOGLE_ERROR_BODY_BYTES / chunkSize);
    const trackedKeyErr = createChunkedOversizeResponse(
      400,
      chunkSize,
      maxChunks + 8,
      '{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}'
    );
    const searchKeyErr = createGoogleSearch(
      'test-key',
      (async () => trackedKeyErr.response) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    await assert.rejects(searchKeyErr(SAMPLE_PLACE), GoogleStopError);
    assert.equal(trackedKeyErr.isCancelled(), true);
    assert.ok(trackedKeyErr.getChunksProduced() <= maxChunks + 2);
  });

  it('aborts stalled 200 and 400 body reads under AbortController timeout', async () => {
    for (const status of [200, 400]) {
      const stalled = createStalledStreamResponse(status);
      const search = createGoogleSearch(
        'test-key',
        (async () => stalled.response) as unknown as typeof fetch,
        { minIntervalMs: 0, timeoutMs: 25 }
      );
      await assert.rejects(
        search(SAMPLE_PLACE),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      assert.equal(stalled.isCancelled(), true, `stalled HTTP ${status} stream must be cancelled`);
    }
  });

  it('rejects non-object/non-array places payloads on 200 without TypeError and keeps {} or malformed entries returning []', async () => {
    for (const badPayload of [null, false, 123, 'hello', ['array'], { places: null }]) {
      const search = createGoogleSearch(
        'test-key',
        (async () =>
          new Response(JSON.stringify(badPayload), { status: 200 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      await assert.rejects(
        search(SAMPLE_PLACE),
        (err: unknown) => err instanceof Error && !(err instanceof TypeError)
      );
    }

    for (const okPayload of [
      {},
      { places: [null, 42, 'bad', { id: PLACE_ID, displayName: null, location: null }] },
    ]) {
      const search = createGoogleSearch(
        'test-key',
        (async () =>
          new Response(JSON.stringify(okPayload), { status: 200 })) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      const result = await search(SAMPLE_PLACE);
      assert.deepEqual(result, []);
    }
  });
});

describe('alert-mailer bounded reads, timeouts, and null-JSON guards (DOS/Rate#4967)', () => {
  it('handles oversized Content-Length on Resend POST /emails as delivered (id=null) and rejects GET /audiences/contacts while cancelling streams', async () => {
    const trackedPost = createOversizedContentLengthResponse(200, MAX_RESEND_RESPONSE_BYTES + 1);
    const postResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () => trackedPost.response) as unknown as typeof fetch,
    });
    assert.deepEqual(postResult, { id: null, status: 200 });
    assert.equal(trackedPost.isCancelled(), true);

    const trackedGet = createOversizedContentLengthResponse(200, MAX_RESEND_RESPONSE_BYTES + 1);
    await assert.rejects(
      fetchResendUnsubscribedEmails({
        resendApiKey: STUB_RESEND_KEY,
        audienceId: 'aud_wave118',
        timeoutMs: 100,
        fetchImpl: (async () => trackedGet.response) as unknown as typeof fetch,
      }),
      /response body exceeds maximum allowed size\./
    );
    assert.equal(trackedGet.isCancelled(), true);
  });

  it('cancels oversized chunked stream without Content-Length before buffering whole body', async () => {
    const chunkSize = 256 * 1024;
    const maxChunks = Math.ceil(MAX_RESEND_RESPONSE_BYTES / chunkSize);
    const tracked = createChunkedOversizeResponse(200, chunkSize, maxChunks + 10);
    const postResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      fetchImpl: (async () => tracked.response) as unknown as typeof fetch,
    });
    assert.deepEqual(postResult, { id: null, status: 200 });
    assert.equal(tracked.isCancelled(), true);
    assert.ok(tracked.getChunksProduced() <= maxChunks + 2);
  });

  it('handles stalled Resend 200 POST /emails as delivered while aborting stalled GET 200 and POST 500 body streams', async () => {
    const stalledPost = createStalledStreamResponse(200);
    const postResult = await sendPriceAlertEmail({
      ...BASE_SEND_INPUT,
      timeoutMs: 100,
      fetchImpl: (async () => stalledPost.response) as unknown as typeof fetch,
    });
    assert.deepEqual(postResult, { id: null, status: 200 });
    assert.equal(stalledPost.isCancelled(), true);

    const stalledGet = createStalledStreamResponse(200);
    await assert.rejects(
      fetchResendUnsubscribedEmails({
        resendApiKey: STUB_RESEND_KEY,
        audienceId: 'aud_wave118',
        timeoutMs: 100,
        fetchImpl: (async () => stalledGet.response) as unknown as typeof fetch,
      }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(stalledGet.isCancelled(), true);

    const stalled500 = createStalledStreamResponse(500, 'upstream err');
    await assert.rejects(
      sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        timeoutMs: 100,
        fetchImpl: (async () => stalled500.response) as unknown as typeof fetch,
      }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(stalled500.isCancelled(), true);
  });

  it('handles JSON null and primitive payloads safely across both Resend endpoints', async () => {
    for (const payload of [null, 42, true, 'plain', ['arr']]) {
      const sent = await sendPriceAlertEmail({
        ...BASE_SEND_INPUT,
        fetchImpl: (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
      });
      assert.deepEqual(sent, { id: null, status: 200 });

      await assert.rejects(
        fetchResendUnsubscribedEmails({
          resendApiKey: STUB_RESEND_KEY,
          audienceId: 'aud_wave118',
          fetchImpl: (async () =>
            new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
        }),
        (err: unknown) => {
          assert.ok(err instanceof Error && !(err instanceof TypeError));
          assert.match(err.message, /returned non-object payload\./);
          return true;
        }
      );
    }
  });
});

describe('review-ai-points dos.ai client bounded reads, timeouts, and null-JSON guards (DOS/Rate#4967)', () => {
  it('rejects oversized Content-Length without retrying and cancels stream immediately', async () => {
    const tracked = createOversizedContentLengthResponse(200, MAX_DOS_AI_RESPONSE_BYTES + 1);
    let calls = 0;
    const client = dosAiReviewAiClient(
      'dos_sk_wave118',
      DOS_AI_DEFAULT_BASE_URL,
      (async () => {
        calls += 1;
        return tracked.response;
      }) as unknown as typeof fetch,
      async () => {}
    );
    await assert.rejects(
      client.batchStatus('batch_cl_big'),
      /response body exceeds maximum allowed size\./
    );
    assert.equal(calls, 1, 'oversized response must not waste retries');
    assert.equal(tracked.isCancelled(), true);
    assert.equal(tracked.getPulls(), 0);
  });

  it('cancels oversized chunked stream without Content-Length early without retrying', async () => {
    const chunkSize = 1024 * 1024;
    const maxChunks = Math.ceil(MAX_DOS_AI_RESPONSE_BYTES / chunkSize);
    const tracked = createChunkedOversizeResponse(200, chunkSize, maxChunks + 8);
    let calls = 0;
    const client = dosAiReviewAiClient(
      'dos_sk_wave118',
      DOS_AI_DEFAULT_BASE_URL,
      (async () => {
        calls += 1;
        return tracked.response;
      }) as unknown as typeof fetch,
      async () => {}
    );
    await assert.rejects(
      client.batchStatus('batch_stream_big'),
      /response body exceeds maximum allowed size\./
    );
    assert.equal(calls, 1);
    assert.equal(tracked.isCancelled(), true);
    assert.ok(tracked.getChunksProduced() <= maxChunks + 2);
  });

  it('aborts stalled 200 body under AbortController timeout, cancels stream, and recovers on retry', async () => {
    const stalled = createStalledStreamResponse(200);
    let calls = 0;
    const client = dosAiReviewAiClient(
      'dos_sk_wave118',
      DOS_AI_DEFAULT_BASE_URL,
      (async () => {
        calls += 1;
        if (calls === 1) return stalled.response;
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
      }) as unknown as typeof fetch,
      async () => {},
      25
    );
    const status = await client.batchStatus('batch_stalled_recover');
    assert.equal(status, 'ended');
    assert.equal(calls, 2);
    assert.equal(stalled.isCancelled(), true);
  });

  it('handles JSON null and primitive payloads safely without TypeError', async () => {
    for (const payload of [null, 123, true, 'str', ['arr']]) {
      const client = dosAiReviewAiClient(
        'dos_sk_wave118',
        DOS_AI_DEFAULT_BASE_URL,
        (async () =>
          new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
        async () => {}
      );
      await assert.rejects(client.batchStatus('batch_null_payload'), (err: unknown) => {
        assert.ok(err instanceof Error && !(err instanceof TypeError));
        assert.match(err.message, /expected JSON object response/);
        return true;
      });
    }

    // JSONL output lines containing null/primitives are ignored safely.
    const resultsClient = dosAiReviewAiClient(
      'dos_sk_wave118',
      DOS_AI_DEFAULT_BASE_URL,
      (async (url: string | URL | Request) => {
        if (String(url).includes('/batches/')) {
          return new Response(
            JSON.stringify({ status: 'completed', output_file_id: 'file_null_lines' }),
            { status: 200 }
          );
        }
        return new Response('null\n42\n"text"\n[]\n', { status: 200 });
      }) as unknown as typeof fetch,
      async () => {}
    );
    const rows = [];
    for await (const row of resultsClient.results('batch_null_lines')) {
      rows.push(row);
    }
    assert.deepEqual(rows, []);
  });
});
