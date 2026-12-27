import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { describe, it } from 'node:test';
import {
  GOOGLE_PLACES_DAILY_CAP_ENV,
  GOOGLE_PLACES_KEY_ENV,
  createGooglePlacesPhotoClient,
  createNodeFetch,
} from '../google-places-photos';

const PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const PHOTO_NAME = (n: number) =>
  `places/${PID}/photos/AUGgtSjphoto${String(n).padStart(8, '0')}`;
const VALID_ENV = {
  [GOOGLE_PLACES_KEY_ENV]: 'wave156-test-key',
  [GOOGLE_PLACES_DAILY_CAP_ENV]: '20',
};
const VALID_PHOTO_URI = 'https://lh3.googleusercontent.com/places/abc=s1200';
const VALID_MAPS_URI = 'https://maps.google.com/?cid=123';

function makeValidDetailsPayload(photoCount = 3) {
  return {
    googleMapsUri: VALID_MAPS_URI,
    photos: Array.from({ length: photoCount }, (_, i) => ({
      name: PHOTO_NAME(i),
      widthPx: 1200,
      heightPx: 900,
      authorAttributions: [
        {
          displayName: 'An Nguyen',
          uri: 'https://maps.google.com/maps/contrib/1',
        },
      ],
    })),
  };
}

