import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_EXPERT_CLAIM_TIMEOUT_MS,
  MAX_EXPERT_CLAIM_RESPONSE_BYTES,
  type ExpertClaimSubmissionRefs,
  isValidExpertClaim2xxStatus,
  parseExpertClaimSuccessEnvelope,
  readExpertClaimJsonSafely,
  resetExpertClaimSubmissionRefs,
  runExpertClaimSubmission,
  sanitizeExpertClaimServerError,
  submitExpertClaimWithAbort,
} from '../ReviewerProfileClient';

function createRefs(): ExpertClaimSubmissionRefs {
  return {
    isMountedRef: { current: true },
    claimRequestSeqRef: { current: 0 },
    claimAbortControllerRef: { current: null },
    claimSubmittingRef: { current: false },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { cb: () => void; ms: number }>();
  const cleared: number[] = [];

  const setTimeoutFn = (
    cb: () => void,
    ms: number
  ): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    scheduled.set(id, { cb, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (id: ReturnType<typeof setTimeout>): void => {
    const numId = id as unknown as number;
    cleared.push(numId);
    scheduled.delete(numId);
  };

  const fireAll = (): void => {
    const entries = [...scheduled.entries()];
    for (const [id, entry] of entries) {
      scheduled.delete(id);
      entry.cb();
    }
  };

  return { scheduled, cleared, setTimeoutFn, clearTimeoutFn, fireAll };
}

function createChunkedStreamResponse(
  chunks: readonly Uint8Array[],
  options?: {
    readonly ok?: boolean;
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly onCancel?: () => void;
    readonly stallAfterIndex?: number;
  }
): Response {
  let idx = 0;
  let cancelled = false;
  const reader = {
    read: () => {
      if (cancelled) {
        return Promise.resolve({ done: true as const, value: undefined });
      }
      if (
        options?.stallAfterIndex !== undefined &&
        idx >= options.stallAfterIndex
      ) {
        return new Promise<{ done: boolean; value?: Uint8Array }>(() => {});
      }
      if (idx >= chunks.length) {
        return Promise.resolve({ done: true as const, value: undefined });
      }
      const value = chunks[idx++]!;
      return Promise.resolve({ done: false as const, value });
    },
    cancel: () => {
      cancelled = true;
      options?.onCancel?.();
      return Promise.resolve();
    },
    releaseLock: () => {},
  };

  const headerMap = new Map<string, string>();
  if (options?.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      headerMap.set(k.toLowerCase(), v);
    }
  }

  return {
    ok: options?.ok ?? true,
    status: options?.status ?? 200,
    type: 'basic',
    redirected: false,
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    body: {
      getReader: () => reader,
      cancel: () => {
        cancelled = true;
        options?.onCancel?.();
        return Promise.resolve();
      },
    },
  } as unknown as Response;
}

test('submitExpertClaimWithAbort sends same-origin credentials, no-store cache, error redirect, and encoded slug', async () => {
  const abortRef: { current: AbortController | null } = { current: null };
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const timers = createFakeTimers();

  const fakeFetch = (async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    capturedUrl = String(url);
    capturedInit = init;
    return {
      ok: true,
      status: 200,
      type: 'basic',
      redirected: false,
      headers: new Headers({
        'Content-Type': 'application/json; charset=utf-8',
      }),
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'editor@rtings.com' },
      }),
    } as unknown as Response;
  }) as typeof fetch;

  let succeededTarget = '';
  let finished = false;
  const outcome = await submitExpertClaimWithAbort(
    'rtings/lab',
    { method: 'email_domain', contactEmail: 'editor@rtings.com' },
    abortRef,
    {
      isCurrent: () => true,
      onSuccess: ({ verificationTarget }) => {
        succeededTarget = verificationTarget;
      },
      onError: () => {
        throw new Error('valid response must not call onError');
      },
      onFinish: () => {
        finished = true;
      },
    },
    fakeFetch,
    {
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    }
  );

  assert.equal(outcome, 'ok');
  assert.equal(capturedUrl, '/api/v1/rate/reviewers/rtings%2Flab/claim');
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(capturedInit?.credentials, 'same-origin');
  assert.equal(capturedInit?.cache, 'no-store');
  assert.equal(capturedInit?.redirect, 'error');
  assert.equal(succeededTarget, 'editor@rtings.com');
  assert.equal(finished, true);
  assert.equal(timers.scheduled.size, 0, 'timeout timer must be cleared');
  assert.equal(timers.cleared.length, 1);
  assert.equal(abortRef.current, null);
});

