import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ReviewRequestItem } from '../../../lib/review-requests-shared';
import {
  MAX_REVIEW_REQUESTS_FEED_ITEMS,
  MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES,
  MAX_REVIEW_REQUESTS_MUTATION_RESPONSE_BYTES,
  MAX_REVIEW_REQUESTS_WATCHED_IDS,
  MAX_REVIEW_REQUESTS_WATCH_SYNC_RESPONSE_BYTES,
  REVIEW_REQUESTS_FEED_TIMEOUT_MS,
  REVIEW_REQUESTS_SUBMIT_TIMEOUT_MS,
  REVIEW_REQUESTS_WATCH_SYNC_TIMEOUT_MS,
  REVIEW_REQUESTS_WATCH_TIMEOUT_MS,
  fetchReviewRequestsWithAbort,
  fetchWatchedRequestIdsWithAbort,
  isJsonResponseContentType,
  parseReviewRequestsJsonResponse,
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

const SAMPLE_PAYLOAD = {
  requested_title: 'Breville Barista Express BES870',
  bounty_rate: 0,
} as const;

function makeStreamResponse(options: {
  readonly ok?: boolean;
  readonly status?: number;
  readonly type?: string;
  readonly contentType?: string | null;
  readonly contentLength?: string | null;
  readonly chunks?: readonly Uint8Array[];
  readonly stallAfterChunks?: number;
}): {
  readonly response: Response;
  readonly getCancelCalls: () => number;
  readonly getReadCalls: () => number;
} {
  const chunks = options.chunks ?? [
    new TextEncoder().encode(JSON.stringify({ ok: true })),
  ];
  let index = 0;
  let cancelCalls = 0;
  let readCalls = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      readCalls += 1;
      if (
        options.stallAfterChunks !== undefined &&
        index >= options.stallAfterChunks
      ) {
        return new Promise<void>(() => {});
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]!);
      index += 1;
    },
    cancel() {
      cancelCalls += 1;
    },
  });

  const headers = new Headers();
  if (options.contentType !== null) {
    headers.set(
      'content-type',
      options.contentType ?? 'application/json; charset=utf-8'
    );
  }
  if (options.contentLength !== undefined && options.contentLength !== null) {
    headers.set('content-length', options.contentLength);
  }

  const res = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    type: options.type ?? 'basic',
    headers,
    body: stream,
    text: async () => {
      throw new Error('text() should not be called when body stream exists');
    },
    json: async () => {
      throw new Error('raw json() must not be called when body stream exists');
    },
  };

  return {
    response: res as unknown as Response,
    getCancelCalls: () => cancelCalls,
    getReadCalls: () => readCalls,
  };
}

function makeCountingMetaResponse(options: {
  readonly ok: boolean;
  readonly status: number;
  readonly type?: string;
  readonly bodyJson: unknown;
}): {
  readonly response: Response;
  readonly counts: { ok: number; status: number; type: number };
} {
  const counts = { ok: 0, status: 0, type: 0 };
  const encoded = new TextEncoder().encode(JSON.stringify(options.bodyJson));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded);
      controller.close();
    },
  });
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
  });
  const res = {
    get ok() {
      counts.ok += 1;
      return options.ok;
    },
    get status() {
      counts.status += 1;
      return options.status;
    },
    get type() {
      counts.type += 1;
      return options.type ?? 'basic';
    },
    headers,
    body: stream,
  };
  return { response: res as unknown as Response, counts };
}