function makeFakePlacesFetch(photoCount = 3) {
  const seen: string[] = [];
  const fetchImpl = (async (input: string) => {
    seen.push(String(input));
    if (String(input).includes('/media')) {
      return Response.json({ photoUri: VALID_PHOTO_URI });
    }
    return Response.json(makeValidDetailsPayload(photoCount));
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function makeStreamBodyWithCancelCounter(bodyText = '{"ok":true}') {
  let cancelCalls = 0;
  let readCalls = 0;
  const encoded = new TextEncoder().encode(bodyText);
  return {
    get cancelCalls() {
      return cancelCalls;
    },
    get readCalls() {
      return readCalls;
    },
    body: {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
      getReader() {
        return {
          async read() {
            readCalls += 1;
            return { done: false, value: encoded };
          },
          cancel() {
            cancelCalls += 1;
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    },
  };
}

function makeJsonReaderResponse(value: unknown, status = 200, ok = true) {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    // Custom fetchImpl tests that need non-JSON-serializable values (symbols, getters, sparse arrays)
    // cannot go through JSON.parse; this helper is for valid JSON payloads.
    async text() {
      return JSON.stringify(value);
    },
  } as unknown as Response;
}

describe('Wave 156: google-places-photos options validation & NaN spend-cap guard (DOS/Rate#5479)', () => {
  it('rejects non-finite, negative, fractional, -0, and non-integer options without poisoning spentToday or galleryToday', async () => {
    const { fetchImpl, seen } = makeFakePlacesFetch(5);
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      env: {
        ...VALID_ENV,
        [GOOGLE_PLACES_DAILY_CAP_ENV]: '4',
      },
    });

    const invalidOptions: unknown[] = [
      null,
      'bad',
      123,
      [],
      Object.create({ count: 1 }),
      Object.defineProperty({ count: 1 }, '__proto__', {
        value: {},
        enumerable: true,
      }),
      Object.defineProperty({}, 'count', { set() {}, enumerable: true }),
      Object.defineProperty({}, 'count', {
        get() {
          throw new Error('count getter boom');
        },
        enumerable: true,
      }),
      Object.defineProperty({}, 'skip', { set() {}, enumerable: true }),
      Object.defineProperty({}, 'timeoutMs', {
        get() {
          throw new Error('timeout getter boom');
        },
        enumerable: true,
      }),
      Object.defineProperty({}, 'budget', { set() {}, enumerable: true }),
      { count: Number.NaN },
      { count: Number.POSITIVE_INFINITY },
      { count: Number.NEGATIVE_INFINITY },
      { count: 0 },
      { count: -1 },
      { count: -0 },
      { count: 1.5 },
      { count: '2' },
      { count: null },
      { count: Number.MAX_SAFE_INTEGER + 1 },
      { skip: Number.NaN },
      { skip: Number.POSITIVE_INFINITY },
      { skip: -1 },
      { skip: -0 },
      { skip: 1.5 },
      { skip: '1' },
      { timeoutMs: Number.NaN },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { timeoutMs: Number.NEGATIVE_INFINITY },
      { timeoutMs: 0 },
      { timeoutMs: -500 },
      { timeoutMs: -0 },
      { timeoutMs: 500.5 },
      { timeoutMs: '1000' },
      { budget: 'admin' },
      { budget: '' },
      { budget: 'COVER' },
      { budget: null },
    ];

    for (const opts of invalidOptions) {
      const result = await client.fetchPlacePhotos(
        PID,
        opts as Parameters<typeof client.fetchPlacePhotos>[1]
      );
      assert.equal(result, null);
    }

    assert.equal(
      seen.length,
      0,
      'invalid options must never trigger network I/O'
    );
    assert.equal(client.state().spentToday, 0);
    assert.equal(client.state().galleryToday, 0);
    assert.equal(client.state().breakerOpen, false);
    assert.equal(client.available('invalid' as 'cover'), false);

    // Daily cap (4 calls = 2 covers) must remain intact after invalid option attempts.
    assert.ok(await client.fetchPlacePhotos(PID, { count: 1 }));
    assert.ok(
      await client.fetchPlacePhotos('ChIJsecondPlaceId0000', { count: 1 })
    );
    assert.equal(client.state().spentToday, 4);
    assert.equal(
      await client.fetchPlacePhotos('ChIJthirdPlaceId00000', { count: 1 }),
      null
    );
    assert.equal(seen.length, 4);
  });

  it('validates now() finiteness and fails closed without throwing or bypassing breaker/cap', async () => {
    const badClockValues: Array<() => number> = [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => Number.NEGATIVE_INFINITY,
      () => 9e15,
      () => -9e15,
      () => '1700000000000' as unknown as number,
      () => {
        throw new Error('clock boom');
      },
    ];

    for (const badNow of badClockValues) {
      const { fetchImpl, seen } = makeFakePlacesFetch(2);
      const client = createGooglePlacesPhotoClient({
        fetchImpl,
        now: badNow,
        env: VALID_ENV,
      });
      assert.equal(client.available('cover'), false);
      assert.equal(client.available('gallery'), false);
      assert.equal(await client.fetchPlacePhotos(PID, { count: 1 }), null);
      assert.equal(seen.length, 0);
      assert.deepEqual(client.state(), {
        spentToday: 0,
        galleryToday: 0,
        breakerOpen: false,
      });
    }

    // Open breaker with valid clock, then break clock: breaker must remain closed-off (fail closed)
    let t: number = Date.parse('2026-12-27T01:00:00Z');
    let failWith500 = true;
    let calls = 0;
    const client = createGooglePlacesPhotoClient({
      now: () => t,
      env: VALID_ENV,
      fetchImpl: (async () => {
        calls += 1;
        if (failWith500) {
          return new Response('{}', { status: 500 });
        }
        return Response.json(makeValidDetailsPayload(1));
      }) as unknown as typeof fetch,
    });

    assert.equal(await client.fetchPlacePhotos(PID, { count: 1 }), null);
    assert.equal(calls, 1);
    assert.equal(client.state().breakerOpen, true);

    failWith500 = false;
    t = Number.NaN;
    assert.equal(client.available('cover'), false);
    assert.equal(client.state().breakerOpen, true);
    assert.equal(await client.fetchPlacePhotos(PID, { count: 1 }), null);
    assert.equal(calls, 1, 'NaN clock must never bypass an open breaker');
  });

  it('fails fast before initial details call when remaining() <= 0 and refunds all reserved calls', async () => {
    let clockCalls = 0;
    const base = Date.parse('2026-12-27T02:00:00Z');
    const { fetchImpl, seen } = makeFakePlacesFetch(3);
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      env: VALID_ENV,
      now: () => {
        clockCalls += 1;
        // First read (startMs) returns base; second read (initial remaining) jumps past timeoutMs.
        return clockCalls === 1 ? base : base + 20_000;
      },
    });

    const result = await client.fetchPlacePhotos(PID, {
      count: 3,
      timeoutMs: 1_000,
    });
    assert.equal(result, null);
    assert.equal(seen.length, 0, 'no network I/O when initial remaining <= 0');
    assert.equal(
      client.state().spentToday,
      0,
      'all 1 + count reserved calls must be refunded'
    );
    assert.equal(client.state().breakerOpen, false);
  });
});

describe('Wave 156: AbortController + setTimeout cleanup (DOS/Rate#5479)', () => {
  it('replaces AbortSignal.timeout with per-request AbortController + clearTimeout in finally', async () => {
    const source = readFileSync(
      new URL('../google-places-photos.ts', import.meta.url),
      'utf8'
    );
    assert.equal(
      /AbortSignal\.timeout/.test(source),
      false,
      'google-places-photos.ts must not use AbortSignal.timeout'
    );
    assert.match(source, /new AbortController\(\)/);
    assert.match(source, /clearTimeout\(/);

    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const id = origSetTimeout(...args);
      activeTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) activeTimers.delete(id);
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const { fetchImpl } = makeFakePlacesFetch(2);
      const client = createGooglePlacesPhotoClient({
        fetchImpl,
        env: VALID_ENV,
      });
      const res = await client.fetchPlacePhotos(PID, {
        count: 2,
        timeoutMs: 10_000,
      });
      assert.equal(res?.photos.length, 2);
      assert.equal(
        activeTimers.size,
        0,
        'all per-request timers must be cleared in finally'
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('aborts hanging fetchImpl that ignores AbortSignal, opens outage breaker, and cancels late response body', async () => {
    let resolveLate!: (res: Response) => void;
    const lateStream = makeStreamBodyWithCancelCounter();
    let seenSignal: AbortSignal | null | undefined;
    let nowMs = Date.parse('2026-12-27T02:00:00Z');

    const client = createGooglePlacesPhotoClient({
      env: VALID_ENV,
      now: () => nowMs,
      fetchImpl: ((_input, init) => {
        seenSignal = init?.signal;
        return new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      }) as typeof fetch,
    });

    const result = await client.fetchPlacePhotos(PID, {
      count: 2,
      timeoutMs: 500,
    });
    assert.equal(result, null);
    assert.equal(seenSignal?.aborted, true);
    assert.equal(client.state().spentToday, 1);
    assert.equal(client.state().breakerOpen, true);

    // Late resolution must cancel unread body without throwing or unhandled rejection.
    resolveLate({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: lateStream.body,
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateStream.cancelCalls, 1);

    nowMs += 60_001;
    assert.equal(client.state().breakerOpen, false);
  });
});

describe('Wave 156: response object, ok/status consistency, 1xx/204/205/3xx guards (DOS/Rate#5479)', () => {
  it('rejects 1xx, 205, 3xx, contradictory ok/status, and malformed response objects while opening outage breaker and cancelling unread bodies', async () => {
    const outageCases: Array<{
      readonly label: string;
      readonly makeRes: (body: unknown) => unknown;
      readonly expectCancel: boolean;
    }> = [
      { label: 'null response', makeRes: () => null, expectCancel: false },
      {
        label: 'primitive response',
        makeRes: () => '200 OK',
        expectCancel: false,
      },
      { label: 'array response', makeRes: () => [], expectCancel: false },
      {
        label: 'own __proto__ response',
        makeRes: (body) =>
          Object.defineProperty({ ok: true, status: 200, body }, '__proto__', {
            value: {},
            enumerable: true,
          }),
        expectCancel: true,
      },
      {
        label: 'inherited prototype response',
        makeRes: (body) =>
          Object.assign(Object.create({ ok: true, status: 200 }), { body }),
        expectCancel: true,
      },
      {
        label: 'write-only ok accessor',
        makeRes: (body) =>
          Object.defineProperty({ status: 200, body }, 'ok', {
            set() {},
            enumerable: true,
          }),
        expectCancel: true,
      },
      {
        label: 'throwing status getter',
        makeRes: (body) =>
          Object.defineProperty({ ok: true, body }, 'status', {
            get() {
              throw new Error('status getter boom');
            },
            enumerable: true,
          }),
        expectCancel: true,
      },
      {
        label: 'non-boolean ok',
        makeRes: (body) => ({ ok: 1, status: 200, body }),
        expectCancel: true,
      },
      {
        label: 'non-integer status 200.5',
        makeRes: (body) => ({ ok: true, status: 200.5, body }),
        expectCancel: true,
      },
      {
        label: 'status NaN',
        makeRes: (body) => ({ ok: false, status: Number.NaN, body }),
        expectCancel: true,
      },
      {
        label: 'status 99 out of range',
        makeRes: (body) => ({ ok: false, status: 99, body }),
        expectCancel: true,
      },
      {
        label: 'status 600 out of range',
        makeRes: (body) => ({ ok: false, status: 600, body }),
        expectCancel: true,
      },
      {
        label: 'contradictory ok:true status:500',
        makeRes: (body) => ({ ok: true, status: 500, body }),
        expectCancel: true,
      },
      {
        label: 'contradictory ok:true status:404',
        makeRes: (body) => ({ ok: true, status: 404, body }),
        expectCancel: true,
      },
      {
        label: 'contradictory ok:true status:302',
        makeRes: (body) => ({ ok: true, status: 302, body }),
        expectCancel: true,
      },
      {
        label: 'contradictory ok:false status:200',
        makeRes: (body) => ({ ok: false, status: 200, body }),
        expectCancel: true,
      },
      {
        label: 'contradictory ok:false status:204',
        makeRes: (body) => ({ ok: false, status: 204, body }),
        expectCancel: true,
      },
      {
        label: '1xx status 100',
        makeRes: (body) => ({ ok: false, status: 100, body }),
        expectCancel: true,
      },
      {
        label: '1xx status 103',
        makeRes: (body) => ({ ok: false, status: 103, body }),
        expectCancel: true,
      },
      {
        label: '205 Reset Content',
        makeRes: (body) => ({ ok: true, status: 205, body }),
        expectCancel: true,
      },
      {
        label: '3xx status 302',
        makeRes: (body) => ({ ok: false, status: 302, body }),
        expectCancel: true,
      },
      {
        label: '3xx status 304',
        makeRes: (body) => ({ ok: false, status: 304, body }),
        expectCancel: true,
      },
    ];

    for (const tc of outageCases) {
      let nowMs = Date.parse('2026-12-27T02:00:00Z');
      const stream = makeStreamBodyWithCancelCounter();
      const client = createGooglePlacesPhotoClient({
        env: VALID_ENV,
        now: () => nowMs,
        fetchImpl: (async () => tc.makeRes(stream.body)) as typeof fetch,
      });

      const result = await client.fetchPlacePhotos(PID, { count: 2 });
      assert.equal(result, null, `${tc.label} must return null`);
      assert.equal(
        client.state().spentToday,
        1,
        `${tc.label} must refund unissued photo calls`
      );
      assert.equal(
        stream.readCalls,
        0,
        `${tc.label} must not read body stream`
      );
      if (tc.expectCancel) {
        assert.equal(
          stream.cancelCalls,
          1,
          `${tc.label} must cancel unread body`
        );
      }
      assert.equal(
        client.state().breakerOpen,
        true,
        `${tc.label} must open outage breaker`
      );
      nowMs += 59_000;
      assert.equal(
        client.state().breakerOpen,
        true,
        `${tc.label} stays open at 59s`
      );
      nowMs += 1_001;
      assert.equal(
        client.state().breakerOpen,
        false,
        `${tc.label} closes after 60s`
      );
    }
  });

  it('rejects 204 No Content and cancels unread body without opening the outage breaker', async () => {
    const stream = makeStreamBodyWithCancelCounter();
    const client = createGooglePlacesPhotoClient({
      env: VALID_ENV,
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 204,
          headers: new Headers(),
          body: stream.body,
        }) as unknown as Response) as typeof fetch,
    });

    const result = await client.fetchPlacePhotos(PID, { count: 2 });
    assert.equal(result, null);
    assert.equal(stream.readCalls, 0);
    assert.equal(stream.cancelCalls, 1);
    assert.equal(client.state().spentToday, 1);
    assert.equal(
      client.state().breakerOpen,
      false,
      '204 must not trip BREAKER_OUTAGE_MS'
    );
  });
});

describe('Wave 156: strict plain-record, accessor, getter, env, error envelope & dense-array checks (DOS/Rate#5479)', () => {
  it('hardens deps.env against __proto__, inherited props, accessors, throwing getters, control chars, and lone surrogates', async () => {
    const badEnvs: unknown[] = [
      Object.defineProperty({ ...VALID_ENV }, '__proto__', {
        value: {},
        enumerable: true,
      }),
      Object.create(VALID_ENV),
      Object.defineProperty(
        { [GOOGLE_PLACES_DAILY_CAP_ENV]: '20' },
        GOOGLE_PLACES_KEY_ENV,
        { set() {}, enumerable: true }
      ),
      Object.defineProperty(
        { [GOOGLE_PLACES_DAILY_CAP_ENV]: '20' },
        GOOGLE_PLACES_KEY_ENV,
        {
          get() {
            throw new Error('env key getter boom');
          },
          enumerable: true,
        }
      ),
      Object.defineProperty(
        { [GOOGLE_PLACES_KEY_ENV]: 'valid-key' },
        GOOGLE_PLACES_DAILY_CAP_ENV,
        {
          get() {
            throw new Error('env cap getter boom');
          },
          enumerable: true,
        }
      ),
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\r\nX-Injected: 1' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\nkey' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\rkey' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\u0000key' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\u001fkey' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\u007fkey' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\uD800key' },
      { ...VALID_ENV, [GOOGLE_PLACES_KEY_ENV]: 'bad\uDC00key' },
      { ...VALID_ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '2\n0' },
      { ...VALID_ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '20\u0000' },
      { ...VALID_ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '20\uD800' },
    ];

    for (const env of badEnvs) {
      const { fetchImpl, seen } = makeFakePlacesFetch(2);
      const client = createGooglePlacesPhotoClient({
        fetchImpl,
        env: env as Record<string, string | undefined>,
      });
      assert.equal(client.available(), false);
      assert.equal(await client.fetchPlacePhotos(PID, { count: 1 }), null);
      assert.equal(seen.length, 0);
    }

    // Trailing newline (e.g. secret piped via echo) is trimmed and still accepted.
    {
      const { fetchImpl } = makeFakePlacesFetch(1);
      const trimmedClient = createGooglePlacesPhotoClient({
        fetchImpl,
        env: {
          [GOOGLE_PLACES_KEY_ENV]: 'wave156-test-key\n',
          [GOOGLE_PLACES_DAILY_CAP_ENV]: '20\n',
        },
      });
      assert.equal(trimmedClient.available(), true);
      assert.equal(
        (await trimmedClient.fetchPlacePhotos(PID, { count: 1 }))?.photos
          .length,
        1
      );
    }

    // Null-prototype env with clean own properties still works.
    const cleanNullProtoEnv = Object.assign(
      Object.create(null) as Record<string, string>,
      VALID_ENV
    );
    const { fetchImpl } = makeFakePlacesFetch(1);
    const okClient = createGooglePlacesPhotoClient({
      fetchImpl,
      env: cleanNullProtoEnv,
    });
    assert.equal(okClient.available(), true);
    assert.equal(
      (await okClient.fetchPlacePhotos(PID, { count: 1 }))?.photos.length,
      1
    );
  });

  it('requires error.status to be strictly string-typed and rejects __proto__ in error envelopes', async () => {
    const nonQuotaErrorBodies = [
      '{"__proto__":{},"error":{"status":"RESOURCE_EXHAUSTED"}}',
      '{"error":{"__proto__":{},"status":"RESOURCE_EXHAUSTED"}}',
      '{"error":{"status":429}}',
      '{"error":{"status":["RESOURCE_EXHAUSTED"]}}',
      '{"error":{"status":{"nested":"RESOURCE_EXHAUSTED"}}}',
    ];

    for (const rawJson of nonQuotaErrorBodies) {
      const client = createGooglePlacesPhotoClient({
        env: VALID_ENV,
        fetchImpl: (async () =>
          new Response(rawJson, { status: 400 })) as typeof fetch,
      });
      assert.equal(await client.fetchPlacePhotos(PID, { count: 2 }), null);
      assert.equal(client.state().spentToday, 1);
      assert.equal(
        client.state().breakerOpen,
        false,
        `non-string or __proto__ error envelope must not trip quota breaker: ${rawJson}`
      );
    }

    // Legitimate string error.status === 'RESOURCE_EXHAUSTED' still trips 30m quota breaker.
    let nowMs = Date.parse('2026-12-27T02:00:00Z');
    const quotaClient = createGooglePlacesPhotoClient({
      env: VALID_ENV,
      now: () => nowMs,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
          {
            status: 400,
          }
        )) as typeof fetch,
    });
    assert.equal(await quotaClient.fetchPlacePhotos(PID, { count: 2 }), null);
    assert.equal(quotaClient.state().breakerOpen, true);
    nowMs += 29 * 60_000;
    assert.equal(quotaClient.state().breakerOpen, true);
    nowMs += 60_001;
    assert.equal(quotaClient.state().breakerOpen, false);
  });

  it('rejects own __proto__ in details.body, photo items, authorAttributions entries, and media.body', async () => {
    // 1. Own __proto__ on details.body -> null + refund all photo calls
    {
      const seen: string[] = [];
      const client = createGooglePlacesPhotoClient({
        env: VALID_ENV,
        fetchImpl: (async (input: string) => {
          seen.push(String(input));
          return new Response(
            `{"__proto__":{},"googleMapsUri":"${VALID_MAPS_URI}","photos":[{"name":"${PHOTO_NAME(0)}"}]}`,
            { status: 200 }
          );
        }) as unknown as typeof fetch,
      });
      assert.equal(await client.fetchPlacePhotos(PID, { count: 3 }), null);
      assert.equal(seen.length, 1);
      assert.equal(client.state().spentToday, 1);
    }

    // 2. Own __proto__ on a photo item skips only that item; clean sibling still loads
    {
      const seen: string[] = [];
      const client = createGooglePlacesPhotoClient({
        env: VALID_ENV,
        fetchImpl: (async (input: string) => {
          seen.push(String(input));
          if (String(input).includes('/media')) {
            return makeJsonReaderResponse({ photoUri: VALID_PHOTO_URI });
          }
          return new Response(
            `{"googleMapsUri":"${VALID_MAPS_URI}","photos":[{"__proto__":{},"name":"${PHOTO_NAME(0)}"},{"name":"${PHOTO_NAME(1)}","authorAttributions":[{"__proto__":{},"displayName":"Bad"},{"displayName":"Good Author","uri":"https://maps.google.com/maps/contrib/9"}]}]}`,
            { status: 200 }
          );
        }) as unknown as typeof fetch,
      });
      const set = await client.fetchPlacePhotos(PID, { count: 2 });
      assert.equal(set?.photos.length, 1);
      assert.deepEqual(set?.photos[0]?.attributions, [
        {
          name: 'Good Author',
          url: 'https://maps.google.com/maps/contrib/9',
        },
      ]);
      assert.equal(seen.length, 2);
      assert.equal(client.state().spentToday, 2);
    }

    // 3. Own __proto__ on media.body -> dropped safely
    {
      const client = createGooglePlacesPhotoClient({
        env: VALID_ENV,
        fetchImpl: (async (input: string) => {
          if (String(input).includes('/media')) {
            return new Response(
              `{"__proto__":{},"photoUri":"${VALID_PHOTO_URI}"}`,
              { status: 200 }
            );
          }
          return Response.json(makeValidDetailsPayload(1));
        }) as unknown as typeof fetch,
      });
      assert.equal(await client.fetchPlacePhotos(PID, { count: 1 }), null);
    }
  });

  it('rejects sparse photos and authorAttributions arrays, write-only accessors, and throwing getters via JSON.parse reviver/object edge cases and refunds unissued calls', async () => {
    // Also verify sparse / throwing / write-only arrays when JSON.parse is bypassed or when runtime objects flow through:
    // Use an overridden JSON.parse scoped narrowly to this test to exercise non-JSON-serialized object shapes
    // returned from readBoundedJsonResponse.
    const origJsonParse = JSON.parse;

    try {
      // Case A: sparse photos array -> rejected + refunds all unissued photo calls
      {
        const sparsePhotos: unknown[] = [];
        sparsePhotos[0] = { name: PHOTO_NAME(0) };
        sparsePhotos[2] = { name: PHOTO_NAME(2) }; // index 1 is a hole
        JSON.parse = () => ({
          googleMapsUri: VALID_MAPS_URI,
          photos: sparsePhotos,
        });
        const seen: string[] = [];
        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async (input: string) => {
            seen.push(String(input));
            return new Response('{}', { status: 200 });
          }) as unknown as typeof fetch,
        });
        assert.equal(await client.fetchPlacePhotos(PID, { count: 3 }), null);
        assert.equal(seen.length, 1);
        assert.equal(client.state().spentToday, 1);
      }

      // Case B: throwing getter on details.body.photos -> null + refunds all unissued photo calls
      {
        const throwingDetails = Object.defineProperty(
          { googleMapsUri: VALID_MAPS_URI },
          'photos',
          {
            get() {
              throw new Error('photos getter exploded');
            },
            enumerable: true,
          }
        );
        JSON.parse = () => throwingDetails;
        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async () =>
            new Response('{}', { status: 200 })) as typeof fetch,
        });
        assert.equal(await client.fetchPlacePhotos(PID, { count: 4 }), null);
        assert.equal(client.state().spentToday, 1);
      }

      // Case C: write-only accessor on details.body.googleMapsUri -> null + refunds all unissued photo calls
      {
        const writeOnlyDetails = Object.defineProperty(
          { photos: [{ name: PHOTO_NAME(0) }] },
          'googleMapsUri',
          { set() {}, enumerable: true }
        );
        JSON.parse = () => writeOnlyDetails;
        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async () =>
            new Response('{}', { status: 200 })) as typeof fetch,
        });
        assert.equal(await client.fetchPlacePhotos(PID, { count: 2 }), null);
        assert.equal(client.state().spentToday, 1);
      }

      // Case D: subclassed photos array & write-only index accessor -> rejected + refunds calls
      {
        class SubArray extends Array {}
        const sub = new SubArray();
        sub.push({ name: PHOTO_NAME(0) });
        JSON.parse = () => ({ photos: sub });
        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async () =>
            new Response('{}', { status: 200 })) as typeof fetch,
        });
        assert.equal(await client.fetchPlacePhotos(PID, { count: 2 }), null);
        assert.equal(client.state().spentToday, 1);
      }

      // Case E: sparse authorAttributions & throwing attribution getter -> photo loads with safe attributions
      {
        const sparseAttrs: unknown[] = [];
        sparseAttrs[0] = { displayName: 'Alice' };
        sparseAttrs[2] = { displayName: 'Bob' }; // hole at index 1

        const throwingAttr = Object.defineProperty({}, 'displayName', {
          get() {
            throw new Error('attr boom');
          },
          enumerable: true,
        });
        const writeOnlyUriAttr = Object.defineProperty(
          { displayName: 'WriteOnlyUri' },
          'uri',
          { set() {}, enumerable: true }
        );

        let step = 0;
        JSON.parse = () => {
          step += 1;
          if (step === 1) {
            return {
              googleMapsUri: VALID_MAPS_URI,
              photos: [
                {
                  name: PHOTO_NAME(0),
                  widthPx: 800,
                  heightPx: 600,
                  authorAttributions: sparseAttrs,
                },
                {
                  name: PHOTO_NAME(1),
                  widthPx: 800,
                  heightPx: 600,
                  authorAttributions: [
                    throwingAttr,
                    writeOnlyUriAttr,
                    { displayName: 'Valid Name', uri: VALID_MAPS_URI },
                  ],
                },
              ],
            };
          }
          return { photoUri: VALID_PHOTO_URI };
        };

        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async () =>
            new Response('{}', { status: 200 })) as typeof fetch,
        });
        const set = await client.fetchPlacePhotos(PID, { count: 2 });
        assert.equal(set?.photos.length, 2);
        assert.deepEqual(set?.photos[0]?.attributions, []);
        assert.deepEqual(set?.photos[1]?.attributions, [
          { name: 'Valid Name', url: VALID_MAPS_URI },
        ]);
      }

      // Case F: error.status with throwing toString / Symbol / throwing getter -> no throw, no quota breaker
      for (const badErrPayload of [
        {
          error: {
            status: {
              toString() {
                return 'RESOURCE_EXHAUSTED';
              },
            },
          },
        },
        {
          error: {
            status: {
              toString() {
                throw new Error('toString boom');
              },
            },
          },
        },
        { error: { status: Symbol('RESOURCE_EXHAUSTED') } },
        {
          error: Object.defineProperty({}, 'status', {
            get() {
              throw new Error('error.status getter boom');
            },
            enumerable: true,
          }),
        },
        {
          error: Object.defineProperty({}, 'status', {
            set() {},
            enumerable: true,
          }),
        },
      ]) {
        JSON.parse = () => badErrPayload;
        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async () =>
            new Response('{}', { status: 400 })) as typeof fetch,
        });
        assert.equal(await client.fetchPlacePhotos(PID, { count: 2 }), null);
        assert.equal(client.state().spentToday, 1);
        assert.equal(client.state().breakerOpen, false);
      }

      // Case G: throwing getter / write-only accessor on media.body.photoUri -> null, no throw
      for (const badMedia of [
        Object.defineProperty({}, 'photoUri', {
          get() {
            throw new Error('photoUri getter boom');
          },
          enumerable: true,
        }),
        Object.defineProperty({}, 'photoUri', {
          set() {},
          enumerable: true,
        }),
      ]) {
        let step = 0;
        JSON.parse = () => {
          step += 1;
          if (step === 1) return makeValidDetailsPayload(1);
          return badMedia;
        };
        const client = createGooglePlacesPhotoClient({
          env: VALID_ENV,
          fetchImpl: (async () =>
            new Response('{}', { status: 200 })) as typeof fetch,
        });
        assert.equal(await client.fetchPlacePhotos(PID, { count: 1 }), null);
      }
    } finally {
      JSON.parse = origJsonParse;
    }
  });
});

