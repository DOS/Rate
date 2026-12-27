import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, test } from 'node:test';
import type { ReviewItem } from '../../../lib/rate-domain';
import {
  isReviewSubmitJsonContentType,
  parseReviewSubmitPayload,
  readReviewSubmitResponse,
  submitReviewMutation,
  type SubmitReviewMutationParams,
} from '../ReviewFormV2';

const reviewFormV2Src = readFileSync(
  new URL('../ReviewFormV2.tsx', import.meta.url),
  'utf8'
);

function makeMockResponse(options: {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  omitHeaders?: boolean;
  headers?: Pick<Response, 'headers'>['headers'];
  jsonValue?: unknown;
  jsonImpl?: () => Promise<unknown>;
  cancelImpl?: () => unknown;
  hasBody?: boolean;
}) {
  let jsonCalls = 0;
  let cancelCalls = 0;

  let headers: unknown;
  if (options.headers !== undefined) {
    headers = options.headers;
  } else if (options.omitHeaders) {
    headers = undefined;
  } else {
    const h = new Headers();
    const ct =
      options.contentType === undefined
        ? 'application/json'
        : options.contentType;
    if (ct !== null) {
      h.set('content-type', ct);
    }
    headers = h;
  }

  const status = options.status ?? 200;
  const ok = options.ok ?? (status >= 200 && status <= 299);
  const response = {
    ok,
    status,
    ...(headers !== undefined ? { headers } : {}),
    body:
      options.hasBody === false
        ? null
        : {
            cancel() {
              cancelCalls += 1;
              return options.cancelImpl
                ? options.cancelImpl()
                : Promise.resolve();
            },
          },
    async json() {
      jsonCalls += 1;
      if (options.jsonImpl) {
        return options.jsonImpl();
      }
      return options.jsonValue;
    },
  } as unknown as Response;

  return {
    response,
    get jsonCalls() {
      return jsonCalls;
    },
    get cancelCalls() {
      return cancelCalls;
    },
  };
}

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
      body: JSON.stringify({ masterProductId: 'mp-1' }),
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

describe('ReviewFormV2 Wave 136 Content-Type validation', () => {
  test('accepts application/json and application/*+json media types case-insensitively', () => {
    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; CHARSET=UTF-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
      'application/ld+json; profile="https://rate.vn"',
    ]) {
      assert.equal(
        isReviewSubmitJsonContentType({
          headers: new Headers({ 'content-type': validCt }),
        }),
        true,
        `expected valid JSON Content-Type: ${validCt}`
      );
    }
  });

  test('fails closed on missing, non-JSON, comma-joined, control-char, lone-surrogate, overlong, or throwing headers', () => {
    assert.equal(isReviewSubmitJsonContentType(null), false);
    assert.equal(isReviewSubmitJsonContentType(undefined), false);
    assert.equal(
      isReviewSubmitJsonContentType({} as Pick<Response, 'headers'>),
      false
    );
    assert.equal(
      isReviewSubmitJsonContentType({ headers: new Headers() }),
      false
    );

    const fakeHeaderCases: Array<string | null> = [
      null,
      '',
      '   ',
      'text/html',
      'text/html; charset=utf-8',
      'text/json',
      'text/plain',
      'application/+json',
      'application/octet-stream',
      'application/json, text/html',
      'application/json, application/json',
      'application/json; a=1, b=2',
      'application/json\r\nX-Injected: 1',
      'application/json\u0000',
      'application/json\u001b',
      'application/json; charset=\uD800',
      'application/json; charset=\uDC00',
      `application/json; pad=${'a'.repeat(513)}`,
    ];

    for (const rawCt of fakeHeaderCases) {
      const res = {
        headers: {
          get: () => rawCt,
        },
      } as unknown as Pick<Response, 'headers'>;
      assert.equal(
        isReviewSubmitJsonContentType(res),
        false,
        `expected invalid Content-Type to be rejected: ${JSON.stringify(rawCt)}`
      );
    }

    const throwingRes = {};
    Object.defineProperty(throwingRes, 'headers', {
      get() {
        throw new Error('headers boom');
      },
    });
    assert.equal(
      isReviewSubmitJsonContentType(throwingRes as Pick<Response, 'headers'>),
      false
    );

    const throwingGetRes = {
      headers: {
        get() {
          throw new Error('get boom');
        },
      },
    } as unknown as Pick<Response, 'headers'>;
    assert.equal(isReviewSubmitJsonContentType(throwingGetRes), false);

    const { proxy: revokedRes, revoke } = Proxy.revocable<
      Pick<Response, 'headers'>
    >({ headers: new Headers({ 'content-type': 'application/json' }) }, {});
    revoke();
    assert.equal(isReviewSubmitJsonContentType(revokedRes), false);
  });
});

