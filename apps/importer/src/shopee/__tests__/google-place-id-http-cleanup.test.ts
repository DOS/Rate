/**
 * Deterministic HTTP body cancellation and 429 retry backoff tests for
 * resolve-google-place-ids and refresh-google-place-ids (DOS/Rate#4955).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_RETRY_429_DELAYS_MS,
  GoogleStopError,
  createGoogleSearch,
  type PlaceRow,
} from '../jobs/resolve-google-place-ids.js';
import { createGoogleIdCheck } from '../jobs/refresh-google-place-ids.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';

const SAMPLE_PLACE: PlaceRow = {
  masterId: 'id-cafe-1',
  modelKey: 'cafe:highlands',
  name: 'Highlands Coffee',
  address: '1 Nguyen Hue, Quan 1',
  lat: 10.7769,
  lng: 106.7009,
};

function makeTrackedResponse(
  status: number,
  bodyText = '{"error":{"message":"err"}}'
): { response: Response; isCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json' },
    }),
    isCancelled: () => cancelled,
  };
}

describe('resolve-google-place-ids HTTP body cleanup (DOS/Rate#4955)', () => {
  it('cancels unread response bodies on 401, 403, and 5xx error paths', async () => {
    for (const status of [401, 403, 500, 502, 503]) {
      const tracked = makeTrackedResponse(status);
      const search = createGoogleSearch(
        'test-key',
        (async () => tracked.response) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      if (status === 401 || status === 403) {
        await assert.rejects(search(SAMPLE_PLACE), GoogleStopError);
      } else {
        await assert.rejects(search(SAMPLE_PLACE), new RegExp(`Google answered ${status}`));
      }
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} unread body must be cancelled`);
    }
  });

  it('consumes 200 response normally without cancelling stream', async () => {
    const tracked = makeTrackedResponse(
      200,
      JSON.stringify({
        places: [
          {
            id: ID_A,
            displayName: { text: 'Highlands Coffee' },
            location: { latitude: 10.7769, longitude: 106.7009 },
          },
        ],
      })
    );
    const search = createGoogleSearch(
      'test-key',
      (async () => tracked.response) as unknown as typeof fetch,
      { minIntervalMs: 0 }
    );
    const out = await search(SAMPLE_PLACE);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.id, ID_A);
    assert.equal(tracked.isCancelled(), false);
  });
});

describe('refresh-google-place-ids HTTP body cleanup & 429 retry backoff (DOS/Rate#4955)', () => {
  it('cancels unread response bodies on 401, 403, and 5xx error paths', async () => {
    for (const status of [401, 403, 500, 502, 503]) {
      const tracked = makeTrackedResponse(status);
      const check = createGoogleIdCheck(
        'test-key',
        (async () => tracked.response) as unknown as typeof fetch,
        { minIntervalMs: 0 }
      );
      if (status === 401 || status === 403) {
        await assert.rejects(check(ID_A), GoogleStopError);
      } else {
        await assert.rejects(check(ID_A), new RegExp(`Google answered ${status}`));
      }
      assert.equal(tracked.isCancelled(), true, `HTTP ${status} unread body must be cancelled`);
    }
  });

  it('retries transient 429 with bounded backoff, cancels 429 bodies, and succeeds on recovery', async () => {
    let clock = 1000;
    const sleeps: number[] = [];
    const tracked429A = makeTrackedResponse(429);
    const tracked429B = makeTrackedResponse(429);
    const tracked200 = makeTrackedResponse(200, JSON.stringify({ id: ID_B }));
    const responses = [tracked429A.response, tracked429B.response, tracked200.response];
    let attempts = 0;

    const check = createGoogleIdCheck(
      'test-key',
      (async () => {
        const res = responses[attempts]!;
        attempts += 1;
        return res;
      }) as unknown as typeof fetch,
      {
        now: () => clock,
        sleep: async ms => {
          sleeps.push(ms);
          clock += ms;
        },
      }
    );

    const outcome = await check(ID_A);
    assert.deepEqual(outcome, { kind: 'moved', id: ID_B });
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [...DEFAULT_RETRY_429_DELAYS_MS]);
    assert.equal(tracked429A.isCancelled(), true, 'first 429 body must be cancelled');
    assert.equal(tracked429B.isCancelled(), true, 'second 429 body must be cancelled');
    assert.equal(tracked200.isCancelled(), false, 'final 200 body consumed normally');
  });

  it('throws GoogleStopError after exhausting bounded 429 retries and cancels every 429 body', async () => {
    let clock = 1000;
    const sleeps: number[] = [];
    const trackedResponses = [
      makeTrackedResponse(429),
      makeTrackedResponse(429),
      makeTrackedResponse(429),
    ];
    let attempts = 0;

    const check = createGoogleIdCheck(
      'test-key',
      (async () => {
        const item = trackedResponses[attempts]!;
        attempts += 1;
        return item.response;
      }) as unknown as typeof fetch,
      {
        now: () => clock,
        sleep: async ms => {
          sleeps.push(ms);
          clock += ms;
        },
      }
    );

    await assert.rejects(check(ID_A), GoogleStopError);
    assert.equal(attempts, DEFAULT_RETRY_429_DELAYS_MS.length + 1);
    assert.deepEqual(sleeps, [...DEFAULT_RETRY_429_DELAYS_MS]);
    for (const [idx, item] of trackedResponses.entries()) {
      assert.equal(item.isCancelled(), true, `429 attempt ${idx} body must be cancelled`);
    }
  });
});