test('isValidExpertClaim2xxStatus rejects 204, 205, non-2xx, and non-integers', () => {
  assert.equal(isValidExpertClaim2xxStatus(200), true);
  assert.equal(isValidExpertClaim2xxStatus(201), true);
  assert.equal(isValidExpertClaim2xxStatus(202), true);
  assert.equal(isValidExpertClaim2xxStatus(204), false);
  assert.equal(isValidExpertClaim2xxStatus(205), false);
  assert.equal(isValidExpertClaim2xxStatus(199), false);
  assert.equal(isValidExpertClaim2xxStatus(300), false);
  assert.equal(isValidExpertClaim2xxStatus(304), false);
  assert.equal(isValidExpertClaim2xxStatus(400), false);
  assert.equal(isValidExpertClaim2xxStatus(200.5), false);
  assert.equal(isValidExpertClaim2xxStatus('200'), false);
  assert.equal(isValidExpertClaim2xxStatus(NaN), false);
});

test('submitExpertClaimWithAbort rejects 204, 205, 1xx, 3xx, contradictory ok/status, opaque, and redirected responses with body cancellation', async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly responseFactory: (onCancel: () => void) => Response;
    readonly expectedStatus: number;
  }> = [
    {
      label: 'HTTP 204 No Content',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 204,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
          json: async () => {
            throw new Error('204 body must not be read');
          },
        }) as unknown as Response,
      expectedStatus: 204,
    },
    {
      label: 'HTTP 205 Reset Content',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 205,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
          json: async () => {
            throw new Error('205 body must not be read');
          },
        }) as unknown as Response,
      expectedStatus: 205,
    },
    {
      label: 'HTTP 102 Informational',
      responseFactory: (onCancel) =>
        ({
          ok: false,
          status: 102,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 102,
    },
    {
      label: 'HTTP 302 Redirect status',
      responseFactory: (onCancel) =>
        ({
          ok: false,
          status: 302,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 302,
    },
    {
      label: 'HTTP 304 Not Modified',
      responseFactory: (onCancel) =>
        ({
          ok: false,
          status: 304,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 304,
    },
    {
      label: 'contradictory ok=true with status 500',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 500,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 500,
    },
    {
      label: 'opaque response type',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 200,
          type: 'opaque',
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 0,
    },
    {
      label: 'opaqueredirect response type',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 200,
          type: 'opaqueredirect',
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 0,
    },
    {
      label: 'error response type',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 200,
          type: 'error',
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 0,
    },
    {
      label: 'redirected=true response',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: true,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 0,
    },
    {
      label: 'invalid non-boolean ok',
      responseFactory: (onCancel) =>
        ({
          ok: 'yes',
          status: 200,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 0,
    },
    {
      label: 'out-of-range status 999',
      responseFactory: (onCancel) =>
        ({
          ok: true,
          status: 999,
          body: { cancel: () => (onCancel(), Promise.resolve()) },
        }) as unknown as Response,
      expectedStatus: 0,
    },
  ];

  for (const tc of cases) {
    const abortRef: { current: AbortController | null } = { current: null };
    let cancelled = false;
    let errorStatus = -1;
    let errorMsg: string | undefined = 'sentinel';
    let finished = false;

    const fakeFetch = (async () =>
      tc.responseFactory(() => {
        cancelled = true;
      })) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error(`${tc.label} must not call onSuccess`);
        },
        onError: (status, msg) => {
          errorStatus = status;
          errorMsg = msg;
        },
        onFinish: () => {
          finished = true;
        },
      },
      fakeFetch
    );

    assert.equal(outcome, 'error', `${tc.label}: outcome`);
    assert.equal(errorStatus, tc.expectedStatus, `${tc.label}: status`);
    assert.equal(errorMsg, undefined, `${tc.label}: errorMsg`);
    assert.equal(cancelled, true, `${tc.label}: must cancel unread body`);
    assert.equal(finished, true, `${tc.label}: must call onFinish`);
    assert.equal(abortRef.current, null, `${tc.label}: must clear abortRef`);
  }
});

test('submitExpertClaimWithAbort guards throwing getters on response metadata, headers, body, text, and json', async () => {
  const getterTargets = [
    'ok',
    'status',
    'type',
    'redirected',
    'headers',
    'body',
    'text',
    'json',
  ] as const;

  for (const prop of getterTargets) {
    const abortRef: { current: AbortController | null } = { current: null };
    let cancelled = false;
    let errorStatus = -1;
    let finished = false;

    const fakeFetch = (async () => {
      const res: Record<string, unknown> = {
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
      };
      Object.defineProperty(res, prop, {
        configurable: true,
        get() {
          throw new Error(`boom on ${prop}`);
        },
      });
      return res as unknown as Response;
    }) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error(`throwing ${prop} getter must not call onSuccess`);
        },
        onError: (status) => {
          errorStatus = status;
        },
        onFinish: () => {
          finished = true;
        },
      },
      fakeFetch
    );

    assert.equal(outcome, 'error', `${prop}: outcome`);
    assert.equal(finished, true, `${prop}: onFinish`);
    if (prop !== 'body') {
      assert.equal(cancelled, true, `${prop}: cancels unread body`);
    }
    if (
      prop === 'ok' ||
      prop === 'status' ||
      prop === 'type' ||
      prop === 'redirected'
    ) {
      assert.equal(errorStatus, 0, `${prop}: fails closed with status 0`);
    } else {
      assert.equal(errorStatus, 200, `${prop}: fails closed with HTTP status`);
    }
  }
});