describe('ReviewFormV2 Wave 136 payload envelope validation', () => {
  test('accepts plain and null-prototype envelopes with a plain review containing non-empty own string id', () => {
    const plain = parseReviewSubmitPayload({
      ok: true,
      review: { id: 'rev-123', author_name: 'Alice' },
    });
    assert.equal(plain.ok, true);
    if (plain.ok) {
      assert.equal(plain.review.id, 'rev-123');
    }

    const nullProtoReview = Object.assign(Object.create(null), {
      id: 'rev-null',
    });
    const nullProtoEnvelope = Object.assign(Object.create(null), {
      ok: true,
      review: nullProtoReview,
    });
    const parsedNullProto = parseReviewSubmitPayload(nullProtoEnvelope);
    assert.equal(parsedNullProto.ok, true);
    if (parsedNullProto.ok) {
      assert.equal(parsedNullProto.review.id, 'rev-null');
    }
  });

  test('rejects own __proto__, non-plain envelopes, inherited props, missing/invalid review.id, throwing getters, and revoked proxies', () => {
    const pollutedPayload = JSON.parse(
      '{"__proto__":{"polluted":true},"ok":true,"review":{"id":"rev-1"}}'
    );
    assert.equal(parseReviewSubmitPayload(pollutedPayload).ok, false);

    const pollutedReview = JSON.parse(
      '{"ok":true,"review":{"id":"rev-1","__proto__":{"polluted":true}}}'
    );
    assert.equal(parseReviewSubmitPayload(pollutedReview).ok, false);

    class FakeEnvelope {
      ok = true;
      review = { id: 'rev-1' };
    }
    class FakeReview {
      id = 'rev-1';
    }
    const inheritedEnvelope = Object.create({
      ok: true,
      review: { id: 'rev-1' },
    });
    const inheritedReview = Object.create({ id: 'rev-1' });
    const arrayReview = Object.assign([], { id: 'rev-1' });

    for (const invalid of [
      null,
      undefined,
      'ok',
      42,
      [],
      new Date(),
      new Map(),
      new FakeEnvelope(),
      inheritedEnvelope,
      { ok: true, review: null },
      { ok: true, review: undefined },
      { ok: true, review: new FakeReview() },
      { ok: true, review: inheritedReview },
      { ok: true, review: arrayReview },
      { ok: true, review: {} },
      { ok: true, review: { id: '' } },
      { ok: true, review: { id: '   ' } },
      { ok: true, review: { id: '\u0000\uD800' } },
      { ok: true, review: { id: 123 } },
      { ok: true, review: { id: '__proto__' } },
      { ok: true, review: { id: 'constructor' } },
      { ok: 'true', review: { id: 'rev-1' } },
    ]) {
      assert.equal(
        parseReviewSubmitPayload(invalid).ok,
        false,
        `expected invalid payload to fail: ${String(invalid)}`
      );
    }

    const throwingReviewId = {};
    Object.defineProperty(throwingReviewId, 'id', {
      enumerable: true,
      get() {
        throw new Error('id boom');
      },
    });
    assert.equal(
      parseReviewSubmitPayload({ ok: true, review: throwingReviewId }).ok,
      false
    );

    const { proxy: revokedReview, revoke: revokeReview } = Proxy.revocable(
      { id: 'rev-1' },
      {}
    );
    revokeReview();
    assert.equal(
      parseReviewSubmitPayload({ ok: true, review: revokedReview }).ok,
      false
    );
  });
});

