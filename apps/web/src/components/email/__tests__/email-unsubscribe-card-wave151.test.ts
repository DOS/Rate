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
import {
  EMAIL_UNSUBSCRIBE_REQUEST_TIMEOUT_MS,
  EmailUnsubscribeCard,
  MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES,
  createEmailUnsubscribeLifecycleRefs,
  executeEmailUnsubscribeConfirm,
  invalidateEmailUnsubscribeRequests,
  isJsonContentType,
  runEmailUnsubscribeConfirm,
  type UnsubscribeCardState,
} from '../EmailUnsubscribeCard';

const here = dirname(fileURLToPath(import.meta.url));
const cardSourcePath = join(here, '..', 'EmailUnsubscribeCard.tsx');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStreamingResponse(options: {
  readonly chunks: readonly Uint8Array[];
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly onCancel?: () => void;
  readonly onPull?: (chunkIndex: number) => void;
}): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (idx < options.chunks.length) {
          options.onPull?.(idx);
          controller.enqueue(options.chunks[idx]!);
          idx += 1;
          return;
        }
        controller.close();
      },
      cancel() {
        options.onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
  return new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...options.headers,
    },
  });
}

async function withMockWindow(
  href: string,
  fn: (replacedUrls: string[]) => Promise<void>
): Promise<void> {
  const replacedUrls: string[] = [];
  const g = globalThis as Record<string, unknown>;
  const hadWindow = Object.hasOwn(g, 'window');
  const prevWindow = g.window;
  g.window = {
    location: { href },
    history: {
      replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
        replacedUrls.push(String(url ?? ''));
      },
    },
  };
  try {
    await fn(replacedUrls);
  } finally {
    if (hadWindow) {
      g.window = prevWindow;
    } else {
      delete g.window;
    }
  }
}

describe('EmailUnsubscribeCard Wave 151 Content-Type hardening (DOS/Rate#5414)', () => {
  it('accepts strict JSON media types and rejects overlong, comma-joined, control-char, lone-surrogate, or throwing headers', () => {
    for (const valid of [
      'application/json',
      'APPLICATION/JSON; charset=utf-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
    ]) {
      const resp = new Response('{}', {
        status: 200,
        headers: { 'Content-Type': valid },
      });
      assert.equal(
        isJsonContentType(resp),
        true,
        `expected valid content-type: ${valid}`
      );
    }

    const invalidHeaders: readonly unknown[] = [
      '',
      '   ',
      'text/html',
      'text/plain; charset=utf-8',
      'text/foo+json',
      'application/+json',
      'application/json, text/html',
      'application/json; charset=utf-8, application/json',
      `application/json; pad=${'a'.repeat(513)}`,
      'application/json\u0000',
      'application/json\r\nX-Injected: 1',
      'application/json\t',
      'application/json\u001f',
      'application/json\u007f',
      'application/json; x=\uD800',
      'application/json; x=\uDC00',
      null,
      undefined,
      123,
    ];

    for (const rawHeader of invalidHeaders) {
      const mockResp = {
        headers: {
          get: () => rawHeader,
        },
      } as unknown as Pick<Response, 'headers'>;
      assert.equal(
        isJsonContentType(mockResp),
        false,
        `expected invalid content-type for ${JSON.stringify(rawHeader)}`
      );
    }

    assert.equal(isJsonContentType(null), false);
    assert.equal(isJsonContentType(undefined), false);
    assert.equal(
      isJsonContentType({
        headers: {
          get() {
            throw new Error('headers exploded');
          },
        },
      } as unknown as Pick<Response, 'headers'>),
      false
    );
    assert.equal(
      isJsonContentType({
        get headers(): Headers {
          throw new Error('headers getter exploded');
        },
      }),
      false
    );
  });

  it('rejects comma-joined, control-char, lone-surrogate, and overlong Content-Type in executeEmailUnsubscribeConfirm and cancels unread body', async () => {
    const hostileContentTypes = [
      'application/json, text/html',
      'application/json\u0000',
      'application/json; x=\uD800',
      `application/json; pad=${'x'.repeat(520)}`,
    ];

    for (const ct of hostileContentTypes) {
      let cancelled = false;
      let bodyRead = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-ct', {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-type' ? ct : null,
            },
            body: {
              cancel: async () => {
                cancelled = true;
              },
              getReader: () => {
                bodyRead = true;
                throw new Error('must not read body');
              },
            },
          }) as unknown as Response) as typeof fetch,
      });

      assert.equal(outcome, 'unavailable');
      assert.equal(cancelled, true);
      assert.equal(bodyRead, false);
    }
  });
});

