import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  executeAdminReviewModeration,
  executeAdminReviewsQueueFetch,
  hasAcceptableAdminReviewsJsonContentType,
  isReviewModerationNotConfiguredResponse,
  parseAdminCommunityReview,
  parseAdminReviewsMutationResponse,
  parseAdminReviewsQueueResponse,
  sanitizeModerationErrorMessage,
  type AdminCommunityReview,
  type AdminReviewsQueueNotice,
  type AdminReviewsResponseLike,
  type ReviewStatusFilter,
} from '../ReviewModerationConsole';

const testDir = dirname(fileURLToPath(import.meta.url));
const reviewConsolePath = join(testDir, '..', 'ReviewModerationConsole.tsx');

const MESSAGES = {
  unauthorizedError: 'Invalid or expired moderation secret.',
  notConfiguredError:
    'Moderation secret is not configured on the server (503).',
  staleNotice: 'Review changed concurrently.',
  genericError: 'Could not complete review moderation right now.',
  approvedNotice: 'Review approved and rating aggregates refreshed.',
  rejectedNotice: 'Review rejected and excluded from rating.',
} as const;

function makeValidReviewPayload(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    product_id: 'prod-1',
    master_product_id: 'master-1',
    item_id: null,
    target_title: 'Sony WH-1000XM5',
    target_slug: 'sony-wh-1000xm5',
    author_name: 'Minh Quan',
    rating_star: 5,
    rating_exact: 4.8,
    comment: 'Solid noise cancellation and battery life.',
    writer_verdict: 'Worth it',
    variation: 'Black',
    writer_pros: ['Great ANC'],
    writer_cons: ['Warm earcups'],
    writer_criterion_points: {
      battery: { pros: ['30h'], cons: [] },
    },
    created_at: '2026-12-26T00:00:00.000Z',
    edited_at: null,
    helpfulness_weight: 1,
    generation: 2,
    input_hash: 'sha256-abc123',
    verdict: 'unanalyzed',
    flag_category: null,
    include_in_rating: false,
    reason: null,
    detector: 'community-rules',
    detector_version: 'v1',
    analyzed_at: null,
    ...overrides,
  };
}

function makeMockResponse(options: {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  omitHeaders?: boolean;
  headers?: AdminReviewsResponseLike['headers'];
  jsonValue?: unknown;
  jsonImpl?: () => Promise<unknown>;
  cancelImpl?: () => unknown;
}) {
  let jsonCalls = 0;
  let cancelCalls = 0;

  let headers: AdminReviewsResponseLike['headers'];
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

  const response: AdminReviewsResponseLike = {
    ok:
      options.ok ??
      ((options.status ?? 200) >= 200 && (options.status ?? 200) < 300),
    status: options.status ?? 200,
    ...(headers !== undefined ? { headers } : {}),
    body: {
      cancel: () => {
        cancelCalls += 1;
        return options.cancelImpl ? options.cancelImpl() : Promise.resolve();
      },
    },
    json: async () => {
      jsonCalls += 1;
      if (options.jsonImpl) {
        return options.jsonImpl();
      }
      return options.jsonValue;
    },
  };

  return {
    response,
    getJsonCalls: () => jsonCalls,
    getCancelCalls: () => cancelCalls,
  };
}