describe('ReviewRequestsClient Wave 151 Content-Type & bounded JSON reads (DOS/Rate#5413)', () => {
  it('rejects empty, overlong, comma-joined, control-char, and lone-surrogate Content-Type values', () => {
    const validHeaders = [
      'application/json',
      'APPLICATION/JSON',
      'application/json; charset=utf-8',
      'application/problem+json',
      'Application/Vnd.Rate+JSON; version=1',
    ];
    for (const ct of validHeaders) {
      assert.equal(
        isJsonResponseContentType({ headers: { get: () => ct } }),
        true,
        `Expected valid content-type: ${ct}`
      );
    }

    const rejectedHeaders = [
      null,
      '',
      '   ',
      '; charset=utf-8',
      'application/json, text/html',
      'application/json; charset=utf-8, text/plain',
      'application/json\r\nX-Injected: 1',
      'application/json; charset=utf-8\n',
      'application/json\t',
      'application/json\u0000',
      'application/json; p=\u001b[31m',
      'application/json; p=\u007f',
      'application/json; p=\uD800',
      'application/json; p=\uDC00',
      'application/.+json',
      'application/-+json',
      'application/+json',
      'text/html',
      `application/json; pad=${'a'.repeat(240)}`,
    ];
    for (const ct of rejectedHeaders) {
      assert.equal(
        isJsonResponseContentType({ headers: { get: () => ct } }),
        false,
        `Expected rejected content-type: ${JSON.stringify(ct)}`
      );
    }

    assert.equal(isJsonResponseContentType(null), false);
    assert.equal(isJsonResponseContentType(undefined), false);
    assert.equal(isJsonResponseContentType({ headers: null }), false);
    assert.equal(
      isJsonResponseContentType({
        headers: {
          get: () => {
            throw new Error('throwing headers');
          },
        },
      }),
      false
    );
  });

  it('enforces UTF-8 byte bounds via readBoundedJsonResponse on streaming and text bodies', async () => {
    // Multi-byte UTF-8 payload: UTF-16 length is small (38 chars) but UTF-8 bytes exceed 48 bytes
    const multiBytePayload = JSON.stringify({ ok: true, msg: '😀'.repeat(12) });
    assert.ok(multiBytePayload.length < 48);
    assert.ok(new TextEncoder().encode(multiBytePayload).byteLength > 48);

    // 1. Streaming response exceeding byte cap cancels unread chunks immediately
    const chunkA = new TextEncoder().encode('{"ok":true,"msg":"😀😀😀😀😀😀');
    const chunkB = new TextEncoder().encode('😀😀😀😀😀😀"}');
    const oversizedStream = makeStreamResponse({
      chunks: [chunkA, chunkB],
    });
    const streamRes = await parseReviewRequestsJsonResponse(
      oversizedStream.response as unknown as ReviewRequestsResponseLike,
      undefined,
      48
    );
    assert.deepEqual(streamRes, { ok: false, reason: 'too_large' });
    assert.equal(oversizedStream.getCancelCalls(), 1);

    // 2. Streaming response within byte cap succeeds without touching res.json()
    const validStream = makeStreamResponse({
      chunks: [new TextEncoder().encode(JSON.stringify({ ok: true, n: 7 }))],
    });
    const okRes = await parseReviewRequestsJsonResponse(
      validStream.response as unknown as ReviewRequestsResponseLike,
      undefined,
      128
    );
    assert.deepEqual(okRes, { ok: true, data: { ok: true, n: 7 } });

    // 3. Body-less text() fallback enforces UTF-8 byte cap
    const textOnlyRes: ReviewRequestsResponseLike = {
      ok: true,
      status: 200,
      type: 'basic',
      headers: {
        get: (n) => (n === 'content-type' ? 'application/json' : null),
      },
      body: null,
      text: async () => multiBytePayload,
    };
    assert.deepEqual(
      await parseReviewRequestsJsonResponse(textOnlyRes, undefined, 48),
      { ok: false, reason: 'too_large' }
    );

    // 4. Oversized or malformed Content-Length rejected before stream pull
    for (const badCl of [
      '9999999',
      '-1',
      '12.5',
      '10, 20',
      '1e4',
      'abc',
      '10\r\n',
      '10\u0000',
      '10\uD800',
    ]) {
      let readCalls = 0;
      let cancelCalls = 0;
      const rawStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          readCalls += 1;
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        },
        cancel() {
          cancelCalls += 1;
        },
      });
      const res: ReviewRequestsResponseLike = {
        ok: true,
        status: 200,
        type: 'basic',
        headers: {
          get: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === 'content-type') return 'application/json';
            if (lower === 'content-length') return badCl;
            return null;
          },
        },
        body: rawStream,
      };
      const out = await parseReviewRequestsJsonResponse(res, undefined, 128);
      assert.deepEqual(
        out,
        { ok: false, reason: 'too_large' },
        `Expected bad content-length ${JSON.stringify(badCl)} to fail closed`
      );
      assert.equal(readCalls, 0);
      assert.equal(cancelCalls, 1);
    }

    // 5. Aborting mid-stream cancels stream reader without hanging
    const ac = new AbortController();
    const stalled = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true')],
      stallAfterChunks: 1,
    });
    const pending = parseReviewRequestsJsonResponse(
      stalled.response as unknown as ReviewRequestsResponseLike,
      ac.signal,
      1024
    );
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    assert.deepEqual(await pending, { ok: false, reason: 'aborted' });
    assert.equal(stalled.getCancelCalls(), 1);
  });

  it('rejects opaque/opaqueredirect/error responses, bad statuses, and throwing metadata getters', async () => {
    const badMetaCases: Array<{
      readonly name: string;
      readonly make: () => {
        readonly res: ReviewRequestsResponseLike;
        readonly getCancels: () => number;
      };
    }> = [
      {
        name: 'opaque type',
        make: () => {
          const m = makeStreamResponse({ type: 'opaque' });
          return {
            res: m.response as unknown as ReviewRequestsResponseLike,
            getCancels: m.getCancelCalls,
          };
        },
      },
      {
        name: 'opaqueredirect type',
        make: () => {
          const m = makeStreamResponse({ type: 'opaqueredirect' });
          return {
            res: m.response as unknown as ReviewRequestsResponseLike,
            getCancels: m.getCancelCalls,
          };
        },
      },
      {
        name: 'error type',
        make: () => {
          const m = makeStreamResponse({ type: 'error' });
          return {
            res: m.response as unknown as ReviewRequestsResponseLike,
            getCancels: m.getCancelCalls,
          };
        },
      },
      {
        name: 'non-integer status',
        make: () => {
          const m = makeStreamResponse({ status: 200.5 });
          return {
            res: m.response as unknown as ReviewRequestsResponseLike,
            getCancels: m.getCancelCalls,
          };
        },
      },
      {
        name: 'status 0',
        make: () => {
          const m = makeStreamResponse({ status: 0 });
          return {
            res: m.response as unknown as ReviewRequestsResponseLike,
            getCancels: m.getCancelCalls,
          };
        },
      },
      {
        name: 'throwing status getter',
        make: () => {
          let cancels = 0;
          const res = {
            ok: true,
            get status(): number {
              throw new Error('status getter threw');
            },
            body: {
              cancel: () => {
                cancels += 1;
              },
            },
          };
          return {
            res: res as unknown as ReviewRequestsResponseLike,
            getCancels: () => cancels,
          };
        },
      },
      {
        name: 'throwing type getter',
        make: () => {
          let cancels = 0;
          const res = {
            ok: true,
            status: 200,
            get type(): string {
              throw new Error('type getter threw');
            },
            body: {
              cancel: () => {
                cancels += 1;
              },
            },
          };
          return {
            res: res as unknown as ReviewRequestsResponseLike,
            getCancels: () => cancels,
          };
        },
      },
    ];

    for (const tc of badMetaCases) {
      const { res, getCancels } = tc.make();
      const out = await parseReviewRequestsJsonResponse(res);
      assert.deepEqual(
        out,
        { ok: false, reason: 'invalid_response' },
        `Case ${tc.name} must return invalid_response`
      );
      assert.equal(getCancels(), 1, `Case ${tc.name} must cancel unread body`);
    }
  });
});