describe('EmailUnsubscribeCard Wave 151 UTF-8 byte-bounded JSON reads and cancellation (DOS/Rate#5414)', () => {
  it('enforces UTF-8 byte limits on streamed responses including multi-byte UTF-8 payloads and cancels the stream', async () => {
    const encoder = new TextEncoder();

    // 1. Multi-byte UTF-8 payload where JS string length < MAX_BYTES, but UTF-8 byte length > MAX_BYTES
    const euroPad = '€'.repeat(
      Math.ceil(MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES / 2.5)
    );
    const multiByteJson = JSON.stringify({
      ok: true,
      unsubscribed: true,
      pad: euroPad,
    });
    assert.ok(
      multiByteJson.length < MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES,
      'sanity check: UTF-16 length should stay under byte cap'
    );
    const multiByteBytes = encoder.encode(multiByteJson);
    assert.ok(
      multiByteBytes.byteLength > MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES,
      'sanity check: UTF-8 byte length must exceed cap'
    );

    const chunkSize = 8_192;
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < multiByteBytes.byteLength; i += chunkSize) {
      chunks.push(multiByteBytes.subarray(i, i + chunkSize));
    }

    let streamCancelled = false;
    let pulledChunks = 0;
    const oversizedOutcome = await executeEmailUnsubscribeConfirm('tok-utf8', {
      fetchImpl: (async () =>
        createStreamingResponse({
          chunks,
          onPull: () => {
            pulledChunks += 1;
          },
          onCancel: () => {
            streamCancelled = true;
          },
        })) as typeof fetch,
    });

    assert.equal(oversizedOutcome, 'unavailable');
    assert.equal(streamCancelled, true);
    assert.ok(
      pulledChunks < chunks.length,
      `expected bounded stream read to stop early (pulled ${pulledChunks} of ${chunks.length})`
    );

    // 2. Oversized body: null + text() fallback also enforces UTF-8 byte bound
    const nullBodyOutcome = await executeEmailUnsubscribeConfirm(
      'tok-null-body-big',
      {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: null,
            text: async () => multiByteJson,
          }) as unknown as Response) as typeof fetch,
      }
    );
    assert.equal(nullBodyOutcome, 'unavailable');

    // 3. Valid streamed JSON within the byte bound succeeds
    const validBytes = encoder.encode(
      JSON.stringify({ ok: true, unsubscribed: true, purpose: 'marketing' })
    );
    const validOutcome = await executeEmailUnsubscribeConfirm('tok-valid', {
      fetchImpl: (async () =>
        createStreamingResponse({
          chunks: [validBytes.subarray(0, 12), validBytes.subarray(12)],
        })) as typeof fetch,
    });
    assert.equal(validOutcome, 'confirmed');
  });

  it('rejects oversized or malformed Content-Length headers and cancels unread body before reading stream', async () => {
    const badLengths = [
      String(MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES + 1),
      '-1',
      'abc',
      '12.5',
      '10, 10',
      '10\r\n',
      '10\uD800',
      '9'.repeat(65),
    ];

    for (const contentLength of badLengths) {
      let cancelled = false;
      let readerRequested = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-cl', {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: {
              get: (name: string) => {
                const lower = name.toLowerCase();
                if (lower === 'content-type') return 'application/json';
                if (lower === 'content-length') return contentLength;
                return null;
              },
            },
            body: {
              cancel: async () => {
                cancelled = true;
              },
              getReader: () => {
                readerRequested = true;
                throw new Error(
                  'must not read oversized/invalid Content-Length'
                );
              },
            },
          }) as unknown as Response) as typeof fetch,
      });

      assert.equal(
        outcome,
        'unavailable',
        `expected unavailable for Content-Length=${JSON.stringify(contentLength)}`
      );
      assert.equal(cancelled, true);
      assert.equal(readerRequested, false);
    }
  });

  it('cancels unread body on parse errors, stream errors, hostile body.getReader, and aborted stalled streams', async () => {
    // 1. Parse error on text() mock cancels unread body
    let parseErrorCancelled = false;
    const parseErrorOutcome = await executeEmailUnsubscribeConfirm(
      'tok-parse-err',
      {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                parseErrorCancelled = true;
              },
            },
            text: async () => '{broken json',
          }) as unknown as Response) as typeof fetch,
      }
    );
    assert.equal(parseErrorOutcome, 'unavailable');
    assert.equal(parseErrorCancelled, true);

    // 2. Hostile non-function body.getReader fails closed and cancels body
    let badReaderCancelled = false;
    const badReaderOutcome = await executeEmailUnsubscribeConfirm(
      'tok-bad-reader',
      {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              getReader: 'not-a-function',
              cancel: async () => {
                badReaderCancelled = true;
              },
            },
          }) as unknown as Response) as typeof fetch,
      }
    );
    assert.equal(badReaderOutcome, 'unavailable');
    assert.equal(badReaderCancelled, true);

    // 3. Stalled ReadableStream aborted via AbortSignal cancels reader and returns null
    const abortController = new AbortController();
    let stalledStreamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        stalledStreamCancelled = true;
      },
    });
    const stalledPromise = executeEmailUnsubscribeConfirm('tok-stream-abort', {
      signal: abortController.signal,
      fetchImpl: (async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    abortController.abort();
    const stalledOutcome = await stalledPromise;
    assert.equal(stalledOutcome, null);
    assert.equal(stalledStreamCancelled, true);
  });
});

