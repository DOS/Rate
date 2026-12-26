import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_SOCIAL_LINK_RESPONSE_BYTES,
  cleanupSocialLinkSubmitSession,
  executeSocialLinkSubmit,
  mapSocialLinkSubmitResult,
  parseSubmitPayload,
  resolveSocialLinkSubmitResponse,
  runSocialLinkSubmit,
  type SocialLinkFeedbackKey,
  type SocialLinkResponseLike,
} from '../SocialLinkSubmitPanel';

const webSrcDir = fileURLToPath(new URL('../../../', import.meta.url));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeResponseMock(opts: {
  ok: boolean;
  status: number;
  contentType?: string | null;
  contentLength?: string | null;
  textValue?: string;
  textThrows?: boolean;
  textFn?: () => Promise<string>;
  jsonValue?: unknown;
  jsonThrows?: boolean;
  jsonFn?: () => Promise<unknown>;
  includeText?: boolean;
  includeJson?: boolean;
}) {
  let cancelCalls = 0;
  let textCalls = 0;
  let jsonCalls = 0;

  const headersMap = new Map<string, string>();
  if (opts.contentType !== undefined && opts.contentType !== null) {
    headersMap.set('content-type', opts.contentType);
  }
  if (opts.contentLength !== undefined && opts.contentLength !== null) {
    headersMap.set('content-length', opts.contentLength);
  }

  const response: SocialLinkResponseLike = {
    ok: opts.ok,
    status: opts.status,
    headers: {
      get: (name: string) => headersMap.get(name.toLowerCase()) ?? null,
    },
    body: {
      cancel: () => {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
    ...(opts.includeText || opts.textValue !== undefined || opts.textFn
      ? {
          text: async () => {
            textCalls += 1;
            if (opts.textFn) return opts.textFn();
            if (opts.textThrows) throw new Error('text read failed');
            return opts.textValue ?? '';
          },
        }
      : {}),
    ...(opts.includeJson !== false
      ? {
          json: async () => {
            jsonCalls += 1;
            if (opts.jsonFn) return opts.jsonFn();
            if (opts.jsonThrows) throw new SyntaxError('invalid json');
            return opts.jsonValue;
          },
        }
      : {}),
  };

  return {
    response,
    getCancelCalls: () => cancelCalls,
    getTextCalls: () => textCalls,
    getJsonCalls: () => jsonCalls,
  };
}

describe('SocialLinkSubmitPanel Wave 141 hardening: 204/205/304 & status guards', () => {
  test('rejects HTTP 204, 205, 304, 1xx, and 3xx immediately without reading body and cancels unread body', async () => {
    for (const status of [204, 205, 304, 100, 102, 301, 302, 307]) {
      const mock = makeResponseMock({
        ok: status >= 200 && status < 300,
        status,
        contentType: 'application/json',
        textValue: '{"ok":true}',
        jsonValue: { ok: true },
      });

      const outcome = await resolveSocialLinkSubmitResponse(mock.response);
      assert.deepEqual(
        outcome,
        { kind: 'error', messageKey: 'submitNetworkError' },
        `HTTP ${status} must fail closed with submitNetworkError`
      );
      assert.equal(
        mock.getCancelCalls(),
        1,
        `HTTP ${status} must cancel unread response body`
      );
      assert.equal(
        mock.getTextCalls(),
        0,
        `HTTP ${status} must not call res.text()`
      );
      assert.equal(
        mock.getJsonCalls(),
        0,
        `HTTP ${status} must not call res.json()`
      );
    }
  });

  test('mapSocialLinkSubmitResult fails closed on 204, 205, 304, non-integer, 1xx/3xx, and contradictory ok/status', () => {
    for (const status of [204, 205, 304, 302, 100, 0, -1, 600, NaN, 200.5]) {
      assert.deepEqual(mapSocialLinkSubmitResult(status, true, { ok: true }), {
        kind: 'error',
        messageKey: 'submitNetworkError',
      });
    }
    assert.deepEqual(mapSocialLinkSubmitResult(500, true, { ok: true }), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.deepEqual(mapSocialLinkSubmitResult(200, false, { ok: true }), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.deepEqual(mapSocialLinkSubmitResult(200, true, {}), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.deepEqual(mapSocialLinkSubmitResult(200, true, { ok: false }), {
      kind: 'error',
      messageKey: 'submitInvalidUrl',
    });
    assert.deepEqual(mapSocialLinkSubmitResult(201, true, { ok: true }), {
      kind: 'success',
      messageKey: 'submitSuccess',
    });
  });
});

describe('SocialLinkSubmitPanel Wave 141 hardening: payload prototypes, __proto__, and throwing getters', () => {
  test('parseSubmitPayload accepts plain and null-prototype objects and rejects non-plain objects and own __proto__', () => {
    assert.deepEqual(parseSubmitPayload({ ok: true }), {
      ok: true,
      code: undefined,
    });

    const nullProto = Object.assign(Object.create(null), {
      ok: false,
      code: '  ACCOUNT_TOO_NEW  ',
    });
    assert.deepEqual(parseSubmitPayload(nullProto), {
      ok: false,
      code: 'ACCOUNT_TOO_NEW',
    });

    assert.deepEqual(
      parseSubmitPayload({ ok: true, code: null as unknown as string }),
      { ok: true, code: undefined }
    );

    class FakePayload {
      ok = true;
      code = 'ACCOUNT_ANONYMOUS';
    }
    const inheritedOk = Object.create({ ok: true, code: 'ACCOUNT_ANONYMOUS' });
    const parsedProtoKey = JSON.parse(
      '{"__proto__":{"polluted":true},"ok":true}'
    ) as unknown;
    const nullProtoWithProtoKey = Object.defineProperty(
      Object.create(null),
      '__proto__',
      {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      }
    );
    nullProtoWithProtoKey.ok = true;

    for (const invalid of [
      null,
      undefined,
      '{"ok":true}',
      123,
      true,
      [],
      [{ ok: true }],
      new Date(),
      new Map([['ok', true]]),
      new Set(['ok']),
      new Error('err'),
      /regex/,
      new FakePayload(),
      inheritedOk,
      parsedProtoKey,
      nullProtoWithProtoKey,
      { ok: 'true' },
      { ok: 1 },
      { ok: null },
    ]) {
      assert.equal(parseSubmitPayload(invalid), null);
    }
  });

  test('guards throwing getters and hostile Proxies in parseSubmitPayload, mapSocialLinkSubmitResult, and resolveSocialLinkSubmitResponse', async () => {
    const throwingOk = Object.defineProperty({}, 'ok', {
      get() {
        throw new Error('ok getter boom');
      },
      enumerable: true,
    });
    const throwingCode = Object.defineProperty({ ok: false }, 'code', {
      get() {
        throw new Error('code getter boom');
      },
      enumerable: true,
    });
    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap boom');
        },
      }
    );
    const throwingOwnPropProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('ownProp trap boom');
        },
      }
    );
    const revocable = Proxy.revocable({ ok: true }, {});
    revocable.revoke();

    for (const hostile of [
      throwingOk,
      throwingCode,
      throwingProtoProxy,
      throwingOwnPropProxy,
      revocable.proxy,
    ]) {
      assert.equal(parseSubmitPayload(hostile), null);
      assert.deepEqual(mapSocialLinkSubmitResult(201, true, hostile as never), {
        kind: 'error',
        messageKey: 'submitNetworkError',
      });
      assert.deepEqual(
        mapSocialLinkSubmitResult(403, false, hostile as never),
        { kind: 'error', messageKey: 'submitNetworkError' }
      );

      const mock = makeResponseMock({
        ok: true,
        status: 201,
        contentType: 'application/json',
        jsonValue: hostile,
      });
      assert.deepEqual(await resolveSocialLinkSubmitResponse(mock.response), {
        kind: 'error',
        messageKey: 'submitNetworkError',
      });
    }
  });

  test('fails closed on hostile Response objects with throwing status/headers/body/text getters', async () => {
    let cancelCalls = 0;
    const throwingStatusRes = {
      get status(): number {
        throw new Error('status boom');
      },
      ok: true,
      body: {
        cancel: () => {
          cancelCalls += 1;
        },
      },
    } as unknown as SocialLinkResponseLike;
    assert.deepEqual(await resolveSocialLinkSubmitResponse(throwingStatusRes), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.equal(cancelCalls, 1);

    let headerCancelCalls = 0;
    const throwingHeaderRes: SocialLinkResponseLike = {
      ok: true,
      status: 201,
      headers: {
        get: (name: string) => {
          if (name.toLowerCase() === 'content-type') return 'application/json';
          throw new Error('content-length getter boom');
        },
      },
      body: {
        cancel: () => {
          headerCancelCalls += 1;
        },
      },
      json: async () => ({ ok: true }),
    };
    assert.deepEqual(await resolveSocialLinkSubmitResponse(throwingHeaderRes), {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.equal(headerCancelCalls, 1);
  });
});

describe('SocialLinkSubmitPanel Wave 141 hardening: bounded response cap & content-type checks', () => {
  test('rejects oversized or malformed Content-Length before reading body and cancels unread body', async () => {
    for (const contentLength of [
      String(MAX_SOCIAL_LINK_RESPONSE_BYTES + 1),
      '999999999',
      '-1',
      'abc',
      '10, 999999',
      '1e5',
    ]) {
      const mock = makeResponseMock({
        ok: true,
        status: 201,
        contentType: 'application/json',
        contentLength,
        textValue: '{"ok":true}',
        jsonValue: { ok: true },
      });

      assert.deepEqual(
        await resolveSocialLinkSubmitResponse(mock.response),
        { kind: 'error', messageKey: 'submitNetworkError' },
        `Content-Length=${contentLength} must fail closed`
      );
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
      assert.equal(mock.getJsonCalls(), 0);
    }

    // Even HTTP 400 with oversized Content-Length fails closed as network error.
    const oversized400 = makeResponseMock({
      ok: false,
      status: 400,
      contentType: 'application/json',
      contentLength: String(MAX_SOCIAL_LINK_RESPONSE_BYTES + 10),
      textValue: '{"ok":false,"code":"INVALID_URL"}',
    });
    assert.deepEqual(
      await resolveSocialLinkSubmitResponse(oversized400.response),
      { kind: 'error', messageKey: 'submitNetworkError' }
    );
    assert.equal(oversized400.getCancelCalls(), 1);
    assert.equal(oversized400.getTextCalls(), 0);
  });

  test('enforces bounded byte cap on res.text() (ASCII and multi-byte UTF-8) and falls back to res.json() for mocks', async () => {
    // Valid res.text() succeeds without calling res.json().
    const validText = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/problem+json; charset=utf-8',
      textValue: '{"ok":true}',
      jsonValue: { ok: false },
    });
    assert.deepEqual(
      await resolveSocialLinkSubmitResponse(validText.response),
      {
        kind: 'success',
        messageKey: 'submitSuccess',
      }
    );
    assert.equal(validText.getTextCalls(), 1);
    assert.equal(validText.getJsonCalls(), 0);
    assert.equal(validText.getCancelCalls(), 0);

    // Oversized ASCII res.text() fails closed and cancels body.
    const hugeAscii = JSON.stringify({
      ok: true,
      pad: 'a'.repeat(MAX_SOCIAL_LINK_RESPONSE_BYTES + 100),
    });
    const oversizedText = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      textValue: hugeAscii,
      jsonValue: { ok: true },
    });
    assert.deepEqual(
      await resolveSocialLinkSubmitResponse(oversizedText.response),
      { kind: 'error', messageKey: 'submitNetworkError' }
    );
    assert.equal(oversizedText.getTextCalls(), 1);
    assert.equal(oversizedText.getJsonCalls(), 0);
    assert.equal(oversizedText.getCancelCalls(), 1);

    // Multi-byte UTF-8 string whose .length <= cap but UTF-8 byteLength > cap fails closed.
    const multiByteCount = Math.floor(MAX_SOCIAL_LINK_RESPONSE_BYTES / 2);
    const multiBytePayload = JSON.stringify({
      ok: true,
      pad: '\u1EC7'.repeat(multiByteCount),
    });
    assert.ok(multiBytePayload.length <= MAX_SOCIAL_LINK_RESPONSE_BYTES);
    assert.ok(
      new TextEncoder().encode(multiBytePayload).byteLength >
        MAX_SOCIAL_LINK_RESPONSE_BYTES
    );
    const oversizedUtf8 = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      textValue: multiBytePayload,
    });
    assert.deepEqual(
      await resolveSocialLinkSubmitResponse(oversizedUtf8.response),
      { kind: 'error', messageKey: 'submitNetworkError' }
    );
    assert.equal(oversizedUtf8.getCancelCalls(), 1);

    // JSON-only mock (no res.text) still works cleanly.
    const jsonOnly = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      jsonValue: { ok: true },
    });
    assert.deepEqual(await resolveSocialLinkSubmitResponse(jsonOnly.response), {
      kind: 'success',
      messageKey: 'submitSuccess',
    });
    assert.equal(jsonOnly.getJsonCalls(), 1);
    assert.equal(jsonOnly.getCancelCalls(), 0);
  });

  test('stops and cancels streaming ReadableStream responses exceeding byte cap without Content-Length', async () => {
    let pulledChunks = 0;
    let streamCancelled = false;
    const chunk = new Uint8Array(16_384).fill(97); // 16 KiB 'a'
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks === 1) {
          controller.enqueue(new TextEncoder().encode('{"ok":true,"pad":"'));
        } else if (pulledChunks <= 20) {
          controller.enqueue(chunk);
        } else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const response = new Response(stream, {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });

    const outcome = await resolveSocialLinkSubmitResponse(response);
    assert.deepEqual(outcome, {
      kind: 'error',
      messageKey: 'submitNetworkError',
    });
    assert.equal(streamCancelled, true);
    assert.ok(
      pulledChunks < 10,
      `Expected early stream cancel before draining all 20 chunks, got ${pulledChunks}`
    );
  });

  test('rejects hostile Content-Type values (comma-smuggled, non-application +json, control chars)', async () => {
    for (const contentType of [
      'text/plain+json',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      'application/json\uD800',
      '',
    ]) {
      const mock = makeResponseMock({
        ok: true,
        status: 201,
        contentType,
        textValue: '{"ok":true}',
      });
      assert.deepEqual(await resolveSocialLinkSubmitResponse(mock.response), {
        kind: 'error',
        messageKey: 'submitNetworkError',
      });
      assert.equal(mock.getCancelCalls(), 1);
      assert.equal(mock.getTextCalls(), 0);
      assert.equal(mock.getJsonCalls(), 0);
    }
  });
});