describe('ReviewModerationConsole Wave 135 response envelope & content-type hardening', () => {
  test('validates JSON Content-Type strictly when headers are present while allowing omitted headers', () => {
    assert.equal(hasAcceptableAdminReviewsJsonContentType({}), true);
    assert.equal(
      hasAcceptableAdminReviewsJsonContentType({ headers: undefined }),
      true
    );
    assert.equal(
      hasAcceptableAdminReviewsJsonContentType({ headers: null }),
      true
    );

    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; CHARSET=UTF-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
      'application/ld+json; profile="https://example.org"',
    ]) {
      assert.equal(
        hasAcceptableAdminReviewsJsonContentType({
          headers: new Headers({ 'content-type': validCt }),
        }),
        true,
        `expected JSON content-type to pass: ${validCt}`
      );
    }

    for (const invalidCt of [
      null,
      '',
      '   ',
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      'application/+json',
      'text/foo+json',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      `application/json; pad=${'a'.repeat(600)}`,
    ]) {
      const headers =
        invalidCt === null ? new Headers() : { get: () => invalidCt };
      assert.equal(
        hasAcceptableAdminReviewsJsonContentType({ headers }),
        false,
        `expected non-JSON content-type to fail: ${String(invalidCt)}`
      );
    }

    // Throwing headers getter or throwing headers.get fails closed
    assert.equal(
      hasAcceptableAdminReviewsJsonContentType({
        get headers(): never {
          throw new Error('boom');
        },
      }),
      false
    );
    assert.equal(
      hasAcceptableAdminReviewsJsonContentType({
        headers: {
          get() {
            throw new Error('boom');
          },
        },
      }),
      false
    );
  });

  test('rejects HTTP 204 and 205 in both GET and PATCH parsers and cancels unread bodies without calling json()', async () => {
    for (const status of [204, 205]) {
      const getMock = makeMockResponse({
        ok: true,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { reviews: [] } },
      });
      const getOutcome = await parseAdminReviewsQueueResponse(
        getMock.response,
        MESSAGES
      );
      assert.deepEqual(getOutcome, {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });
      assert.equal(getMock.getJsonCalls(), 0);
      assert.equal(getMock.getCancelCalls(), 1);

      const patchMock = makeMockResponse({
        ok: true,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      const patchOutcome = await parseAdminReviewsMutationResponse(
        patchMock.response,
        MESSAGES
      );
      assert.deepEqual(patchOutcome, {
        kind: 'error',
        error: MESSAGES.genericError,
      });
      assert.equal(patchMock.getJsonCalls(), 0);
      assert.equal(patchMock.getCancelCalls(), 1);
    }
  });

  test('cancels unread bodies on 401, 409, and non-JSON Content-Type without calling json()', async () => {
    // GET 401
    const get401 = makeMockResponse({
      ok: false,
      status: 401,
      jsonValue: { ok: false },
    });
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(get401.response, MESSAGES),
      { kind: 'auth_locked', error: MESSAGES.unauthorizedError }
    );
    assert.equal(get401.getJsonCalls(), 0);
    assert.equal(get401.getCancelCalls(), 1);

    // PATCH 401
    const patch401 = makeMockResponse({
      ok: false,
      status: 401,
      jsonValue: { ok: false },
    });
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(patch401.response, MESSAGES),
      { kind: 'auth_locked', error: MESSAGES.unauthorizedError }
    );
    assert.equal(patch401.getJsonCalls(), 0);
    assert.equal(patch401.getCancelCalls(), 1);

    // PATCH 409
    const patch409 = makeMockResponse({
      ok: false,
      status: 409,
      jsonValue: { ok: false, code: 'STALE_MODERATION_STATE' },
    });
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(patch409.response, MESSAGES),
      { kind: 'stale', message: MESSAGES.staleNotice }
    );
    assert.equal(patch409.getJsonCalls(), 0);
    assert.equal(patch409.getCancelCalls(), 1);

    // Non-JSON Content-Type (200 HTML, 503 HTML, missing Content-Type on Headers)
    for (const tc of [
      { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
      { ok: false, status: 503, contentType: 'text/html' },
      { ok: true, status: 200, contentType: null },
    ]) {
      const getNonJson = makeMockResponse({
        ...tc,
        jsonValue: { ok: true, data: { reviews: [] } },
      });
      const getRes = await parseAdminReviewsQueueResponse(
        getNonJson.response,
        MESSAGES
      );
      assert.deepEqual(getRes, {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });
      assert.equal(getNonJson.getJsonCalls(), 0);
      assert.equal(getNonJson.getCancelCalls(), 1);

      const patchNonJson = makeMockResponse({
        ...tc,
        jsonValue: { ok: true },
      });
      const patchRes = await parseAdminReviewsMutationResponse(
        patchNonJson.response,
        MESSAGES
      );
      assert.deepEqual(patchRes, {
        kind: 'error',
        error: MESSAGES.genericError,
      });
      assert.equal(patchNonJson.getJsonCalls(), 0);
      assert.equal(patchNonJson.getCancelCalls(), 1);
    }
  });

  test('preserves 503 MODERATION_NOT_CONFIGURED JSON handling and backward-compatible mocks omitting headers/body', async () => {
    const legacyQueueMock: Pick<Response, 'ok' | 'status' | 'json'> = {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: { reviews: [makeValidReviewPayload()] },
      }),
    };
    const queueRes = await parseAdminReviewsQueueResponse(
      legacyQueueMock,
      MESSAGES
    );
    assert.equal(queueRes.kind, 'ok');
    if (queueRes.kind === 'ok') {
      assert.equal(queueRes.reviews.length, 1);
      assert.equal(
        queueRes.reviews[0]?.id,
        '11111111-1111-4111-8111-111111111111'
      );
    }

    const legacyMutationMock: Pick<Response, 'ok' | 'status' | 'json'> = {
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    };
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(legacyMutationMock, MESSAGES),
      { kind: 'ok' }
    );

    const notConfigured503 = new Response(
      JSON.stringify({
        ok: false,
        code: 'MODERATION_NOT_CONFIGURED',
        error: 'Not configured',
      }),
      { status: 503, headers: { 'Content-Type': 'application/problem+json' } }
    );
    assert.equal(
      isReviewModerationNotConfiguredResponse(503, 'MODERATION_NOT_CONFIGURED'),
      true
    );
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(notConfigured503, MESSAGES),
      { kind: 'auth_locked', error: MESSAGES.notConfiguredError }
    );
  });

  test('rejects non-2xx statuses even when mock sets ok: true and body has ok: true', async () => {
    for (const status of [0, 199, 302, 400, 500, 503]) {
      const getMock = makeMockResponse({
        ok: true,
        status,
        jsonValue: { ok: true, data: { reviews: [] } },
      });
      const getRes = await parseAdminReviewsQueueResponse(
        getMock.response,
        MESSAGES
      );
      assert.equal(getRes.kind, 'queue_error');

      const patchMock = makeMockResponse({
        ok: true,
        status,
        jsonValue: { ok: true },
      });
      const patchRes = await parseAdminReviewsMutationResponse(
        patchMock.response,
        MESSAGES
      );
      assert.equal(patchRes.kind, 'error');
    }
  });

  test('fails closed with queue_error (never empty reviews) when 200 { ok: true } omits data or has non-array data.reviews', async () => {
    const badPayloads: readonly unknown[] = [
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: {} },
      { ok: true, data: { reviews: null } },
      { ok: true, data: { reviews: 'not-an-array' } },
      { ok: true, data: { reviews: { 0: makeValidReviewPayload() } } },
    ];

    for (const payload of badPayloads) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: payload,
      });
      const outcome = await parseAdminReviewsQueueResponse(
        mock.response,
        MESSAGES
      );
      assert.deepEqual(outcome, {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });
    }

    // Genuine empty queue still succeeds
    const genuineEmpty = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true, data: { reviews: [] } },
    });
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(genuineEmpty.response, MESSAGES),
      { kind: 'ok', reviews: [] }
    );
  });

  test('fails closed on non-plain envelopes, inherited props, and throwing getters', async () => {
    const throwingOk = {};
    Object.defineProperty(throwingOk, 'ok', {
      enumerable: true,
      get() {
        throw new Error('throwing ok getter');
      },
    });

    const throwingData = { ok: true };
    Object.defineProperty(throwingData, 'data', {
      enumerable: true,
      get() {
        throw new Error('throwing data getter');
      },
    });

    const inheritedEnvelope = Object.create({
      ok: true,
      data: { reviews: [makeValidReviewPayload()] },
    });

    const revocable = Proxy.revocable({ ok: true, data: { reviews: [] } }, {});
    revocable.revoke();

    for (const badBody of [
      null,
      'ok',
      123,
      [],
      new Date(),
      throwingOk,
      inheritedEnvelope,
      revocable.proxy,
    ]) {
      const getMock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: badBody,
      });
      const getOutcome = await parseAdminReviewsQueueResponse(
        getMock.response,
        MESSAGES
      );
      assert.equal(getOutcome.kind, 'queue_error');

      const patchMock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: badBody,
      });
      const patchOutcome = await parseAdminReviewsMutationResponse(
        patchMock.response,
        MESSAGES
      );
      assert.equal(patchOutcome.kind, 'error');
    }

    // Throwing data getter fails closed for queue response
    const throwingDataMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: throwingData,
    });
    assert.equal(
      (
        await parseAdminReviewsQueueResponse(
          throwingDataMock.response,
          MESSAGES
        )
      ).kind,
      'queue_error'
    );

    // Inherited code on 503 must NOT trigger auth_locked
    const inheritedCode = Object.create({
      code: 'MODERATION_NOT_CONFIGURED',
    });
    const mock503 = makeMockResponse({
      ok: false,
      status: 503,
      jsonValue: inheritedCode,
    });
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(mock503.response, MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
  });

  test('filters and validates individual review entries against malformed required fields and throwing getters', async () => {
    const throwingId = makeValidReviewPayload();
    Object.defineProperty(throwingId, 'id', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });

    const validEntry = makeValidReviewPayload({
      id: 'rev-valid-1',
      generation: 3,
      input_hash: 'hash-valid-1',
      writer_pros: ['Good battery', 123, null],
      writer_criterion_points: JSON.parse(
        '{"battery":{"pros":["Long"],"cons":["Slow charge"]},"__proto__":{"pros":["Polluted"]},"badShape":"ignored"}'
      ),
    });

    const inheritedEntry = Object.create(
      makeValidReviewPayload({ id: 'rev-inherited' })
    );

    const mock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: {
          reviews: [
            validEntry,
            null,
            'string',
            [],
            inheritedEntry,
            throwingId,
            makeValidReviewPayload({ id: '' }),
            makeValidReviewPayload({ id: '   ' }),
            makeValidReviewPayload({ id: '__proto__' }),
            makeValidReviewPayload({ id: 'constructor' }),
            makeValidReviewPayload({ generation: 0 }),
            makeValidReviewPayload({ generation: -1 }),
            makeValidReviewPayload({ generation: 1.5 }),
            makeValidReviewPayload({ generation: Number.NaN }),
            makeValidReviewPayload({ generation: Number.MAX_SAFE_INTEGER + 1 }),
            makeValidReviewPayload({ generation: '1' }),
            makeValidReviewPayload({ input_hash: '' }),
            makeValidReviewPayload({ input_hash: '   ' }),
            makeValidReviewPayload({ input_hash: null }),
          ],
        },
      },
    });

    const outcome = await parseAdminReviewsQueueResponse(
      mock.response,
      MESSAGES
    );
    assert.equal(outcome.kind, 'ok');
    if (outcome.kind === 'ok') {
      assert.equal(outcome.reviews.length, 1);
      const only = outcome.reviews[0]!;
      assert.equal(only.id, 'rev-valid-1');
      assert.equal(only.generation, 3);
      assert.equal(only.input_hash, 'hash-valid-1');
      assert.deepEqual(only.writer_pros, ['Good battery']);
      assert.deepEqual(Object.keys(only.writer_criterion_points ?? {}), [
        'battery',
      ]);
    }

    // Direct helper check for safe defaults on malformed optional fields
    const sanitized = parseAdminCommunityReview({
      id: '  rev-2  ',
      generation: 1,
      input_hash: '  hash-2  ',
      rating_star: 'not-a-number',
      include_in_rating: 'true',
      writer_pros: 'not-an-array',
    });
    assert.ok(sanitized);
    assert.equal(sanitized.id, 'rev-2');
    assert.equal(sanitized.input_hash, 'hash-2');
    assert.equal(sanitized.author_name, 'Rate User');
    assert.equal(sanitized.rating_star, 0);
    assert.equal(sanitized.include_in_rating, false);
    assert.deepEqual(sanitized.writer_pros, []);
  });

  test('sanitizes server error messages and falls back to genericError when empty or non-string', async () => {
    assert.equal(
      sanitizeModerationErrorMessage('Rate\x00\uD800\u202E limit\nexceeded\t!'),
      'Rate limit exceeded !'
    );
    assert.equal(sanitizeModerationErrorMessage('\x00\r\n\uD800\u202E'), null);
    assert.equal(sanitizeModerationErrorMessage(12345), null);
    assert.equal(sanitizeModerationErrorMessage({ message: 'bad' }), null);

    const longMessage = 'A'.repeat(400);
    assert.equal(sanitizeModerationErrorMessage(longMessage)?.length, 240);

    const dirtyErrorMock = makeMockResponse({
      ok: false,
      status: 500,
      jsonValue: {
        ok: false,
        error: 'DB\x00\uD800\u202E timeout\nplease retry',
      },
    });
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(dirtyErrorMock.response, MESSAGES),
      { kind: 'queue_error', error: 'DB timeout please retry' }
    );

    const controlOnlyMock = makeMockResponse({
      ok: false,
      status: 500,
      jsonValue: { ok: false, error: '\x00\x07\uD800' },
    });
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(
        controlOnlyMock.response,
        MESSAGES
      ),
      { kind: 'error', error: MESSAGES.genericError }
    );
  });

  test('aborts stalled res.json() cleanly and cancels unread body when AbortSignal fires', async () => {
    const controller = new AbortController();
    const stalledMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonImpl: () => new Promise(() => {}),
    });

    const promise = parseAdminReviewsQueueResponse(
      stalledMock.response,
      MESSAGES,
      controller.signal
    );
    controller.abort();
    const outcome = await promise;
    assert.deepEqual(outcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(stalledMock.getCancelCalls(), 1);
  });
});