describe('EmailUnsubscribeCard Wave 151 response snapshotting, opaque/spoofed status rejection, and token validation (DOS/Rate#5414)', () => {
  it('snapshots response.ok, response.status, and response.type once inside try/catch', async () => {
    let okReads = 0;
    let statusReads = 0;
    let typeReads = 0;

    const singleReadResponse = {
      get ok() {
        okReads += 1;
        if (okReads > 1) throw new Error('ok read more than once');
        return true;
      },
      get status() {
        statusReads += 1;
        if (statusReads > 1) throw new Error('status read more than once');
        return 200;
      },
      get type() {
        typeReads += 1;
        if (typeReads > 1) throw new Error('type read more than once');
        return 'basic';
      },
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: null,
      text: async () => JSON.stringify({ ok: true, unsubscribed: true }),
    } as unknown as Response;

    const outcome = await executeEmailUnsubscribeConfirm('tok-once', {
      fetchImpl: (async () => singleReadResponse) as typeof fetch,
    });

    assert.equal(outcome, 'confirmed');
    assert.equal(okReads, 1);
    assert.equal(statusReads, 1);
    assert.equal(typeReads, 1);

    // Throwing getters fail closed and cancel unread body
    for (const throwingProp of ['ok', 'status', 'type'] as const) {
      let cancelled = false;
      const hostile = {
        ok: true,
        status: 200,
        type: 'basic',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body: {
          cancel: async () => {
            cancelled = true;
          },
        },
      };
      Object.defineProperty(hostile, throwingProp, {
        get() {
          throw new Error(`${throwingProp} getter threw`);
        },
      });
      const res = await executeEmailUnsubscribeConfirm('tok-throw-meta', {
        fetchImpl: (async () => hostile as unknown as Response) as typeof fetch,
      });
      assert.equal(res, 'unavailable');
      assert.equal(cancelled, true);
    }
  });

  it('rejects opaque, opaqueredirect, error, and unknown response.type values and cancels unread body', async () => {
    for (const type of [
      'opaque',
      'opaqueredirect',
      'error',
      'OPAQUE',
      '',
      123,
    ]) {
      let cancelled = false;
      let bodyRead = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-opaque', {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            type,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                cancelled = true;
              },
              getReader: () => {
                bodyRead = true;
                throw new Error('must not read opaque body');
              },
            },
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(
        outcome,
        'unavailable',
        `expected unavailable for response.type=${String(type)}`
      );
      assert.equal(cancelled, true);
      assert.equal(bodyRead, false);
    }

    // Opaque response with status 400 also fails closed to unavailable (not invalid)
    let opaque400Cancelled = false;
    const opaque400Outcome = await executeEmailUnsubscribeConfirm(
      'tok-opaque-400',
      {
        fetchImpl: (async () =>
          ({
            ok: false,
            status: 400,
            type: 'opaque',
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                opaque400Cancelled = true;
              },
            },
          }) as unknown as Response) as typeof fetch,
      }
    );
    assert.equal(opaque400Outcome, 'unavailable');
    assert.equal(opaque400Cancelled, true);
  });

  it('rejects 204/205 and spoofed ok: true with non-integer or non-200..299 statuses', async () => {
    const spoofedStatuses: readonly unknown[] = [
      204,
      205,
      0,
      -1,
      100,
      199,
      300,
      302,
      304,
      400,
      429,
      500,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '200',
      null,
      undefined,
    ];

    for (const status of spoofedStatuses) {
      let cancelled = false;
      let bodyRead = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-spoof', {
        fetchImpl: (async () =>
          ({
            ok: true,
            status,
            type: 'basic',
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                cancelled = true;
              },
              getReader: () => {
                bodyRead = true;
                throw new Error('must not read spoofed status body');
              },
            },
          }) as unknown as Response) as typeof fetch,
      });

      assert.equal(
        outcome,
        'unavailable',
        `expected unavailable for spoofed ok:true status=${String(status)}`
      );
      assert.equal(cancelled, true);
      assert.equal(bodyRead, false);
    }

    // Contradictory ok: false with status: 200 fails closed to unavailable
    let falseOkCancelled = false;
    const falseOkOutcome = await executeEmailUnsubscribeConfirm(
      'tok-false-ok',
      {
        fetchImpl: (async () =>
          ({
            ok: false,
            status: 200,
            type: 'basic',
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                falseOkCancelled = true;
              },
            },
          }) as unknown as Response) as typeof fetch,
      }
    );
    assert.equal(falseOkOutcome, 'unavailable');
    assert.equal(falseOkCancelled, true);
  });

  it('rejects empty, whitespace-only, and non-string tokens without sending POST', async () => {
    for (const badToken of [
      '',
      ' ',
      '   \t\r\n  ',
      null,
      undefined,
      123,
      {},
      [],
    ]) {
      let fetchCalled = false;
      const outcome = await executeEmailUnsubscribeConfirm(
        badToken as unknown as string,
        {
          fetchImpl: (async () => {
            fetchCalled = true;
            return new Response(
              JSON.stringify({ ok: true, unsubscribed: true }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }) as typeof fetch,
        }
      );

      assert.equal(
        outcome,
        'invalid',
        `expected invalid for token=${JSON.stringify(badToken)}`
      );
      assert.equal(fetchCalled, false);
    }
  });
});