test('submitExpertClaimWithAbort rejects explicit non-JSON Content-Type and invalid/oversized Content-Length before reading body', async () => {
  const badHeaders: ReadonlyArray<{
    readonly label: string;
    readonly headers: Record<string, string>;
  }> = [
    {
      label: 'text/html',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
    { label: 'text/plain', headers: { 'content-type': 'text/plain' } },
    { label: 'empty content-type', headers: { 'content-type': '   ' } },
    {
      label: 'comma content-type',
      headers: { 'content-type': 'application/json, text/html' },
    },
    {
      label: 'control char content-type',
      headers: { 'content-type': 'application/json\u0000' },
    },
    {
      label: 'lone surrogate content-type',
      headers: { 'content-type': 'application/json\uD800' },
    },
    {
      label: 'oversized content-type header',
      headers: { 'content-type': `application/json; a=${'x'.repeat(300)}` },
    },
    {
      label: 'oversized content-length',
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_EXPERT_CLAIM_RESPONSE_BYTES + 1),
      },
    },
    {
      label: 'negative content-length',
      headers: {
        'content-type': 'application/json',
        'content-length': '-1',
      },
    },
    {
      label: 'scientific notation content-length',
      headers: {
        'content-type': 'application/json',
        'content-length': '1e2',
      },
    },
    {
      label: 'conflicting comma content-length',
      headers: {
        'content-type': 'application/json',
        'content-length': '10, 20',
      },
    },
    {
      label: 'empty content-length',
      headers: {
        'content-type': 'application/json',
        'content-length': '  ',
      },
    },
  ];

  for (const tc of badHeaders) {
    const abortRef: { current: AbortController | null } = { current: null };
    let cancelled = false;
    let bodyRead = false;
    let errorStatus = -1;

    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: {
          get: (name: string) => tc.headers[name.toLowerCase()] ?? null,
        },
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        json: async () => {
          bodyRead = true;
          return { ok: true, claim: { verificationTarget: 'rtings.com' } };
        },
      }) as unknown as Response) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error(`${tc.label} must not call onSuccess`);
        },
        onError: (status) => {
          errorStatus = status;
        },
        onFinish: () => {},
      },
      fakeFetch
    );

    assert.equal(outcome, 'error', `${tc.label}: outcome`);
    assert.equal(errorStatus, 200, `${tc.label}: status`);
    assert.equal(bodyRead, false, `${tc.label}: must not read body`);
    assert.equal(cancelled, true, `${tc.label}: must cancel unread body`);
  }

  // Valid application/problem+json + matching duplicate content-length succeeds
  {
    const abortRef: { current: AbortController | null } = { current: null };
    let capturedTarget = '';
    const payloadStr = JSON.stringify({
      ok: true,
      claim: { verificationTarget: 'rtings.com' },
    });
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: {
          get: (name: string) => {
            if (name.toLowerCase() === 'content-type') {
              return 'application/problem+json; charset=utf-8';
            }
            if (name.toLowerCase() === 'content-length') {
              return `${payloadStr.length}, ${payloadStr.length}`;
            }
            return null;
          },
        },
        text: async () => payloadStr,
      }) as unknown as Response) as typeof fetch;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: ({ verificationTarget }) => {
          capturedTarget = verificationTarget;
        },
        onError: () => {
          throw new Error('valid structured JSON content-type must succeed');
        },
        onFinish: () => {},
      },
      fakeFetch
    );
    assert.equal(outcome, 'ok');
    assert.equal(capturedTarget, 'rtings.com');
  }
});