describe('ReviewFormV2 Wave 136 readReviewSubmitResponse', () => {
  test('rejects 204 and 205 statuses and cancels unread bodies without calling res.json()', async () => {
    for (const status of [204, 205]) {
      const mock = makeMockResponse({
        ok: true,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true, review: { id: 'rev-1' } },
      });
      const parsed = await readReviewSubmitResponse(mock.response);
      assert.deepEqual(parsed, { ok: false, fieldErrors: [] });
      assert.equal(mock.cancelCalls, 1);
      assert.equal(mock.jsonCalls, 0);
    }
  });

  test('rejects 200 text/html, missing Content-Type, and 500 non-JSON while cancelling unread bodies', async () => {
    const html200 = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'text/html; charset=utf-8',
      jsonValue: { ok: true, review: { id: 'rev-1' } },
    });
    assert.deepEqual(await readReviewSubmitResponse(html200.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(html200.cancelCalls, 1);
    assert.equal(html200.jsonCalls, 0);

    const missingHeader200 = makeMockResponse({
      ok: true,
      status: 200,
      omitHeaders: true,
      jsonValue: { ok: true, review: { id: 'rev-1' } },
    });
    assert.deepEqual(
      await readReviewSubmitResponse(missingHeader200.response),
      { ok: false, fieldErrors: [] }
    );
    assert.equal(missingHeader200.cancelCalls, 1);
    assert.equal(missingHeader200.jsonCalls, 0);

    const nonJson500 = makeMockResponse({
      ok: false,
      status: 500,
      contentType: 'text/plain',
      jsonValue: { ok: false, code: 'IGNORED' },
    });
    assert.deepEqual(await readReviewSubmitResponse(nonJson500.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(nonJson500.cancelCalls, 1);
    assert.equal(nonJson500.jsonCalls, 0);
  });

  test('preserves code and fieldErrors on 422 JSON error responses', async () => {
    const mock = makeMockResponse({
      ok: false,
      status: 422,
      contentType: 'application/problem+json; charset=utf-8',
      jsonValue: {
        ok: false,
        code: 'INVALID_REVIEW',
        fieldErrors: [
          {
            field: 'verdict',
            key: 'v2ErrVerdict',
            values: { min: 10, max: 200 },
          },
        ],
      },
    });
    const parsed = await readReviewSubmitResponse(mock.response);
    assert.deepEqual(parsed, {
      ok: false,
      code: 'INVALID_REVIEW',
      fieldErrors: [
        {
          field: 'verdict',
          key: 'v2ErrVerdict',
          values: { min: 10, max: 200 },
        },
      ],
    });
    assert.equal(mock.jsonCalls, 1);
    assert.equal(mock.cancelCalls, 0);
  });

  test('forces ok: false on 500 spoofed { ok: true, review: { id: "x" } } and 1xx/3xx/401/inconsistent statuses', async () => {
    const spoofed500 = makeMockResponse({
      ok: false,
      status: 500,
      contentType: 'application/json',
      jsonValue: { ok: true, review: { id: 'x' } },
    });
    assert.deepEqual(await readReviewSubmitResponse(spoofed500.response), {
      ok: false,
      fieldErrors: [],
    });

    const spoofedWithCode = makeMockResponse({
      ok: false,
      status: 422,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        review: { id: 'x' },
        code: 'DUPLICATE',
        fieldErrors: [{ field: 'verdict', key: 'v2ErrVerdict' }],
      },
    });
    assert.deepEqual(await readReviewSubmitResponse(spoofedWithCode.response), {
      ok: false,
      code: 'DUPLICATE',
      fieldErrors: [
        { field: 'verdict', key: 'v2ErrVerdict', values: undefined },
      ],
    });

    for (const [status, ok] of [
      [100, true],
      [302, true],
      [200, false],
      [401, false],
    ] as const) {
      const mock = makeMockResponse({
        ok,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true, review: { id: 'x' } },
      });
      assert.deepEqual(await readReviewSubmitResponse(mock.response), {
        ok: false,
        fieldErrors: [],
      });
    }

    const throwingStatusRes = {
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: { cancel: () => Promise.resolve() },
      get status(): number {
        throw new Error('status boom');
      },
      async json() {
        throw new Error('should not call json');
      },
    } as unknown as Response;
    assert.deepEqual(await readReviewSubmitResponse(throwingStatusRes), {
      ok: false,
      fieldErrors: [],
    });
  });

  test('cancels body when AbortSignal aborts before or during res.json()', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const preMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true, review: { id: 'rev-1' } },
    });
    assert.deepEqual(
      await readReviewSubmitResponse(preMock.response, preAborted.signal),
      { ok: false, fieldErrors: [] }
    );
    assert.equal(preMock.cancelCalls, 1);
    assert.equal(preMock.jsonCalls, 0);

    const midController = new AbortController();
    let rejectJson!: (err: unknown) => void;
    const stalledMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonImpl: () =>
        new Promise((_resolve, reject) => {
          rejectJson = reject;
        }),
    });

    const readPromise = readReviewSubmitResponse(
      stalledMock.response,
      midController.signal
    );
    await Promise.resolve();
    midController.abort();
    const result = await readPromise;
    rejectJson(new DOMException('Aborted', 'AbortError'));
    await Promise.resolve();

    assert.deepEqual(result, { ok: false, fieldErrors: [] });
    assert.equal(stalledMock.cancelCalls, 1);
    assert.equal(stalledMock.jsonCalls, 1);
  });

  test('cancels body when res.json() throws SyntaxError on application/json response', async () => {
    const brokenJson = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonImpl: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    });
    assert.deepEqual(await readReviewSubmitResponse(brokenJson.response), {
      ok: false,
      fieldErrors: [],
    });
    assert.equal(brokenJson.jsonCalls, 1);
    assert.equal(brokenJson.cancelCalls, 1);
  });
});