describe('Wave 156: createNodeFetch protocol & strict Content-Length validation (DOS/Rate#5479)', () => {
  it('restricts createNodeFetch strictly to http: and https: protocols', async () => {
    const nodeFetch = createNodeFetch();
    const forbiddenUrls = [
      'file:///etc/passwd',
      'ftp://example.com/resource',
      'data:application/json,{"ok":true}',
      'ws://127.0.0.1:8080/socket',
      'wss://example.com/socket',
      'javascript:alert(1)',
    ];
    for (const badUrl of forbiddenUrls) {
      await assert.rejects(
        () => nodeFetch(badUrl),
        TypeError,
        `must reject unsupported protocol: ${badUrl}`
      );
    }
    await assert.rejects(
      () => nodeFetch(new URL('file:///tmp/test.txt')),
      TypeError
    );
  });

  it('validates Content-Length strictly against /^\\d+$/ and rejects conflicting multi-value lengths', async () => {
    const rawServer = createNetServer((socket) => {
      socket.once('data', (buf) => {
        const firstLine = buf.toString('utf8').split('\r\n')[0] ?? '';
        const target = firstLine.split(' ')[1] ?? '/';
        const parsed = new URL(target, 'http://127.0.0.1');
        const mode = parsed.searchParams.get('mode') ?? 'valid';

        if (mode === 'valid') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'conflict-comma') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11, 20\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'conflict-dup') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nContent-Length: 20\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'scientific') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1e2\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'plus-sign') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: +11\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'negative') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: -11\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'alpha') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: abc\r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'empty') {
          socket.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \r\n\r\n{"ok":true}'
          );
          socket.end();
          return;
        }
        if (mode === 'huge-digits') {
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${'9'.repeat(400)}\r\n\r\n{"ok":true}`
          );
          socket.end();
          return;
        }
        socket.end();
      });
    });

    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const { port } = rawServer.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      const okRes = await nodeFetch(
        `http://127.0.0.1:${port}/v1/places/x?mode=valid`
      );
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { ok: true });

      const invalidModes = [
        'conflict-comma',
        'conflict-dup',
        'scientific',
        'plus-sign',
        'negative',
        'alpha',
        'empty',
      ];
      for (const mode of invalidModes) {
        await assert.rejects(
          () => nodeFetch(`http://127.0.0.1:${port}/v1/places/x?mode=${mode}`),
          Error,
          `must reject malformed Content-Length mode=${mode}`
        );
      }

      // Huge all-digit Content-Length must reject promptly (never bypass via Number === Infinity).
      await assert.rejects(
        () =>
          nodeFetch(`http://127.0.0.1:${port}/v1/places/x?mode=huge-digits`),
        Error
      );
    } finally {
      rawServer.close();
    }
  });

  it('rejects oversized huge-digit Content-Length (16+ digits) via createServer without opening outage breaker', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': '9999999999999999',
      });
      res.write('{"partial":');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    const nodeFetch = createNodeFetch();

    try {
      const client = createGooglePlacesPhotoClient({
        env: VALID_ENV,
        fetchImpl: ((_input, init) =>
          nodeFetch(
            `http://127.0.0.1:${port}/v1/places/x`,
            init
          )) as typeof fetch,
      });
      const result = await client.fetchPlacePhotos(PID, { count: 2 });
      assert.equal(result, null);
      assert.equal(client.state().spentToday, 1);
      assert.equal(
        client.state().breakerOpen,
        false,
        'oversized 200 must keep outage breaker closed'
      );
    } finally {
      server.close();
    }
  });
});