test('streaming UTF-8 reads parse bounded chunks, cancel oversize streams via reader.cancel(), and bound text()/json() fallbacks', async () => {
  // 1. Multi-chunk valid UTF-8 stream
  {
    const encoder = new TextEncoder();
    const jsonBytes = encoder.encode(
      JSON.stringify({
        ok: true,
        claim: {
          verificationTarget: 'editor@rtings.com',
          txtRecordHint: 'rate-expert-verify=rtings',
        },
      })
    );
    const mid = Math.floor(jsonBytes.byteLength / 2);
    const response = createChunkedStreamResponse(
      [jsonBytes.slice(0, mid), jsonBytes.slice(mid)],
      { headers: { 'content-type': 'application/json' } }
    );
    const abortRef: { current: AbortController | null } = { current: null };
    let gotTarget = '';
    let gotHint: string | undefined;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: ({ verificationTarget, txtRecordHint }) => {
          gotTarget = verificationTarget;
          gotHint = txtRecordHint;
        },
        onError: () => {
          throw new Error('valid streamed response must not fail');
        },
        onFinish: () => {},
      },
      (async () => response) as typeof fetch
    );

    assert.equal(outcome, 'ok');
    assert.equal(gotTarget, 'editor@rtings.com');
    assert.equal(gotHint, 'rate-expert-verify=rtings');
  }

  // 2. Oversize streaming body cancels reader and fails closed
  {
    let readerCancelled = false;
    const chunkA = new Uint8Array(64).fill(0x61);
    const chunkB = new Uint8Array(64).fill(0x62);
    const response = createChunkedStreamResponse([chunkA, chunkB], {
      headers: { 'content-type': 'application/json' },
      onCancel: () => {
        readerCancelled = true;
      },
    });
    const abortRef: { current: AbortController | null } = { current: null };
    let errorStatus = -1;
    let finished = false;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('oversize stream must not call onSuccess');
        },
        onError: (status) => {
          errorStatus = status;
        },
        onFinish: () => {
          finished = true;
        },
      },
      (async () => response) as typeof fetch,
      { maxResponseBytes: 100 }
    );

    assert.equal(outcome, 'error');
    assert.equal(errorStatus, 200);
    assert.equal(readerCancelled, true, 'oversize stream must cancel reader');
    assert.equal(finished, true);
  }

  // 3. Multi-byte UTF-8 text() fallback over byte cap (length <= maxBytes, UTF-8 bytes > maxBytes)
  {
    let cancelled = false;
    // 40 Vietnamese 'á' / 'đ' / 'ệ' chars (3 bytes each = 120 bytes > 100 bytes, JS length < 100)
    const multiBytePayload = JSON.stringify({
      ok: true,
      claim: { verificationTarget: 'ệ'.repeat(30) },
    });
    assert.ok(multiBytePayload.length < 100);
    assert.ok(new TextEncoder().encode(multiBytePayload).byteLength > 100);

    const res = {
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          cancelled = true;
          return Promise.resolve();
        },
      },
      text: async () => multiBytePayload,
    } as unknown as Response;

    const read = await readExpertClaimJsonSafely(res, undefined, 100);
    assert.deepEqual(read, { ok: false, aborted: false });
    assert.equal(cancelled, true);
  }

  // 4. Minimal json() fallback enforces byte cap too
  {
    let cancelled = false;
    const res = {
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          cancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'a'.repeat(200) },
      }),
    } as unknown as Response;

    const read = await readExpertClaimJsonSafely(res, undefined, 100);
    assert.deepEqual(read, { ok: false, aborted: false });
    assert.equal(cancelled, true);
  }
});

