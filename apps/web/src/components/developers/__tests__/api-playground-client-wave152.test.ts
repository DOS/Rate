import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  DEFAULT_PLAYGROUND_REQUEST_TIMEOUT_MS,
  executePlaygroundRequest,
  runControlledPlaygroundRequest,
  type ApiPresetEndpoint,
  type PlaygroundAcceptedResponseState,
} from '@/components/developers/ApiPlaygroundClient';

const SAMPLE_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'list-products',
    method: 'GET',
    title: 'List Products',
    path: '/api/v1/rate/products?limit=3&sort=rating_desc',
    description: 'List products',
  },
  {
    id: 'extension-ingest',
    method: 'POST',
    title: 'Extension Ingest',
    path: '/api/v1/rate/extension/ingest',
    description: 'Ingest payload',
  },
];

describe('ApiPlaygroundClient Wave 152 per-request timeouts and linked AbortController', () => {
  test('exports sensible DEFAULT_PLAYGROUND_REQUEST_TIMEOUT_MS and aborts hung fetch on timeout', async () => {
    assert.equal(DEFAULT_PLAYGROUND_REQUEST_TIMEOUT_MS, 15_000);

    let seenSignal: AbortSignal | undefined;
    let lateResCanceled = false;
    let resolveLateFetch!: (res: Response) => void;

    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      timeoutMs: 25,
      fetchImpl: (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        // Deliberately ignore init.signal to prove racePlaygroundFetchWithSignal settles on timeout.
        return new Promise<Response>((resolve) => {
          resolveLateFetch = resolve;
        });
      },
    });

    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, true);
    assert.equal(outcome.aborted, undefined);
    assert.equal(outcome.outcomeType, 'network_error');
    assert.equal(outcome.statusCode, 500);
    assert.equal(outcome.latencyMs, null);
    const parsed = JSON.parse(outcome.responseJson) as {
      error: string;
      details: string;
    };
    assert.equal(parsed.error, 'Could not connect');
    assert.match(parsed.details, /timed out after 25 ms/i);

    // Late resolution after timeout cancels unread body without unhandled rejection.
    resolveLateFetch({
      status: 200,
      body: {
        cancel: async () => {
          lateResCanceled = true;
        },
      },
    } as unknown as Response);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(lateResCanceled, true);
  });

  test('times out a stalled ReadableStream read, cancels reader, releases lock, and returns network_error', async () => {
    let readerCanceled = false;
    let lockReleased = false;
    let readCalls = 0;

    const fakeRes = {
      status: 200,
      headers: { get: () => 'application/json' },
      body: {
        getReader: () => ({
          read: () => {
            readCalls += 1;
            if (readCalls === 1) {
              return Promise.resolve({
                done: false,
                value: new TextEncoder().encode('{"partial":'),
              });
            }
            return new Promise<ReadableStreamReadResult<Uint8Array>>(() => {});
          },
          cancel: async () => {
            readerCanceled = true;
          },
          releaseLock: () => {
            lockReleased = true;
          },
        }),
      },
    } as unknown as Response;

    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      timeoutMs: 25,
      fetchImpl: async () => fakeRes,
    });

    assert.equal(readerCanceled, true);
    assert.equal(lockReleased, true);
    assert.equal(outcome.aborted, undefined);
    assert.equal(outcome.outcomeType, 'network_error');
    assert.equal(outcome.statusCode, 500);
    const parsed = JSON.parse(outcome.responseJson) as {
      error: string;
      details: string;
    };
    assert.equal(parsed.error, 'Could not connect');
    assert.match(parsed.details, /timed out after 25 ms/i);
  });

  test('times out a stalled fallback res.text() read and cancels unread body', async () => {
    let bodyCanceled = false;

    const fakeRes = {
      status: 200,
      headers: { get: () => 'application/json' },
      body: {
        cancel: async () => {
          bodyCanceled = true;
        },
      },
      text: () => new Promise<string>(() => {}),
    } as unknown as Response;

    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      timeoutMs: 25,
      fetchImpl: async () => fakeRes,
    });

    assert.equal(bodyCanceled, true);
    assert.equal(outcome.aborted, undefined);
    assert.equal(outcome.outcomeType, 'network_error');
    assert.equal(outcome.statusCode, 500);
    const parsed = JSON.parse(outcome.responseJson) as {
      error: string;
      details: string;
    };
    assert.equal(parsed.error, 'Could not connect');
    assert.match(parsed.details, /timed out after 25 ms/i);
  });

  test('clears timeout timer and detaches caller abort listener in finally across outcomes', async () => {
    let seenSignal: AbortSignal | undefined;
    const callerController = new AbortController();
    let addCount = 0;
    let removeCount = 0;
    const origAdd = callerController.signal.addEventListener.bind(
      callerController.signal
    );
    const origRemove = callerController.signal.removeEventListener.bind(
      callerController.signal
    );
    callerController.signal.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === 'abort') addCount += 1;
      return origAdd(type, listener, options);
    }) as typeof callerController.signal.addEventListener;
    callerController.signal.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions
    ) => {
      if (type === 'abort') removeCount += 1;
      return origRemove(type, listener, options);
    }) as typeof callerController.signal.removeEventListener;

    const res = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      signal: callerController.signal,
      timeoutMs: 30,
      fetchImpl: async (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        return new Response('{"ok":true}', { status: 200 });
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(addCount, 1);
    assert.equal(removeCount, 1);
    assert.ok(seenSignal instanceof AbortSignal);

    // Wait past timeoutMs: timer must have been cleared in finally, so seenSignal stays un-aborted.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(seenSignal.aborted, false);
  });

  test('normalizes invalid or out-of-range timeoutMs options safely', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    for (const badTimeout of [
      0,
      -100,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '20' as unknown as number,
    ]) {
      const pending = executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/stats',
        requestBody: '',
        invalidPathMessage: 'Invalid path',
        connectErrorMessage: 'Could not connect',
        timeoutMs: badTimeout,
        fetchImpl: () => new Promise<Response>(() => {}),
      });
      // Advance just below default 15_000ms then past it.
      t.mock.timers.tick(DEFAULT_PLAYGROUND_REQUEST_TIMEOUT_MS);
      const outcome = await pending;
      assert.equal(outcome.outcomeType, 'network_error');
      const parsed = JSON.parse(outcome.responseJson) as { details: string };
      assert.match(parsed.details, /15000 ms/);
    }

    // Values above max cap (60_000ms) are clamped to 60_000ms.
    const clampedPending = executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      timeoutMs: 999_999,
      fetchImpl: () => new Promise<Response>(() => {}),
    });
    t.mock.timers.tick(60_000);
    const clampedOutcome = await clampedPending;
    assert.equal(clampedOutcome.outcomeType, 'network_error');
    const clampedParsed = JSON.parse(clampedOutcome.responseJson) as {
      details: string;
    };
    assert.match(clampedParsed.details, /60000 ms/);
  });

  test('runControlledPlaygroundRequest surfaces timeout as network_error while keeping caller/preset/unmount aborts silent', async () => {
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const mountedRef = { current: true };
    const loadingHistory: boolean[] = [];
    const responses: PlaygroundAcceptedResponseState[] = [];

    // 1. Timeout produces network_error feedback and clears loading cleanly.
    await runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      mountedRef,
      timeoutMs: 20,
      setIsLoading: (v) => loadingHistory.push(v),
      setAcceptedResponse: (state) => responses.push(state),
      fetchImpl: () => new Promise<Response>(() => {}),
    });

    assert.deepEqual(loadingHistory, [true, false]);
    assert.equal(requestAbortRef.current, null);
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.outcomeType, 'network_error');
    assert.equal(responses[0]!.statusCode, 500);
    assert.match(responses[0]!.responseJson ?? '', /timed out after 20 ms/i);

    // 2. Preset switch / unmount abort before timeout fires produces zero stale error card.
    loadingHistory.length = 0;
    responses.length = 0;
    const pendingPreset = runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3&sort=rating_desc',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      mountedRef,
      timeoutMs: 40,
      setIsLoading: (v) => loadingHistory.push(v),
      setAcceptedResponse: (state) => responses.push(state),
      fetchImpl: () => new Promise<Response>(() => {}),
    });

    requestSeqRef.current += 1;
    (requestAbortRef.current as AbortController | null)?.abort();
    requestAbortRef.current = null;
    await pendingPreset;

    assert.deepEqual(loadingHistory, [true]);
    assert.equal(responses.length, 0);
  });
});