describe('ReviewModerationConsole Wave 135 fetchReviews & handleModerate race guards', () => {
  test('executeAdminReviewsQueueFetch cancels unread body when superseded (reqSeq mismatch) or unmounted before parsing', async () => {
    const refs = {
      requestSeqRef: { current: 0 },
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 0 },
    };

    let resolveFirst!: (res: Response) => void;
    let resolveSecond!: (res: Response) => void;
    let callIdx = 0;

    const firstMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: { reviews: [makeValidReviewPayload({ id: 'stale-review' })] },
      },
    });
    const secondMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: { reviews: [makeValidReviewPayload({ id: 'fresh-review' })] },
      },
    });

    const fetchImpl = (async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return await new Promise<Response>((r) => {
          resolveFirst = r;
        });
      }
      return await new Promise<Response>((r) => {
        resolveSecond = r;
      });
    }) as unknown as typeof fetch;

    const appliedReviews: (readonly AdminCommunityReview[])[] = [];
    let loading = false;

    const callbacks = {
      setLoading: (v: boolean) => {
        loading = v;
      },
      setQueueLoadError: () => {},
      setReviews: (r: readonly AdminCommunityReview[]) => {
        appliedReviews.push(r);
      },
      setNotice: () => {},
    };

    const p1 = executeAdminReviewsQueueFetch({
      filter: 'pending',
      secret: 'secret-1',
      messages: MESSAGES,
      refs,
      callbacks,
      fetchImpl,
    });
    const firstController = refs.abortRef.current;
    assert.ok(firstController);

    const p2 = executeAdminReviewsQueueFetch({
      filter: 'approved',
      secret: 'secret-1',
      messages: MESSAGES,
      refs,
      callbacks,
      fetchImpl,
    });
    assert.equal(firstController.signal.aborted, true);

    // Resolve stale first response after second request started
    resolveFirst(firstMock.response as unknown as Response);
    await p1;
    assert.equal(firstMock.getCancelCalls(), 1);
    assert.equal(firstMock.getJsonCalls(), 0);
    assert.equal(loading, true);

    // Resolve fresh second response
    resolveSecond(secondMock.response as unknown as Response);
    await p2;
    assert.equal(loading, false);
    assert.equal(appliedReviews.length, 1);
    assert.equal(appliedReviews[0]?.[0]?.id, 'fresh-review');

    // Unmount before response resolves cancels body and suppresses all callbacks
    let resolveUnmounted!: (res: Response) => void;
    const unmountedMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: { reviews: [makeValidReviewPayload({ id: 'unmounted' })] },
      },
    });
    let postUnmountCalls = 0;
    const p3 = executeAdminReviewsQueueFetch({
      filter: 'pending',
      secret: 'secret-1',
      messages: MESSAGES,
      refs,
      callbacks: {
        setLoading: () => {
          if (!refs.mountedRef.current) postUnmountCalls += 1;
        },
        setQueueLoadError: () => {
          if (!refs.mountedRef.current) postUnmountCalls += 1;
        },
        setReviews: () => {
          if (!refs.mountedRef.current) postUnmountCalls += 1;
        },
        setNotice: () => {
          if (!refs.mountedRef.current) postUnmountCalls += 1;
        },
        onAuthLocked: () => {
          postUnmountCalls += 1;
        },
        onCountChange: () => {
          postUnmountCalls += 1;
        },
      },
      fetchImpl: (async () =>
        await new Promise<Response>((r) => {
          resolveUnmounted = r;
        })) as unknown as typeof fetch,
    });
    refs.mountedRef.current = false;
    resolveUnmounted(unmountedMock.response as unknown as Response);
    await p3;
    assert.equal(unmountedMock.getCancelCalls(), 1);
    assert.equal(unmountedMock.getJsonCalls(), 0);
    assert.equal(postUnmountCalls, 0);
  });

  test('executeAdminReviewModeration enforces synchronous moderatingRef double-submit lock', async () => {
    const refs = {
      moderatingRef: { current: false },
      mutationAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 0 },
      statusFilterRef: { current: 'pending' as ReviewStatusFilter },
    };

    const review = {
      id: '11111111-1111-4111-8111-111111111111',
      generation: 1,
      input_hash: 'hash-1',
    };

    let fetchCalls = 0;
    let resolvePatch!: (res: Response) => void;
    const patchMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true },
    });

    const fetchImpl = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCalls += 1;
      assert.equal(init?.method, 'PATCH');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal instanceof AbortSignal);
      return await new Promise<Response>((r) => {
        resolvePatch = r;
      });
    }) as unknown as typeof fetch;

    const busyHistory: (string | null)[] = [];
    const notices: (AdminReviewsQueueNotice | null)[] = [];
    const refreshedFilters: ReviewStatusFilter[] = [];

    const callbacks = {
      setBusyId: (id: string | null) => {
        busyHistory.push(id);
      },
      setNotice: (
        next:
          | AdminReviewsQueueNotice
          | null
          | ((
              prev: AdminReviewsQueueNotice | null
            ) => AdminReviewsQueueNotice | null)
      ) => {
        if (typeof next !== 'function') {
          notices.push(next);
        }
      },
      refreshQueue: async (filter: ReviewStatusFilter) => {
        refreshedFilters.push(filter);
      },
    };

    const firstPromise = executeAdminReviewModeration({
      review,
      action: 'approve',
      secret: 'secret-1',
      messages: MESSAGES,
      refs,
      callbacks,
      fetchImpl,
    });
    assert.equal(refs.moderatingRef.current, true);

    // Rapid second click must be rejected synchronously without issuing another fetch
    const secondOutcome = await executeAdminReviewModeration({
      review,
      action: 'reject',
      flagCategory: 'seeding_fake',
      secret: 'secret-1',
      messages: MESSAGES,
      refs,
      callbacks,
      fetchImpl,
    });
    assert.equal(secondOutcome, 'locked');
    assert.equal(fetchCalls, 1);

    resolvePatch(patchMock.response as unknown as Response);
    const firstOutcome = await firstPromise;
    assert.equal(firstOutcome, 'done');
    assert.equal(refs.moderatingRef.current, false);
    assert.equal(refs.mutationAbortRef.current, null);
    assert.deepEqual(busyHistory, [review.id, null]);
    assert.deepEqual(refreshedFilters, ['pending']);
    assert.deepEqual(notices.at(-1), {
      kind: 'success',
      message: MESSAGES.approvedNotice,
    });
  });

  test('executeAdminReviewModeration guards post-await callbacks and lock ownership across secret epoch changes and unmount', async () => {
    const refs = {
      moderatingRef: { current: false },
      mutationAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 1 },
      statusFilterRef: { current: 'pending' as ReviewStatusFilter },
    };

    const reviewA = {
      id: 'rev-a',
      generation: 1,
      input_hash: 'hash-a',
    };
    const reviewB = {
      id: 'rev-b',
      generation: 2,
      input_hash: 'hash-b',
    };

    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;
    let callCount = 0;

    const mockA401 = makeMockResponse({
      ok: false,
      status: 401,
      jsonValue: { ok: false },
    });
    const mockBOk = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true },
    });

    const fetchImpl = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return await new Promise<Response>((r) => {
          resolveA = r;
        });
      }
      return await new Promise<Response>((r) => {
        resolveB = r;
      });
    }) as unknown as typeof fetch;

    let authLockedCalls = 0;
    let refreshCalls = 0;
    const busyEvents: string[] = [];
    const noticeEvents: (AdminReviewsQueueNotice | null)[] = [];

    const callbacksA = {
      setBusyId: (id: string | null) => {
        busyEvents.push(`A:${String(id)}`);
      },
      setNotice: (
        next:
          | AdminReviewsQueueNotice
          | null
          | ((
              prev: AdminReviewsQueueNotice | null
            ) => AdminReviewsQueueNotice | null)
      ) => {
        if (typeof next !== 'function') noticeEvents.push(next);
      },
      onAuthLocked: () => {
        authLockedCalls += 1;
      },
      refreshQueue: async () => {
        refreshCalls += 1;
      },
    };

    // Start submission A under secret epoch 1
    const promiseA = executeAdminReviewModeration({
      review: reviewA,
      action: 'approve',
      secret: 'secret-old',
      messages: MESSAGES,
      refs,
      callbacks: callbacksA,
      fetchImpl,
    });
    const controllerA = refs.mutationAbortRef.current;
    assert.ok(controllerA);

    // Simulate secret change: bump epoch, abort old controller, release lock
    refs.secretEpochRef.current += 1;
    refs.mutationAbortRef.current?.abort();
    refs.mutationAbortRef.current = null;
    refs.moderatingRef.current = false;
    assert.equal(controllerA.signal.aborted, true);

    // Start submission B under new secret epoch 2
    const promiseB = executeAdminReviewModeration({
      review: reviewB,
      action: 'reject',
      flagCategory: 'review_bombing',
      secret: 'secret-new',
      messages: MESSAGES,
      refs,
      callbacks: {
        setBusyId: (id: string | null) => {
          busyEvents.push(`B:${String(id)}`);
        },
        setNotice: (
          next:
            | AdminReviewsQueueNotice
            | null
            | ((
                prev: AdminReviewsQueueNotice | null
              ) => AdminReviewsQueueNotice | null)
        ) => {
          if (typeof next !== 'function') noticeEvents.push(next);
        },
        onAuthLocked: () => {
          authLockedCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
      fetchImpl,
    });
    const controllerB = refs.mutationAbortRef.current;
    assert.ok(controllerB);

    // Stale submission A resolves with 401: must cancel unread body, suppress onAuthLocked/setBusyId,
    // and NOT release B's moderatingRef or mutationAbortRef!
    resolveA(mockA401.response as unknown as Response);
    const outcomeA = await promiseA;
    assert.equal(outcomeA, 'aborted');
    assert.equal(mockA401.getCancelCalls(), 1);
    assert.equal(authLockedCalls, 0);
    assert.equal(refs.moderatingRef.current, true);
    assert.equal(refs.mutationAbortRef.current, controllerB);
    assert.deepEqual(busyEvents, ['A:rev-a', 'B:rev-b']);

    // Now B resolves cleanly
    resolveB(mockBOk.response as unknown as Response);
    const outcomeB = await promiseB;
    assert.equal(outcomeB, 'done');
    assert.equal(refs.moderatingRef.current, false);
    assert.equal(refs.mutationAbortRef.current, null);
    assert.equal(refreshCalls, 1);
    assert.deepEqual(busyEvents, ['A:rev-a', 'B:rev-b', 'B:null']);
    assert.deepEqual(noticeEvents.at(-1), {
      kind: 'success',
      message: MESSAGES.rejectedNotice,
    });
  });

  test('ReviewModerationConsole.tsx wires all Wave 135 guards and satisfies Wave 126 hygiene invariants', () => {
    const src = readFileSync(reviewConsolePath, 'utf8');
    for (const token of [
      'cancelUnreadResponseBody',
      'isPlainRecord',
      'readSafeOwnProp',
      'safeIsArray',
      'stripLoneSurrogates',
      'CONTROL_CHARS_RE',
      'mountedRef',
      'secretEpochRef',
      'moderatingRef',
      'mutationAbortRef',
    ]) {
      assert.ok(
        src.includes(token),
        `expected ReviewModerationConsole.tsx to include ${token}`
      );
    }
    assert.doesNotMatch(src, /\bif\s*\(\s*res\.status\s*===\s*503\s*\)/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
    const fetchMatches = [...src.matchAll(/\bfetch\s*\(/g)];
    assert.equal(fetchMatches.length, 2);
    for (const match of fetchMatches) {
      const slice = src.slice(match.index ?? 0, (match.index ?? 0) + 320);
      assert.match(slice, /redirect:\s*'error'/);
      assert.match(slice, /cache:\s*'no-store'/);
    }
  });
});
