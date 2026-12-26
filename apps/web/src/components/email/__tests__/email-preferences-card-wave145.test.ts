import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_EMAIL_PREFERENCES_RESPONSE_BYTES,
  cleanupEmailPreferencesLifecycle,
  createEmailPreferencesLifecycleRefs,
  executeEmailPreferencesGet,
  executeEmailPreferencesPatch,
  isValidEmailPreferences2xxStatus,
  readJsonSafely,
  runEmailPreferencesLoad,
  runEmailPreferencesUpdate,
  type EmailPreferencesData,
  type EmailPreferencesFeedback,
  type EmailPreferencesViewState,
} from '../EmailPreferencesCard';

const here = dirname(fileURLToPath(import.meta.url));
const cardSourcePath = join(here, '..', 'EmailPreferencesCard.tsx');

const BASE_DATA: EmailPreferencesData = {
  schemaReady: true,
  marketingOptIn: true,
  marketingUnsubscribedAt: null,
  updatedAt: '2026-12-20T08:00:00.000Z',
  onboardingEmail: {
    status: 'sent',
    locale: 'en',
    sentAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-19T08:00:05.000Z',
  },
  activePriceAlerts: 2,
};

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeValidGetResponse(marketingOptIn: boolean): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      schemaReady: true,
      preferences: {
        marketingOptIn,
        marketingUnsubscribedAt: marketingOptIn
          ? null
          : '2026-12-21T10:00:00.000Z',
        updatedAt: '2026-12-21T10:00:00.000Z',
      },
      onboardingEmail: BASE_DATA.onboardingEmail,
      activePriceAlerts: 2,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function makeValidPatchResponse(marketingOptIn: boolean): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      schemaReady: true,
      persistedVia: 'rpc',
      preferences: {
        marketingOptIn,
        marketingUnsubscribedAt: marketingOptIn
          ? null
          : '2026-12-21T11:00:00.000Z',
        updatedAt: '2026-12-21T11:00:00.000Z',
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('EmailPreferencesCard Wave 145 status and non-503 body guards (DOS/Rate#5336)', () => {
  it('rejects 205 Reset Content and invalid/non-2xx statuses even when response.ok is true on GET and PATCH', async () => {
    assert.equal(isValidEmailPreferences2xxStatus(200), true);
    assert.equal(isValidEmailPreferences2xxStatus(201), true);
    assert.equal(isValidEmailPreferences2xxStatus(204), false);
    assert.equal(isValidEmailPreferences2xxStatus(205), false);
    assert.equal(isValidEmailPreferences2xxStatus(199), false);
    assert.equal(isValidEmailPreferences2xxStatus(300), false);
    assert.equal(isValidEmailPreferences2xxStatus(200.5), false);
    assert.equal(isValidEmailPreferences2xxStatus(Number.NaN), false);
    assert.equal(isValidEmailPreferences2xxStatus('200'), false);

    const invalidStatuses: readonly unknown[] = [
      205,
      204,
      0,
      -1,
      100,
      199,
      300,
      302,
      304,
      400,
      403,
      404,
      500,
      502,
      504,
      600,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      '200',
    ];

    for (const status of invalidStatuses) {
      let getBodyCancelled = false;
      let getBodyRead = false;
      const getResult = await executeEmailPreferencesGet({
        fetchImpl: (async () =>
          ({
            ok: true,
            status,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                getBodyCancelled = true;
              },
              getReader: () => {
                getBodyRead = true;
                throw new Error('should not read body');
              },
            },
            text: async () => {
              getBodyRead = true;
              return '{"ok":true}';
            },
            json: async () => {
              getBodyRead = true;
              return { ok: true, preferences: { marketingOptIn: true } };
            },
          }) as unknown as Response) as typeof fetch,
      });
      assert.deepEqual(
        getResult,
        { view: { kind: 'error' } },
        `GET must fail closed for status=${String(status)}`
      );
      assert.equal(
        getBodyCancelled,
        true,
        `GET must cancel unread body for status=${String(status)}`
      );
      assert.equal(
        getBodyRead,
        false,
        `GET must not read body for status=${String(status)}`
      );

      let patchBodyCancelled = false;
      let patchBodyRead = false;
      const patchResult = await executeEmailPreferencesPatch(BASE_DATA, false, {
        fetchImpl: (async () =>
          ({
            ok: true,
            status,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                patchBodyCancelled = true;
              },
              getReader: () => {
                patchBodyRead = true;
                throw new Error('should not read body');
              },
            },
            text: async () => {
              patchBodyRead = true;
              return '{"ok":true}';
            },
            json: async () => {
              patchBodyRead = true;
              return { ok: true, preferences: { marketingOptIn: false } };
            },
          }) as unknown as Response) as typeof fetch,
      });
      assert.deepEqual(
        patchResult,
        { feedback: { tone: 'error', key: 'saveGenericError' } },
        `PATCH must fail closed for status=${String(status)}`
      );
      assert.equal(
        patchBodyCancelled,
        true,
        `PATCH must cancel unread body for status=${String(status)}`
      );
      assert.equal(
        patchBodyRead,
        false,
        `PATCH must not read body for status=${String(status)}`
      );
    }

    // Real Response with HTTP 205 fails closed on both GET and PATCH
    const realGet205 = await executeEmailPreferencesGet({
      fetchImpl: (async () =>
        new Response(null, { status: 205 })) as typeof fetch,
    });
    assert.deepEqual(realGet205, { view: { kind: 'error' } });

    const realPatch205 = await executeEmailPreferencesPatch(BASE_DATA, false, {
      fetchImpl: (async () =>
        new Response(null, { status: 205 })) as typeof fetch,
    });
    assert.deepEqual(realPatch205, {
      feedback: { tone: 'error', key: 'saveGenericError' },
    });

    // Contradictory { ok: false, status: 200 } fails closed and cancels body
    let falseOkCancelled = false;
    const falseOkPatch = await executeEmailPreferencesPatch(BASE_DATA, false, {
      fetchImpl: (async () =>
        ({
          ok: false,
          status: 200,
          body: {
            cancel: async () => {
              falseOkCancelled = true;
            },
          },
          json: async () => {
            throw new Error('must not read json');
          },
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(falseOkCancelled, true);
    assert.deepEqual(falseOkPatch, {
      feedback: { tone: 'error', key: 'saveGenericError' },
    });
  });

  it('cancels unread body without reading on non-OK PATCH statuses other than 503', async () => {
    for (const status of [400, 403, 404, 422, 500, 502, 504]) {
      let bodyCancelled = false;
      let bodyRead = false;
      const result = await executeEmailPreferencesPatch(BASE_DATA, false, {
        fetchImpl: (async () =>
          ({
            ok: false,
            status,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            body: {
              cancel: async () => {
                bodyCancelled = true;
              },
              getReader: () => {
                bodyRead = true;
                throw new Error('must not read non-503 error body');
              },
            },
            text: async () => {
              bodyRead = true;
              return '{"ok":false,"code":"SCHEMA_NOT_READY"}';
            },
            json: async () => {
              bodyRead = true;
              return { ok: false, code: 'SCHEMA_NOT_READY' };
            },
          }) as unknown as Response) as typeof fetch,
      });

      assert.equal(
        bodyCancelled,
        true,
        `status ${status} must cancel unread body`
      );
      assert.equal(bodyRead, false, `status ${status} must not read body`);
      assert.deepEqual(result, {
        feedback: { tone: 'error', key: 'saveGenericError' },
      });
    }

    // 503 HTML proxy error page is rejected by Content-Type guard without reading body
    let proxy503Cancelled = false;
    let proxy503Read = false;
    const proxy503Res = await executeEmailPreferencesPatch(BASE_DATA, false, {
      fetchImpl: (async () =>
        ({
          ok: false,
          status: 503,
          headers: new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
          body: {
            cancel: async () => {
              proxy503Cancelled = true;
            },
            getReader: () => {
              proxy503Read = true;
              throw new Error('must not read HTML 503 body');
            },
          },
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(proxy503Cancelled, true);
    assert.equal(proxy503Read, false);
    assert.deepEqual(proxy503Res, {
      feedback: { tone: 'error', key: 'saveGenericError' },
    });
  });
});

describe('EmailPreferencesCard Wave 145 readJsonSafely Content-Type and byte-bound guards (DOS/Rate#5336)', () => {
  it('rejects explicit non-JSON Content-Type headers and cancels unread body', async () => {
    const nonJsonTypes = [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'text/plain;charset=UTF-8',
      'application/octet-stream',
      'application/javascript',
      'application/json, text/html',
      'application/+json',
      '',
      '   ',
      'application/json\u0000',
    ];

    for (const contentType of nonJsonTypes) {
      let bodyCancelled = false;
      let bodyRead = false;
      const response = {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-type' ? contentType : null,
        },
        body: {
          cancel: async () => {
            bodyCancelled = true;
          },
          getReader: () => {
            bodyRead = true;
            throw new Error('should not read non-JSON stream');
          },
        },
        text: async () => {
          bodyRead = true;
          return '{"ok":true}';
        },
        json: async () => {
          bodyRead = true;
          return { ok: true };
        },
      } as unknown as Response;

      const parsed = await readJsonSafely(response);
      assert.equal(
        parsed,
        null,
        `must reject Content-Type=${JSON.stringify(contentType)}`
      );
      assert.equal(
        bodyCancelled,
        true,
        `must cancel unread body for Content-Type=${JSON.stringify(contentType)}`
      );
      assert.equal(
        bodyRead,
        false,
        `must not read body for Content-Type=${JSON.stringify(contentType)}`
      );
    }

    // Accepts application/json with parameters and structured +json media types
    for (const contentType of [
      'application/json',
      'APPLICATION/JSON; charset=utf-8',
      'application/problem+json; charset=utf-8',
    ]) {
      const response = new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': contentType },
      });
      assert.deepEqual(await readJsonSafely(response), { ok: true });
    }

    // Throwing headers.get fails closed and cancels body
    let throwingHeaderCancelled = false;
    const throwingHeaderResp = {
      ok: true,
      status: 200,
      headers: {
        get: () => {
          throw new Error('hostile headers');
        },
      },
      body: {
        cancel: async () => {
          throwingHeaderCancelled = true;
        },
      },
    } as unknown as Response;
    assert.equal(await readJsonSafely(throwingHeaderResp), null);
    assert.equal(throwingHeaderCancelled, true);
  });

  it('rejects oversized Content-Length before reading and cancels stream reader on byte-cap overflow', async () => {
    assert.equal(MAX_EMAIL_PREFERENCES_RESPONSE_BYTES, 128 * 1024);

    // Oversized Content-Length header rejects immediately before reading
    for (const contentLength of [
      String(MAX_EMAIL_PREFERENCES_RESPONSE_BYTES + 1),
      '-5',
      'not-a-number',
      `1024, ${MAX_EMAIL_PREFERENCES_RESPONSE_BYTES + 1}`,
    ]) {
      let bodyCancelled = false;
      let readerOpened = false;
      const response = {
        ok: true,
        status: 200,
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
            bodyCancelled = true;
          },
          getReader: () => {
            readerOpened = true;
            throw new Error('should not open reader');
          },
        },
      } as unknown as Response;

      assert.equal(
        await readJsonSafely(response),
        null,
        `must reject Content-Length=${contentLength}`
      );
      assert.equal(bodyCancelled, true);
      assert.equal(readerOpened, false);
    }

    // Chunked stream overflowing 128 KiB without Content-Length cancels reader immediately
    let chunksPulled = 0;
    let readerCancelled = false;
    const chunkBytes = new Uint8Array(64 * 1024).fill(0x61); // 64 KiB of 'a'
    const overflowingStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled <= 10) {
            controller.enqueue(chunkBytes);
          } else {
            controller.close();
          }
        },
        cancel() {
          readerCancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const streamingGetResult = await executeEmailPreferencesGet({
      fetchImpl: (async () =>
        new Response(overflowingStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert.deepEqual(streamingGetResult, { view: { kind: 'error' } });
    assert.equal(readerCancelled, true);
    assert.equal(
      chunksPulled,
      3,
      `expected reader to cancel as soon as 128 KiB is exceeded, pulled=${chunksPulled}`
    );

    // Multi-byte UTF-8 stream (< 128k chars, > 128 KiB UTF-8 bytes) fails closed
    const multiByteString = '\u1ec7'.repeat(50_000); // 50,000 chars = 150,000 UTF-8 bytes
    const multiByteJson = JSON.stringify({
      ok: true,
      note: multiByteString,
      preferences: { marketingOptIn: true },
    });
    assert.ok(multiByteJson.length < MAX_EMAIL_PREFERENCES_RESPONSE_BYTES);
    assert.ok(
      new TextEncoder().encode(multiByteJson).byteLength >
        MAX_EMAIL_PREFERENCES_RESPONSE_BYTES
    );

    const multiByteRes = await executeEmailPreferencesPatch(BASE_DATA, false, {
      fetchImpl: (async () =>
        new Response(multiByteJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert.deepEqual(multiByteRes, {
      feedback: { tone: 'error', key: 'saveGenericError' },
    });
  });

  it('supports bounded text() and json() fallbacks on minimal mocks omitting body.getReader and headers', async () => {
    // Fallback to text() when body is null and headers are omitted
    const validTextGet = await executeEmailPreferencesGet({
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          body: null,
          text: async () =>
            JSON.stringify({
              ok: true,
              schemaReady: true,
              preferences: {
                marketingOptIn: false,
                marketingUnsubscribedAt: '2026-12-20T08:00:00.000Z',
                updatedAt: '2026-12-20T08:00:00.000Z',
              },
              onboardingEmail: null,
              activePriceAlerts: 1,
            }),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(validTextGet?.view.kind, 'ready');
    if (validTextGet?.view.kind === 'ready') {
      assert.equal(validTextGet.view.data.marketingOptIn, false);
    }

    // Oversized text() fallback (including multi-byte UTF-8) fails closed
    const oversizedUtf8Text = JSON.stringify({
      ok: true,
      note: '\u1ec7'.repeat(50_000),
      preferences: { marketingOptIn: true },
    });
    const oversizedTextRes = await readJsonSafely({
      ok: true,
      status: 200,
      body: null,
      text: async () => oversizedUtf8Text,
    } as unknown as Response);
    assert.equal(oversizedTextRes, null);

    // Fallback to json() when body, headers, and text() are all omitted
    const validJsonMockPatch = await executeEmailPreferencesPatch(
      BASE_DATA,
      false,
      {
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              schemaReady: true,
              preferences: {
                marketingOptIn: false,
                marketingUnsubscribedAt: '2026-12-21T10:00:00.000Z',
                updatedAt: '2026-12-21T10:00:00.000Z',
              },
            }),
          }) as unknown as Response) as typeof fetch,
      }
    );
    assert.equal(validJsonMockPatch?.view?.kind, 'ready');
    assert.deepEqual(validJsonMockPatch?.feedback, {
      tone: 'success',
      key: 'saveSuccessOff',
    });

    // Oversized json() fallback payload fails closed
    const oversizedJsonMock = await readJsonSafely({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        blob: 'x'.repeat(MAX_EMAIL_PREFERENCES_RESPONSE_BYTES + 100),
      }),
    } as unknown as Response);
    assert.equal(oversizedJsonMock, null);
  });
});

describe('EmailPreferencesCard Wave 145 PATCH abort, synchronous save lock, and generation races (DOS/Rate#5336)', () => {
  it('forwards AbortSignal into executeEmailPreferencesPatch, cancels late bodies, and aborts stalled streams', async () => {
    // Pre-aborted signal never invokes fetch
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchCalled = false;
    const preAbortedResult = await executeEmailPreferencesPatch(
      BASE_DATA,
      false,
      {
        signal: preAborted.signal,
        fetchImpl: (async () => {
          fetchCalled = true;
          return makeValidPatchResponse(false);
        }) as typeof fetch,
      }
    );
    assert.equal(preAbortedResult, null);
    assert.equal(fetchCalled, false);

    // Aborting while fetch is pending resolves null immediately and cancels late response body
    const controller = new AbortController();
    const deferredFetch = makeDeferred<Response>();
    let seenSignal: AbortSignal | null | undefined;
    let lateBodyCancelled = false;

    const patchPromise = executeEmailPreferencesPatch(BASE_DATA, false, {
      signal: controller.signal,
      fetchImpl: (async (_input, init) => {
        seenSignal = init?.signal;
        return deferredFetch.promise;
      }) as typeof fetch,
    });

    await Promise.resolve();
    assert.equal(seenSignal, controller.signal);

    controller.abort();
    assert.equal(await patchPromise, null);

    deferredFetch.resolve({
      ok: true,
      status: 200,
      body: {
        cancel: async () => {
          lateBodyCancelled = true;
        },
      },
    } as unknown as Response);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(lateBodyCancelled, true);

    // Aborting mid-stream cancels the ReadableStream reader immediately
    const streamController = new AbortController();
    let streamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('{"ok":true,'));
      },
      pull() {
        return new Promise<void>(() => {
          // Intentionally stalled until aborted.
        });
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamPatchPromise = executeEmailPreferencesPatch(BASE_DATA, false, {
      signal: streamController.signal,
      fetchImpl: (async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    streamController.abort();
    assert.equal(await streamPatchPromise, null);
    assert.equal(streamCancelled, true);
  });

  it('enforces synchronous savingRef double-submit lock before React state flushes', async () => {
    const refs = createEmailPreferencesLifecycleRefs();
    let view: EmailPreferencesViewState = { kind: 'ready', data: BASE_DATA };
    let feedback: EmailPreferencesFeedback | null = null;
    const savingHistory: boolean[] = [];
    const deferred = makeDeferred<Response>();
    let fetchCalls = 0;

    const fetchImpl = (async () => {
      fetchCalls += 1;
      return deferred.promise;
    }) as typeof fetch;

    const first = runEmailPreferencesUpdate({
      refs,
      view,
      nextOptIn: false,
      setView: (next) => {
        view = next;
      },
      setFeedback: (next) => {
        feedback = next;
      },
      setSaving: (next) => {
        savingHistory.push(next);
      },
      fetchImpl,
    });

    // Synchronous second click before first resolves must be blocked by savingRef
    const second = runEmailPreferencesUpdate({
      refs,
      view,
      nextOptIn: false,
      setView: (next) => {
        view = next;
      },
      setFeedback: (next) => {
        feedback = next;
      },
      setSaving: (next) => {
        savingHistory.push(next);
      },
      fetchImpl,
    });

    assert.equal(await second, false);
    assert.equal(fetchCalls, 1);
    assert.equal(refs.savingRef.current, true);
    assert.deepEqual(savingHistory, [true]);

    deferred.resolve(makeValidPatchResponse(false));
    assert.equal(await first, true);
    assert.equal(refs.savingRef.current, false);
    assert.equal(refs.patchAbortRef.current, null);
    assert.deepEqual(savingHistory, [true, false]);
    assert.equal(view.kind, 'ready');
    if (view.kind === 'ready') {
      assert.equal(view.data.marketingOptIn, false);
    }
    assert.deepEqual(feedback, { tone: 'success', key: 'saveSuccessOff' });

    // Subsequent click after completion succeeds cleanly
    const third = await runEmailPreferencesUpdate({
      refs,
      view,
      nextOptIn: true,
      setView: (next) => {
        view = next;
      },
      setFeedback: (next) => {
        feedback = next;
      },
      setSaving: (next) => {
        savingHistory.push(next);
      },
      fetchImpl: (async () => makeValidPatchResponse(true)) as typeof fetch,
    });
    assert.equal(third, true);
    assert.equal(refs.savingRef.current, false);
    assert.equal(view.kind, 'ready');
    if (view.kind === 'ready') {
      assert.equal(view.data.marketingOptIn, true);
    }
  });

  it('aborts in-flight PATCH on reload and prevents stale PATCH from overwriting newer state or clearing newer locks', async () => {
    const refs = createEmailPreferencesLifecycleRefs();
    let view: EmailPreferencesViewState = { kind: 'ready', data: BASE_DATA };
    let feedback: EmailPreferencesFeedback | null = null;
    let saving = false;

    const patch1Deferred = makeDeferred<Response>();
    let patch1Signal: AbortSignal | null | undefined;
    let patch1BodyCancelled = false;

    const patch1 = runEmailPreferencesUpdate({
      refs,
      view,
      nextOptIn: false,
      setView: (next) => {
        view = next;
      },
      setFeedback: (next) => {
        feedback = next;
      },
      setSaving: (next) => {
        saving = next;
      },
      fetchImpl: (async (_input, init) => {
        patch1Signal = init?.signal;
        return patch1Deferred.promise;
      }) as typeof fetch,
    });

    await Promise.resolve();
    assert.equal(saving, true);
    assert.equal(refs.savingRef.current, true);
    assert.equal(patch1Signal?.aborted, false);

    // Reload aborts patch1 synchronously and loads fresh state (marketingOptIn: true)
    const reloadOk = await runEmailPreferencesLoad({
      refs,
      setView: (next) => {
        view = next;
      },
      setFeedback: (next) => {
        feedback = next;
      },
      setSaving: (next) => {
        saving = next;
      },
      fetchImpl: (async () => makeValidGetResponse(true)) as typeof fetch,
    });
    assert.equal(reloadOk, true);
    assert.equal(patch1Signal?.aborted, true);
    assert.equal(saving, false);
    assert.equal(refs.savingRef.current, false);
    assert.equal(view.kind, 'ready');

    // Start a newer PATCH (patch2) before stale patch1's mock promise settles
    const patch2Deferred = makeDeferred<Response>();
    const patch2 = runEmailPreferencesUpdate({
      refs,
      view,
      nextOptIn: false,
      setView: (next) => {
        view = next;
      },
      setFeedback: (next) => {
        feedback = next;
      },
      setSaving: (next) => {
        saving = next;
      },
      fetchImpl: (async () => patch2Deferred.promise) as typeof fetch,
    });
    assert.equal(saving, true);
    assert.equal(refs.savingRef.current, true);
    const patch2Controller = refs.patchAbortRef.current;
    assert.ok(patch2Controller !== null);

    // Late resolution of stale patch1 must NOT overwrite state or clear patch2's lock/controller
    patch1Deferred.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: {
        cancel: async () => {
          patch1BodyCancelled = true;
        },
      },
      json: async () => ({
        ok: true,
        preferences: { marketingOptIn: false },
      }),
    } as unknown as Response);

    assert.equal(await patch1, false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(patch1BodyCancelled, true);
    assert.equal(refs.savingRef.current, true);
    assert.equal(saving, true);
    assert.equal(refs.patchAbortRef.current, patch2Controller);
    assert.equal(feedback, null);

    // Completing patch2 applies state cleanly
    patch2Deferred.resolve(makeValidPatchResponse(false));
    assert.equal(await patch2, true);
    assert.equal(refs.savingRef.current, false);
    assert.equal(saving, false);
    assert.equal(refs.patchAbortRef.current, null);
    assert.deepEqual(feedback, { tone: 'success', key: 'saveSuccessOff' });
  });

  it('aborts in-flight PATCH and GET on unmount and prevents stale GET retries from overwriting newer GET', async () => {
    // Unmount aborts in-flight PATCH and emits zero post-unmount state updates
    const unmountRefs = createEmailPreferencesLifecycleRefs();
    let unmountViewCalls = 0;
    let unmountFeedbackCalls = 0;
    const unmountSavingCalls: boolean[] = [];
    let unmountPatchSignal: AbortSignal | null | undefined;
    const unmountPatchDeferred = makeDeferred<Response>();

    const inFlightPatch = runEmailPreferencesUpdate({
      refs: unmountRefs,
      view: { kind: 'ready', data: BASE_DATA },
      nextOptIn: false,
      setView: () => {
        unmountViewCalls += 1;
      },
      setFeedback: () => {
        unmountFeedbackCalls += 1;
      },
      setSaving: (next) => {
        unmountSavingCalls.push(next);
      },
      fetchImpl: (async (_input, init) => {
        unmountPatchSignal = init?.signal;
        return unmountPatchDeferred.promise;
      }) as typeof fetch,
    });

    await Promise.resolve();
    assert.equal(unmountPatchSignal?.aborted, false);
    assert.deepEqual(unmountSavingCalls, [true]);
    assert.equal(unmountFeedbackCalls, 1); // initial setFeedback(null)

    cleanupEmailPreferencesLifecycle(unmountRefs);
    assert.equal(unmountPatchSignal?.aborted, true);
    assert.equal(unmountRefs.mountedRef.current, false);
    assert.equal(unmountRefs.patchAbortRef.current, null);
    assert.equal(unmountRefs.savingRef.current, false);

    unmountPatchDeferred.resolve(makeValidPatchResponse(false));
    assert.equal(await inFlightPatch, false);
    assert.equal(unmountViewCalls, 0);
    assert.equal(unmountFeedbackCalls, 1);
    assert.deepEqual(unmountSavingCalls, [true]);

    // Rapid reload: older GET resolving after newer GET must not overwrite newer state
    const retryRefs = createEmailPreferencesLifecycleRefs();
    const retryState: { view: EmailPreferencesViewState } = {
      view: { kind: 'loading' },
    };
    const get1Deferred = makeDeferred<Response>();
    let get1Signal: AbortSignal | null | undefined;

    const get1 = runEmailPreferencesLoad({
      refs: retryRefs,
      setView: (next) => {
        retryState.view = next;
      },
      setFeedback: () => {},
      setSaving: () => {},
      fetchImpl: (async (_input, init) => {
        get1Signal = init?.signal;
        return get1Deferred.promise;
      }) as typeof fetch,
    });

    await Promise.resolve();
    assert.equal(get1Signal?.aborted, false);

    const get2Ok = await runEmailPreferencesLoad({
      refs: retryRefs,
      setView: (next) => {
        retryState.view = next;
      },
      setFeedback: () => {},
      setSaving: () => {},
      fetchImpl: (async () => makeValidGetResponse(false)) as typeof fetch,
    });
    assert.equal(get2Ok, true);
    assert.equal(get1Signal?.aborted, true);
    assert.equal(retryState.view.kind, 'ready');
    if (retryState.view.kind === 'ready') {
      assert.equal(retryState.view.data.marketingOptIn, false);
    }

    get1Deferred.resolve(makeValidGetResponse(true));
    assert.equal(await get1, false);
    assert.equal(retryState.view.kind, 'ready');
    if (retryState.view.kind === 'ready') {
      assert.equal(retryState.view.data.marketingOptIn, false);
    }
  });

  it('wires patchAbortRef, savingRef, requestGenerationRef, and cache: no-store in EmailPreferencesCard.tsx', () => {
    const src = readFileSync(cardSourcePath, 'utf8');
    assert.match(src, /\bpatchAbortRef\b/);
    assert.match(src, /\bsavingRef\b/);
    assert.match(src, /\brequestGenerationRef\b/);
    assert.match(src, /cache:\s*['"]no-store['"]/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
