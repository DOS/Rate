import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ReviewRequestItem } from '../../../lib/review-requests-shared';
import {
  fetchReviewRequestsWithAbort,
  fetchWatchedRequestIdsWithAbort,
  isJsonResponseContentType,
  parseReviewRequestItem,
  parseReviewRequestsJsonResponse,
  sanitizeReviewRequestErrorMessage,
  submitReviewRequestWithAbort,
  toggleReviewRequestWatchWithAbort,
  type ReviewRequestsResponseLike,
} from '../ReviewRequestsClient';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'ReviewRequestsClient.tsx');

const VALID_REQUEST_ITEM: ReviewRequestItem = {
  id: '11111111-2222-4333-8444-555555555555',
  requester_profile_id: 'prof-1',
  item_id: null,
  requested_title: 'Breville Barista Express BES870',
  source_url: 'https://shopee.vn/Breville-Barista-Express-BES870',
  source_hostname: 'shopee.vn',
  category_slug: 'coffee-machines',
  question_note: 'Does the pump stay reliable after 1 year?',
  bounty_rate: 0,
  watcher_count: 1,
  status: 'open',
  fulfilled_review_id: null,
  fulfilled_rating_5: null,
  created_at: '2026-12-26T10:00:00.000Z',
  requester: {
    id: 'prof-1',
    slug: 'minh-khoa',
    display_name: 'Minh Khoa N.',
    rank_tier: 'gold',
    level: 14,
    identity_level: 'phone',
  },
};

function makeMockResponse(options: {
  readonly ok: boolean;
  readonly status: number;
  readonly contentType?: string | null;
  readonly headersMissing?: boolean;
  readonly headersThrow?: boolean;
  readonly jsonValue?: unknown;
  readonly jsonThrows?: boolean;
  readonly onJson?: () => Promise<unknown>;
}): {
  readonly response: Response;
  readonly getJsonCalls: () => number;
  readonly getCancelCalls: () => number;
} {
  let jsonCalls = 0;
  let cancelCalls = 0;

  const headers = options.headersMissing
    ? undefined
    : options.headersThrow
      ? {
          get: () => {
            throw new Error('headers read failure');
          },
        }
      : {
          get: (name: string) => {
            if (name.toLowerCase() === 'content-type') {
              return options.contentType === undefined
                ? 'application/json; charset=utf-8'
                : options.contentType;
            }
            return null;
          },
        };

  const responseLike: ReviewRequestsResponseLike = {
    ok: options.ok,
    status: options.status,
    headers,
    body: {
      cancel: async () => {
        cancelCalls += 1;
      },
    },
    json: async () => {
      jsonCalls += 1;
      if (options.onJson) {
        return options.onJson();
      }
      if (options.jsonThrows) {
        throw new SyntaxError('Unexpected token < in JSON');
      }
      return options.jsonValue;
    },
  };

  return {
    response: responseLike as unknown as Response,
    getJsonCalls: () => jsonCalls,
    getCancelCalls: () => cancelCalls,
  };
}