describe('ApiPlaygroundClient Wave 152 unsolicited AbortError handling', () => {
  test('surfaces unsolicited AbortError from fetchImpl when caller signal is NOT aborted', async () => {
    const controller = new AbortController();
    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      signal: controller.signal,
      fetchImpl: async () => {
        throw new DOMException('Upstream aborted connection.', 'AbortError');
      },
    });

    assert.equal(controller.signal.aborted, false);
    assert.equal(outcome.aborted, undefined);
    assert.equal(outcome.outcomeType, 'network_error');
    assert.equal(outcome.statusCode, 500);
    const parsed = JSON.parse(outcome.responseJson) as {
      error: string;
      details: string;
    };
    assert.equal(parsed.error, 'Could not connect');
    assert.equal(parsed.details, 'Upstream aborted connection.');
  });

  test('surfaces unsolicited AbortError when no caller signal is provided and during stream/text reads', async () => {
    // 1. No caller signal, fetch throws AbortError
    const noSignalOutcome = await executePlaygroundRequest({
      method: 'POST',
      customPath: '/api/v1/rate/extension/ingest',
      requestBody: '{"ok":true}',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () => {
        throw new DOMException('Proxy reset', 'AbortError');
      },
    });
    assert.equal(noSignalOutcome.aborted, undefined);
    assert.equal(noSignalOutcome.outcomeType, 'network_error');

    // 2. Stream reader throws unsolicited AbortError
    let readerCanceled = false;
    const streamOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'application/json' },
          body: {
            getReader: () => ({
              read: async () => {
                throw new DOMException('Stream interrupted', 'AbortError');
              },
              cancel: async () => {
                readerCanceled = true;
              },
              releaseLock: () => {},
            }),
          },
        }) as unknown as Response,
    });
    assert.equal(readerCanceled, true);
    assert.equal(streamOutcome.aborted, undefined);
    assert.equal(streamOutcome.outcomeType, 'network_error');

    // 3. Fallback res.text() throws unsolicited AbortError
    const textOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'application/json' },
          body: null,
          text: async () => {
            throw new DOMException('Body decode aborted', 'AbortError');
          },
        }) as unknown as Response,
    });
    assert.equal(textOutcome.aborted, undefined);
    assert.equal(textOutcome.outcomeType, 'network_error');
  });

  test('runControlledPlaygroundRequest surfaces unsolicited AbortError instead of swallowing it', async () => {
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const loadingHistory: boolean[] = [];
    const responses: PlaygroundAcceptedResponseState[] = [];

    await runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: (v) => loadingHistory.push(v),
      setAcceptedResponse: (state) => responses.push(state),
      fetchImpl: async () => {
        throw new DOMException('Unsolicited abort', 'AbortError');
      },
    });

    assert.deepEqual(loadingHistory, [true, false]);
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.outcomeType, 'network_error');
    assert.match(responses[0]!.responseJson ?? '', /Unsolicited abort/);
  });
});