test('parseExpertClaimSuccessEnvelope fails closed on malformed, empty, inherited, or unsafe envelopes', () => {
  assert.deepEqual(
    parseExpertClaimSuccessEnvelope({
      ok: true,
      claim: { verificationTarget: 'editor@rtings.com' },
    }),
    { verificationTarget: 'editor@rtings.com' }
  );

  assert.deepEqual(
    parseExpertClaimSuccessEnvelope({
      ok: true,
      claim: {
        verificationTarget: '  rtings.com\u0000\u202E ',
        txtRecordHint: ' rate-expert-verify=rtings\uD800\t ',
      },
    }),
    {
      verificationTarget: 'rtings.com',
      txtRecordHint: 'rate-expert-verify=rtings',
    }
  );

  const inheritedEnvelope = Object.create({
    ok: true,
    claim: { verificationTarget: 'rtings.com' },
  });
  const ownProtoEnvelope = JSON.parse(
    '{"__proto__":{},"ok":true,"claim":{"verificationTarget":"rtings.com"}}'
  );
  const throwingClaim = {};
  Object.defineProperty(throwingClaim, 'verificationTarget', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });

  const invalidEnvelopes: readonly unknown[] = [
    null,
    undefined,
    [],
    'ok',
    { ok: true },
    { ok: true, claim: {} },
    { ok: true, claim: null },
    { ok: true, claim: [] },
    { ok: 'true', claim: { verificationTarget: 'rtings.com' } },
    { ok: false, claim: { verificationTarget: 'rtings.com' } },
    { ok: true, claim: { verificationTarget: '' } },
    { ok: true, claim: { verificationTarget: '   \u0000\uD800\u202E  ' } },
    { ok: true, claim: { verificationTarget: 123 } },
    {
      ok: true,
      claim: { verificationTarget: 'rtings.com', txtRecordHint: 42 },
    },
    {
      ok: true,
      claim: { verificationTarget: 'rtings.com', txtRecordHint: '   ' },
    },
    inheritedEnvelope,
    ownProtoEnvelope,
    { ok: true, claim: throwingClaim },
  ];

  for (const bad of invalidEnvelopes) {
    assert.equal(
      parseExpertClaimSuccessEnvelope(bad),
      null,
      'invalid envelope must fail closed'
    );
  }
});

test('submitExpertClaimWithAbort fails closed into onError on { ok: true } and { ok: true, claim: {} }', async () => {
  for (const badPayload of [{ ok: true }, { ok: true, claim: {} }]) {
    const abortRef: { current: AbortController | null } = { current: null };
    let errorStatus = -1;
    let errorMsg: string | undefined = 'sentinel';
    let finished = false;

    const outcome = await submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('malformed success envelope must not call onSuccess');
        },
        onError: (status, msg) => {
          errorStatus = status;
          errorMsg = msg;
        },
        onFinish: () => {
          finished = true;
        },
      },
      (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => badPayload,
        }) as unknown as Response) as typeof fetch
    );

    assert.equal(outcome, 'error');
    assert.equal(errorStatus, 200);
    assert.equal(errorMsg, undefined);
    assert.equal(finished, true);
  }
});