describe('SocialLinkSubmitPanel Wave 141 hardening: executeSocialLinkSubmit, double-submit lock, and abort/stale races', () => {
  test('executeSocialLinkSubmit sends POST with cache: no-store, credentials: include, redirect: error, and signal', async () => {
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    const controller = new AbortController();

    const result = await executeSocialLinkSubmit({
      masterProductId: 'prod/123?x=1',
      url: '  https://www.youtube.com/watch?v=abc123  ',
      signal: controller.signal,
      isStale: () => false,
      fetchFn: async (input, init) => {
        calls.push({ input, init });
        return new Response('{"ok":true}', {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    assert.deepEqual(result, {
      status: 'completed',
      outcome: { kind: 'success', messageKey: 'submitSuccess' },
    });
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.input,
      '/api/v1/rate/products/prod%2F123%3Fx%3D1/social-link'
    );
    assert.equal(calls[0]!.init?.method, 'POST');
    assert.equal(calls[0]!.init?.credentials, 'include');
    assert.equal(calls[0]!.init?.redirect, 'error');
    assert.equal(calls[0]!.init?.cache, 'no-store');
    assert.equal(calls[0]!.init?.signal, controller.signal);
    assert.equal(
      calls[0]!.init?.body,
      JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc123' })
    );
  });

  test('executeSocialLinkSubmit cancels unread body when becoming stale or aborted during fetch', async () => {
    // 1. Pre-aborted signal skips fetch.
    let preAbortFetchCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    assert.deepEqual(
      await executeSocialLinkSubmit({
        masterProductId: 'p-1',
        url: 'https://example.com/review',
        signal: preAborted.signal,
        fetchFn: async () => {
          preAbortFetchCalls += 1;
          return makeResponseMock({ ok: true, status: 201 }).response;
        },
      }),
      { status: 'aborted' }
    );
    assert.equal(preAbortFetchCalls, 0);

    // 2. Stale transition mid-fetch cancels unread body without reading text/json.
    let stale = false;
    const deferredStale = createDeferred<SocialLinkResponseLike>();
    const staleMock = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      textValue: '{"ok":true}',
    });
    const stalePromise = executeSocialLinkSubmit({
      masterProductId: 'p-1',
      url: 'https://example.com/review',
      isStale: () => stale,
      fetchFn: () => deferredStale.promise,
    });
    stale = true;
    deferredStale.resolve(staleMock.response);
    assert.deepEqual(await stalePromise, { status: 'stale' });
    assert.equal(staleMock.getCancelCalls(), 1);
    assert.equal(staleMock.getTextCalls(), 0);
    assert.equal(staleMock.getJsonCalls(), 0);

    // 3. Abort while fetch ignores signal settles immediately and cancels late response body.
    const abortCtrl = new AbortController();
    const lateDeferred = createDeferred<SocialLinkResponseLike>();
    const lateMock = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      textValue: '{"ok":true}',
    });
    const abortPromise = executeSocialLinkSubmit({
      masterProductId: 'p-1',
      url: 'https://example.com/review',
      signal: abortCtrl.signal,
      fetchFn: () => lateDeferred.promise,
    });
    abortCtrl.abort();
    assert.deepEqual(await abortPromise, { status: 'aborted' });
    lateDeferred.resolve(lateMock.response);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateMock.getCancelCalls(), 1);
    assert.equal(lateMock.getTextCalls(), 0);
  });

  test('runSocialLinkSubmit enforces synchronous submittingRef double-submit lock and always releases in finally', async () => {
    const submittingRef = { current: false };
    const abortRef = { current: null as AbortController | null };
    const requestSeqRef = { current: 0 };
    const mountedRef = { current: true };
    const submittingHistory: boolean[] = [];
    const feedbacks: Array<{ kind: string; message: string } | null> = [];
    let clearUrlCalls = 0;
    let fetchCalls = 0;

    const firstDeferred = createDeferred<SocialLinkResponseLike>();
    const translate = (k: SocialLinkFeedbackKey) => `msg:${k}`;

    // Rapid synchronous double-submit in the same tick.
    const p1 = runSocialLinkSubmit({
      masterProductId: 'p-1',
      url: 'https://example.com/1',
      submittingRef,
      abortRef,
      requestSeqRef,
      mountedRef,
      setSubmitting: (v) => submittingHistory.push(v),
      setFeedback: (f) => feedbacks.push(f),
      clearUrl: () => {
        clearUrlCalls += 1;
      },
      translate,
      fetchFn: () => {
        fetchCalls += 1;
        return firstDeferred.promise;
      },
    });
    const p2 = runSocialLinkSubmit({
      masterProductId: 'p-1',
      url: 'https://example.com/1',
      submittingRef,
      abortRef,
      requestSeqRef,
      mountedRef,
      setSubmitting: (v) => submittingHistory.push(v),
      setFeedback: (f) => feedbacks.push(f),
      clearUrl: () => {
        clearUrlCalls += 1;
      },
      translate,
      fetchFn: () => {
        fetchCalls += 1;
        return firstDeferred.promise;
      },
    });

    assert.equal(submittingRef.current, true);
    assert.equal(await p2, null);
    assert.equal(fetchCalls, 1);

    // Resolve first with HTTP 204: must fail closed and NOT clear user input.
    const res204 = makeResponseMock({ ok: true, status: 204 });
    firstDeferred.resolve(res204.response);
    await p1;

    assert.equal(submittingRef.current, false);
    assert.equal(abortRef.current, null);
    assert.equal(clearUrlCalls, 0);
    assert.deepEqual(submittingHistory, [true, false]);
    assert.deepEqual(feedbacks, [
      null,
      { kind: 'error', message: 'msg:submitNetworkError' },
    ]);

    // Subsequent submit succeeds once lock is released, even after a throwing callback.
    let clearThrowsOnce = true;
    await runSocialLinkSubmit({
      masterProductId: 'p-1',
      url: 'https://example.com/2',
      submittingRef,
      abortRef,
      requestSeqRef,
      mountedRef,
      setSubmitting: (v) => submittingHistory.push(v),
      setFeedback: (f) => feedbacks.push(f),
      clearUrl: () => {
        if (clearThrowsOnce) {
          clearThrowsOnce = false;
          throw new Error('clearUrl boom');
        }
        clearUrlCalls += 1;
      },
      translate,
      fetchFn: async () =>
        makeResponseMock({
          ok: true,
          status: 201,
          contentType: 'application/json',
          textValue: '{"ok":true}',
        }).response,
    });
    assert.equal(submittingRef.current, false);

    // Lock is still cleanly released after the thrown error; third submit clears URL.
    await runSocialLinkSubmit({
      masterProductId: 'p-1',
      url: 'https://example.com/3',
      submittingRef,
      abortRef,
      requestSeqRef,
      mountedRef,
      setSubmitting: (v) => submittingHistory.push(v),
      setFeedback: (f) => feedbacks.push(f),
      clearUrl: () => {
        clearUrlCalls += 1;
      },
      translate,
      fetchFn: async () =>
        makeResponseMock({
          ok: true,
          status: 201,
          contentType: 'application/json',
          textValue: '{"ok":true}',
        }).response,
    });
    assert.equal(submittingRef.current, false);
    assert.equal(clearUrlCalls, 1);
  });

  test('unmount and masterProductId switch abort in-flight requests and block stale feedback/url/submitting writes', async () => {
    const submittingRef = { current: false };
    const abortRef = { current: null as AbortController | null };
    const requestSeqRef = { current: 0 };
    const mountedRef = { current: true };
    const submittingEvents: boolean[] = [];
    const feedbackEvents: Array<{ kind: string; message: string } | null> = [];
    let clearUrlCalls = 0;

    // 1. Unmount race.
    const unmountDeferred = createDeferred<SocialLinkResponseLike>();
    let capturedSignal: AbortSignal | undefined;
    const unmountMock = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      textValue: '{"ok":true}',
    });
    const unmountPromise = runSocialLinkSubmit({
      masterProductId: 'prod-A',
      url: 'https://example.com/a',
      submittingRef,
      abortRef,
      requestSeqRef,
      mountedRef,
      setSubmitting: (v) => submittingEvents.push(v),
      setFeedback: (f) => feedbackEvents.push(f),
      clearUrl: () => {
        clearUrlCalls += 1;
      },
      translate: (k) => `msg:${k}`,
      fetchFn: (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        return unmountDeferred.promise;
      },
    });

    // Invoke real useEffect cleanup helper on unmount.
    cleanupSocialLinkSubmitSession({
      mountedRef,
      requestSeqRef,
      abortRef,
      submittingRef,
    });

    assert.equal(capturedSignal?.aborted, true);
    unmountDeferred.resolve(unmountMock.response);
    const unmountRes = await unmountPromise;
    assert.equal(unmountRes?.status, 'aborted');
    await Promise.resolve();
    assert.equal(unmountMock.getCancelCalls(), 1);
    assert.equal(clearUrlCalls, 0);
    // Only initial setSubmitting(true) and setFeedback(null) before unmount; zero post-unmount writes.
    assert.deepEqual(submittingEvents, [true]);
    assert.deepEqual(feedbackEvents, [null]);

    // 2. masterProductId switch race: prod-A in flight, switch to prod-B, start prod-B, then prod-A settles.
    const switchSubmittingRef = { current: false };
    const switchAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const switchRequestSeqRef = { current: 0 };
    const switchMountedRef = { current: true };
    const switchSubmittingEvents: boolean[] = [];
    const switchFeedbackEvents: Array<{
      kind: 'success' | 'error' | 'auth';
      message: string;
    } | null> = [];
    let switchClearUrlCalls = 0;

    const deferredA = createDeferred<SocialLinkResponseLike>();
    const deferredB = createDeferred<SocialLinkResponseLike>();
    const mockA = makeResponseMock({
      ok: true,
      status: 201,
      contentType: 'application/json',
      textValue: '{"ok":true}',
    });
    const mockB = makeResponseMock({
      ok: false,
      status: 409,
      contentType: 'application/json',
      textValue: '{"ok":false,"code":"DUPLICATE_LINK"}',
    });

    const submitA = runSocialLinkSubmit({
      masterProductId: 'prod-A',
      url: 'https://example.com/a',
      submittingRef: switchSubmittingRef,
      abortRef: switchAbortRef,
      requestSeqRef: switchRequestSeqRef,
      mountedRef: switchMountedRef,
      setSubmitting: (v) => switchSubmittingEvents.push(v),
      setFeedback: (f) => switchFeedbackEvents.push(f),
      clearUrl: () => {
        switchClearUrlCalls += 1;
      },
      translate: (k) => `msg:${k}`,
      fetchFn: () => deferredA.promise,
    });

    const controllerA = switchAbortRef.current;
    assert.ok(controllerA);

    // Invoke real useEffect cleanup helper for masterProductId switch, then remount for prod-B.
    cleanupSocialLinkSubmitSession({
      mountedRef: switchMountedRef,
      requestSeqRef: switchRequestSeqRef,
      abortRef: switchAbortRef,
      submittingRef: switchSubmittingRef,
    });
    switchMountedRef.current = true;
    assert.equal(controllerA.signal.aborted, true);

    // Start prod-B submission immediately.
    const submitB = runSocialLinkSubmit({
      masterProductId: 'prod-B',
      url: 'https://example.com/b',
      submittingRef: switchSubmittingRef,
      abortRef: switchAbortRef,
      requestSeqRef: switchRequestSeqRef,
      mountedRef: switchMountedRef,
      setSubmitting: (v) => switchSubmittingEvents.push(v),
      setFeedback: (f) => switchFeedbackEvents.push(f),
      clearUrl: () => {
        switchClearUrlCalls += 1;
      },
      translate: (k) => `msg:${k}`,
      fetchFn: () => deferredB.promise,
    });

    const controllerB = switchAbortRef.current;
    assert.ok(controllerB);
    assert.equal(switchSubmittingRef.current, true);

    // Let stale prod-A settle while prod-B is still in flight.
    deferredA.resolve(mockA.response);
    const resA = await submitA;
    assert.equal(resA?.status, 'aborted');
    // Stale prod-A must NOT disturb prod-B's lock, controller, or URL.
    assert.equal(switchSubmittingRef.current, true);
    assert.equal(switchAbortRef.current, controllerB);
    assert.equal(switchClearUrlCalls, 0);

    // Now settle prod-B.
    deferredB.resolve(mockB.response);
    const resB = await submitB;
    assert.deepEqual(resB, {
      status: 'completed',
      outcome: { kind: 'error', messageKey: 'submitDuplicate' },
    });
    assert.equal(switchSubmittingRef.current, false);
    assert.equal(switchAbortRef.current, null);
    assert.equal(switchClearUrlCalls, 0);
    assert.deepEqual(switchFeedbackEvents.at(-1), {
      kind: 'error',
      message: 'msg:submitDuplicate',
    });
  });

  test('SocialLinkSubmitPanel source preserves lifecycle refs, cache: no-store, and strict ASCII hygiene', () => {
    const src = readFileSync(
      join(webSrcDir, 'components/reviews/SocialLinkSubmitPanel.tsx'),
      'utf8'
    );
    assert.match(src, /cache:\s*'no-store'/);
    assert.match(src, /submittingRef/);
    assert.match(src, /abortRef/);
    assert.match(src, /requestSeqRef/);
    assert.match(src, /useEffect\(/);
    assert.match(src, /cleanupSocialLinkSubmitSession\(/);
    assert.match(src, /executeSocialLinkSubmit/);
    assert.match(src, /cur === submittedUrl \? '' : cur/);
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'SocialLinkSubmitPanel.tsx must contain zero em-dashes or en-dashes'
    );
  });
});
