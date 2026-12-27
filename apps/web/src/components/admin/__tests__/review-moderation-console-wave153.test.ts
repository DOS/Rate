import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ADMIN_REVIEWS_MUTATION_TIMEOUT_MS,
  ADMIN_REVIEWS_QUEUE_TIMEOUT_MS,
  MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES,
  MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES,
  executeAdminReviewModeration,
  executeAdminReviewsQueueFetch,
  parseAdminReviewsMutationResponse,
  parseAdminReviewsQueueResponse,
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

const SAMPLE_REVIEW = {
  id: '11111111-1111-4111-8111-111111111111',
  generation: 2,
  input_hash: 'sha256-wave153',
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
    input_hash: 'sha256-wave153',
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

function createStalledStreamResponse(options?: {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly onCancel?: () => void;
}): Response {
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      options?.onCancel?.();
    },
  });
  return new Response(stream, {
    status: options?.status ?? 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...options?.headers,
    },
  });
}

function makeQueueHarness() {
  const refs = {
    requestSeqRef: { current: 0 },
    abortRef: { current: null as AbortController | null },
    mountedRef: { current: true },
    secretEpochRef: { current: 0 },
  };
  const loadingHistory: boolean[] = [];
  const loadErrorHistory: (string | null)[] = [];
  const reviewsHistory: (readonly AdminCommunityReview[])[] = [];
  const countHistory: (number | null)[] = [];
  const authLockedHistory: string[] = [];
  let currentNotice: AdminReviewsQueueNotice | null = null;
  const noticeHistory: (AdminReviewsQueueNotice | null)[] = [];

  const callbacks = {
    setLoading: (value: boolean) => {
      loadingHistory.push(value);
    },
    setQueueLoadError: (value: string | null) => {
      loadErrorHistory.push(value);
    },
    setReviews: (reviews: readonly AdminCommunityReview[]) => {
      reviewsHistory.push(reviews);
    },
    setNotice: (
      next:
        | AdminReviewsQueueNotice
        | null
        | ((
            prev: AdminReviewsQueueNotice | null
          ) => AdminReviewsQueueNotice | null)
    ) => {
      currentNotice = typeof next === 'function' ? next(currentNotice) : next;
      noticeHistory.push(currentNotice);
    },
    onAuthLocked: (message: string) => {
      authLockedHistory.push(message);
    },
    onCountChange: (count: number | null) => {
      countHistory.push(count);
    },
  };

  return {
    refs,
    callbacks,
    loadingHistory,
    loadErrorHistory,
    reviewsHistory,
    countHistory,
    authLockedHistory,
    noticeHistory,
    getNotice: () => currentNotice,
  };
}

function makeMutationHarness(options?: {
  readonly refreshQueue?: (filter: ReviewStatusFilter) => Promise<void>;
}) {
  const refs = {
    moderatingRef: { current: false },
    mutationAbortRef: { current: null as AbortController | null },
    mountedRef: { current: true },
    secretEpochRef: { current: 0 },
    statusFilterRef: { current: 'pending' as ReviewStatusFilter },
  };
  const busyHistory: (string | null)[] = [];
  const authLockedHistory: string[] = [];
  const refreshCalls: ReviewStatusFilter[] = [];
  let currentNotice: AdminReviewsQueueNotice | null = null;
  const noticeHistory: (AdminReviewsQueueNotice | null)[] = [];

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
      currentNotice = typeof next === 'function' ? next(currentNotice) : next;
      noticeHistory.push(currentNotice);
    },
    onAuthLocked: (message: string) => {
      authLockedHistory.push(message);
    },
    refreshQueue: async (filter: ReviewStatusFilter) => {
      refreshCalls.push(filter);
      if (options?.refreshQueue) {
        await options.refreshQueue(filter);
      }
    },
  };

  return {
    refs,
    callbacks,
    busyHistory,
    authLockedHistory,
    refreshCalls,
    noticeHistory,
    getNotice: () => currentNotice,
  };
}

function buildExactByteJsonEnvelope(
  prefix: string,
  suffix: string,
  targetBytes: number
): string {
  const overhead = new TextEncoder().encode(prefix + suffix).byteLength;
  assert.ok(targetBytes >= overhead);
  return `${prefix}${'a'.repeat(targetBytes - overhead)}${suffix}`;
}

