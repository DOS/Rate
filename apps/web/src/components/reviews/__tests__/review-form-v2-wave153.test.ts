import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import type { ReviewItem } from '../../../lib/rate-domain';
import {
  MAX_REVIEW_SUBMIT_RESPONSE_BYTES,
  REVIEW_SUBMIT_TIMEOUT_MS,
  readReviewSubmitResponse,
  readSafeHttpStatus,
  submitReviewMutation,
  type SubmitReviewMutationParams,
} from '../ReviewFormV2';

const reviewFormV2Src = readFileSync(
  new URL('../ReviewFormV2.tsx', import.meta.url),
  'utf8'
);

const encoder = new TextEncoder();

function createMutationHarness(
  overrides: Partial<SubmitReviewMutationParams> = {}
) {
  const refs = {
    submittingRef: { current: false },
    submitAbortRef: { current: null as AbortController | null },
    mountedRef: { current: true },
  };
  const events: Array<
    | { type: 'submitting'; value: boolean }
    | { type: 'serverErrors'; value: unknown[] }
    | { type: 'submitError'; value: string | null }
    | { type: 'success'; review: ReviewItem }
  > = [];

  const params: SubmitReviewMutationParams = {
    request: {
      mode: 'create',
      body: JSON.stringify({ masterProductId: 'mp-wave153' }),
    },
    refs,
    callbacks: {
      setSubmitting: (value) => events.push({ type: 'submitting', value }),
      setServerErrors: (value) => events.push({ type: 'serverErrors', value }),
      setSubmitError: (value) => events.push({ type: 'submitError', value }),
      onSuccess: (review) => events.push({ type: 'success', review }),
    },
    messages: {
      loginRequired: 'LOGIN_REQUIRED',
      networkFailed: 'NETWORK_FAILED',
      resolveSubmitError: (code) => `SUBMIT_ERROR:${code ?? 'GENERIC'}`,
    },
    getHeaders: async () => ({ 'Content-Type': 'application/json' }),
    ...overrides,
  };

  return { refs, events, params };
}

function makeStreamResponse(options: {
  chunks: Uint8Array[];
  status?: number;
  ok?: boolean;
  headers?: Record<string, string>;
  onPull?: (index: number) => void;
  onCancel?: () => void;
}): { response: Response; get cancelCalls(): number; get pullCount(): number } {
  let cancelCalls = 0;
  let pullCount = 0;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < options.chunks.length) {
        pullCount += 1;
        options.onPull?.(index);
        controller.enqueue(options.chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelCalls += 1;
      options.onCancel?.();
    },
  });

  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    ...(options.headers ?? {}),
  });
  const status = options.status ?? 200;
  const response = new Response(stream, { status, headers });
  if (options.ok !== undefined && response.ok !== options.ok) {
    Object.defineProperty(response, 'ok', { value: options.ok });
  }
  return {
    response,
    get cancelCalls() {
      return cancelCalls;
    },
    get pullCount() {
      return pullCount;
    },
  };
}