test('sanitizeExpertClaimServerError strips control chars, lone surrogates, bidi overrides, non-strings, and bounds length', async () => {
  assert.equal(
    sanitizeExpertClaimServerError({
      ok: false,
      error: '  Bad\u0000\u0007\n\tdomain\uD800\u202E\u200B  match  ',
    }),
    'Bad domain match'
  );
  assert.equal(
    sanitizeExpertClaimServerError({ ok: false, error: 404 }),
    undefined
  );
  assert.equal(
    sanitizeExpertClaimServerError({ ok: false, error: { msg: 'no' } }),
    undefined
  );
  assert.equal(
    sanitizeExpertClaimServerError({
      ok: false,
      error: ' \u0000\uD800\u202E ',
    }),
    undefined
  );
  assert.equal(
    sanitizeExpertClaimServerError(Object.create({ error: 'inherited' })),
    undefined
  );

  // Bounded length without splitting trailing surrogate pair
  const overlong = `${'a'.repeat(299)}🚀tail`;
  const sanitizedOverlong = sanitizeExpertClaimServerError({
    ok: false,
    error: overlong,
  });
  assert.equal(sanitizedOverlong?.length, 299);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      sanitizedOverlong ?? ''
    ),
    false
  );

  // End-to-end error sanitization through submitExpertClaimWithAbort
  const abortRef: { current: AbortController | null } = { current: null };
  let capturedMsg: string | undefined;
  let capturedStatus = -1;

  const outcome = await submitExpertClaimWithAbort(
    'rtings',
    { method: 'email_domain', contactEmail: 'editor@rtings.com' },
    abortRef,
    {
      isCurrent: () => true,
      onSuccess: () => {
        throw new Error('400 must not call onSuccess');
      },
      onError: (status, msg) => {
        capturedStatus = status;
        capturedMsg = msg;
      },
      onFinish: () => {},
    },
    (async () =>
      ({
        ok: false,
        status: 400,
        json: async () => ({
          ok: false,
          error: 'Invalid\u0000\r\nemail\uD800\u202E',
        }),
      }) as unknown as Response) as typeof fetch
  );

  assert.equal(outcome, 'error');
  assert.equal(capturedStatus, 400);
  assert.equal(capturedMsg, 'Invalid email');
});