describe('ReviewRequestsClient Wave 151 fetch options, single metadata snapshot, and status guards', () => {
  it('sets credentials: same-origin, cache: no-store, redirect: error and snapshots metadata once across all 4 flows', async () => {
    // 1. submitReviewRequestWithAbort
    {
      let capturedInit: RequestInit | undefined;
      const counting = makeCountingMetaResponse({
        ok: true,
        status: 201,
        bodyJson: { ok: true, request: VALID_REQUEST_ITEM, watching: true },
      });
      const refs = {
        isSubmittingRef: { current: false },
        submitAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const out = await submitReviewRequestWithAbort(
        SAMPLE_PAYLOAD,
        refs,
        {},
        (async (_url, init) => {
          capturedInit = init;
          return counting.response;
        }) as typeof fetch
      );
      assert.equal(out.kind, 'success');
      assert.equal(capturedInit?.credentials, 'same-origin');
      assert.equal(capturedInit?.cache, 'no-store');
      assert.equal(capturedInit?.redirect, 'error');
      assert.ok(capturedInit?.signal instanceof AbortSignal);
      assert.deepEqual(counting.counts, { ok: 1, status: 1, type: 1 });
    }

    // 2. toggleReviewRequestWatchWithAbort
    {
      let capturedInit: RequestInit | undefined;
      const counting = makeCountingMetaResponse({
        ok: true,
        status: 200,
        bodyJson: { ok: true, watching: true, watcher_count: 2 },
      });
      const refs = {
        watchingBusyRef: { current: null as string | null },
        watchAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const out = await toggleReviewRequestWatchWithAbort(
        VALID_REQUEST_ITEM.id,
        true,
        refs,
        {},
        (async (_url, init) => {
          capturedInit = init;
          return counting.response;
        }) as typeof fetch
      );
      assert.equal(out.kind, 'success');
      assert.equal(capturedInit?.credentials, 'same-origin');
      assert.equal(capturedInit?.cache, 'no-store');
      assert.equal(capturedInit?.redirect, 'error');
      assert.ok(capturedInit?.signal instanceof AbortSignal);
      assert.deepEqual(counting.counts, { ok: 1, status: 1, type: 1 });
    }

    // 3. fetchReviewRequestsWithAbort
    {
      let capturedInit: RequestInit | undefined;
      const counting = makeCountingMetaResponse({
        ok: true,
        status: 200,
        bodyJson: {
          ok: true,
          requests: [VALID_REQUEST_ITEM],
          total_open_count: 1,
        },
      });
      const abortRef = { current: null as AbortController | null };
      const out = await fetchReviewRequestsWithAbort(
        'hot',
        abortRef,
        { isCurrent: () => true, onSuccess: () => {} },
        (async (_url, init) => {
          capturedInit = init;
          return counting.response;
        }) as typeof fetch
      );
      assert.equal(out, 'applied');
      assert.equal(capturedInit?.credentials, 'same-origin');
      assert.equal(capturedInit?.cache, 'no-store');
      assert.equal(capturedInit?.redirect, 'error');
      assert.ok(capturedInit?.signal instanceof AbortSignal);
      assert.deepEqual(counting.counts, { ok: 1, status: 1, type: 1 });
    }

    // 4. fetchWatchedRequestIdsWithAbort
    {
      let capturedInit: RequestInit | undefined;
      const counting = makeCountingMetaResponse({
        ok: true,
        status: 200,
        bodyJson: { ok: true, watched_ids: [VALID_REQUEST_ITEM.id] },
      });
      const controller = new AbortController();
      const out = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {},
          onFailed: () => {},
        },
        (async (_url, init) => {
          capturedInit = init;
          return counting.response;
        }) as typeof fetch
      );
      assert.equal(out, 'ready');
      assert.equal(capturedInit?.credentials, 'same-origin');
      assert.equal(capturedInit?.cache, 'no-store');
      assert.equal(capturedInit?.redirect, 'error');
      assert.ok(capturedInit?.signal instanceof AbortSignal);
      assert.deepEqual(counting.counts, { ok: 1, status: 1, type: 1 });
    }
  });

  it('rejects opaque/opaqueredirect, 204/205, non-integer, and non-2xx ok:true statuses across all 4 flows', async () => {
    const hostileConfigs = [
      { ok: true, status: 200, type: 'opaque' },
      { ok: true, status: 200, type: 'opaqueredirect' },
      { ok: true, status: 204, type: 'basic' },
      { ok: true, status: 205, type: 'basic' },
      { ok: true, status: 302, type: 'basic' },
      { ok: true, status: 100, type: 'basic' },
      { ok: true, status: 400, type: 'basic' },
      { ok: false, status: 200, type: 'basic' },
      { ok: true, status: 200.5, type: 'basic' },
      { ok: true, status: Number.NaN, type: 'basic' },
    ];

    for (const cfg of hostileConfigs) {
      // Submit
      {
        const mock = makeStreamResponse({
          ...cfg,
          chunks: [
            new TextEncoder().encode(
              JSON.stringify({
                ok: true,
                request: VALID_REQUEST_ITEM,
                watching: true,
              })
            ),
          ],
        });
        const refs = {
          isSubmittingRef: { current: false },
          submitAbortRef: { current: null as AbortController | null },
          mountedRef: { current: true },
        };
        const out = await submitReviewRequestWithAbort(
          SAMPLE_PAYLOAD,
          refs,
          {},
          (async () => mock.response) as typeof fetch
        );
        assert.equal(out.kind, 'error');
        assert.equal(out.errorKey, 'errorSubmitFailed');
        assert.equal(mock.getCancelCalls(), 1);
      }

      // Watch toggle
      {
        const mock = makeStreamResponse({
          ...cfg,
          chunks: [
            new TextEncoder().encode(
              JSON.stringify({ ok: true, watching: true, watcher_count: 2 })
            ),
          ],
        });
        const refs = {
          watchingBusyRef: { current: null as string | null },
          watchAbortRef: { current: null as AbortController | null },
          mountedRef: { current: true },
        };
        const out = await toggleReviewRequestWatchWithAbort(
          VALID_REQUEST_ITEM.id,
          true,
          refs,
          {},
          (async () => mock.response) as typeof fetch
        );
        assert.equal(out.kind, 'error');
        assert.equal(out.errorKey, 'errorWatchFailed');
        assert.equal(mock.getCancelCalls(), 1);
      }

      // Feed fetch
      {
        const mock = makeStreamResponse({
          ...cfg,
          chunks: [
            new TextEncoder().encode(
              JSON.stringify({ ok: true, requests: [VALID_REQUEST_ITEM] })
            ),
          ],
        });
        const abortRef = { current: null as AbortController | null };
        let successCalled = false;
        const out = await fetchReviewRequestsWithAbort(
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
        assert.equal(out, 'error');
        assert.equal(successCalled, false);
        assert.equal(mock.getCancelCalls(), 1);
      }

      // Watch sync
      {
        const mock = makeStreamResponse({
          ...cfg,
          chunks: [
            new TextEncoder().encode(
              JSON.stringify({ ok: true, watched_ids: [VALID_REQUEST_ITEM.id] })
            ),
          ],
        });
        const controller = new AbortController();
        let failedCalled = false;
        let readyCalled = false;
        const out = await fetchWatchedRequestIdsWithAbort(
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
        assert.equal(out, 'failed');
        assert.equal(readyCalled, false);
        assert.equal(failedCalled, true);
        assert.equal(mock.getCancelCalls(), 1);
      }
    }
  });

  it('rejects oversized streaming payloads across all 4 flows and cancels unread streams', async () => {
    const overMutationHalf = new Uint8Array(
      Math.ceil(MAX_REVIEW_REQUESTS_MUTATION_RESPONSE_BYTES / 2) + 64
    ).fill(0x20);
    const overFeedHalf = new Uint8Array(
      Math.ceil(MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES / 2) + 64
    ).fill(0x20);
    const overWatchSyncHalf = new Uint8Array(
      Math.ceil(MAX_REVIEW_REQUESTS_WATCH_SYNC_RESPONSE_BYTES / 2) + 64
    ).fill(0x20);
    const tailChunk = new Uint8Array([0x7d]);

    // Submit
    {
      const mock = makeStreamResponse({
        chunks: [overMutationHalf, overMutationHalf, tailChunk],
      });
      const refs = {
        isSubmittingRef: { current: false },
        submitAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const out = await submitReviewRequestWithAbort(
        SAMPLE_PAYLOAD,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, { kind: 'error', errorKey: 'errorSubmitFailed' });
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Watch toggle
    {
      const mock = makeStreamResponse({
        chunks: [overMutationHalf, overMutationHalf, tailChunk],
      });
      const refs = {
        watchingBusyRef: { current: null as string | null },
        watchAbortRef: { current: null as AbortController | null },
        mountedRef: { current: true },
      };
      const out = await toggleReviewRequestWatchWithAbort(
        VALID_REQUEST_ITEM.id,
        true,
        refs,
        {},
        (async () => mock.response) as typeof fetch
      );
      assert.deepEqual(out, { kind: 'error', errorKey: 'errorWatchFailed' });
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Feed
    {
      const mock = makeStreamResponse({
        chunks: [overFeedHalf, overFeedHalf, tailChunk],
      });
      const abortRef = { current: null as AbortController | null };
      const out = await fetchReviewRequestsWithAbort(
        'newest',
        abortRef,
        { isCurrent: () => true, onSuccess: () => {} },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(out, 'error');
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Watch sync
    {
      const mock = makeStreamResponse({
        chunks: [overWatchSyncHalf, overWatchSyncHalf, tailChunk],
      });
      const controller = new AbortController();
      let failed = false;
      const out = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {},
          onFailed: () => {
            failed = true;
          },
        },
        (async () => mock.response) as typeof fetch
      );
      assert.equal(out, 'failed');
      assert.equal(failed, true);
      assert.equal(mock.getCancelCalls(), 1);
    }
  });
});

describe('ReviewRequestsClient Wave 151 bounded timeouts & abort distinction (DOS/Rate#5413)', () => {
  it('submitReviewRequestWithAbort times out on hanging fetch and stalled body, releasing isSubmittingRef and surfacing errorSubmitFailed', async () => {
    // 1. Hanging fetch -> timeout error + lock released + late body canceled
    const refs = {
      isSubmittingRef: { current: false },
      submitAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let resolveLate!: (res: Response) => void;
    let fetchSignalAborted = false;
    let errorCount = 0;
    let finishCount = 0;

    const outcome = await submitReviewRequestWithAbort(
      SAMPLE_PAYLOAD,
      refs,
      {
        onError: (err) => {
          errorCount += 1;
          assert.equal(err.errorKey, 'errorSubmitFailed');
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      ((_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          fetchSignalAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      }) as typeof fetch,
      25
    );

    assert.deepEqual(outcome, { kind: 'error', errorKey: 'errorSubmitFailed' });
    assert.equal(fetchSignalAborted, true);
    assert.equal(errorCount, 1);
    assert.equal(finishCount, 1);
    assert.equal(refs.isSubmittingRef.current, false);
    assert.equal(refs.submitAbortRef.current, null);

    // Late response resolving after timeout must cancel its unread body
    const lateMock = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true}')],
    });
    resolveLate(lateMock.response);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateMock.getCancelCalls(), 1);

    // 2. Stalled response body stream -> timeout cancels stream and releases lock
    const stalled = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true')],
      stallAfterChunks: 1,
    });
    let stalledErrorCount = 0;
    let stalledFinishCount = 0;
    const stalledOut = await submitReviewRequestWithAbort(
      SAMPLE_PAYLOAD,
      refs,
      {
        onError: () => {
          stalledErrorCount += 1;
        },
        onFinish: () => {
          stalledFinishCount += 1;
        },
      },
      (async () => stalled.response) as typeof fetch,
      25
    );
    assert.deepEqual(stalledOut, {
      kind: 'error',
      errorKey: 'errorSubmitFailed',
    });
    assert.equal(stalledErrorCount, 1);
    assert.equal(stalledFinishCount, 1);
    assert.equal(stalled.getCancelCalls(), 1);
    assert.equal(refs.isSubmittingRef.current, false);

    // 3. Subsequent submit after timeout succeeds (busy lock is free)
    const retryMock = makeStreamResponse({
      status: 201,
      chunks: [
        new TextEncoder().encode(
          JSON.stringify({
            ok: true,
            request: VALID_REQUEST_ITEM,
            watching: true,
          })
        ),
      ],
    });
    const retryOut = await submitReviewRequestWithAbort(
      SAMPLE_PAYLOAD,
      refs,
      {},
      (async () => retryMock.response) as typeof fetch
    );
    assert.equal(retryOut.kind, 'success');
    assert.equal(refs.isSubmittingRef.current, false);
  });

  it('toggleReviewRequestWatchWithAbort times out on hanging fetch and stalled body, releasing watchingBusyRef and surfacing errorWatchFailed', async () => {
    const refs = {
      watchingBusyRef: { current: null as string | null },
      watchAbortRef: { current: null as AbortController | null },
      mountedRef: { current: true },
    };
    let fetchSignalAborted = false;
    let errorCount = 0;
    let finishCount = 0;

    // 1. Fetch honors signal and rejects with AbortError when timeout fires
    const out1 = await toggleReviewRequestWatchWithAbort(
      VALID_REQUEST_ITEM.id,
      true,
      refs,
      {
        onError: (err) => {
          errorCount += 1;
          assert.equal(err.errorKey, 'errorWatchFailed');
        },
        onFinish: () => {
          finishCount += 1;
        },
      },
      ((_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            fetchSignalAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })) as typeof fetch,
      25
    );

    assert.deepEqual(out1, { kind: 'error', errorKey: 'errorWatchFailed' });
    assert.equal(fetchSignalAborted, true);
    assert.equal(errorCount, 1);
    assert.equal(finishCount, 1);
    assert.equal(refs.watchingBusyRef.current, null);
    assert.equal(refs.watchAbortRef.current, null);

    // 2. Stalled body stream -> timeout cancels reader & releases watchingBusyRef
    const stalled = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true')],
      stallAfterChunks: 1,
    });
    let stalledErr = 0;
    let stalledFin = 0;
    const out2 = await toggleReviewRequestWatchWithAbort(
      VALID_REQUEST_ITEM.id,
      false,
      refs,
      {
        onError: () => {
          stalledErr += 1;
        },
        onFinish: () => {
          stalledFin += 1;
        },
      },
      (async () => stalled.response) as typeof fetch,
      25
    );
    assert.deepEqual(out2, { kind: 'error', errorKey: 'errorWatchFailed' });
    assert.equal(stalledErr, 1);
    assert.equal(stalledFin, 1);
    assert.equal(stalled.getCancelCalls(), 1);
    assert.equal(refs.watchingBusyRef.current, null);
  });

  it('fetchReviewRequestsWithAbort distinguishes timeout (error + onFinish) from caller abort (aborted)', async () => {
    // 1. Hanging fetch timeout -> returns error and calls onFinish to clear isLoadingFeed
    {
      const abortRef = { current: null as AbortController | null };
      let loading = false;
      let resolveLate!: (res: Response) => void;
      const out = await fetchReviewRequestsWithAbort(
        'hot',
        abortRef,
        {
          isCurrent: () => true,
          onStart: () => {
            loading = true;
          },
          onSuccess: () => {
            assert.fail('onSuccess must not run on timeout');
          },
          onFinish: () => {
            loading = false;
          },
        },
        (() =>
          new Promise<Response>((resolve) => {
            resolveLate = resolve;
          })) as typeof fetch,
        25
      );
      assert.equal(out, 'error');
      assert.equal(loading, false);
      assert.equal(abortRef.current, null);

      const lateMock = makeStreamResponse({
        chunks: [new TextEncoder().encode('{"ok":true,"requests":[]}')],
      });
      resolveLate(lateMock.response);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(lateMock.getCancelCalls(), 1);
    }

    // 2. Stalled stream body timeout -> returns error, clears loading, cancels stream
    {
      const abortRef = { current: null as AbortController | null };
      let loading = false;
      const stalled = makeStreamResponse({
        chunks: [new TextEncoder().encode('{"ok":true,"requests":[')],
        stallAfterChunks: 1,
      });
      const out = await fetchReviewRequestsWithAbort(
        'bounty',
        abortRef,
        {
          isCurrent: () => true,
          onStart: () => {
            loading = true;
          },
          onSuccess: () => {
            assert.fail('onSuccess must not run on stream timeout');
          },
          onFinish: () => {
            loading = false;
          },
        },
        (async () => stalled.response) as typeof fetch,
        25
      );
      assert.equal(out, 'error');
      assert.equal(loading, false);
      assert.equal(stalled.getCancelCalls(), 1);
    }

    // 3. Caller abort before timeout -> returns aborted (not error)
    {
      const abortRef = { current: null as AbortController | null };
      let current = true;
      let finishCount = 0;
      const pending = fetchReviewRequestsWithAbort(
        'newest',
        abortRef,
        {
          isCurrent: () => current,
          onSuccess: () => {},
          onFinish: () => {
            finishCount += 1;
          },
        },
        (() => new Promise<Response>(() => {})) as typeof fetch,
        500
      );
      current = false;
      abortRef.current?.abort();
      assert.equal(await pending, 'aborted');
      assert.equal(finishCount, 0);
    }
  });

  it('fetchWatchedRequestIdsWithAbort distinguishes timeout (failed + onFailed) from caller abort (aborted)', async () => {
    // 1. Timeout on hanging fetch invokes onFailed so watchSyncState enters retry state
    {
      const controller = new AbortController();
      let failedCount = 0;
      let readyCount = 0;
      let resolveLate!: (res: Response) => void;

      const out = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {
            readyCount += 1;
          },
          onFailed: () => {
            failedCount += 1;
          },
        },
        (() =>
          new Promise<Response>((resolve) => {
            resolveLate = resolve;
          })) as typeof fetch,
        25
      );

      assert.equal(out, 'failed');
      assert.equal(failedCount, 1);
      assert.equal(readyCount, 0);
      assert.equal(controller.signal.aborted, false);

      const lateMock = makeStreamResponse({
        chunks: [new TextEncoder().encode('{"ok":true,"watched_ids":[]}')],
      });
      resolveLate(lateMock.response);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(lateMock.getCancelCalls(), 1);
    }

    // 2. Timeout on stalled body stream cancels stream and calls onFailed
    {
      const controller = new AbortController();
      let failedCount = 0;
      const stalled = makeStreamResponse({
        chunks: [new TextEncoder().encode('{"ok":true,"watched_ids":[')],
        stallAfterChunks: 1,
      });

      const out = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {},
          onFailed: () => {
            failedCount += 1;
          },
        },
        (async () => stalled.response) as typeof fetch,
        25
      );
      assert.equal(out, 'failed');
      assert.equal(failedCount, 1);
      assert.equal(stalled.getCancelCalls(), 1);
    }

    // 3. Caller abort returns aborted and never triggers onFailed
    {
      const controller = new AbortController();
      let failedCount = 0;
      const pending = fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {},
          onFailed: () => {
            failedCount += 1;
          },
        },
        (() => new Promise<Response>(() => {})) as typeof fetch,
        500
      );
      controller.abort();
      assert.equal(await pending, 'aborted');
      assert.equal(failedCount, 0);
    }
  });
});