describe('ApiPlaygroundClient Wave 152 readBoundedResponseText stream and UTF-8 hardening', () => {
  test('handles locked ReadableStream safely inside try/catch without falling back to res.text()', async () => {
    let textCalled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
        controller.close();
      },
    });
    // Lock the stream before executePlaygroundRequest tries to call getReader().
    const preReader = stream.getReader();

    try {
      const fakeRes = {
        status: 200,
        headers: { get: () => 'application/json' },
        body: stream,
        text: async () => {
          textCalled = true;
          return '{"should":"not run"}';
        },
      } as unknown as Response;

      const outcome = await executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/stats',
        requestBody: '',
        invalidPathMessage: 'Invalid path',
        connectErrorMessage: 'Could not connect',
        fetchImpl: async () => fakeRes,
      });

      assert.equal(textCalled, false);
      assert.equal(outcome.aborted, undefined);
      assert.equal(outcome.outcomeType, 'network_error');
      assert.equal(outcome.statusCode, 500);
    } finally {
      preReader.releaseLock();
      await stream.cancel().catch(() => {});
    }
  });

  test('fails closed on throwing body/getReader getters, invalid readers, and non-Uint8Array chunks', async () => {
    // 1. Throwing res.body getter
    const throwingBodyOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'application/json' },
          get body() {
            throw new Error('body getter boom');
          },
        }) as unknown as Response,
    });
    assert.equal(throwingBodyOutcome.outcomeType, 'network_error');

    // 2. Non-Uint8Array chunk (string, plain object, Int32Array) cancels reader and fails closed
    for (const badChunk of [
      'string-chunk',
      { byteLength: 4 },
      new Int32Array([1, 2]),
      null,
    ]) {
      let canceled = false;
      let released = false;
      const badChunkOutcome = await executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/stats',
        requestBody: '',
        invalidPathMessage: 'Invalid path',
        connectErrorMessage: 'Could not connect',
        fetchImpl: async () =>
          ({
            status: 200,
            headers: { get: () => 'text/plain' },
            body: {
              getReader: () => ({
                read: async () => ({ done: false, value: badChunk }),
                cancel: async () => {
                  canceled = true;
                },
                releaseLock: () => {
                  released = true;
                },
              }),
            },
          }) as unknown as Response,
      });
      assert.equal(canceled, true);
      assert.equal(released, true);
      assert.equal(badChunkOutcome.outcomeType, 'network_error');
    }

    // 3. Fallback res.text() returning non-string fails closed
    const badTextOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'text/plain' },
          body: null,
          text: async () => ({ not: 'a string' }) as unknown as string,
        }) as unknown as Response,
    });
    assert.equal(badTextOutcome.outcomeType, 'network_error');
  });

  test('races stalled reader.read() and fallback res.text() against caller abort immediately', async () => {
    // 1. Stalled reader.read()
    const streamController = new AbortController();
    let streamCanceled = false;
    let streamLockReleased = false;
    const streamPending = executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      signal: streamController.signal,
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'application/json' },
          body: {
            getReader: () => ({
              read: () =>
                new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
              cancel: async () => {
                streamCanceled = true;
              },
              releaseLock: () => {
                streamLockReleased = true;
              },
            }),
          },
        }) as unknown as Response,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    streamController.abort();
    const streamRes = await streamPending;
    assert.equal(streamRes.aborted, true);
    assert.equal(streamCanceled, true);
    assert.equal(streamLockReleased, true);

    // 2. Stalled fallback res.text()
    const textController = new AbortController();
    let textBodyCanceled = false;
    const textPending = executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      signal: textController.signal,
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'application/json' },
          body: {
            cancel: async () => {
              textBodyCanceled = true;
            },
          },
          text: () => new Promise<string>(() => {}),
        }) as unknown as Response,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    textController.abort();
    const textRes = await textPending;
    assert.equal(textRes.aborted, true);
    assert.equal(textBodyCanceled, true);
  });

  test('enforces true UTF-8 byte cap via TextEncoder on fallback res.text() and strips split multi-byte characters', async () => {
    // 'ệ' is 1 UTF-16 code unit but 3 UTF-8 bytes; 4 chars = 12 UTF-8 bytes > 8 bytes.
    const multiByteFallback = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      maxResponseBytes: 8,
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'text/plain' },
          body: null,
          text: async () => 'ệệệệ',
        }) as unknown as Response,
    });

    assert.equal(multiByteFallback.outcomeType, 'http_response');
    assert.equal(multiByteFallback.statusCode, 200);
    const parsed = JSON.parse(multiByteFallback.responseJson) as {
      status: number;
      truncated: boolean;
      error: string;
      body: string;
    };
    assert.equal(parsed.status, 200);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.error, 'Response body exceeded maximum allowed size.');
    assert.equal(parsed.body, 'ệệ');
    assert.equal(new TextEncoder().encode(parsed.body).byteLength <= 8, true);
    assert.equal(parsed.body.includes('\uFFFD'), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed.body), false);

    // 4-byte emoji: 'a😀😀' is 5 UTF-16 code units, 9 UTF-8 bytes; maxBytes=4 keeps 'a' cleanly.
    const emojiFallback = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      maxResponseBytes: 4,
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'text/plain' },
          body: null,
          text: async () => 'a\uD83D\uDE00\uD83D\uDE00',
        }) as unknown as Response,
    });
    const emojiParsed = JSON.parse(emojiFallback.responseJson) as {
      truncated: boolean;
      body: string;
    };
    assert.equal(emojiParsed.truncated, true);
    assert.equal(emojiParsed.body, 'a');
    assert.equal(
      new TextEncoder().encode(emojiParsed.body).byteLength <= 4,
      true
    );
    assert.equal(HAS_LONE_SURROGATE_RE.test(emojiParsed.body), false);

    // Exact UTF-8 fit ('ệệ' = 6 UTF-8 bytes with maxResponseBytes = 6) is NOT oversized.
    const exactFit = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      maxResponseBytes: 6,
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'text/plain' },
          body: null,
          text: async () => 'ệệ',
        }) as unknown as Response,
    });
    const exactParsed = JSON.parse(exactFit.responseJson) as {
      status: number;
      truncated?: boolean;
      body: string;
    };
    assert.equal(exactParsed.truncated, undefined);
    assert.equal(exactParsed.body, 'ệệ');
  });

  test('copies stream chunks immutably and produces clean UTF-8 truncated envelope on stream overflow', async () => {
    // 1. Producer mutates a shared Uint8Array buffer across reads
    const sharedBuf = new Uint8Array(4);
    let step = 0;
    const immutableOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () =>
        ({
          status: 200,
          headers: { get: () => 'text/plain' },
          body: {
            getReader: () => ({
              read: async () => {
                step += 1;
                if (step === 1) {
                  sharedBuf.set(new TextEncoder().encode('ABCD'));
                  return { done: false, value: sharedBuf };
                }
                if (step === 2) {
                  sharedBuf.set(new TextEncoder().encode('1234'));
                  return { done: false, value: sharedBuf };
                }
                return { done: true, value: undefined };
              },
              cancel: async () => {},
              releaseLock: () => {},
            }),
          },
        }) as unknown as Response,
    });
    const immutableParsed = JSON.parse(immutableOutcome.responseJson) as {
      body: string;
    };
    assert.equal(immutableParsed.body, 'ABCD1234');

    // 2. Streamed JSON / Markdown overflow returns consistent truncated envelope with clean UTF-8 slice
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a\uD83D\uDE00tail'));
        controller.close();
      },
    });
    const overflowOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/markdown',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      maxResponseBytes: 4,
      fetchImpl: async () =>
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
    });

    assert.equal(overflowOutcome.outcomeType, 'http_response');
    assert.equal(overflowOutcome.statusCode, 200);
    const overflowParsed = JSON.parse(overflowOutcome.responseJson) as {
      status: number;
      truncated: boolean;
      error: string;
      body: string;
    };
    assert.equal(overflowParsed.status, 200);
    assert.equal(overflowParsed.truncated, true);
    assert.equal(
      overflowParsed.error,
      'Response body exceeded maximum allowed size.'
    );
    assert.equal(overflowParsed.body, 'a');
    assert.equal(overflowParsed.body.includes('\uFFFD'), false);
  });
});

