import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import type { LeaderboardHubCategoryPreview } from '@/lib/leaderboard-hub';
import { fetchAllLeaderboardHubPreviews } from '../leaderboard-hub-fetch';

const SAMPLE_PREVIEW: LeaderboardHubCategoryPreview = {
  slug: 'smartphones',
  totalCount: 42,
  viewCount: 1500,
  activityScore: 95,
  items: [
    {
      id: 'phone-1',
      slug: 'alpha-phone',
      name: 'Alpha Phone',
      brand: 'Alpha',
      productHref: '/smartphones/alpha-phone',
      thumbnail: '',
      userScore5: 4.5,
      authenticCount: 12,
      expertScore10: 8.4,
      priceText: '10.000.000 ₫',
    },
  ],
};

function makeStream(
  chunks: readonly Uint8Array[],
  onCancel?: () => void
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe('fetchAllLeaderboardHubPreviews (DOS/Rate#7112)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns previews for a valid response and forwards encoded locale, signal, and redirect: error', async () => {
    const controller = new AbortController();
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedUrl = String(input);
      capturedInit = init;
      const body = new TextEncoder().encode(
        JSON.stringify({ previews: [SAMPLE_PREVIEW] })
      );
      return new Response(makeStream([body]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await fetchAllLeaderboardHubPreviews(
      'en & vi/test',
      controller.signal
    );

    assert.equal(
      capturedUrl,
      '/api/leaderboard-rows?view=hub&locale=en%20%26%20vi%2Ftest'
    );
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(capturedInit?.signal, controller.signal);
    assert.deepEqual(result, [SAMPLE_PREVIEW]);
  });

  it('cancels unread body and returns null on non-200 HTTP responses', async () => {
    for (const status of [404, 500, 503]) {
      let cancelCalls = 0;
      const controller = new AbortController();

      globalThis.fetch = (async () =>
        ({
          ok: false,
          status,
          body: {
            cancel: () => {
              cancelCalls += 1;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      const result = await fetchAllLeaderboardHubPreviews(
        'vi',
        controller.signal
      );

      assert.equal(result, null, `HTTP ${status} must return null`);
      assert.equal(
        cancelCalls,
        1,
        `HTTP ${status} must cancel the unread response body`
      );
    }
  });

  it('returns null and cancels body when content-length exceeds the byte limit', async () => {
    let cancelCalls = 0;
    const controller = new AbortController();

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '1000001' }),
        body: {
          cancel: () => {
            cancelCalls += 1;
            return Promise.resolve();
          },
        },
      }) as unknown as Response) as typeof fetch;

    const result = await fetchAllLeaderboardHubPreviews(
      'en',
      controller.signal
    );

    assert.equal(result, null);
    assert.equal(cancelCalls, 1);
  });

  it('returns null and cancels stream reader when streamed body exceeds the byte limit', async () => {
    let cancelCalls = 0;
    const controller = new AbortController();
    const oversizedChunk = new Uint8Array(1_000_001);
    const trailingChunk = new Uint8Array(16);

    // Keep a second chunk queued so the stream stays open when the byte limit
    // triggers (a single chunk stream closes immediately before cancel runs).
    globalThis.fetch = (async () =>
      new Response(
        makeStream([oversizedChunk, trailingChunk], () => {
          cancelCalls += 1;
        }),
        { status: 200 }
      )) as typeof fetch;

    const result = await fetchAllLeaderboardHubPreviews(
      'vi',
      controller.signal
    );

    assert.equal(result, null);
    assert.equal(cancelCalls, 1);
  });

  it('returns null on invalid JSON bodies', async () => {
    const controller = new AbortController();
    const invalidBytes = new TextEncoder().encode('{"previews":[unterminated');

    globalThis.fetch = (async () =>
      new Response(makeStream([invalidBytes]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const result = await fetchAllLeaderboardHubPreviews(
      'en',
      controller.signal
    );

    assert.equal(result, null);
  });

  it('returns null for non-object, empty, missing, or non-array previews payloads', async () => {
    const payloads: readonly unknown[] = [
      null,
      'invalid',
      123,
      true,
      [],
      {},
      { previews: [] },
      { previews: null },
      { previews: 'not-an-array' },
      { previews: 42 },
      { previews: { length: 1 } },
    ];

    for (const payload of payloads) {
      const controller = new AbortController();
      const bytes = new TextEncoder().encode(JSON.stringify(payload));

      globalThis.fetch = (async () =>
        new Response(makeStream([bytes]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      const result = await fetchAllLeaderboardHubPreviews(
        'vi',
        controller.signal
      );

      assert.equal(
        result,
        null,
        `Payload ${JSON.stringify(payload)} must return null`
      );
    }
  });

  it('ignores prototype-inherited previews properties via own-property guard', async () => {
    const controller = new AbortController();
    const bytes = new TextEncoder().encode('{}');

    Object.defineProperty(Object.prototype, 'previews', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: [SAMPLE_PREVIEW],
    });

    try {
      globalThis.fetch = (async () =>
        new Response(makeStream([bytes]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      const result = await fetchAllLeaderboardHubPreviews(
        'en',
        controller.signal
      );

      assert.equal(result, null);
    } finally {
      delete (Object.prototype as { previews?: unknown }).previews;
    }
  });

  it('propagates fetch rejection when signal is already aborted', async () => {
    const controller = new AbortController();
    const abortError = new DOMException('Request aborted', 'AbortError');
    controller.abort(abortError);
    let sawAbortedSignal = false;

    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      sawAbortedSignal = Boolean(init?.signal?.aborted);
      throw abortError;
    }) as typeof fetch;

    await assert.rejects(
      () => fetchAllLeaderboardHubPreviews('en', controller.signal),
      (err: unknown) => err === abortError
    );
    assert.equal(sawAbortedSignal, true);
  });

  it('cancels stream reading and returns null when signal aborts mid-response', async () => {
    const controller = new AbortController();
    let cancelCalls = 0;

    const stallingStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {
          // Never resolves so the abort listener wins the race.
        });
      },
      cancel() {
        cancelCalls += 1;
      },
    });

    globalThis.fetch = (async () =>
      new Response(stallingStream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const pending = fetchAllLeaderboardHubPreviews('vi', controller.signal);
    queueMicrotask(() => {
      controller.abort();
    });
    const result = await pending;

    assert.equal(result, null);
    assert.equal(cancelCalls, 1);
  });
});