describe('ReviewRequestsClient Wave 151 bounded array scans & null-prototype maps (DOS/Rate#5413)', () => {
  it('fetchReviewRequestsWithAbort fails closed on revoked proxies, huge sparse arrays, oversized lists, and holes', async () => {
    const { proxy: revokedArray, revoke } = Proxy.revocable<unknown[]>([], {});
    revoke();

    const throwingLengthArray = new Proxy<unknown[]>([], {
      get(_target, prop) {
        if (prop === 'length') {
          throw new Error('hostile length');
        }
        return undefined;
      },
    });

    const sparseHuge: unknown[] = [];
    sparseHuge[5_000_000] = VALID_REQUEST_ITEM;

    const sparseHole: unknown[] = [];
    sparseHole[1] = VALID_REQUEST_ITEM;

    const oversized = Array.from(
      { length: MAX_REVIEW_REQUESTS_FEED_ITEMS + 1 },
      (_, idx) => ({
        ...VALID_REQUEST_ITEM,
        id: `req-${idx}`,
      })
    );

    const throwingItemArray: unknown[] = [VALID_REQUEST_ITEM];
    Object.defineProperty(throwingItemArray, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('hostile index getter');
      },
    });

    for (const badRequests of [
      revokedArray,
      throwingLengthArray,
      sparseHuge,
      sparseHole,
      oversized,
      throwingItemArray,
    ]) {
      const abortRef = { current: null as AbortController | null };
      let successCalled = false;
      const out = await fetchReviewRequestsWithAbort(
        'hot',
        abortRef,
        {
          isCurrent: () => true,
          onSuccess: () => {
            successCalled = true;
          },
        },
        (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-type'
                  ? 'application/json'
                  : null,
            },
            body: { cancel: () => Promise.resolve() },
            json: async () => ({
              ok: true,
              requests: badRequests,
            }),
          }) as unknown as Response) as typeof fetch
      );
      assert.equal(out, 'error');
      assert.equal(successCalled, false);
    }
  });

  it('fetchWatchedRequestIdsWithAbort uses safeIsArray, capped own-key scanning, and null-prototype output maps', async () => {
    // 1. Revoked proxy and throwing length getter fail closed
    const { proxy: revokedIds, revoke } = Proxy.revocable<unknown[]>([], {});
    revoke();
    const throwingLengthIds = new Proxy<unknown[]>([], {
      get(_target, prop) {
        if (prop === 'length') throw new Error('hostile length');
        return undefined;
      },
    });

    for (const badWatchedIds of [revokedIds, throwingLengthIds]) {
      const controller = new AbortController();
      let failed = false;
      const out = await fetchWatchedRequestIdsWithAbort(
        [VALID_REQUEST_ITEM.id],
        controller,
        {
          isCurrent: () => true,
          onAnonymous: () => {},
          onReady: () => {
            assert.fail('onReady must not run on hostile watched_ids');
          },
          onFailed: () => {
            failed = true;
          },
        },
        (async () =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-type'
                  ? 'application/json'
                  : null,
            },
            body: { cancel: () => Promise.resolve() },
            json: async () => ({
              ok: true,
              watched_ids: badWatchedIds,
            }),
          }) as unknown as Response) as typeof fetch
      );
      assert.equal(out, 'failed');
      assert.equal(failed, true);
    }

    // 2. Huge sparse watched_ids + unsafe keys + dense cap return null-prototype map quickly
    const sparseWatched: string[] = [];
    sparseWatched[5_000_000] = VALID_REQUEST_ITEM.id;
    sparseWatched[5_000_001] = '__proto__';

    let receivedMap: Record<string, boolean> | null = null;
    const controller = new AbortController();
    const out = await fetchWatchedRequestIdsWithAbort(
      [
        VALID_REQUEST_ITEM.id,
        '__proto__',
        'constructor',
        'prototype',
        'other-id',
      ],
      controller,
      {
        isCurrent: () => true,
        onAnonymous: () => {},
        onReady: (map) => {
          receivedMap = map;
        },
        onFailed: () => {
          assert.fail('onFailed must not run for valid sparse watched_ids');
        },
      },
      (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-type' ? 'application/json' : null,
          },
          body: { cancel: () => Promise.resolve() },
          json: async () => ({
            ok: true,
            watched_ids: sparseWatched,
          }),
        }) as unknown as Response) as typeof fetch
    );

    assert.equal(out, 'ready');
    assert.ok(receivedMap !== null);
    assert.equal(Object.getPrototypeOf(receivedMap), null);
    assert.equal(receivedMap[VALID_REQUEST_ITEM.id], true);
    assert.equal(receivedMap['other-id'], false);
    assert.equal(Object.hasOwn(receivedMap, '__proto__'), false);
    assert.equal(Object.hasOwn(receivedMap, 'constructor'), false);
    assert.equal(Object.hasOwn(receivedMap, 'prototype'), false);
    assert.equal(receivedMap['toString'], undefined);

    // 3. Dense watched_ids beyond MAX_REVIEW_REQUESTS_WATCHED_IDS is capped safely
    const hugeWatched = Array.from(
      { length: MAX_REVIEW_REQUESTS_WATCHED_IDS + 50 },
      (_, idx) => `req-${idx}`
    );
    let cappedMap: Record<string, boolean> | null = null;
    const outCapped = await fetchWatchedRequestIdsWithAbort(
      ['req-0', `req-${MAX_REVIEW_REQUESTS_WATCHED_IDS + 25}`],
      new AbortController(),
      {
        isCurrent: () => true,
        onAnonymous: () => {},
        onReady: (map) => {
          cappedMap = map;
        },
        onFailed: () => {},
      },
      (async () =>
        makeStreamResponse({
          chunks: [
            new TextEncoder().encode(
              JSON.stringify({ ok: true, watched_ids: hugeWatched })
            ),
          ],
        }).response) as typeof fetch
    );
    assert.equal(outCapped, 'ready');
    assert.ok(cappedMap !== null);
    assert.equal(cappedMap['req-0'], true);
    assert.equal(
      cappedMap[`req-${MAX_REVIEW_REQUESTS_WATCHED_IDS + 25}`],
      false
    );
  });

  it('exports bounded constants and preserves source-level hardening invariants', () => {
    assert.ok(MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES > 0);
    assert.ok(MAX_REVIEW_REQUESTS_MUTATION_RESPONSE_BYTES > 0);
    assert.ok(MAX_REVIEW_REQUESTS_WATCH_SYNC_RESPONSE_BYTES > 0);
    assert.ok(REVIEW_REQUESTS_SUBMIT_TIMEOUT_MS > 0);
    assert.ok(REVIEW_REQUESTS_WATCH_TIMEOUT_MS > 0);
    assert.ok(REVIEW_REQUESTS_FEED_TIMEOUT_MS > 0);
    assert.ok(REVIEW_REQUESTS_WATCH_SYNC_TIMEOUT_MS > 0);

    const src = readFileSync(clientPath, 'utf8');
    assert.ok(src.includes('readBoundedJsonResponse'));
    assert.ok(src.includes('safeIsArray'));
    assert.ok(src.includes('forEachOwnArrayEntry'));
    assert.equal(
      (src.match(/credentials:\s*'same-origin'/g) ?? []).length >= 4,
      true,
      'All 4 fetch flows must set credentials: same-origin'
    );
    assert.equal(
      (src.match(/cache:\s*'no-store'/g) ?? []).length >= 4,
      true,
      'All 4 fetch flows must set cache: no-store'
    );
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