test('timeout aborts call onError(0) and onFinish() instead of wedging claimSubmitting, and cancel late/stalled bodies', async () => {
  // 1. Hung fetch that ignores AbortSignal
  {
    const abortRef: { current: AbortController | null } = { current: null };
    const timers = createFakeTimers();
    let resolveLateFetch!: (res: Response) => void;
    let lateCancelled = false;
    let errorStatus = -1;
    let finishCount = 0;

    const fakeFetch = (() =>
      new Promise<Response>((resolve) => {
        resolveLateFetch = resolve;
      })) as typeof fetch;

    const pending = submitExpertClaimWithAbort(
      'rtings',
      { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('timeout must not call onSuccess');
        },
        onError: (status) => {
          errorStatus = status;
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      fakeFetch,
      {
        timeoutMs: DEFAULT_EXPERT_CLAIM_TIMEOUT_MS,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      }
    );

    assert.equal(timers.scheduled.size, 1);
    timers.fireAll();

    const outcome = await pending;
    assert.equal(outcome, 'error');
    assert.equal(errorStatus, 0);
    assert.equal(finishCount, 1, 'timeout must call onFinish to unlock UI');
    assert.equal(abortRef.current, null);

    // Late resolution after timeout cancels unread response body
    resolveLateFetch({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          lateCancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await Promise.resolve();
    assert.equal(lateCancelled, true);
  }

  // 2. Fetch that rejects with AbortError when timeout aborts signal still reports onError(0) + onFinish()
  {
    const abortRef: { current: AbortController | null } = { current: null };
    const timers = createFakeTimers();
    let errorStatus = -1;
    let finishCount = 0;

    const fakeFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;

    const pending = submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('timeout must not call onSuccess');
        },
        onError: (status) => {
          errorStatus = status;
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      fakeFetch,
      {
        timeoutMs: 500,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      }
    );

    timers.fireAll();
    const outcome = await pending;
    assert.equal(outcome, 'error');
    assert.equal(errorStatus, 0);
    assert.equal(finishCount, 1);
    assert.equal(abortRef.current, null);
  }

  // 3. Stalled response stream interrupted by timeout cancels reader and calls onError(0) + onFinish()
  {
    const abortRef: { current: AbortController | null } = { current: null };
    const timers = createFakeTimers();
    let readerCancelled = false;
    let errorStatus = -1;
    let finishCount = 0;

    const stalledRes = createChunkedStreamResponse(
      [new TextEncoder().encode('{"ok":true')],
      {
        headers: { 'content-type': 'application/json' },
        stallAfterIndex: 1,
        onCancel: () => {
          readerCancelled = true;
        },
      }
    );

    const pending = submitExpertClaimWithAbort(
      'rtings',
      { method: 'dns_txt', domain: 'rtings.com' },
      abortRef,
      {
        isCurrent: () => true,
        onSuccess: () => {
          throw new Error('stalled stream timeout must not call onSuccess');
        },
        onError: (status) => {
          errorStatus = status;
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      (async () => stalledRes) as typeof fetch,
      {
        timeoutMs: 500,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
      }
    );

    await Promise.resolve();
    await Promise.resolve();
    timers.fireAll();

    const outcome = await pending;
    assert.equal(outcome, 'error');
    assert.equal(errorStatus, 0);
    assert.equal(finishCount, 1);
    assert.equal(readerCancelled, true);
    assert.equal(abortRef.current, null);
  }
});

test('runExpertClaimSubmission enforces synchronous claimSubmittingRef double-submit lock and resets on settlement, slug change, and unmount', async () => {
  // 1. Rapid double-click fires only one POST, second returns locked; resets on settlement
  {
    const refs = createRefs();
    let fetchCount = 0;
    let resolveFirst!: (res: Response) => void;
    let startCount = 0;
    let finishCount = 0;
    const targets: string[] = [];

    const fakeFetch = (() => {
      fetchCount += 1;
      return new Promise<Response>((resolve) => {
        resolveFirst = resolve;
      });
    }) as typeof fetch;

    const first = runExpertClaimSubmission({
      slug: 'rtings',
      payload: { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      refs,
      onStart: () => {
        startCount += 1;
      },
      onSuccess: ({ verificationTarget }) => targets.push(verificationTarget),
      onError: () => {
        throw new Error('first valid submit must not fail');
      },
      onFinish: () => {
        finishCount += 1;
      },
      fetchImpl: fakeFetch,
    });

    assert.equal(refs.claimSubmittingRef.current, true);

    // Synchronous rapid second click before React re-renders
    const second = await runExpertClaimSubmission({
      slug: 'rtings',
      payload: { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      refs,
      onStart: () => {
        startCount += 1;
      },
      onSuccess: () => {
        throw new Error('locked duplicate click must not run');
      },
      onError: () => {
        throw new Error('locked duplicate click must not fail');
      },
      onFinish: () => {
        finishCount += 1;
      },
      fetchImpl: fakeFetch,
    });

    assert.equal(second, 'locked');
    assert.equal(fetchCount, 1, 'duplicate click must not fire a second POST');
    assert.equal(startCount, 1);
    assert.equal(refs.claimAbortControllerRef.current?.signal.aborted, false);

    resolveFirst({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'editor@rtings.com' },
      }),
    } as unknown as Response);

    const firstOutcome = await first;
    assert.equal(firstOutcome, 'ok');
    assert.deepEqual(targets, ['editor@rtings.com']);
    assert.equal(finishCount, 1);
    assert.equal(refs.claimSubmittingRef.current, false);

    // Subsequent submit after settlement succeeds
    const thirdOutcome = await runExpertClaimSubmission({
      slug: 'rtings',
      payload: { method: 'dns_txt', domain: 'rtings.com' },
      refs,
      onStart: () => {
        startCount += 1;
      },
      onSuccess: ({ verificationTarget }) => targets.push(verificationTarget),
      onError: () => {
        throw new Error('post-settlement submit must not fail');
      },
      onFinish: () => {
        finishCount += 1;
      },
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            claim: {
              verificationTarget: 'rtings.com',
              txtRecordHint: 'rate-expert-verify=rtings',
            },
          }),
        }) as unknown as Response) as typeof fetch,
    });

    assert.equal(thirdOutcome, 'ok');
    assert.deepEqual(targets, ['editor@rtings.com', 'rtings.com']);
    assert.equal(finishCount, 2);
    assert.equal(refs.claimSubmittingRef.current, false);
  }

  // 2. Slug change resets lock, aborts old request, and allows immediate submit on new slug
  {
    const refs = createRefs();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    let staleCallbacks = 0;
    let newSlugTarget = '';

    const fakeFetch = ((_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    }) as typeof fetch;

    const reqOldSlug = runExpertClaimSubmission({
      slug: 'rtings',
      payload: { method: 'dns_txt', domain: 'rtings.com' },
      refs,
      onStart: () => {},
      onSuccess: () => {
        staleCallbacks += 1;
      },
      onError: () => {
        staleCallbacks += 1;
      },
      onFinish: () => {
        staleCallbacks += 1;
      },
      fetchImpl: fakeFetch,
    });

    assert.equal(refs.claimSubmittingRef.current, true);

    // Navigate to another reviewer slug
    resetExpertClaimSubmissionRefs(refs);
    assert.equal(refs.claimSubmittingRef.current, false);
    assert.equal(signals[0]?.aborted, true);

    const reqNewSlug = runExpertClaimSubmission({
      slug: 'notebookcheck',
      payload: { method: 'dns_txt', domain: 'notebookcheck.net' },
      refs,
      onStart: () => {},
      onSuccess: ({ verificationTarget }) => {
        newSlugTarget = verificationTarget;
      },
      onError: () => {
        throw new Error('new slug submit must succeed');
      },
      onFinish: () => {},
      fetchImpl: fakeFetch,
    });

    assert.equal(refs.claimSubmittingRef.current, true);

    // Stale old-slug response resolves while new-slug request is still in flight
    resolvers[0]!({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'rtings.com' },
      }),
    } as unknown as Response);

    const oldOutcome = await reqOldSlug;
    assert.equal(oldOutcome, 'aborted');
    assert.equal(staleCallbacks, 0);
    assert.equal(
      refs.claimSubmittingRef.current,
      true,
      'stale request unwinding must not clear new slug lock'
    );

    resolvers[1]!({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'notebookcheck.net' },
      }),
    } as unknown as Response);

    const newOutcome = await reqNewSlug;
    assert.equal(newOutcome, 'ok');
    assert.equal(newSlugTarget, 'notebookcheck.net');
    assert.equal(refs.claimSubmittingRef.current, false);
  }

  // 3. Unmount resets lock, aborts in-flight request, suppresses callbacks, and blocks new submits
  {
    const refs = createRefs();
    let resolveInFlight!: (res: Response) => void;
    let callbacks = 0;

    const pending = runExpertClaimSubmission({
      slug: 'rtings',
      payload: { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      refs,
      onStart: () => {},
      onSuccess: () => {
        callbacks += 1;
      },
      onError: () => {
        callbacks += 1;
      },
      onFinish: () => {
        callbacks += 1;
      },
      fetchImpl: (() =>
        new Promise<Response>((resolve) => {
          resolveInFlight = resolve;
        })) as typeof fetch,
    });

    resetExpertClaimSubmissionRefs(refs, { unmount: true });
    assert.equal(refs.isMountedRef.current, false);
    assert.equal(refs.claimSubmittingRef.current, false);

    resolveInFlight({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        claim: { verificationTarget: 'editor@rtings.com' },
      }),
    } as unknown as Response);

    assert.equal(await pending, 'aborted');
    assert.equal(callbacks, 0);

    const afterUnmount = await runExpertClaimSubmission({
      slug: 'rtings',
      payload: { method: 'email_domain', contactEmail: 'editor@rtings.com' },
      refs,
      onStart: () => {
        callbacks += 1;
      },
      onSuccess: () => {
        callbacks += 1;
      },
      onError: () => {
        callbacks += 1;
      },
      onFinish: () => {
        callbacks += 1;
      },
    });
    assert.equal(afterUnmount, 'locked');
    assert.equal(callbacks, 0);
  }
});

test('source-level Wave 147 guards preserve claimSubmittingRef lock, same-origin credentials, and zero em/en-dashes', () => {
  const clientSrc = readFileSync(
    join(__dirname, '../ReviewerProfileClient.tsx'),
    'utf8'
  );
  assert.ok(clientSrc.includes('const claimSubmittingRef = useRef(false);'));
  assert.ok(clientSrc.includes('if (claimSubmittingRef.current) return;'));
  assert.ok(clientSrc.includes("credentials: 'same-origin'"));
  assert.equal(/[\u2013\u2014]|&[mn]dash;/.test(clientSrc), false);
});