describe('EmailUnsubscribeCard Wave 151 timeouts, requestSeqRef, and prop-change races (DOS/Rate#5414)', () => {
  it('transitions to unavailable and releases submittingRef on request timeout, then allows retry to succeed', async () => {
    await withMockWindow(
      'https://rate.vn/email/unsubscribed?token=tok-timeout',
      async (replacedUrls) => {
        const refs = createEmailUnsubscribeLifecycleRefs();
        const transitions: UnsubscribeCardState[] = [];
        let currentState: UnsubscribeCardState = 'ready';
        const setState = (next: UnsubscribeCardState) => {
          currentState = next;
          transitions.push(next);
        };

        let lateResponseCancelled = false;
        const stalledFetchDeferred = makeDeferred<Response>();

        // 1. Stalled fetch (ignores AbortSignal) triggers timeout -> unavailable + retryable
        await runEmailUnsubscribeConfirm({
          token: 'tok-timeout',
          state: currentState,
          refs,
          setState,
          timeoutMs: 25,
          fetchImpl: (() => stalledFetchDeferred.promise) as typeof fetch,
        });

        assert.deepEqual(transitions, ['submitting', 'unavailable']);
        assert.equal(currentState, 'unavailable');
        assert.equal(refs.submittingRef.current, false);
        assert.equal(refs.abortControllerRef.current, null);
        assert.equal(replacedUrls.length, 0);

        // Late-resolving response from timed-out fetch has its unread body cancelled
        stalledFetchDeferred.resolve({
          ok: true,
          status: 200,
          type: 'basic',
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: {
            cancel: async () => {
              lateResponseCancelled = true;
            },
          },
        } as unknown as Response);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(lateResponseCancelled, true);
        assert.equal(currentState, 'unavailable');
        assert.equal(replacedUrls.length, 0);

        // 2. Retry succeeds cleanly and scrubs token from address bar
        await runEmailUnsubscribeConfirm({
          token: 'tok-timeout',
          state: currentState,
          refs,
          setState,
          timeoutMs: 200,
          fetchImpl: (async () =>
            new Response(JSON.stringify({ ok: true, unsubscribed: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })) as typeof fetch,
        });

        assert.deepEqual(transitions, [
          'submitting',
          'unavailable',
          'submitting',
          'confirmed',
        ]);
        assert.equal(currentState, 'confirmed');
        assert.equal(refs.submittingRef.current, false);
        assert.deepEqual(replacedUrls, [
          '/email/unsubscribed?status=confirmed',
        ]);
      }
    );
  });

  it('times out stalled JSON body stream, cancels stream reader, and transitions to unavailable', async () => {
    const refs = createEmailUnsubscribeLifecycleRefs();
    const transitions: UnsubscribeCardState[] = [];
    let streamCancelled = false;

    await runEmailUnsubscribeConfirm({
      token: 'tok-stalled-body',
      state: 'ready',
      refs,
      setState: (next) => {
        transitions.push(next);
      },
      timeoutMs: 25,
      fetchImpl: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => {});
            },
            cancel() {
              streamCancelled = true;
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        )) as typeof fetch,
    });

    assert.deepEqual(transitions, ['submitting', 'unavailable']);
    assert.equal(streamCancelled, true);
    assert.equal(refs.submittingRef.current, false);
    assert.equal(refs.abortControllerRef.current, null);
  });

  it('distinguishes unmount abort from timeout abort so unmount never overwrites state or scrubs URL', async () => {
    await withMockWindow(
      'https://rate.vn/email/unsubscribed?token=tok-unmount',
      async (replacedUrls) => {
        const refs = createEmailUnsubscribeLifecycleRefs();
        const transitions: UnsubscribeCardState[] = [];
        const deferred = makeDeferred<Response>();

        const runPromise = runEmailUnsubscribeConfirm({
          token: 'tok-unmount',
          state: 'ready',
          refs,
          setState: (next) => {
            transitions.push(next);
          },
          timeoutMs: 200,
          fetchImpl: (() => deferred.promise) as typeof fetch,
        });

        assert.deepEqual(transitions, ['submitting']);
        assert.equal(refs.submittingRef.current, true);

        // Simulate unmount cleanup while request is in flight
        refs.mountedRef.current = false;
        invalidateEmailUnsubscribeRequests(refs);

        await runPromise;

        assert.deepEqual(transitions, ['submitting']);
        assert.equal(refs.submittingRef.current, false);
        assert.equal(refs.abortControllerRef.current, null);
        assert.equal(replacedUrls.length, 0);
      }
    );
  });

  it('aborts and invalidates in-flight requests via requestSeqRef on prop change so stale confirmed responses never overwrite state or scrub URL', async () => {
    await withMockWindow(
      'https://rate.vn/email/unsubscribed?token=tok-new',
      async (replacedUrls) => {
        const refs = createEmailUnsubscribeLifecycleRefs();
        const transitions: UnsubscribeCardState[] = [];
        let currentState: UnsubscribeCardState = 'ready';
        const setState = (next: UnsubscribeCardState) => {
          currentState = next;
          transitions.push(next);
        };

        const req1Deferred = makeDeferred<Response>();
        let req1SignalAborted = false;

        // Start request #1 for old token
        const req1Promise = runEmailUnsubscribeConfirm({
          token: 'tok-old',
          state: currentState,
          refs,
          setState,
          timeoutMs: 500,
          fetchImpl: (async (_url, init) => {
            init?.signal?.addEventListener('abort', () => {
              req1SignalAborted = true;
            });
            return req1Deferred.promise;
          }) as typeof fetch,
        });

        assert.equal(refs.requestSeqRef.current, 1);
        assert.equal(refs.submittingRef.current, true);

        // Simulate prop change (token/initialState changed): invalidate + reset state
        invalidateEmailUnsubscribeRequests(refs);
        setState('ready');
        assert.equal(req1SignalAborted, true);
        assert.equal(refs.submittingRef.current, false);
        assert.equal(refs.requestSeqRef.current, 2);

        // Start request #2 for new token immediately
        const req2Deferred = makeDeferred<Response>();
        const req2Promise = runEmailUnsubscribeConfirm({
          token: 'tok-new',
          state: currentState,
          refs,
          setState,
          timeoutMs: 500,
          fetchImpl: (() => req2Deferred.promise) as typeof fetch,
        });

        assert.equal(refs.requestSeqRef.current, 3);
        assert.equal(refs.submittingRef.current, true);

        // Stale request #1 resolves with confirmed payload after invalidation
        let staleBodyCancelled = false;
        req1Deferred.resolve({
          ok: true,
          status: 200,
          type: 'basic',
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: {
            cancel: async () => {
              staleBodyCancelled = true;
            },
          },
          text: async () => JSON.stringify({ ok: true, unsubscribed: true }),
        } as unknown as Response);

        await req1Promise;

        // Stale request #1 must not overwrite state, scrub URL, or release request #2's submitting lock
        assert.equal(staleBodyCancelled, true);
        assert.equal(currentState, 'submitting');
        assert.equal(refs.submittingRef.current, true);
        assert.notEqual(refs.abortControllerRef.current, null);
        assert.equal(replacedUrls.length, 0);

        // Request #2 completes cleanly with rate_limited
        req2Deferred.resolve(
          new Response(JSON.stringify({ ok: false }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          })
        );
        await req2Promise;

        assert.equal(currentState, 'rate_limited');
        assert.equal(refs.submittingRef.current, false);
        assert.equal(refs.abortControllerRef.current, null);
        assert.equal(replacedUrls.length, 0);
        assert.deepEqual(transitions, [
          'submitting',
          'ready',
          'submitting',
          'rate_limited',
        ]);
      }
    );
  });

  it('clears timeout in finally on fast completion so no late timer clobbers confirmed state', async () => {
    await withMockWindow(
      'https://rate.vn/email/unsubscribed?token=tok-fast',
      async (replacedUrls) => {
        const refs = createEmailUnsubscribeLifecycleRefs();
        const transitions: UnsubscribeCardState[] = [];

        await runEmailUnsubscribeConfirm({
          token: 'tok-fast',
          state: 'ready',
          refs,
          setState: (next) => {
            transitions.push(next);
          },
          timeoutMs: 25,
          fetchImpl: (async () =>
            new Response(JSON.stringify({ ok: true, unsubscribed: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })) as typeof fetch,
        });

        await new Promise((resolve) => setTimeout(resolve, 60));

        assert.deepEqual(transitions, ['submitting', 'confirmed']);
        assert.equal(refs.submittingRef.current, false);
        assert.deepEqual(replacedUrls, [
          '/email/unsubscribed?status=confirmed',
        ]);
      }
    );
  });

  it('verifies Wave 151 source invariants and SSR handling of whitespace-only tokens', () => {
    const src = readFileSync(cardSourcePath, 'utf8');

    assert.equal(EMAIL_UNSUBSCRIBE_REQUEST_TIMEOUT_MS, 15_000);
    assert.equal(MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES, 65_536);
    assert.match(src, /readBoundedJsonResponse/);
    assert.match(src, /requestSeqRef\s*=\s*useRef\(0\)/);
    assert.match(src, /clearTimeout\(timeoutId\)/);
    assert.match(src, /\[\s*initialState\s*,\s*token\s*\]/);
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      'EmailUnsubscribeCard.tsx must contain zero em-dashes or en-dashes'
    );

    for (const [locale, msgs] of [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const) {
      const scoped = pickClientMessages(
        msgs as unknown as Record<string, unknown>,
        'emailUnsubscribed'
      );
      const whitespaceTokenHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: scoped },
          React.createElement(EmailUnsubscribeCard, {
            initialState: 'ready',
            token: '   ',
          })
        )
      );
      assert.equal(
        whitespaceTokenHtml.includes('type="button"'),
        false,
        `${locale}: whitespace-only token must not render confirm button`
      );
    }
  });
});