function makeStalledStreamResponse(options?: {
  status?: number;
  headers?: Record<string, string>;
}): {
  response: Response;
  readonly readStarted: Promise<void>;
  get cancelCalls(): number;
  get readCalls(): number;
} {
  let cancelCalls = 0;
  let readCalls = 0;
  let markReadStarted!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    markReadStarted = resolve;
  });
  const response = {
    ok: (options?.status ?? 200) >= 200 && (options?.status ?? 200) <= 299,
    status: options?.status ?? 200,
    headers: new Headers({
      'content-type': 'application/json',
      ...(options?.headers ?? {}),
    }),
    body: {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
      getReader() {
        return {
          read() {
            readCalls += 1;
            markReadStarted();
            return new Promise<ReadableStreamReadResult<Uint8Array>>(() => {});
          },
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    },
  } as unknown as Response;

  return {
    response,
    readStarted,
    get cancelCalls() {
      return cancelCalls;
    },
    get readCalls() {
      return readCalls;
    },
  };
}

describe('ReviewFormV2 Wave 153 constants and readSafeHttpStatus', () => {
  test('exports expected UTF-8 byte cap (64 KiB) and default timeout constants', () => {
    assert.equal(MAX_REVIEW_SUBMIT_RESPONSE_BYTES, 64 * 1024);
    assert.equal(REVIEW_SUBMIT_TIMEOUT_MS, 15_000);
  });

  test('readSafeHttpStatus accepts valid 100-599 integer statuses and fails closed on hostile inputs', () => {
    assert.equal(readSafeHttpStatus(new Response('{}', { status: 200 })), 200);
    assert.equal(readSafeHttpStatus(new Response('{}', { status: 201 })), 201);
    assert.equal(readSafeHttpStatus(new Response(null, { status: 204 })), 204);
    assert.equal(readSafeHttpStatus(new Response('{}', { status: 401 })), 401);
    assert.equal(readSafeHttpStatus(new Response('{}', { status: 599 })), 599);

    assert.equal(readSafeHttpStatus(null), null);
    assert.equal(readSafeHttpStatus(undefined), null);
    assert.equal(readSafeHttpStatus('200' as unknown as Response), null);
    assert.equal(
      readSafeHttpStatus({ status: 0 } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({ status: 99 } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({ status: 600 } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({ status: 200.5 } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({ status: Number.NaN } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({
        status: Number.POSITIVE_INFINITY,
      } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({
        status: 200,
        type: 'opaque',
      } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({
        status: 200,
        type: 'opaqueredirect',
      } as unknown as Response),
      null
    );
    assert.equal(
      readSafeHttpStatus({
        status: 200,
        type: 'error',
      } as unknown as Response),
      null
    );

    const throwingStatus = {};
    Object.defineProperty(throwingStatus, 'status', {
      get() {
        throw new Error('status getter exploded');
      },
    });
    assert.equal(readSafeHttpStatus(throwingStatus as Response), null);

    const throwingType = { status: 200 };
    Object.defineProperty(throwingType, 'type', {
      get() {
        throw new Error('type getter exploded');
      },
    });
    assert.equal(readSafeHttpStatus(throwingType as Response), null);

    const { proxy: revoked, revoke } = Proxy.revocable(
      { status: 200 } as Response,
      {}
    );
    revoke();
    assert.equal(readSafeHttpStatus(revoked), null);
  });
});

describe('ReviewFormV2 Wave 153 bounded UTF-8 JSON reads', () => {
  test('accepts real Response at exact 64 KiB UTF-8 byte boundary and rejects 64 KiB + 1 byte', async () => {
    const prefix = '{"ok":true,"review":{"id":"rev-exact","comment":"';
    const suffix = '"}}';
    const exactPadLen =
      MAX_REVIEW_SUBMIT_RESPONSE_BYTES -
      encoder.encode(prefix).byteLength -
      encoder.encode(suffix).byteLength;
    const exactBody = `${prefix}${'a'.repeat(exactPadLen)}${suffix}`;
    assert.equal(
      encoder.encode(exactBody).byteLength,
      MAX_REVIEW_SUBMIT_RESPONSE_BYTES
    );

    const exactRes = new Response(exactBody, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(MAX_REVIEW_SUBMIT_RESPONSE_BYTES),
      },
    });
    const exactParsed = await readReviewSubmitResponse(exactRes);
    assert.equal(exactParsed.ok, true);
    if (exactParsed.ok) {
      assert.equal(exactParsed.review.id, 'rev-exact');
    }

    const overBody = `${prefix}${'a'.repeat(exactPadLen + 1)}${suffix}`;
    assert.equal(
      encoder.encode(overBody).byteLength,
      MAX_REVIEW_SUBMIT_RESPONSE_BYTES + 1
    );
    const overStream = makeStreamResponse({
      chunks: [encoder.encode(overBody)],
    });
    assert.deepEqual(await readReviewSubmitResponse(overStream.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(overStream.cancelCalls, 1);
  });

  test('enforces UTF-8 byte cap on multi-byte characters where string length is under 64 KiB', async () => {
    const prefix = '{"ok":true,"review":{"id":"rev-utf8","comment":"';
    const suffix = '"}}';
    // Each Vietnamese character 'ệ' is 1 UTF-16 code unit but 3 UTF-8 bytes.
    const multiByteBody = `${prefix}${'ệ'.repeat(25_000)}${suffix}`;
    assert.ok(multiByteBody.length < MAX_REVIEW_SUBMIT_RESPONSE_BYTES);
    assert.ok(
      encoder.encode(multiByteBody).byteLength >
        MAX_REVIEW_SUBMIT_RESPONSE_BYTES
    );

    // Streamed Response path
    const streamRes = makeStreamResponse({
      chunks: [encoder.encode(multiByteBody)],
    });
    assert.deepEqual(await readReviewSubmitResponse(streamRes.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(streamRes.cancelCalls, 1);

    // Text-fallback Response path (body: null, text() present)
    const textOnlyRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      async text() {
        return multiByteBody;
      },
    } as unknown as Response;
    assert.deepEqual(await readReviewSubmitResponse(textOnlyRes), {
      ok: false,
      fieldErrors: [],
    });
  });

  test('cancels multi-chunk stream early as soon as cumulative bytes exceed 64 KiB', async () => {
    const chunkA = new Uint8Array(40 * 1024).fill(97);
    const chunkB = new Uint8Array(40 * 1024).fill(98);
    const chunkC = new Uint8Array(40 * 1024).fill(99);
    const streamed = makeStreamResponse({ chunks: [chunkA, chunkB, chunkC] });

    assert.deepEqual(await readReviewSubmitResponse(streamed.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(streamed.cancelCalls, 1);
    assert.ok(
      streamed.pullCount <= 2,
      `expected stream to stop reading after overflow, got ${streamed.pullCount} pulls`
    );
  });

  test('rejects oversized or malformed Content-Length before reading body and cancels unread stream', async () => {
    const badLengths = [
      String(MAX_REVIEW_SUBMIT_RESPONSE_BYTES + 1),
      '9999999999',
      '-1',
      '1e5',
      'abc',
      '10, 20',
      '100\r\nX-Test: 1',
      '100\uD800',
    ];

    for (const rawLength of badLengths) {
      let readerCalls = 0;
      let cancelCalls = 0;
      const res = {
        ok: true,
        status: 200,
        headers: {
          get(name: string) {
            const lower = name.toLowerCase();
            if (lower === 'content-type') return 'application/json';
            if (lower === 'content-length') return rawLength;
            return null;
          },
        },
        body: {
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
          getReader() {
            readerCalls += 1;
            throw new Error('should not read body');
          },
        },
      } as unknown as Response;

      assert.deepEqual(
        await readReviewSubmitResponse(res),
        { ok: false, fieldErrors: [] },
        `expected invalid content-length ${JSON.stringify(rawLength)} to fail`
      );
      assert.equal(readerCalls, 0);
      assert.equal(cancelCalls, 1);
    }
  });

  test('preserves 204/205, non-JSON Content-Type, and own-__proto__ rejection on streamed real Responses', async () => {
    for (const status of [204, 205]) {
      let cancelCalls = 0;
      const res = {
        ok: true,
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
          getReader() {
            throw new Error('must not read 204/205 body');
          },
        },
      } as unknown as Response;
      assert.deepEqual(await readReviewSubmitResponse(res), {
        ok: false,
        fieldErrors: [],
      });
      assert.equal(cancelCalls, 1);
    }

    const htmlRes = makeStreamResponse({
      chunks: [encoder.encode('<html><body>Error</body></html>')],
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    assert.deepEqual(await readReviewSubmitResponse(htmlRes.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(htmlRes.cancelCalls, 1);
    assert.equal(htmlRes.pullCount, 0);

    const protoTop = new Response(
      '{"__proto__":{"pollutedWave153":true},"ok":true,"review":{"id":"rev-1"}}',
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    assert.deepEqual(await readReviewSubmitResponse(protoTop), {
      ok: false,
      code: undefined,
      fieldErrors: [],
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(Object.prototype, 'pollutedWave153'),
      false
    );

    const protoReview = new Response(
      '{"ok":true,"review":{"id":"rev-1","__proto__":{"pollutedWave153":true}}}',
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    assert.deepEqual(await readReviewSubmitResponse(protoReview), {
      ok: false,
      code: undefined,
      fieldErrors: [],
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(Object.prototype, 'pollutedWave153'),
      false
    );
  });

  test('fails closed on locked stream, non-function getReader, and throwing body getter', async () => {
    const lockedRes = new Response('{"ok":true,"review":{"id":"rev-locked"}}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const heldReader = lockedRes.body!.getReader();
    try {
      assert.deepEqual(await readReviewSubmitResponse(lockedRes), {
        ok: false,
        fieldErrors: [],
      });
    } finally {
      heldReader.releaseLock();
      await lockedRes.body!.cancel();
    }

    let badReaderCancels = 0;
    const badGetReaderRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader: 'not-a-function',
        cancel() {
          badReaderCancels += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response;
    assert.deepEqual(await readReviewSubmitResponse(badGetReaderRes), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(badReaderCancels, 1);

    const throwingBodyRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      get body() {
        throw new Error('body getter boom');
      },
    } as unknown as Response;
    assert.deepEqual(await readReviewSubmitResponse(throwingBodyRes), {
      ok: false,
      fieldErrors: [],
    });
  });
});

describe('ReviewFormV2 Wave 153 timeout, caller abort, unsolicited AbortError, and status guards', () => {
  test('times out hanging signal-aware fetch, sets networkFailed, releases lock, and allows retry', async () => {
    let observedSignal: AbortSignal | undefined;
    let calls = 0;
    const retryReview = { id: 'rev-retry-ok' } as ReviewItem;

    const harness = createMutationHarness({
      timeoutMs: 25,
      fetchImpl: (async (_input, init) => {
        calls += 1;
        if (calls === 1) {
          observedSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                reject(
                  new DOMException('The operation was aborted', 'AbortError')
                );
              },
              { once: true }
            );
          });
        }
        return new Response(JSON.stringify({ ok: true, review: retryReview }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const firstOutcome = await submitReviewMutation(harness.params);
    assert.equal(firstOutcome, 'error');
    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, true);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.equal(harness.refs.submitAbortRef.current, null);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);

    const secondOutcome = await submitReviewMutation({
      ...harness.params,
      timeoutMs: 500,
    });
    assert.equal(secondOutcome, 'ok');
    assert.equal(calls, 2);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events.slice(-3), [
      { type: 'submitting', value: true },
      { type: 'success', review: retryReview },
      { type: 'submitting', value: false },
    ]);
  });

  test('times out hanging fetch that ignores signal and cancels late-resolving response body', async () => {
    let resolveLate!: (res: Response) => void;
    let lateCancelCalls = 0;

    const harness = createMutationHarness({
      timeoutMs: 25,
      fetchImpl: (async () => {
        return new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      }) as typeof fetch,
    });

    const outcome = await submitReviewMutation(harness.params);
    assert.equal(outcome, 'error');
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);

    resolveLate({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel() {
          lateCancelCalls += 1;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateCancelCalls, 1);
  });

  test('times out stalled getHeaders before dispatch, skips fetch, sets networkFailed, and allows retry', async () => {
    let fetchCalls = 0;
    const retryReview = { id: 'rev-after-header-timeout' } as ReviewItem;

    const harness = createMutationHarness({
      timeoutMs: 25,
      getHeaders: () => new Promise<HeadersInit>(() => {}),
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true, review: retryReview }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const firstOutcome = await submitReviewMutation(harness.params);
    assert.equal(firstOutcome, 'error');
    assert.equal(fetchCalls, 0);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.equal(harness.refs.submitAbortRef.current, null);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);

    const retryOutcome = await submitReviewMutation({
      ...harness.params,
      timeoutMs: 500,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
    });
    assert.equal(retryOutcome, 'ok');
    assert.equal(fetchCalls, 1);
    assert.equal(harness.refs.submittingRef.current, false);
  });

  test('times out during stalled bounded body read, cancels reader, sets networkFailed, and releases lock', async () => {
    const stalled = makeStalledStreamResponse();
    const harness = createMutationHarness({
      timeoutMs: 25,
      fetchImpl: (async () => stalled.response) as typeof fetch,
    });

    const outcome = await submitReviewMutation(harness.params);
    assert.equal(outcome, 'error');
    assert.equal(stalled.readCalls, 1);
    assert.ok(stalled.cancelCalls >= 1);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);
  });

  test('genuine in-flight caller abort cancels fetch and body silently without submitError', async () => {
    let resolveHeaders!: (headers: HeadersInit) => void;
    let observedSignal: AbortSignal | undefined;
    const stalled = makeStalledStreamResponse();

    const harness = createMutationHarness({
      timeoutMs: 5_000,
      getHeaders: () =>
        new Promise<HeadersInit>((resolve) => {
          resolveHeaders = resolve;
        }),
      fetchImpl: (async (_input, init) => {
        observedSignal = init?.signal ?? undefined;
        return stalled.response;
      }) as typeof fetch,
    });

    const runPromise = submitReviewMutation(harness.params);
    const callerController = harness.refs.submitAbortRef.current;
    assert.ok(callerController instanceof AbortController);

    resolveHeaders({ 'Content-Type': 'application/json' });
    await stalled.readStarted;

    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(observedSignal.aborted, false);
    assert.equal(stalled.readCalls, 1);

    callerController.abort();
    const outcome = await runPromise;

    assert.equal(outcome, 'aborted');
    assert.equal(observedSignal.aborted, true);
    assert.ok(stalled.cancelCalls >= 1);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'submitting', value: false },
    ]);
  });

  test('unsolicited AbortError from fetchImpl or getHeaders sets networkFailed, releases lock, and allows retry', async () => {
    const errors: unknown[] = [
      new DOMException('Unexpected abort', 'AbortError'),
      Object.assign(new Error('Synthetic abort'), { name: 'AbortError' }),
      { name: 'AbortError' },
    ];

    for (const err of errors) {
      let fetchSignal: AbortSignal | undefined;
      const harness = createMutationHarness({
        fetchImpl: (async (_input, init) => {
          fetchSignal = init?.signal ?? undefined;
          throw err;
        }) as typeof fetch,
      });

      const outcome = await submitReviewMutation(harness.params);
      assert.equal(outcome, 'error');
      assert.equal(fetchSignal?.aborted, false);
      assert.equal(harness.refs.submittingRef.current, false);
      assert.deepEqual(harness.events, [
        { type: 'submitting', value: true },
        { type: 'submitError', value: 'NETWORK_FAILED' },
        { type: 'submitting', value: false },
      ]);
    }

    // Unsolicited AbortError during getHeaders (caller did NOT abort)
    const headerHarness = createMutationHarness({
      getHeaders: async () => {
        throw new DOMException(
          'Header auth aborted unexpectedly',
          'AbortError'
        );
      },
      fetchImpl: (async () => {
        throw new Error('fetch must not run');
      }) as typeof fetch,
    });
    assert.equal(await submitReviewMutation(headerHarness.params), 'error');
    assert.equal(headerHarness.refs.submittingRef.current, false);
    assert.deepEqual(headerHarness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);
  });

  test('guards throwing res.status getter, null/opaque responses, and single-read status snapshots before 401', async () => {
    let cancelCalls = 0;
    const throwingStatusRes = {
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel() {
          cancelCalls += 1;
          return Promise.resolve();
        },
      },
      get status(): number {
        throw new Error('res.status getter threw');
      },
    } as unknown as Response;

    const throwingHarness = createMutationHarness({
      fetchImpl: (async () => throwingStatusRes) as typeof fetch,
    });
    assert.equal(await submitReviewMutation(throwingHarness.params), 'error');
    assert.equal(cancelCalls, 1);
    assert.equal(throwingHarness.refs.submittingRef.current, false);
    assert.deepEqual(throwingHarness.events, [
      { type: 'submitting', value: true },
      { type: 'serverErrors', value: [] },
      { type: 'submitError', value: 'SUBMIT_ERROR:GENERIC' },
      { type: 'submitting', value: false },
    ]);

    for (const hostileRes of [
      null,
      undefined,
      { status: 0, ok: false },
      { status: 200, ok: true, type: 'opaque' },
    ]) {
      const harness = createMutationHarness({
        fetchImpl: (async () =>
          hostileRes as unknown as Response) as typeof fetch,
      });
      assert.equal(await submitReviewMutation(harness.params), 'error');
      assert.equal(harness.refs.submittingRef.current, false);
      assert.deepEqual(harness.events, [
        { type: 'submitting', value: true },
        { type: 'serverErrors', value: [] },
        { type: 'submitError', value: 'SUBMIT_ERROR:GENERIC' },
        { type: 'submitting', value: false },
      ]);
    }

    // Single-read status snapshot: status getter returns 200 once and throws on any 2nd read.
    let statusReads = 0;
    const committedReview = { id: 'rev-single-read' } as ReviewItem;
    const singleReadRes = {
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      get status(): number {
        statusReads += 1;
        if (statusReads > 1) {
          throw new Error('status read more than once');
        }
        return 200;
      },
      body: null,
      async text() {
        return JSON.stringify({ ok: true, review: committedReview });
      },
    } as unknown as Response;

    const singleReadHarness = createMutationHarness({
      fetchImpl: (async () => singleReadRes) as typeof fetch,
    });
    assert.equal(await submitReviewMutation(singleReadHarness.params), 'ok');
    assert.equal(statusReads, 1);
    assert.deepEqual(singleReadHarness.events, [
      { type: 'submitting', value: true },
      { type: 'success', review: committedReview },
      { type: 'submitting', value: false },
    ]);
  });

  test('deterministically clears timeout timer and removes caller abort listener in finally across all exit paths', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const id = origSetTimeout(...args);
      activeTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        activeTimers.delete(id);
      }
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      // 1. Success path
      const okHarness = createMutationHarness({
        timeoutMs: 10_000,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ ok: true, review: { id: 'rev-clean-ok' } }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          )) as typeof fetch,
      });
      assert.equal(await submitReviewMutation(okHarness.params), 'ok');
      assert.equal(activeTimers.size, 0);

      // 2. 401 auth path
      const authHarness = createMutationHarness({
        timeoutMs: 10_000,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: false }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      });
      assert.equal(await submitReviewMutation(authHarness.params), 'auth');
      assert.equal(activeTimers.size, 0);

      // 3. Oversized body error path
      const hugePayload = JSON.stringify({
        ok: true,
        review: { id: 'rev-huge', comment: 'x'.repeat(70_000) },
      });
      const hugeHarness = createMutationHarness({
        timeoutMs: 10_000,
        fetchImpl: (async () =>
          new Response(hugePayload, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      });
      assert.equal(await submitReviewMutation(hugeHarness.params), 'error');
      assert.equal(activeTimers.size, 0);

      // 4. Unsolicited AbortError path
      const errHarness = createMutationHarness({
        timeoutMs: 10_000,
        fetchImpl: (async () => {
          throw new DOMException('aborted', 'AbortError');
        }) as typeof fetch,
      });
      assert.equal(await submitReviewMutation(errHarness.params), 'error');
      assert.equal(activeTimers.size, 0);

      // 5. Invalid timeoutMs falls back cleanly to REVIEW_SUBMIT_TIMEOUT_MS
      for (const badTimeout of [
        0,
        -0,
        -100,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ]) {
        const fallbackHarness = createMutationHarness({
          timeoutMs: badTimeout,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                ok: true,
                review: { id: 'rev-fallback-timeout' },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }
            )) as typeof fetch,
        });
        assert.equal(await submitReviewMutation(fallbackHarness.params), 'ok');
        assert.equal(activeTimers.size, 0);
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test('preserves unmount-safe onSuccess delivery and PATCH/POST fetchImpl routing with redirect: error', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const storedReview = { id: 'rev-unmount-safe' } as ReviewItem;
    let resolveFetch!: (res: Response) => void;

    const harness = createMutationHarness({
      request: {
        mode: 'edit',
        reviewId: 'rev/153 id',
        body: JSON.stringify({ verdict: 'Updated review verdict' }),
      },
      timeoutMs: 5_000,
      fetchImpl: (async (input, init) => {
        calls.push({ url: String(input), init });
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }) as typeof fetch,
    });

    const runPromise = submitReviewMutation(harness.params);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, '/api/v1/rate/reviews/rev%2F153%20id');
    assert.equal(calls[0]!.init?.method, 'PATCH');
    assert.equal(calls[0]!.init?.redirect, 'error');
    assert.ok(calls[0]!.init?.signal instanceof AbortSignal);
    assert.equal(harness.refs.submitAbortRef.current, null);

    // Unmount form while PATCH is in-flight
    harness.refs.mountedRef.current = false;

    resolveFetch(
      new Response(JSON.stringify({ ok: true, review: storedReview }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    assert.equal(await runPromise, 'ok');
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'success', review: storedReview },
    ]);
  });

  test('source wiring guard confirms readBoundedJsonResponse and readSafeHttpStatus usage', () => {
    assert.match(reviewFormV2Src, /\breadBoundedJsonResponse\s*\(/);
    assert.match(
      reviewFormV2Src,
      /export const MAX_REVIEW_SUBMIT_RESPONSE_BYTES = 64 \* 1024;/
    );
    assert.match(reviewFormV2Src, /const status = readSafeHttpStatus\(res\);/);
  });
});