describe('ApiPlaygroundClient Wave 152 status validation, 204/205/304 precedence, and hygiene', () => {
  test('fails closed to network_error on unreadable res or out-of-range/non-integer statuses', async () => {
    // 1. null / undefined / primitive res
    for (const badRes of [null, undefined, 'not-a-response', 42]) {
      const outcome = await executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/stats',
        requestBody: '',
        invalidPathMessage: 'Invalid path',
        connectErrorMessage: 'Could not connect',
        fetchImpl: async () => badRes as unknown as Response,
      });
      assert.equal(outcome.outcomeType, 'network_error');
      assert.equal(outcome.latencyMs, null);
    }

    // 2. Throwing res.status getter cancels unread body and fails closed
    let throwingStatusCanceled = false;
    const throwingStatusOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Could not connect',
      fetchImpl: async () =>
        ({
          get status() {
            throw new Error('status getter failed');
          },
          body: {
            cancel: async () => {
              throwingStatusCanceled = true;
            },
          },
        }) as unknown as Response,
    });
    assert.equal(throwingStatusCanceled, true);
    assert.equal(throwingStatusOutcome.outcomeType, 'network_error');

    // 3. Out-of-range, NaN, float, Infinity, and string statuses fail closed to network_error
    for (const badStatus of [
      0,
      99,
      600,
      999,
      -200,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '200',
      null,
      undefined,
    ]) {
      let bodyCanceled = false;
      const outcome = await executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/stats',
        requestBody: '',
        invalidPathMessage: 'Invalid path',
        connectErrorMessage: 'Could not connect',
        fetchImpl: async () =>
          ({
            status: badStatus,
            headers: { get: () => 'application/json' },
            body: {
              cancel: async () => {
                bodyCanceled = true;
              },
            },
          }) as unknown as Response,
      });
      assert.equal(
        bodyCanceled,
        true,
        `expected body cancel for status ${String(badStatus)}`
      );
      assert.equal(
        outcome.outcomeType,
        'network_error',
        `expected network_error for status ${String(badStatus)}`
      );
      assert.equal(outcome.latencyMs, null);
    }
  });

  test('handles 204, 205, and 304 ahead of declared Content-Length > maxResponseBytes', async () => {
    for (const status of [204, 205, 304] as const) {
      let bodyCanceled = false;
      let textRead = false;
      const outcome = await executePlaygroundRequest({
        method: 'GET',
        customPath: '/api/v1/rate/stats',
        requestBody: '',
        invalidPathMessage: 'Invalid path',
        connectErrorMessage: 'Could not connect',
        maxResponseBytes: 64,
        fetchImpl: async () =>
          ({
            status,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-length'
                  ? '99999999'
                  : 'application/json',
            },
            body: {
              cancel: async () => {
                bodyCanceled = true;
              },
            },
            text: async () => {
              textRead = true;
              return '{"should":"not read"}';
            },
          }) as unknown as Response,
      });

      assert.equal(bodyCanceled, true);
      assert.equal(textRead, false);
      assert.equal(outcome.outcomeType, 'http_response');
      assert.equal(outcome.statusCode, status);
      assert.deepEqual(JSON.parse(outcome.responseJson), {
        status,
        body: null,
      });
    }
  });

  test('keeps ApiPlaygroundClient.tsx and Wave 152 test free of Unicode em-dashes and en-dashes', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const clientSrc = fs.readFileSync(
      path.resolve(testDir, '../ApiPlaygroundClient.tsx'),
      'utf8'
    );
    const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.doesNotMatch(clientSrc, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(selfSrc, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