describe('ReviewModerationConsole Wave 153 bounded UTF-8 JSON & __proto__ hardening (DOS/Rate#5441)', () => {
  test('enforces 2 MiB UTF-8 byte cap on queue GET (fitting 50 near-limit multi-byte reviews) and 64 KiB UTF-8 byte cap on mutation PATCH, cancelling oversized streams', async () => {
    assert.equal(MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES, 2 * 1024 * 1024);
    assert.equal(MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES, 64 * 1024);
    assert.equal(ADMIN_REVIEWS_QUEUE_TIMEOUT_MS, 15_000);
    assert.equal(ADMIN_REVIEWS_MUTATION_TIMEOUT_MS, 15_000);

    // 1. Queue GET: 50 near-limit multi-byte Vietnamese reviews (> 512 KiB, <= 2 MiB) parse cleanly as ok
    const largeVietnameseComment =
      'Đánh giá thực tế chi tiết sau thời gian sử dụng liên tục mỗi ngày. '.repeat(
        45
      );
    const largePointLine =
      'Trải nghiệm thực tế rất ổn định, hoàn thiện chắc chắn và hiệu năng mượt mà trong tầm giá hiện tại.';
    const fiftyNearLimitReviews = Array.from({ length: 50 }, (_, idx) =>
      makeValidReviewPayload({
        id: `rev-large-${idx + 1}`,
        comment: largeVietnameseComment,
        writer_verdict:
          'Chất lượng tổng thể vượt mong đợi so với phân khúc giá hiện tại. '.repeat(
            4
          ),
        writer_pros: Array.from(
          { length: 10 },
          (_, pIdx) => `Ưu điểm ${pIdx + 1}: ${largePointLine}`
        ),
        writer_cons: Array.from(
          { length: 10 },
          (_, cIdx) => `Nhược điểm ${cIdx + 1}: ${largePointLine}`
        ),
        writer_criterion_points: {
          battery: {
            pros: Array.from(
              { length: 6 },
              (_, i) => `Pin tốt ${i + 1}: ${largePointLine}`
            ),
            cons: Array.from(
              { length: 6 },
              (_, i) => `Sạc chậm ${i + 1}: ${largePointLine}`
            ),
          },
          display: {
            pros: Array.from(
              { length: 6 },
              (_, i) => `Màn đẹp ${i + 1}: ${largePointLine}`
            ),
            cons: Array.from(
              { length: 6 },
              (_, i) => `Phản chiếu ${i + 1}: ${largePointLine}`
            ),
          },
          audio: {
            pros: Array.from(
              { length: 6 },
              (_, i) => `Âm thanh ${i + 1}: ${largePointLine}`
            ),
            cons: Array.from(
              { length: 6 },
              (_, i) => `Bass nhẹ ${i + 1}: ${largePointLine}`
            ),
          },
        },
      })
    );
    const fiftyReviewsPayload = JSON.stringify({
      ok: true,
      data: { reviews: fiftyNearLimitReviews },
    });
    const fiftyReviewsBytes = new TextEncoder().encode(
      fiftyReviewsPayload
    ).byteLength;
    assert.ok(
      fiftyReviewsBytes > 512 * 1024 &&
        fiftyReviewsBytes <= MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES,
      `expected 50 near-limit multi-byte reviews (${fiftyReviewsBytes} bytes) to exceed 512 KiB yet stay within 2 MiB`
    );
    const fiftyReviewsOutcome = await parseAdminReviewsQueueResponse(
      new Response(fiftyReviewsPayload, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
      MESSAGES
    );
    assert.equal(fiftyReviewsOutcome.kind, 'ok');
    if (fiftyReviewsOutcome.kind === 'ok') {
      assert.equal(fiftyReviewsOutcome.reviews.length, 50);
    }

    // 2. Queue GET: exact 2 MiB passes; > 2 MiB fails and cancels stream
    const queuePrefix = '{"ok":true,"data":{"reviews":[]},"pad":"';
    const queueSuffix = '"}';
    const exactQueueJson = buildExactByteJsonEnvelope(
      queuePrefix,
      queueSuffix,
      MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES
    );
    assert.equal(
      new TextEncoder().encode(exactQueueJson).byteLength,
      MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES
    );

    const exactQueueOutcome = await parseAdminReviewsQueueResponse(
      new Response(exactQueueJson, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
      MESSAGES
    );
    assert.deepEqual(exactQueueOutcome, { kind: 'ok', reviews: [] });

    let queueStreamCancelled = false;
    let queueChunksPulled = 0;
    const queueChunk = new Uint8Array(256 * 1024).fill(97);
    const oversizedQueueStream = createStreamingResponse({
      chunks: Array.from({ length: 10 }, () => queueChunk),
      onPull: () => {
        queueChunksPulled += 1;
      },
      onCancel: () => {
        queueStreamCancelled = true;
      },
    });
    const oversizedQueueOutcome = await parseAdminReviewsQueueResponse(
      oversizedQueueStream,
      MESSAGES
    );
    assert.deepEqual(oversizedQueueOutcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(queueStreamCancelled, true);
    assert.ok(
      queueChunksPulled < 10,
      'must stop pulling chunks once byte limit is exceeded'
    );

    // 3. Multi-byte UTF-8 overflow where UTF-16 length < cap but UTF-8 byte length > cap
    // Each Vietnamese character 'ệ' is 1 UTF-16 code unit but 3 UTF-8 bytes.
    const multiByteQueuePayload = `{"ok":true,"data":{"reviews":[]},"pad":"${'ệ'.repeat(720_000)}"}`;
    assert.ok(
      multiByteQueuePayload.length < MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES
    );
    assert.ok(
      new TextEncoder().encode(multiByteQueuePayload).byteLength >
        MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES
    );
    const multiByteQueueRes = await parseAdminReviewsQueueResponse(
      new Response(multiByteQueuePayload, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
      MESSAGES
    );
    assert.deepEqual(multiByteQueueRes, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });

    // 3. Mutation PATCH: exact 64 KiB passes; 64 KiB + 1 byte and multi-byte UTF-8 overflow fail
    const mutPrefix = '{"ok":true,"pad":"';
    const mutSuffix = '"}';
    const exactMutJson = buildExactByteJsonEnvelope(
      mutPrefix,
      mutSuffix,
      MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES
    );
    assert.equal(
      new TextEncoder().encode(exactMutJson).byteLength,
      MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES
    );
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(
        new Response(exactMutJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
        MESSAGES
      ),
      { kind: 'ok' }
    );

    let mutStreamCancelled = false;
    const mutOversizedStream = createStreamingResponse({
      chunks: [
        new Uint8Array(32 * 1024).fill(97),
        new Uint8Array(32 * 1024).fill(97),
        new Uint8Array(1024).fill(97),
      ],
      onCancel: () => {
        mutStreamCancelled = true;
      },
    });
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(mutOversizedStream, MESSAGES),
      { kind: 'error', error: MESSAGES.genericError }
    );
    assert.equal(mutStreamCancelled, true);

    const multiByteMutPayload = `{"ok":true,"pad":"${'ệ'.repeat(24_000)}"}`;
    assert.ok(
      multiByteMutPayload.length < MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES
    );
    assert.ok(
      new TextEncoder().encode(multiByteMutPayload).byteLength >
        MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES
    );
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(
        new Response(multiByteMutPayload, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }),
        MESSAGES
      ),
      { kind: 'error', error: MESSAGES.genericError }
    );

    // 4. Fallback text() path (body: null and body: { cancel }) enforces UTF-8 byte cap
    let textCancelCalls = 0;
    const oversizedTextMock: AdminReviewsResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          textCancelCalls += 1;
          return Promise.resolve();
        },
      },
      text: async () => multiByteMutPayload,
      json: async () => ({ ok: true }),
    };
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(oversizedTextMock, MESSAGES),
      { kind: 'error', error: MESSAGES.genericError }
    );
    assert.equal(textCancelCalls, 1);

    const nullBodyTextMock: AdminReviewsResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: async () => multiByteMutPayload,
      json: async () => ({ ok: true }),
    };
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(nullBodyTextMock, MESSAGES),
      { kind: 'error', error: MESSAGES.genericError }
    );
  });

  test('rejects oversized or malformed declared Content-Length before reading stream and cancels unread body', async () => {
    for (const badContentLength of [
      String(MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES + 1),
      '-1',
      '100, 100',
      'not-a-number',
    ]) {
      let pulled = false;
      let cancelled = false;
      const res = createStreamingResponse({
        chunks: [new TextEncoder().encode('{"ok":true}')],
        headers: { 'Content-Length': badContentLength },
        onPull: () => {
          pulled = true;
        },
        onCancel: () => {
          cancelled = true;
        },
      });
      assert.deepEqual(
        await parseAdminReviewsMutationResponse(res, MESSAGES),
        { kind: 'error', error: MESSAGES.genericError },
        `expected Content-Length=${badContentLength} to fail`
      );
      assert.equal(pulled, false);
      assert.equal(cancelled, true);
    }

    // Control-char Content-Length via custom headers mock fails closed and cancels body
    let ctrlCancelled = false;
    let ctrlJsonCalled = false;
    const ctrlContentLengthMock: AdminReviewsResponseLike = {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/json'
            : name.toLowerCase() === 'content-length'
              ? '12\r\nX-Test: 1'
              : null,
      },
      body: {
        cancel: () => {
          ctrlCancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => {
        ctrlJsonCalled = true;
        return { ok: true };
      },
    };
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(ctrlContentLengthMock, MESSAGES),
      { kind: 'error', error: MESSAGES.genericError }
    );
    assert.equal(ctrlCancelled, true);
    assert.equal(ctrlJsonCalled, false);

    let queuePulled = false;
    let queueCancelled = false;
    const oversizedQueueCl = createStreamingResponse({
      chunks: [new TextEncoder().encode('{"ok":true,"data":{"reviews":[]}}')],
      headers: {
        'Content-Length': String(MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES + 1),
      },
      onPull: () => {
        queuePulled = true;
      },
      onCancel: () => {
        queueCancelled = true;
      },
    });
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(oversizedQueueCl, MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
    assert.equal(queuePulled, false);
    assert.equal(queueCancelled, true);
  });

  test('rejects own __proto__ properties in queue GET, mutation PATCH, 503 auth payloads, and individual reviews', async () => {
    // Top-level own __proto__ on queue GET
    const protoQueueRes = new Response(
      '{"ok":true,"data":{"reviews":[]},"__proto__":{"polluted":true}}',
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(protoQueueRes, MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );

    // Nested data own __proto__ on queue GET
    const protoDataRes = new Response(
      '{"ok":true,"data":{"reviews":[],"__proto__":{"polluted":true}}}',
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(protoDataRes, MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );

    // Individual review with own __proto__ is dropped while valid sibling passes
    const validReviewJson = JSON.stringify(
      makeValidReviewPayload({ id: 'rev-clean' })
    );
    const protoReviewJson = JSON.stringify(
      makeValidReviewPayload({ id: 'rev-proto' })
    ).replace(/\}$/, ',"__proto__":{"polluted":true}}');
    const mixedReviewsRes = new Response(
      `{"ok":true,"data":{"reviews":[${protoReviewJson},${validReviewJson}]}}`,
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    const mixedOutcome = await parseAdminReviewsQueueResponse(
      mixedReviewsRes,
      MESSAGES
    );
    assert.equal(mixedOutcome.kind, 'ok');
    if (mixedOutcome.kind === 'ok') {
      assert.deepEqual(
        mixedOutcome.reviews.map((r) => r.id),
        ['rev-clean']
      );
    }

    // Top-level own __proto__ on mutation PATCH
    const protoMutRes = new Response(
      '{"ok":true,"__proto__":{"polluted":true}}',
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(protoMutRes, MESSAGES),
      { kind: 'error', error: MESSAGES.genericError }
    );

    // 503 MODERATION_NOT_CONFIGURED with own __proto__ must fail closed as error, NOT auth_locked
    const proto503Res = new Response(
      '{"ok":false,"code":"MODERATION_NOT_CONFIGURED","__proto__":{"polluted":true}}',
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(proto503Res, MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
  });

  test('guards hostile AbortSignal addEventListener/removeEventListener/aborted with try/catch without throwing', async () => {
    const throwingAddSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('hostile addEventListener');
      },
      removeEventListener() {
        throw new Error('hostile removeEventListener');
      },
    } as unknown as AbortSignal;

    const queueRes1 = new Response(
      JSON.stringify({ ok: true, data: { reviews: [] } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminReviewsQueueResponse(
        queueRes1,
        MESSAGES,
        throwingAddSignal
      ),
      { kind: 'ok', reviews: [] }
    );

    const throwingRemoveSignal = {
      aborted: false,
      addEventListener() {
        // succeeds
      },
      removeEventListener() {
        throw new Error('hostile removeEventListener');
      },
    } as unknown as AbortSignal;

    const mutRes1 = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(
        mutRes1,
        MESSAGES,
        throwingRemoveSignal
      ),
      { kind: 'ok' }
    );

    // Throwing signal.aborted getter fails closed and cancels unread body
    let abortedGetterCancelCalls = 0;
    const throwingAbortedSignal = {
      get aborted(): boolean {
        throw new Error('hostile aborted getter');
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal;

    const resForHostileAborted = createStreamingResponse({
      chunks: [new TextEncoder().encode('{"ok":true}')],
      onCancel: () => {
        abortedGetterCancelCalls += 1;
      },
    });
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(
        resForHostileAborted,
        MESSAGES,
        throwingAbortedSignal
      ),
      { kind: 'error', error: MESSAGES.genericError }
    );
    assert.equal(abortedGetterCancelCalls, 1);

    // Hostile signal on fallback json() mock still resolves safely without throwing
    const fallbackJsonMock: AdminReviewsResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true }),
    };
    assert.deepEqual(
      await parseAdminReviewsMutationResponse(
        fallbackJsonMock,
        MESSAGES,
        throwingRemoveSignal
      ),
      { kind: 'ok' }
    );
  });

  test('reads res.status, res.ok, and res.type safely inside try/catch and aborts cleanly when signal aborts mid-read', async () => {
    // 1. Throwing res.status, res.ok, and res.type cancel unread body and fail closed
    for (const field of ['status', 'ok', 'type'] as const) {
      let cancelCalls = 0;
      const hostileRes: AdminReviewsResponseLike = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            cancelCalls += 1;
            return Promise.resolve();
          },
        },
        json: async () => ({ ok: true, data: { reviews: [] } }),
      };
      Object.defineProperty(hostileRes, field, {
        get() {
          throw new Error(`hostile ${field}`);
        },
      });

      assert.deepEqual(
        await parseAdminReviewsQueueResponse(hostileRes, MESSAGES),
        { kind: 'queue_error', error: MESSAGES.genericError }
      );
      assert.equal(cancelCalls, 1);

      cancelCalls = 0;
      assert.deepEqual(
        await parseAdminReviewsMutationResponse(hostileRes, MESSAGES),
        { kind: 'error', error: MESSAGES.genericError }
      );
      assert.equal(cancelCalls, 1);
    }

    // 2. Opaque response type or invalid/out-of-range status cancels unread body without reading
    for (const badMeta of [
      { ok: false, status: 0, type: 'opaque' },
      { ok: true, status: 99 },
      { ok: false, status: 600 },
      { ok: false, status: Number.NaN },
      { ok: true, status: 200.5 },
      { ok: false, status: 200 },
      { ok: true, status: 500 },
      { ok: true, status: 200, type: 'opaque' },
    ]) {
      let cancelCalls = 0;
      let jsonCalled = false;
      const badRes: AdminReviewsResponseLike = {
        ok: badMeta.ok,
        status: badMeta.status,
        ...(badMeta.type !== undefined ? { type: badMeta.type } : {}),
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            cancelCalls += 1;
            return Promise.resolve();
          },
        },
        json: async () => {
          jsonCalled = true;
          return { ok: true, data: { reviews: [] } };
        },
      };
      assert.deepEqual(await parseAdminReviewsQueueResponse(badRes, MESSAGES), {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });
      assert.equal(cancelCalls, 1);
      assert.equal(jsonCalled, false);
    }

    // 3. Mid-read abort inside res.status getter returning 401/409 must NOT return auth_locked/stale
    const queueAbortController = new AbortController();
    let queueMidReadCancel = 0;
    const midRead401: AdminReviewsResponseLike = {
      ok: false,
      get status() {
        queueAbortController.abort();
        return 401;
      },
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          queueMidReadCancel += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: false }),
    };
    const midReadQueueOutcome = await parseAdminReviewsQueueResponse(
      midRead401,
      MESSAGES,
      queueAbortController.signal
    );
    assert.deepEqual(midReadQueueOutcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(queueMidReadCancel, 1);

    const mutAbortController = new AbortController();
    let mutMidReadCancel = 0;
    const midRead409: AdminReviewsResponseLike = {
      ok: false,
      get status() {
        mutAbortController.abort();
        return 409;
      },
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          mutMidReadCancel += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: false }),
    };
    const midReadMutOutcome = await parseAdminReviewsMutationResponse(
      midRead409,
      MESSAGES,
      mutAbortController.signal
    );
    assert.deepEqual(midReadMutOutcome, {
      kind: 'error',
      error: MESSAGES.genericError,
    });
    assert.equal(mutMidReadCancel, 1);

    // 4. Mid-read abort inside res.status during executeAdminReviewModeration exits as 'aborted' silently
    const mutHarness = makeMutationHarness();
    let execMidReadCancel = 0;
    const execOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: mutHarness.refs,
      callbacks: mutHarness.callbacks,
      fetchImpl: (async () => ({
        ok: false,
        get status() {
          mutHarness.refs.mutationAbortRef.current?.abort();
          return 401;
        },
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            execMidReadCancel += 1;
            return Promise.resolve();
          },
        },
        json: async () => ({ ok: false }),
      })) as unknown as typeof fetch,
    });
    assert.equal(execOutcome, 'aborted');
    assert.equal(execMidReadCancel, 1);
    assert.deepEqual(mutHarness.authLockedHistory, []);
    assert.equal(mutHarness.getNotice(), null);
    assert.equal(mutHarness.refs.moderatingRef.current, false);
    assert.equal(mutHarness.refs.mutationAbortRef.current, null);
    assert.deepEqual(mutHarness.busyHistory, [SAMPLE_REVIEW.id, null]);
  });
});

