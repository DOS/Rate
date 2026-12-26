import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '../fetch-response';

describe('cancelUnreadResponseBody', () => {
  test('ignores null, undefined, missing body, and missing cancel', () => {
    assert.doesNotThrow(() => cancelUnreadResponseBody(null));
    assert.doesNotThrow(() => cancelUnreadResponseBody(undefined));
    assert.doesNotThrow(() => cancelUnreadResponseBody({}));
    assert.doesNotThrow(() => cancelUnreadResponseBody({ body: null }));
    assert.doesNotThrow(() => cancelUnreadResponseBody({ body: {} }));
  });

  test('calls body.cancel() on happy path', () => {
    let calls = 0;
    const response = {
      body: {
        cancel() {
          calls += 1;
          return Promise.resolve();
        },
      },
    };
    cancelUnreadResponseBody(response);
    assert.equal(calls, 1);
  });

  test('preserves body as this-binding when invoking cancel()', () => {
    let preservedThis = false;
    const body = {
      cancel(this: unknown) {
        preservedThis = this === body;
        return Promise.resolve();
      },
    };
    cancelUnreadResponseBody({ body });
    assert.equal(preservedThis, true);
  });

  test('catches synchronous throws from cancel()', () => {
    let calls = 0;
    const response = {
      body: {
        cancel() {
          calls += 1;
          throw new Error('stream already locked');
        },
      },
    };
    assert.doesNotThrow(() => cancelUnreadResponseBody(response));
    assert.equal(calls, 1);
  });

  test('attaches rejection handler to rejected promise from cancel()', async () => {
    let calls = 0;
    let unhandledRejection: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.once('unhandledRejection', onUnhandled);

    try {
      const response = {
        body: {
          cancel() {
            calls += 1;
            return Promise.reject(new Error('stream already closed'));
          },
        },
      };
      assert.doesNotThrow(() => cancelUnreadResponseBody(response));
      assert.equal(calls, 1);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      assert.equal(unhandledRejection, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('readBoundedJsonResponse', () => {
  test('parses valid streamed JSON up to maxBytes inclusive and rejects maxBytes + 1 with too_large', async () => {
    const payload = JSON.stringify({ ok: true, count: 42 });
    const exactBytes = new TextEncoder().encode(payload).byteLength;

    const okRes = await readBoundedJsonResponse(
      new Response(payload, { status: 200 }),
      exactBytes
    );
    assert.deepEqual(okRes, { ok: true, value: { ok: true, count: 42 } });

    const tooLargeRes = await readBoundedJsonResponse(
      new Response(payload, { status: 200 }),
      exactBytes - 1
    );
    assert.deepEqual(tooLargeRes, {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });
  });

  test('short-circuits oversized Content-Length without calling getReader() and cancels body non-blockingly', async () => {
    let cancelCalls = 0;
    let getReaderCalls = 0;
    const response = {
      headers: new Headers({ 'content-length': '1025' }),
      body: {
        getReader() {
          getReaderCalls += 1;
          return {};
        },
        cancel() {
          cancelCalls += 1;
          return new Promise(() => {});
        },
      },
    } as unknown as Response;

    const result = await readBoundedJsonResponse(response, 1024);
    assert.deepEqual(result, {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });
    assert.equal(cancelCalls, 1);
    assert.equal(getReaderCalls, 0);
  });

  test('returns too_large for invalid maxBytes bounds', async () => {
    for (const badMax of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      let cancelCalls = 0;
      const response = {
        headers: new Headers(),
        body: {
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
        },
      } as unknown as Response;
      const result = await readBoundedJsonResponse(response, badMax);
      assert.deepEqual(result, {
        ok: false,
        reason: 'too_large',
        aborted: false,
      });
      assert.equal(cancelCalls, 1);
    }
  });

  test('returns invalid_json on malformed JSON from both stream and text fallback', async () => {
    const streamInvalid = await readBoundedJsonResponse(
      new Response('<html>503</html>', { status: 200 }),
      1024
    );
    assert.deepEqual(streamInvalid, {
      ok: false,
      reason: 'invalid_json',
      aborted: false,
    });

    const emptyNullBody = await readBoundedJsonResponse(
      new Response(null, { status: 200 }),
      1024
    );
    assert.deepEqual(emptyNullBody, {
      ok: false,
      reason: 'invalid_json',
      aborted: false,
    });
  });

  test('returns stream_error on broken streams, invalid chunks, and rejected text() fallback', async () => {
    // 1. reader.read() rejects mid-stream
    let cancelCalls = 0;
    let releaseCalls = 0;
    const rejectingStream = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              throw new Error('socket reset');
            },
            cancel() {
              cancelCalls += 1;
              return new Promise(() => {});
            },
            releaseLock() {
              releaseCalls += 1;
            },
          };
        },
      },
    } as unknown as Response;
    assert.deepEqual(await readBoundedJsonResponse(rejectingStream, 1024), {
      ok: false,
      reason: 'stream_error',
      aborted: false,
    });
    assert.equal(cancelCalls, 1);
    assert.equal(releaseCalls, 1);

    // 2. Non-Uint8Array chunk
    const badChunk = {
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: 'not-bytes' };
            },
            cancel() {
              return Promise.resolve();
            },
            releaseLock() {},
          };
        },
      },
    } as unknown as Response;
    assert.deepEqual(await readBoundedJsonResponse(badChunk, 1024), {
      ok: false,
      reason: 'stream_error',
      aborted: false,
    });

    // 3. Body missing getReader
    let bodyCancelCalls = 0;
    const missingGetReader = {
      headers: new Headers(),
      body: {
        cancel() {
          bodyCancelCalls += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response;
    assert.deepEqual(await readBoundedJsonResponse(missingGetReader, 1024), {
      ok: false,
      reason: 'stream_error',
      aborted: false,
    });
    assert.equal(bodyCancelCalls, 1);

    // 4. Null body with rejecting response.text()
    const rejectingText = {
      headers: new Headers(),
      body: null,
      async text() {
        throw new Error('text stream failed');
      },
    } as unknown as Response;
    assert.deepEqual(await readBoundedJsonResponse(rejectingText, 1024), {
      ok: false,
      reason: 'stream_error',
      aborted: false,
    });
  });

  test('supports body-less response.text() fallback with maxBytes and abort racing', async () => {
    const okTextRes = {
      headers: new Headers(),
      body: null,
      async text() {
        return '{"ok":true}';
      },
    } as unknown as Response;
    assert.deepEqual(await readBoundedJsonResponse(okTextRes, 64), {
      ok: true,
      value: { ok: true },
    });

    assert.deepEqual(await readBoundedJsonResponse(okTextRes, 4), {
      ok: false,
      reason: 'too_large',
      aborted: false,
    });

    const controller = new AbortController();
    const stalledTextRes = {
      headers: new Headers(),
      body: null,
      text() {
        return new Promise<string>(() => {});
      },
    } as unknown as Response;
    setTimeout(() => controller.abort(), 20);
    assert.deepEqual(
      await readBoundedJsonResponse(stalledTextRes, 64, controller.signal),
      {
        ok: false,
        reason: 'aborted',
        aborted: true,
      }
    );
  });

  test('returns aborted on pre-aborted and mid-stream aborted signals without leaking rejections', async () => {
    // 1. Pre-aborted signal cancels body without calling getReader()
    const preAborted = new AbortController();
    preAborted.abort();
    let preCancelCalls = 0;
    let preGetReaderCalls = 0;
    const preRes = {
      headers: new Headers(),
      body: {
        getReader() {
          preGetReaderCalls += 1;
          return {};
        },
        cancel() {
          preCancelCalls += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response;
    assert.deepEqual(
      await readBoundedJsonResponse(preRes, 1024, preAborted.signal),
      {
        ok: false,
        reason: 'aborted',
        aborted: true,
      }
    );
    assert.equal(preCancelCalls, 1);
    assert.equal(preGetReaderCalls, 0);

    // 2. Mid-stream abort cancels non-blockingly and releases lock with zero unhandled rejections
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      let cancelCalls = 0;
      let releaseCalls = 0;
      let rejectRead: ((err: Error) => void) | null = null;
      const stalledStream = {
        headers: new Headers(),
        body: {
          getReader() {
            return {
              read() {
                return new Promise((_resolve, reject) => {
                  rejectRead = reject;
                });
              },
              cancel() {
                cancelCalls += 1;
                queueMicrotask(() => {
                  rejectRead?.(new Error('reader cancelled'));
                });
                return new Promise(() => {});
              },
              releaseLock() {
                releaseCalls += 1;
              },
            };
          },
        },
      } as unknown as Response;
      setTimeout(() => controller.abort(), 20);
      assert.deepEqual(
        await readBoundedJsonResponse(stalledStream, 1024, controller.signal),
        {
          ok: false,
          reason: 'aborted',
          aborted: true,
        }
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(cancelCalls, 1);
      assert.equal(releaseCalls, 1);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