describe('ReviewRequestsClient Wave 134 pure response & validation helpers (DOS/Rate#5189)', () => {
  it('validates JSON Content-Type headers strictly (case-insensitive, +json subtypes, fails closed)', () => {
    for (const validCt of [
      'application/json',
      'APPLICATION/JSON',
      'application/json; charset=utf-8',
      'application/problem+json',
      'Application/Vnd.Rate+JSON; version=1',
    ]) {
      assert.equal(
        isJsonResponseContentType({
          headers: { get: () => validCt },
        }),
        true,
        `Expected valid JSON content-type: ${validCt}`
      );
    }

    for (const badCt of [
      null,
      '',
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      '+json',
      'application/+json',
      'application/json+xml',
      `application/json; pad=${'a'.repeat(300)}`,
    ]) {
      assert.equal(
        isJsonResponseContentType({
          headers: { get: () => badCt },
        }),
        false,
        `Expected rejected content-type: ${String(badCt)}`
      );
    }

    assert.equal(isJsonResponseContentType(null), false);
    assert.equal(isJsonResponseContentType({ headers: undefined }), false);
    assert.equal(
      isJsonResponseContentType({
        headers: {
          get: () => {
            throw new Error('header getter threw');
          },
        },
      }),
      false
    );
  });

  it('sanitizes and bounds server error messages against control, bidi, and lone-surrogate payloads', () => {
    assert.equal(sanitizeReviewRequestErrorMessage(null), null);
    assert.equal(sanitizeReviewRequestErrorMessage(42), null);
    assert.equal(
      sanitizeReviewRequestErrorMessage('\u202E\u0000\u001B\uD800\uFEFF   '),
      null
    );
    assert.equal(
      sanitizeReviewRequestErrorMessage(
        ' \u202ETitle\r\ncontains\t\u0007invalid\u200F\uD800chars\uDC00 '
      ),
      'Title contains invalidchars'
    );

    const longWithEmoji = `${'a'.repeat(239)}😀tail`;
    const capped = sanitizeReviewRequestErrorMessage(longWithEmoji);
    assert.ok(capped !== null);
    assert.ok(capped.length <= 240);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        capped
      ),
      false,
      'Capping must not split surrogate pairs'
    );
  });

  it('validates ReviewRequestItem records via prototype-safe own-property reads', () => {
    const parsed = parseReviewRequestItem(VALID_REQUEST_ITEM);
    assert.deepEqual(parsed, VALID_REQUEST_ITEM);

    // Minimal valid own-property record succeeds and normalizes -0 watcher_count
    const minimal = parseReviewRequestItem({
      id: 'req-min-1',
      requested_title: 'Sony WH-1000XM6',
      watcher_count: -0,
      status: 'open',
    });
    assert.ok(minimal !== null);
    assert.equal(minimal.id, 'req-min-1');
    assert.equal(Object.is(minimal.watcher_count, 0), true);
    assert.equal(minimal.status, 'open');
    assert.equal(minimal.requester, null);

    const inherited = Object.create(VALID_REQUEST_ITEM);
    const throwingTitle = {
      id: 'req-1',
      get requested_title() {
        throw new Error('hostile getter');
      },
      watcher_count: 1,
      status: 'open',
    };
    const throwingWatcherCount = {
      id: 'req-1',
      requested_title: 'Safe Title',
      get watcher_count() {
        throw new Error('hostile getter');
      },
      status: 'open',
    };

    const invalidCases: unknown[] = [
      null,
      'string',
      [],
      inherited,
      throwingTitle,
      throwingWatcherCount,
      { ...VALID_REQUEST_ITEM, id: '' },
      { ...VALID_REQUEST_ITEM, id: '   ' },
      { ...VALID_REQUEST_ITEM, id: '__proto__' },
      { ...VALID_REQUEST_ITEM, id: 123 },
      { ...VALID_REQUEST_ITEM, requested_title: '' },
      { ...VALID_REQUEST_ITEM, requested_title: '   ' },
      { ...VALID_REQUEST_ITEM, requested_title: 42 },
      { ...VALID_REQUEST_ITEM, watcher_count: Number.NaN },
      { ...VALID_REQUEST_ITEM, watcher_count: Number.POSITIVE_INFINITY },
      { ...VALID_REQUEST_ITEM, watcher_count: -1 },
      { ...VALID_REQUEST_ITEM, watcher_count: 1.5 },
      { ...VALID_REQUEST_ITEM, watcher_count: '1' },
      { ...VALID_REQUEST_ITEM, status: 'pending' },
      { ...VALID_REQUEST_ITEM, status: '' },
      { ...VALID_REQUEST_ITEM, status: null },
    ];

    for (const candidate of invalidCases) {
      assert.equal(
        parseReviewRequestItem(candidate),
        null,
        `Expected invalid request item to be rejected: ${String(candidate)}`
      );
    }
  });

  it('parseReviewRequestsJsonResponse rejects 204/205, non-JSON, bad JSON, and non-plain payloads while canceling bodies', async () => {
    const unreadCases = [
      {
        status: 204,
        contentType: 'application/json',
        expected: 'empty_status',
      },
      {
        status: 205,
        contentType: 'application/json',
        expected: 'empty_status',
      },
      {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        expected: 'non_json',
      },
      { status: 200, contentType: 'text/plain', expected: 'non_json' },
      { status: 200, contentType: null, expected: 'non_json' },
      { status: 200, headersMissing: true, expected: 'non_json' },
      { status: 200, headersThrow: true, expected: 'non_json' },
    ] as const;

    for (const tc of unreadCases) {
      const mock = makeMockResponse({
        ok: true,
        status: tc.status,
        contentType: 'contentType' in tc ? tc.contentType : undefined,
        headersMissing: 'headersMissing' in tc ? tc.headersMissing : false,
        headersThrow: 'headersThrow' in tc ? tc.headersThrow : false,
        jsonValue: { ok: true },
      });
      const result = await parseReviewRequestsJsonResponse(
        mock.response as unknown as ReviewRequestsResponseLike
      );
      assert.deepEqual(result, { ok: false, reason: tc.expected });
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    const badJson = makeMockResponse({
      ok: true,
      status: 200,
      jsonThrows: true,
    });
    assert.deepEqual(
      await parseReviewRequestsJsonResponse(
        badJson.response as unknown as ReviewRequestsResponseLike
      ),
      { ok: false, reason: 'invalid_json' }
    );
    assert.equal(badJson.getJsonCalls(), 1);
    assert.equal(badJson.getCancelCalls(), 1);

    for (const nonPlain of [
      null,
      [],
      'hello',
      123,
      true,
      Object.create({ ok: true }),
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: nonPlain,
      });
      assert.deepEqual(
        await parseReviewRequestsJsonResponse(
          mock.response as unknown as ReviewRequestsResponseLike
        ),
        { ok: false, reason: 'non_plain' }
      );
    }

    // Abort mid-res.json() cancels unread body immediately without hanging
    const controller = new AbortController();
    const stalled = makeMockResponse({
      ok: true,
      status: 200,
      onJson: () => new Promise(() => {}),
    });
    const pending = parseReviewRequestsJsonResponse(
      stalled.response as unknown as ReviewRequestsResponseLike,
      controller.signal
    );
    controller.abort();
    assert.deepEqual(await pending, { ok: false, reason: 'aborted' });
    assert.equal(stalled.getCancelCalls(), 1);
  });
});