describe('ReviewModerationConsole Wave 153 timeouts, unsolicited AbortError, and post-commit refresh isolation', () => {
  test('executeAdminReviewsQueueFetch times out cleanly across signal-aware fetch, hung fetch, and stalled response streams', async () => {
    // 1. Signal-aware fetch rejects with AbortError when linked timeout fires
    const h1 = makeQueueHarness();
    let receivedSignal: AbortSignal | null | undefined;
    await executeAdminReviewsQueueFetch({
      filter: 'pending',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: h1.refs,
      callbacks: h1.callbacks,
      timeoutMs: 25,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        receivedSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('Timed out', 'AbortError'));
            },
            { once: true }
          );
        });
      }) as unknown as typeof fetch,
    });
    assert.ok(receivedSignal instanceof AbortSignal);
    assert.equal(receivedSignal.aborted, true);
    assert.equal(h1.refs.abortRef.current, null);
    assert.deepEqual(h1.loadingHistory, [true, false]);
    assert.equal(h1.loadErrorHistory.at(-1), MESSAGES.genericError);
    assert.deepEqual(h1.reviewsHistory, [[]]);
    assert.deepEqual(h1.countHistory, [null]);
    assert.deepEqual(h1.getNotice(), {
      kind: 'error',
      message: MESSAGES.genericError,
    });

    // 2. Hung fetch that ignores signal settles on timeout and cancels late response body
    const h2 = makeQueueHarness();
    let resolveLate!: (res: Response) => void;
    let lateCancelled = false;
    await executeAdminReviewsQueueFetch({
      filter: 'pending',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: h2.refs,
      callbacks: h2.callbacks,
      timeoutMs: 25,
      fetchImpl: (async () =>
        await new Promise<Response>((resolve) => {
          resolveLate = resolve;
        })) as unknown as typeof fetch,
    });
    assert.equal(h2.loadErrorHistory.at(-1), MESSAGES.genericError);
    assert.deepEqual(h2.loadingHistory, [true, false]);
    assert.equal(h2.refs.abortRef.current, null);

    // Late response arrives after timeout: must cancel its unread body cleanly
    const lateResponse = createStreamingResponse({
      chunks: [new TextEncoder().encode('{"ok":true,"data":{"reviews":[]}}')],
      onCancel: () => {
        lateCancelled = true;
      },
    });
    resolveLate(lateResponse);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateCancelled, true);

    // 3. Stalled streaming body read times out, cancels reader, and surfaces queueLoadError
    const h3 = makeQueueHarness();
    let stalledCancelled = false;
    await executeAdminReviewsQueueFetch({
      filter: 'approved',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: h3.refs,
      callbacks: h3.callbacks,
      timeoutMs: 30,
      fetchImpl: (async () =>
        createStalledStreamResponse({
          onCancel: () => {
            stalledCancelled = true;
          },
        })) as unknown as typeof fetch,
    });
    assert.equal(stalledCancelled, true);
    assert.equal(h3.loadErrorHistory.at(-1), MESSAGES.genericError);
    assert.deepEqual(h3.loadingHistory, [true, false]);
    assert.deepEqual(h3.countHistory, []);
    assert.equal(h3.refs.abortRef.current, null);
  });

  test('executeAdminReviewModeration times out cleanly across signal-aware fetch, hung fetch, and stalled streams, releasing lock and busyId', async () => {
    // 1. Signal-aware PATCH rejects with AbortError on timeout
    const h1 = makeMutationHarness();
    const out1 = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: h1.refs,
      callbacks: h1.callbacks,
      timeoutMs: 25,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('Timed out', 'AbortError'));
            },
            { once: true }
          );
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(out1, 'done');
    assert.equal(h1.refs.moderatingRef.current, false);
    assert.equal(h1.refs.mutationAbortRef.current, null);
    assert.deepEqual(h1.busyHistory, [SAMPLE_REVIEW.id, null]);
    assert.deepEqual(h1.getNotice(), {
      kind: 'error',
      message: MESSAGES.genericError,
    });
    assert.deepEqual(h1.refreshCalls, ['pending']);

    // 2. Hung PATCH that ignores signal settles on timeout, refreshes queue, and cancels late response
    const h2 = makeMutationHarness();
    let resolveLatePatch!: (res: Response) => void;
    let latePatchCancelled = false;
    const out2 = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'reject',
      flagCategory: 'seeding_fake',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: h2.refs,
      callbacks: h2.callbacks,
      timeoutMs: 25,
      fetchImpl: (async () =>
        await new Promise<Response>((resolve) => {
          resolveLatePatch = resolve;
        })) as unknown as typeof fetch,
    });
    assert.equal(out2, 'done');
    assert.equal(h2.refs.moderatingRef.current, false);
    assert.equal(h2.refs.mutationAbortRef.current, null);
    assert.deepEqual(h2.busyHistory, [SAMPLE_REVIEW.id, null]);
    assert.deepEqual(h2.refreshCalls, ['pending']);
    assert.deepEqual(h2.getNotice(), {
      kind: 'error',
      message: MESSAGES.genericError,
    });

    resolveLatePatch(
      createStreamingResponse({
        chunks: [new TextEncoder().encode('{"ok":true}')],
        onCancel: () => {
          latePatchCancelled = true;
        },
      })
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(latePatchCancelled, true);

    // 3. Stalled streaming PATCH body read times out, cancels stream, refreshes queue, and releases lock
    const h3 = makeMutationHarness();
    let stalledPatchCancelled = false;
    const out3 = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: h3.refs,
      callbacks: h3.callbacks,
      timeoutMs: 30,
      fetchImpl: (async () =>
        createStalledStreamResponse({
          onCancel: () => {
            stalledPatchCancelled = true;
          },
        })) as unknown as typeof fetch,
    });
    assert.equal(out3, 'done');
    assert.equal(stalledPatchCancelled, true);
    assert.equal(h3.refs.moderatingRef.current, false);
    assert.equal(h3.refs.mutationAbortRef.current, null);
    assert.deepEqual(h3.busyHistory, [SAMPLE_REVIEW.id, null]);
    assert.deepEqual(h3.refreshCalls, ['pending']);
    assert.deepEqual(h3.getNotice(), {
      kind: 'error',
      message: MESSAGES.genericError,
    });
  });

  test('separates unsolicited AbortError from genuine caller/stale abort across queue GET and mutation PATCH', async () => {
    // 1. Unsolicited AbortError on queue GET surfaces queueLoadError and releases loading
    for (const unsolicitedErr of [
      new DOMException('Server reset stream', 'AbortError'),
      Object.assign(new Error('Synthetic abort'), { name: 'AbortError' }),
    ]) {
      const h = makeQueueHarness();
      await executeAdminReviewsQueueFetch({
        filter: 'pending',
        secret: 'sec-1',
        messages: MESSAGES,
        refs: h.refs,
        callbacks: h.callbacks,
        timeoutMs: 5_000,
        fetchImpl: (async (
          _url: string | URL | Request,
          init?: RequestInit
        ) => {
          assert.equal(init?.signal?.aborted, false);
          throw unsolicitedErr;
        }) as unknown as typeof fetch,
      });
      assert.equal(h.loadErrorHistory.at(-1), MESSAGES.genericError);
      assert.deepEqual(h.reviewsHistory, [[]]);
      assert.deepEqual(h.countHistory, [null]);
      assert.deepEqual(h.loadingHistory, [true, false]);
      assert.deepEqual(h.getNotice(), {
        kind: 'error',
        message: MESSAGES.genericError,
      });
      assert.equal(h.refs.abortRef.current, null);
    }

    // 2. Genuine caller abort (filter switch / unmount / manual abort) exits silently
    const hCaller = makeQueueHarness();
    let linkedSignal: AbortSignal | null | undefined;
    const callerPromise = executeAdminReviewsQueueFetch({
      filter: 'pending',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: hCaller.refs,
      callbacks: hCaller.callbacks,
      timeoutMs: 5_000,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        linkedSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Caller aborted', 'AbortError')),
            { once: true }
          );
        });
      }) as unknown as typeof fetch,
    });
    hCaller.refs.abortRef.current?.abort();
    await callerPromise;
    assert.equal(linkedSignal?.aborted, true);
    assert.deepEqual(hCaller.loadErrorHistory, [null]);
    assert.deepEqual(hCaller.reviewsHistory, []);
    assert.deepEqual(hCaller.countHistory, []);
    assert.equal(hCaller.getNotice(), null);

    // 3. Unsolicited AbortError on mutation PATCH surfaces error notice and releases moderatingRef/busyId
    for (const unsolicitedErr of [
      new DOMException('Transport aborted', 'AbortError'),
      Object.assign(new Error('Synthetic abort'), { name: 'AbortError' }),
    ]) {
      const hm = makeMutationHarness();
      const outcome = await executeAdminReviewModeration({
        review: SAMPLE_REVIEW,
        action: 'approve',
        secret: 'sec-1',
        messages: MESSAGES,
        refs: hm.refs,
        callbacks: hm.callbacks,
        timeoutMs: 5_000,
        fetchImpl: (async (
          _url: string | URL | Request,
          init?: RequestInit
        ) => {
          assert.equal(init?.signal?.aborted, false);
          throw unsolicitedErr;
        }) as unknown as typeof fetch,
      });
      assert.equal(outcome, 'done');
      assert.equal(hm.refs.moderatingRef.current, false);
      assert.equal(hm.refs.mutationAbortRef.current, null);
      assert.deepEqual(hm.busyHistory, [SAMPLE_REVIEW.id, null]);
      assert.deepEqual(hm.getNotice(), {
        kind: 'error',
        message: MESSAGES.genericError,
      });
    }

    // 4. Genuine caller abort on mutation PATCH exits silently with 'aborted'
    const hmCaller = makeMutationHarness();
    let linkedMutSignal: AbortSignal | null | undefined;
    const mutCallerPromise = executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'reject',
      flagCategory: 'review_bombing',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: hmCaller.refs,
      callbacks: hmCaller.callbacks,
      timeoutMs: 5_000,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        linkedMutSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Caller aborted', 'AbortError')),
            { once: true }
          );
        });
      }) as unknown as typeof fetch,
    });
    hmCaller.refs.mutationAbortRef.current?.abort();
    const mutCallerOutcome = await mutCallerPromise;
    assert.equal(mutCallerOutcome, 'aborted');
    assert.equal(linkedMutSignal?.aborted, true);
    assert.equal(hmCaller.getNotice(), null);
    assert.equal(hmCaller.refs.moderatingRef.current, false);
    assert.deepEqual(hmCaller.busyHistory, [SAMPLE_REVIEW.id, null]);
  });

  test('isolates post-commit callbacks.refreshQueue rejections/throws so committed approvedNotice, rejectedNotice, and staleNotice are never overwritten', async () => {
    // 1. Approve commit + async refreshQueue rejection preserves approvedNotice
    const approveHarness = makeMutationHarness({
      refreshQueue: async () => {
        throw new Error('Refresh network failure');
      },
    });
    const approveOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: approveHarness.refs,
      callbacks: approveHarness.callbacks,
      timeoutMs: 50,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    assert.equal(approveOutcome, 'done');
    assert.deepEqual(approveHarness.refreshCalls, ['pending']);
    assert.deepEqual(approveHarness.getNotice(), {
      kind: 'success',
      message: MESSAGES.approvedNotice,
    });
    assert.equal(approveHarness.refs.moderatingRef.current, false);
    assert.equal(approveHarness.refs.mutationAbortRef.current, null);
    assert.deepEqual(approveHarness.busyHistory, [SAMPLE_REVIEW.id, null]);

    // 2. Reject commit + synchronous refreshQueue throw preserves rejectedNotice
    const rejectHarness = makeMutationHarness();
    const rejectOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'reject',
      flagCategory: 'competitor_sabotage',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: rejectHarness.refs,
      callbacks: {
        ...rejectHarness.callbacks,
        refreshQueue: () => {
          throw new Error('Synchronous refresh boom');
        },
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    assert.equal(rejectOutcome, 'done');
    assert.deepEqual(rejectHarness.getNotice(), {
      kind: 'success',
      message: MESSAGES.rejectedNotice,
    });
    assert.equal(rejectHarness.refs.moderatingRef.current, false);
    assert.deepEqual(rejectHarness.busyHistory, [SAMPLE_REVIEW.id, null]);

    // 3. 409 stale commit + async refreshQueue rejection preserves staleNotice
    const staleHarness = makeMutationHarness({
      refreshQueue: async () => {
        throw new Error('Refresh failed after 409');
      },
    });
    const staleOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: staleHarness.refs,
      callbacks: staleHarness.callbacks,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'STALE_MODERATION_STATE' }),
          {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          }
        )) as unknown as typeof fetch,
    });
    assert.equal(staleOutcome, 'done');
    assert.deepEqual(staleHarness.refreshCalls, ['pending']);
    assert.deepEqual(staleHarness.getNotice(), {
      kind: 'info',
      message: MESSAGES.staleNotice,
    });
    assert.equal(staleHarness.refs.moderatingRef.current, false);
    assert.deepEqual(staleHarness.busyHistory, [SAMPLE_REVIEW.id, null]);

    // 4. Slow refreshQueue exceeding mutation timeoutMs does not fire mutation timeout or clobber notice
    const slowRefreshHarness = makeMutationHarness({
      refreshQueue: async () => {
        await new Promise((r) => setTimeout(r, 60));
      },
    });
    let linkedSignalDuringSlowRefresh: AbortSignal | null | undefined;
    const slowOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: slowRefreshHarness.refs,
      callbacks: slowRefreshHarness.callbacks,
      timeoutMs: 20,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        linkedSignalDuringSlowRefresh = init?.signal;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(slowOutcome, 'done');
    assert.equal(linkedSignalDuringSlowRefresh?.aborted, false);
    assert.deepEqual(slowRefreshHarness.getNotice(), {
      kind: 'success',
      message: MESSAGES.approvedNotice,
    });

    // 5. Real executeAdminReviewsQueueFetch failing after committed approve/stale preserves success/info notice
    let sharedNotice: AdminReviewsQueueNotice | null = null;
    const sharedSetNotice = (
      next:
        | AdminReviewsQueueNotice
        | null
        | ((
            prev: AdminReviewsQueueNotice | null
          ) => AdminReviewsQueueNotice | null)
    ) => {
      sharedNotice = typeof next === 'function' ? next(sharedNotice) : next;
    };
    const realQueueRefs = {
      requestSeqRef: { current: 0 },
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 0 },
    };
    let sharedQueueError: string | null = null;
    const realMutRefs = {
      moderatingRef: { current: false },
      mutationAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 0 },
      statusFilterRef: { current: 'pending' as ReviewStatusFilter },
    };

    const realApproveOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: realMutRefs,
      callbacks: {
        setBusyId: () => {},
        setNotice: sharedSetNotice,
        refreshQueue: (filter) =>
          executeAdminReviewsQueueFetch({
            filter,
            secret: 'sec-1',
            messages: MESSAGES,
            refs: realQueueRefs,
            callbacks: {
              setLoading: () => {},
              setQueueLoadError: (err) => {
                sharedQueueError = err;
              },
              setReviews: () => {},
              setNotice: sharedSetNotice,
            },
            fetchImpl: (async () =>
              new Response(
                JSON.stringify({
                  ok: false,
                  code: 'QUERY_FAILED',
                  error: 'Transient DB outage',
                }),
                { status: 503, headers: { 'Content-Type': 'application/json' } }
              )) as unknown as typeof fetch,
          }),
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    assert.equal(realApproveOutcome, 'done');
    assert.equal(sharedQueueError, 'Transient DB outage');
    assert.deepEqual(sharedNotice, {
      kind: 'success',
      message: MESSAGES.approvedNotice,
    });

    // 6. Real executeAdminReviewsQueueFetch succeeding after PATCH timeout reconciles queue while preserving timeout notice
    let timeoutSharedNotice: AdminReviewsQueueNotice | null = null;
    const timeoutSetNotice = (
      next:
        | AdminReviewsQueueNotice
        | null
        | ((
            prev: AdminReviewsQueueNotice | null
          ) => AdminReviewsQueueNotice | null)
    ) => {
      timeoutSharedNotice =
        typeof next === 'function' ? next(timeoutSharedNotice) : next;
    };
    let refreshedReviews: readonly AdminCommunityReview[] = [
      makeValidReviewPayload() as unknown as AdminCommunityReview,
    ];
    const timeoutMutRefs = {
      moderatingRef: { current: false },
      mutationAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 0 },
      statusFilterRef: { current: 'pending' as ReviewStatusFilter },
    };
    const timeoutQueueRefs = {
      requestSeqRef: { current: 0 },
      abortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
      secretEpochRef: { current: 0 },
    };
    const timeoutReconcileOutcome = await executeAdminReviewModeration({
      review: SAMPLE_REVIEW,
      action: 'approve',
      secret: 'sec-1',
      messages: MESSAGES,
      refs: timeoutMutRefs,
      timeoutMs: 20,
      callbacks: {
        setBusyId: () => {},
        setNotice: timeoutSetNotice,
        refreshQueue: (filter) =>
          executeAdminReviewsQueueFetch({
            filter,
            secret: 'sec-1',
            messages: MESSAGES,
            refs: timeoutQueueRefs,
            callbacks: {
              setLoading: () => {},
              setQueueLoadError: () => {},
              setReviews: (r) => {
                refreshedReviews = r;
              },
              setNotice: timeoutSetNotice,
            },
            fetchImpl: (async () =>
              new Response(
                JSON.stringify({ ok: true, data: { reviews: [] } }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )) as unknown as typeof fetch,
          }),
      },
      fetchImpl: (async () =>
        new Promise<Response>(() => {})) as unknown as typeof fetch,
    });
    assert.equal(timeoutReconcileOutcome, 'done');
    assert.deepEqual(refreshedReviews, []);
    assert.deepEqual(timeoutSharedNotice, {
      kind: 'error',
      message: MESSAGES.genericError,
    });
  });

  test('clears timeout timers and abort listeners deterministically in finally on success and failure', async () => {
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let clearedCount = 0;

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = origSetTimeout(
        (...cbArgs: unknown[]) => {
          activeTimers.delete(id);
          fn(...cbArgs);
        },
        ms,
        ...args
      );
      activeTimers.add(id);
      return id;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined && activeTimers.delete(id)) {
        clearedCount += 1;
      }
      origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const qh = makeQueueHarness();
      await executeAdminReviewsQueueFetch({
        filter: 'pending',
        secret: 'sec-1',
        messages: MESSAGES,
        refs: qh.refs,
        callbacks: qh.callbacks,
        timeoutMs: 30_000,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, data: { reviews: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as unknown as typeof fetch,
      });

      const mh = makeMutationHarness();
      await executeAdminReviewModeration({
        review: SAMPLE_REVIEW,
        action: 'approve',
        secret: 'sec-1',
        messages: MESSAGES,
        refs: mh.refs,
        callbacks: mh.callbacks,
        timeoutMs: 30_000,
        fetchImpl: (async () => {
          throw new TypeError('network down');
        }) as unknown as typeof fetch,
      });

      assert.equal(activeTimers.size, 0, 'no leaked timeout timers may remain');
      assert.equal(clearedCount, 2, 'both timers must be cleared in finally');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test('ReviewModerationConsole.tsx wires readBoundedJsonResponse, timeouts, and satisfies source hygiene invariants', () => {
    const src = readFileSync(reviewConsolePath, 'utf8');
    for (const token of [
      'readBoundedJsonResponse',
      'MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES',
      'MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES',
      'ADMIN_REVIEWS_QUEUE_TIMEOUT_MS',
      'ADMIN_REVIEWS_MUTATION_TIMEOUT_MS',
      'createLinkedRequestTimeoutGuard',
      'snapshotAdminReviewsResponseMeta',
      'isSafePlainRecord',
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
  });
});