describe('ReviewFormV2 Wave 136 submitReviewMutation lock, abort, and unmount safety', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('submits POST and PATCH with redirect: error and signal, and delivers stored review', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const createdReview = { id: 'rev-created' } as ReviewItem;
    const editedReview = { id: 'rev/with space' } as ReviewItem;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = String(input);
      calls.push({ url, init });
      const review = init?.method === 'PATCH' ? editedReview : createdReview;
      return makeMockResponse({
        ok: true,
        status: init?.method === 'PATCH' ? 200 : 201,
        contentType: 'application/json; charset=utf-8',
        jsonValue: { ok: true, review },
      }).response;
    }) as typeof fetch;

    const createHarness = createMutationHarness();
    const createOutcome = await submitReviewMutation(createHarness.params);
    assert.equal(createOutcome, 'ok');
    assert.equal(createHarness.refs.submittingRef.current, false);
    assert.equal(createHarness.refs.submitAbortRef.current, null);
    assert.deepEqual(createHarness.events, [
      { type: 'submitting', value: true },
      { type: 'success', review: createdReview },
      { type: 'submitting', value: false },
    ]);

    const editHarness = createMutationHarness({
      request: {
        mode: 'edit',
        reviewId: 'rev/with space',
        body: JSON.stringify({ verdict: 'Updated verdict text' }),
      },
    });
    const editOutcome = await submitReviewMutation(editHarness.params);
    assert.equal(editOutcome, 'ok');

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, '/api/v1/rate/reviews');
    assert.equal(calls[0]!.init?.method, 'POST');
    assert.equal(calls[0]!.init?.redirect, 'error');
    assert.ok(calls[0]!.init?.signal instanceof AbortSignal);

    assert.equal(calls[1]!.url, '/api/v1/rate/reviews/rev%2Fwith%20space');
    assert.equal(calls[1]!.init?.method, 'PATCH');
    assert.equal(calls[1]!.init?.redirect, 'error');
    assert.ok(calls[1]!.init?.signal instanceof AbortSignal);
  });

  test('synchronous double-submit lock blocks concurrent calls before await jsonWriteHeaders() completes', async () => {
    let resolveHeaders!: (headers: HeadersInit) => void;
    let headerCalls = 0;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: { ok: true, review: { id: 'rev-once' } },
      }).response;
    }) as typeof fetch;

    const harness = createMutationHarness({
      getHeaders: () => {
        headerCalls += 1;
        return new Promise<HeadersInit>((resolve) => {
          resolveHeaders = resolve;
        });
      },
    });

    const first = submitReviewMutation(harness.params);
    const second = submitReviewMutation(harness.params);

    assert.equal(await second, 'locked');
    assert.equal(headerCalls, 1);
    assert.equal(fetchCalls, 0);
    assert.equal(harness.refs.submittingRef.current, true);

    resolveHeaders({ 'Content-Type': 'application/json' });
    assert.equal(await first, 'ok');
    assert.equal(fetchCalls, 1);
    assert.equal(harness.refs.submittingRef.current, false);

    // Lock is released in finally so a subsequent submission works.
    const thirdPromise = submitReviewMutation({
      ...harness.params,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
    });
    assert.equal(await thirdPromise, 'ok');
    assert.equal(fetchCalls, 2);
  });

  test('handles 401 by cancelling unread body and showing loginRequired error without parsing JSON', async () => {
    const authMock = makeMockResponse({
      ok: false,
      status: 401,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'UNAUTHORIZED' },
    });

    globalThis.fetch = (async () => authMock.response) as typeof fetch;

    const harness = createMutationHarness();
    const outcome = await submitReviewMutation(harness.params);

    assert.equal(outcome, 'auth');
    assert.equal(authMock.cancelCalls, 1);
    assert.equal(authMock.jsonCalls, 0);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'LOGIN_REQUIRED' },
      { type: 'submitting', value: false },
    ]);
  });

  test('propagates 422 JSON fieldErrors and error code to callbacks', async () => {
    const errMock = makeMockResponse({
      ok: false,
      status: 422,
      contentType: 'application/json',
      jsonValue: {
        ok: false,
        code: 'REVIEW_VALIDATION_FAILED',
        fieldErrors: [{ field: 'verdict', key: 'v2ErrVerdict' }],
      },
    });
    globalThis.fetch = (async () => errMock.response) as typeof fetch;

    const harness = createMutationHarness();
    const outcome = await submitReviewMutation(harness.params);

    assert.equal(outcome, 'error');
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      {
        type: 'serverErrors',
        value: [{ field: 'verdict', key: 'v2ErrVerdict', values: undefined }],
      },
      { type: 'submitError', value: 'SUBMIT_ERROR:REVIEW_VALIDATION_FAILED' },
      { type: 'submitting', value: false },
    ]);
  });

  test('unmounting while dispatched POST/PATCH is pending keeps the write alive, delivers onSuccess, and skips form-local setters', async () => {
    let observedSignal: AbortSignal | undefined;
    let resolveFetch!: (res: Response) => void;
    const storedReview = { id: 'rev-committed-after-unmount' } as ReviewItem;

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const harness = createMutationHarness({
      request: {
        mode: 'edit',
        reviewId: 'rev-committed-after-unmount',
        body: JSON.stringify({ verdict: 'Updated while form closed' }),
      },
    });
    const runPromise = submitReviewMutation(harness.params);

    // Let getHeaders resolve and fetch dispatch.
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(observedSignal);
    assert.equal(observedSignal.aborted, false);

    // Simulate component unmount cleanup while PATCH is in-flight:
    // submitAbortRef was detached before dispatch, so the write is not aborted.
    const unmountController = harness.refs.submitAbortRef.current;
    assert.equal(unmountController, null);
    harness.refs.mountedRef.current = false;
    harness.refs.submitAbortRef.current = null;

    assert.equal(observedSignal.aborted, false);

    resolveFetch(
      makeMockResponse({
        ok: true,
        status: 200,
        contentType: 'application/json',
        jsonValue: { ok: true, review: storedReview },
      }).response
    );

    const outcome = await runPromise;
    assert.equal(outcome, 'ok');
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'success', review: storedReview },
    ]);
  });

  test('unmounting right after fetch resolves with 200 still delivers onSuccess once with zero post-unmount form-local setters', async () => {
    const storedReview = { id: 'rev-after-unmount' } as ReviewItem;
    const resolvedMock = makeMockResponse({
      ok: true,
      status: 200,
      contentType: 'application/json',
      jsonValue: { ok: true, review: storedReview },
    });

    const harness = createMutationHarness();
    globalThis.fetch = (async () => {
      // Simulate unmount occurring just as fetch resolves.
      harness.refs.mountedRef.current = false;
      harness.refs.submitAbortRef.current?.abort();
      harness.refs.submitAbortRef.current = null;
      return resolvedMock.response;
    }) as typeof fetch;

    const outcome = await submitReviewMutation(harness.params);
    assert.equal(outcome, 'ok');
    assert.equal(resolvedMock.cancelCalls, 0);
    assert.equal(resolvedMock.jsonCalls, 1);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [
      { type: 'submitting', value: true },
      { type: 'success', review: storedReview },
    ]);
  });

  test('unmounting before server error or 401 still cancels unread bodies and skips all post-unmount form-local setters', async () => {
    const authMock = makeMockResponse({
      ok: false,
      status: 401,
      contentType: 'application/json',
      jsonValue: { ok: false, code: 'UNAUTHORIZED' },
    });
    const authHarness = createMutationHarness();
    globalThis.fetch = (async () => {
      authHarness.refs.mountedRef.current = false;
      return authMock.response;
    }) as typeof fetch;

    assert.equal(await submitReviewMutation(authHarness.params), 'auth');
    assert.equal(authMock.cancelCalls, 1);
    assert.equal(authMock.jsonCalls, 0);
    assert.equal(authHarness.refs.submittingRef.current, false);
    assert.deepEqual(authHarness.events, [{ type: 'submitting', value: true }]);

    const htmlMock = makeMockResponse({
      ok: false,
      status: 500,
      contentType: 'text/html',
      jsonValue: { ok: false },
    });
    const errHarness = createMutationHarness();
    globalThis.fetch = (async () => {
      errHarness.refs.mountedRef.current = false;
      return htmlMock.response;
    }) as typeof fetch;

    assert.equal(await submitReviewMutation(errHarness.params), 'error');
    assert.equal(htmlMock.cancelCalls, 1);
    assert.equal(htmlMock.jsonCalls, 0);
    assert.equal(errHarness.refs.submittingRef.current, false);
    assert.deepEqual(errHarness.events, [{ type: 'submitting', value: true }]);
  });

  test('unmounting during getHeaders aborts pre-dispatch controller, skips fetch, and performs zero post-unmount updates', async () => {
    let resolveHeaders!: (headers: HeadersInit) => void;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return makeMockResponse({ ok: true, status: 200 }).response;
    }) as typeof fetch;

    const harness = createMutationHarness({
      getHeaders: () =>
        new Promise<HeadersInit>((resolve) => {
          resolveHeaders = resolve;
        }),
    });

    const runPromise = submitReviewMutation(harness.params);
    const activeController = harness.refs.submitAbortRef.current;
    assert.ok(activeController);
    harness.refs.mountedRef.current = false;
    harness.refs.submitAbortRef.current?.abort();
    harness.refs.submitAbortRef.current = null;
    assert.equal(activeController.signal.aborted, true);
    resolveHeaders({ 'Content-Type': 'application/json' });

    assert.equal(await runPromise, 'aborted');
    assert.equal(fetchCalls, 0);
    assert.equal(harness.refs.submittingRef.current, false);
    assert.deepEqual(harness.events, [{ type: 'submitting', value: true }]);
  });

  test('network error and unsolicited AbortError while mounted both show networkFailed and return error', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    const netHarness = createMutationHarness();
    assert.equal(await submitReviewMutation(netHarness.params), 'error');
    assert.deepEqual(netHarness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);

    globalThis.fetch = (async () => {
      throw new DOMException('Request aborted', 'AbortError');
    }) as typeof fetch;

    const abortHarness = createMutationHarness();
    assert.equal(await submitReviewMutation(abortHarness.params), 'error');
    assert.deepEqual(abortHarness.events, [
      { type: 'submitting', value: true },
      { type: 'submitError', value: 'NETWORK_FAILED' },
      { type: 'submitting', value: false },
    ]);
  });
});

describe('ReviewFormV2 Wave 136 source wiring guards', () => {
  test('wires submittingRef, submitAbortRef, and mountedRef unmount cleanup in ReviewFormV2', () => {
    assert.match(reviewFormV2Src, /\bconst submittingRef = useRef\(false\);/);
    assert.match(
      reviewFormV2Src,
      /\bconst submitAbortRef = useRef<AbortController \| null>\(null\);/
    );
    assert.match(reviewFormV2Src, /\bconst mountedRef = useRef\(true\);/);
    assert.match(
      reviewFormV2Src,
      /useEffect\(\(\) => \{\s*mountedRef\.current = true;\s*return \(\) => \{\s*mountedRef\.current = false;\s*submitAbortRef\.current\?\.abort\(\);\s*submitAbortRef\.current = null;\s*\};\s*\}, \[\]\);/
    );
    assert.match(
      reviewFormV2Src,
      /redirect:\s*'error',\s*signal:\s*controller\.signal,/
    );
  });
});