describe('submitReviewRequestWithAbort hardening (DOS/Rate#5189)', () => {
  const samplePayload = {
    requested_title: 'Breville Barista Express BES870',
    bounty_rate: 0,
  } as const;

  it('succeeds on valid 201 JSON envelope and unlocks ref afterwards', async () => {
    const refs = {
      isSubmittingRef: { current: false },
      submitAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    const mock = makeMockResponse({
      ok: true,
      status: 201,
      jsonValue: {
        ok: true,
        request: VALID_REQUEST_ITEM,
        watching: true,
      },
    });
    let started = 0;
    let finished = 0;
    let created: ReviewRequestItem | null = null;

    const outcome = await submitReviewRequestWithAbort(
      samplePayload,
      refs,
      {
        onStart: () => {
          started += 1;
        },
        onSuccess: ({ request }) => {
          created = request;
        },
        onFinish: () => {
          finished += 1;
        },
      },
      (async () => mock.response) as typeof fetch
    );

    assert.equal(outcome.kind, 'success');
    assert.deepEqual(created, VALID_REQUEST_ITEM);
    assert.equal(started, 1);
    assert.equal(finished, 1);
    assert.equal(refs.isSubmittingRef.current, false);
    assert.equal(refs.submitAbortRef.current, null);
    assert.equal(mock.getCancelCalls(), 0);
  });

  it('prevents double-submit races via synchronous isSubmittingRef lock', async () => {
    const refs = {
      isSubmittingRef: { current: false },
      submitAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let fetchCalls = 0;
    let resolveFetch!: (res: Response) => void;
    const fakeFetch = (() => {
      fetchCalls += 1;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    let startCalls = 0;
    let finishCalls = 0;
    const p1 = submitReviewRequestWithAbort(
      samplePayload,
      refs,
      {
        onStart: () => {
          startCalls += 1;
        },
        onFinish: () => {
          finishCalls += 1;
        },
      },
      fakeFetch
    );
    const p2 = submitReviewRequestWithAbort(
      samplePayload,
      refs,
      {
        onStart: () => {
          startCalls += 1;
        },
        onFinish: () => {
          finishCalls += 1;
        },
      },
      fakeFetch
    );

    assert.deepEqual(await p2, { kind: 'locked' });
    assert.equal(fetchCalls, 1);
    assert.equal(startCalls, 1);
    assert.equal(finishCalls, 0);

    const mock = makeMockResponse({
      ok: true,
      status: 201,
      jsonValue: {
        ok: true,
        request: VALID_REQUEST_ITEM,
        watching: false,
      },
    });
    resolveFetch(mock.response);
    const out1 = await p1;
    assert.equal(out1.kind, 'success');
    assert.equal(finishCalls, 1);
    assert.equal(refs.isSubmittingRef.current, false);
  });

  it('cancels unread bodies on 401/429/503, 204/205, and 200 text/html proxy pages', async () => {
    const statusCases = [
      { status: 401, ok: false, errorKey: 'errorSignInRequired' },
      { status: 429, ok: false, errorKey: 'errorRateLimited' },
      { status: 503, ok: false, errorKey: 'errorMigrationPending' },
      { status: 204, ok: true, errorKey: 'errorSubmitFailed' },
      { status: 205, ok: true, errorKey: 'errorSubmitFailed' },
      {
        status: 200,
        ok: true,
        contentType: 'text/html; charset=utf-8',
        errorKey: 'errorSubmitFailed',
      },
    ] as const;

    for (const tc of statusCases) {
      const refs = {
        isSubmittingRef: { current: false },
        submitAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: tc.ok,
        status: tc.status,
        contentType: 'contentType' in tc ? tc.contentType : 'application/json',
        jsonValue: { ok: true, request: VALID_REQUEST_ITEM },
      });
      let successCalled = false;
      const out = await submitReviewRequestWithAbort(
        samplePayload,
        refs,
        {
          onSuccess: () => {
            successCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, { kind: 'error', errorKey: tc.errorKey });
      assert.equal(successCalled, false);
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }
  });

  it('fails closed on malformed request envelopes, throwing getters, and sanitizes server errors', async () => {
    const throwingOk = {
      get ok() {
        throw new Error('boom');
      },
      request: VALID_REQUEST_ITEM,
    };
    const throwingRequest = {
      ok: true,
      get request() {
        throw new Error('boom');
      },
    };

    const malformedBodies: unknown[] = [
      [],
      'not-an-object',
      Object.create({ ok: true, request: VALID_REQUEST_ITEM }),
      throwingOk,
      throwingRequest,
      { ok: false },
      { ok: true, request: null },
      { ok: true, request: { ...VALID_REQUEST_ITEM, id: '' } },
      {
        ok: true,
        request: { ...VALID_REQUEST_ITEM, watcher_count: Number.NaN },
      },
      { ok: true, request: { ...VALID_REQUEST_ITEM, watcher_count: -1 } },
      { ok: true, request: { ...VALID_REQUEST_ITEM, status: 'bogus' } },
    ];

    for (const jsonValue of malformedBodies) {
      const refs = {
        isSubmittingRef: { current: false },
        submitAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: true,
        status: 201,
        jsonValue,
      });
      let successCalled = false;
      const out = await submitReviewRequestWithAbort(
        samplePayload,
        refs,
        {
          onSuccess: () => {
            successCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(out.kind, 'error');
      assert.equal(out.errorKey, 'errorSubmitFailed');
      assert.equal(successCalled, false);
    }

    // 403 ANONYMOUS_NOT_ALLOWED maps to sign-in required
    {
      const refs = {
        isSubmittingRef: { current: false },
        submitAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: false,
        status: 403,
        jsonValue: { ok: false, code: 'ANONYMOUS_NOT_ALLOWED' },
      });
      const out = await submitReviewRequestWithAbort(
        samplePayload,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, {
        kind: 'error',
        errorKey: 'errorSignInRequired',
      });
    }

    // 400 with dirty server error sanitizes control/bidi/lone surrogates
    {
      const refs = {
        isSubmittingRef: { current: false },
        submitAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: false,
        status: 400,
        jsonValue: {
          ok: false,
          error: '\u202EInvalid\nlink\u0000\uD800provided',
        },
      });
      const out = await submitReviewRequestWithAbort(
        samplePayload,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
        serverMessage: 'Invalid link provided',
      });
    }
  });

  it('aborts on unmount without calling state setters and cancels late unread body', async () => {
    const refs = {
      isSubmittingRef: { current: false },
      submitAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let resolveFetch!: (res: Response) => void;
    let successCalled = false;
    let errorCalled = false;
    let finishCalled = false;

    const p = submitReviewRequestWithAbort(
      samplePayload,
      refs,
      {
        onSuccess: () => {
          successCalled = true;
        },
        onError: () => {
          errorCalled = true;
        },
        onFinish: () => {
          finishCalled = true;
        },
      },
      (() =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })) as typeof fetch
    );

    // Simulate unmount cleanup while fetch is in-flight
    refs.mountedRef.current = false;
    refs.submitAbortRef.current?.abort();
    refs.submitAbortRef.current = null;
    refs.isSubmittingRef.current = false;

    const lateMock = makeMockResponse({
      ok: true,
      status: 201,
      jsonValue: { ok: true, request: VALID_REQUEST_ITEM, watching: true },
    });
    resolveFetch(lateMock.response);

    const out = await p;
    assert.deepEqual(out, { kind: 'aborted' });
    assert.equal(lateMock.getJsonCalls(), 0);
    assert.equal(lateMock.getCancelCalls(), 1);
    assert.equal(successCalled, false);
    assert.equal(errorCalled, false);
    assert.equal(finishCalled, false);
  });
});

describe('toggleReviewRequestWatchWithAbort hardening (DOS/Rate#5189)', () => {
  const reqId = VALID_REQUEST_ITEM.id;

  it('requires strict boolean watching and finite non-negative integer watcher_count', async () => {
    // Valid boolean watching + valid integer watcher_count
    {
      const refs = {
        watchingBusyRef: { current: null as string | null },
        watchAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: { ok: true, watching: true, watcher_count: 12 },
      });
      const out = await toggleReviewRequestWatchWithAbort(
        reqId,
        true,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, {
        kind: 'success',
        requestId: reqId,
        watching: true,
        watcherCount: 12,
      });
    }

    // Invalid watcher_count values are ignored (watcherCount: undefined) instead of corrupting state
    for (const badCount of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      2.5,
      '12',
      null,
      undefined,
    ]) {
      const refs = {
        watchingBusyRef: { current: null as string | null },
        watchAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: { ok: true, watching: false, watcher_count: badCount },
      });
      const out = await toggleReviewRequestWatchWithAbort(
        reqId,
        false,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, {
        kind: 'success',
        requestId: reqId,
        watching: false,
        watcherCount: undefined,
      });
    }

    // Missing or non-boolean watching MUST fail closed (never Boolean(...))
    const inheritedWatching = Object.create({ ok: true, watching: true });
    const throwingWatching = {
      ok: true,
      get watching() {
        throw new Error('boom');
      },
    };
    for (const badBody of [
      { ok: true },
      { ok: true, watching: null },
      { ok: true, watching: 'true' },
      { ok: true, watching: 1 },
      { ok: true, watching: 0 },
      { ok: false, watching: true },
      inheritedWatching,
      throwingWatching,
    ]) {
      const refs = {
        watchingBusyRef: { current: null as string | null },
        watchAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: badBody,
      });
      let successCalled = false;
      const out = await toggleReviewRequestWatchWithAbort(
        reqId,
        true,
        refs,
        {
          onSuccess: () => {
            successCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(out.kind, 'error');
      assert.equal(out.errorKey, 'errorWatchFailed');
      assert.equal(successCalled, false);
    }
  });

  it('blocks rapid double-click watch toggles via synchronous watchingBusyRef lock', async () => {
    const refs = {
      watchingBusyRef: { current: null as string | null },
      watchAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let fetchCalls = 0;
    let resolveFetch!: (res: Response) => void;
    const fakeFetch = (() => {
      fetchCalls += 1;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const p1 = toggleReviewRequestWatchWithAbort(
      reqId,
      true,
      refs,
      {},
      fakeFetch
    );
    const p2 = toggleReviewRequestWatchWithAbort(
      reqId,
      true,
      refs,
      {},
      fakeFetch
    );

    assert.deepEqual(await p2, { kind: 'locked' });
    assert.equal(fetchCalls, 1);

    const mock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true, watching: true, watcher_count: 5 },
    });
    resolveFetch(mock.response);
    assert.deepEqual(await p1, {
      kind: 'success',
      requestId: reqId,
      watching: true,
      watcherCount: 5,
    });
    assert.equal(refs.watchingBusyRef.current, null);
  });

  it('rejects 204/205, 200 text/html, and 401/429/503 while canceling unread bodies and honoring unmount abort', async () => {
    for (const tc of [
      {
        status: 204,
        ok: true,
        errorKey: 'errorWatchFailed',
        clearWatched: undefined,
      },
      {
        status: 205,
        ok: true,
        errorKey: 'errorWatchFailed',
        clearWatched: undefined,
      },
      {
        status: 200,
        ok: true,
        contentType: 'text/html',
        errorKey: 'errorWatchFailed',
        clearWatched: undefined,
      },
      {
        status: 401,
        ok: false,
        errorKey: 'errorSignInRequired',
        clearWatched: true,
      },
      {
        status: 429,
        ok: false,
        errorKey: 'errorRateLimited',
        clearWatched: undefined,
      },
      {
        status: 503,
        ok: false,
        errorKey: 'errorMigrationPending',
        clearWatched: undefined,
      },
    ] as const) {
      const refs = {
        watchingBusyRef: { current: null as string | null },
        watchAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const mock = makeMockResponse({
        ok: tc.ok,
        status: tc.status,
        contentType: 'contentType' in tc ? tc.contentType : 'application/json',
        jsonValue: { ok: true, watching: true, watcher_count: 1 },
      });
      const out = await toggleReviewRequestWatchWithAbort(
        reqId,
        true,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.equal(out.kind, 'error');
      assert.equal(out.errorKey, tc.errorKey);
      assert.equal(out.clearWatched, tc.clearWatched);
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Abort mid-res.json() on unmount never invokes callbacks
    const refs = {
      watchingBusyRef: { current: null as string | null },
      watchAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let successCalled = false;
    let errorCalled = false;
    let finishCalled = false;
    const stalledMock = makeMockResponse({
      ok: true,
      status: 200,
      onJson: () => new Promise(() => {}),
    });

    const p = toggleReviewRequestWatchWithAbort(
      reqId,
      true,
      refs,
      {
        onSuccess: () => {
          successCalled = true;
        },
        onError: () => {
          errorCalled = true;
        },
        onFinish: () => {
          finishCalled = true;
        },
      },
      (async () => stalledMock.response) as typeof fetch
    );

    await Promise.resolve();
    await Promise.resolve();
    refs.mountedRef.current = false;
    refs.watchAbortRef.current?.abort();
    refs.watchAbortRef.current = null;
    refs.watchingBusyRef.current = null;

    assert.deepEqual(await p, { kind: 'aborted' });
    assert.equal(stalledMock.getCancelCalls(), 1);
    assert.equal(successCalled, false);
    assert.equal(errorCalled, false);
    assert.equal(finishCalled, false);
  });
});

describe('fetchReviewRequestsWithAbort & fetchWatchedRequestIdsWithAbort hardening (DOS/Rate#5189)', () => {
  it('fetchReviewRequestsWithAbort rejects 204/205, text/html, non-plain payloads, and invalid total_open_count', async () => {
    for (const tc of [
      { status: 204, contentType: 'application/json' },
      { status: 205, contentType: 'application/json' },
      { status: 200, contentType: 'text/html; charset=utf-8' },
      { status: 200, contentType: null },
    ]) {
      const abortRef = { current: null as AbortController | null };
      const mock = makeMockResponse({
        ok: true,
        status: tc.status,
        contentType: tc.contentType,
        jsonValue: {
          ok: true,
          requests: [VALID_REQUEST_ITEM],
          total_open_count: 1,
        },
      });
      let successCalled = false;
      const outcome = await fetchReviewRequestsWithAbort(
        'hot',
        abortRef,
        {
          isCurrent: () => true,
          onSuccess: () => {
            successCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(outcome, 'error');
      assert.equal(successCalled, false);
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Prototype-inherited ok or non-plain payload fails closed
    for (const badPayload of [
      [],
      'html',
      Object.create({ ok: true, requests: [VALID_REQUEST_ITEM] }),
      {
        get ok() {
          throw new Error('boom');
        },
        requests: [VALID_REQUEST_ITEM],
      },
      {
        ok: true,
        requests: [
          { id: '', requested_title: 'Bad', watcher_count: 0, status: 'open' },
        ],
      },
    ]) {
      const abortRef = { current: null as AbortController | null };
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: badPayload,
      });
      let successCalled = false;
      const outcome = await fetchReviewRequestsWithAbort(
        'newest',
        abortRef,
        {
          isCurrent: () => true,
          onSuccess: () => {
            successCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(outcome, 'error');
      assert.equal(successCalled, false);
    }

    // total_open_count only applied for finite non-negative integers
    for (const [rawTotal, expected] of [
      [0, 0],
      [-0, 0],
      [42, 42],
      [-1, undefined],
      [3.5, undefined],
      [Number.NaN, undefined],
      [Number.POSITIVE_INFINITY, undefined],
      ['42', undefined],
    ] as const) {
      const abortRef = { current: null as AbortController | null };
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: {
          ok: true,
          requests: [VALID_REQUEST_ITEM],
          total_open_count: rawTotal,
        },
      });
      let receivedCount: number | undefined = -999;
      const outcome = await fetchReviewRequestsWithAbort(
        'bounty',
        abortRef,
        {
          isCurrent: () => true,
          onSuccess: (res) => {
            receivedCount = res.totalOpenCount;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(outcome, 'applied');
      assert.equal(receivedCount, expected);
    }
  });

  it('fetchWatchedRequestIdsWithAbort rejects 204/205, text/html, non-plain envelopes, and cancels unread bodies', async () => {
    for (const tc of [
      { status: 204, contentType: 'application/json' },
      { status: 205, contentType: 'application/json' },
      { status: 200, contentType: 'text/html' },
      { status: 200, contentType: null },
    ]) {
      const controller = new AbortController();
      const mock = makeMockResponse({
        ok: true,
        status: tc.status,
        contentType: tc.contentType,
        jsonValue: { ok: true, watched_ids: [VALID_REQUEST_ITEM.id] },
      });
      let failedCalled = false;
      let readyCalled = false;
      const outcome = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {
            readyCalled = true;
          },
          onFailed: () => {
            failedCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(outcome, 'failed');
      assert.equal(readyCalled, false);
      assert.equal(failedCalled, true);
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Inherited / throwing / non-plain envelope fails closed
    for (const badBody of [
      [],
      Object.create({ ok: true, watched_ids: [VALID_REQUEST_ITEM.id] }),
      {
        get ok() {
          throw new Error('boom');
        },
        watched_ids: [VALID_REQUEST_ITEM.id],
      },
      { ok: true, watched_ids: 'not-array' },
    ]) {
      const controller = new AbortController();
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: badBody,
      });
      let failedCalled = false;
      const outcome = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {},
          onFailed: () => {
            failedCalled = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(outcome, 'failed');
      assert.equal(failedCalled, true);
    }
  });

  it('enforces source-level wiring of locks, unmount abort cleanup, and zero Boolean(body.watching) coercion', () => {
    const src = readFileSync(clientPath, 'utf8');
    assert.ok(src.includes('isSubmittingRef'));
    assert.ok(src.includes('watchingBusyRef'));
    assert.ok(src.includes('submitAbortRef'));
    assert.ok(src.includes('watchAbortRef'));
    assert.ok(src.includes('mountedRef'));
    assert.equal(
      /Boolean\(\s*body\.watching\s*\)/.test(src),
      false,
      'ReviewRequestsClient must never coerce body.watching with Boolean(...)'
    );
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
