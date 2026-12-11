import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServer } from 'node:http';
import {
  GALLERY_CALLS_PER_OPEN,
  GALLERY_PHOTO_COUNT,
  GOOGLE_PLACES_DAILY_CAP_ENV,
  GOOGLE_PLACES_KEY_ENV,
  createGooglePlacesPhotoClient,
  createNodeFetch,
} from '../google-places-photos';

const PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const NAME = (n: number) =>
  `places/${PID}/photos/AUGgtSjphoto${String(n).padStart(8, '0')}`;
const ENV = {
  [GOOGLE_PLACES_KEY_ENV]: 'test-key',
  [GOOGLE_PLACES_DAILY_CAP_ENV]: '20',
};

interface Seen {
  url: string;
  key: string | null;
  mask: string | null;
}

/** A fake Places API: details with `photos` photos, media answering a photoUri, or a forced status. */
function fakePlaces(
  options: {
    photos?: number;
    status?: number;
    errorStatus?: string;
    photoUri?: string;
  } = {}
) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(input),
      key: headers.get('X-Goog-Api-Key'),
      mask: headers.get('X-Goog-FieldMask'),
    });
    if (options.status) {
      return new Response(
        JSON.stringify({ error: { status: options.errorStatus ?? '' } }),
        {
          status: options.status,
        }
      );
    }
    if (String(input).includes('/media')) {
      return Response.json({
        photoUri:
          options.photoUri ??
          'https://lh3.googleusercontent.com/places/abc=s1200',
      });
    }
    return Response.json({
      googleMapsUri: 'https://maps.google.com/?cid=123',
      photos: Array.from({ length: options.photos ?? 5 }, (_, i) => ({
        name: NAME(i),
        widthPx: 4000,
        heightPx: 3000,
        authorAttributions: [
          {
            displayName: 'An Nguyen',
            uri: '//maps.google.com/maps/contrib/1',
            photoUri: 'x',
          },
        ],
      })),
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

describe('google places photo client (DOS/Rate#3575)', () => {
  it('returns one cover photo with attribution and the Maps link, key only in a header', async () => {
    const { fetchImpl, seen } = fakePlaces();
    const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
    const set = await client.fetchPlacePhotos(PID, { count: 1 });
    assert.equal(set?.photos.length, 1);
    assert.equal(
      set?.photos[0]?.uri,
      'https://lh3.googleusercontent.com/places/abc=s1200'
    );
    assert.deepEqual(set?.photos[0]?.attributions, [
      { name: 'An Nguyen', url: 'https://maps.google.com/maps/contrib/1' },
    ]);
    assert.equal(set?.mapsUri, 'https://maps.google.com/?cid=123');
    assert.equal(seen.length, 2);
    assert.equal(seen[0]?.mask, 'photos,googleMapsUri');
    for (const s of seen) {
      assert.equal(s.key, 'test-key');
      assert.ok(!s.url.includes('test-key'), 'the key never goes in a URL');
    }
  });

  it('skips the cover for the gallery and returns up to four more', async () => {
    const { fetchImpl, seen } = fakePlaces({ photos: 5 });
    const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
    const set = await client.fetchPlacePhotos(PID, { skip: 1, count: 4 });
    assert.equal(set?.photos.length, 4);
    assert.equal(seen.filter((s) => s.url.includes('/media')).length, 4);
    assert.ok(!seen.some((s) => s.url.includes(NAME(0))));
  });

  it('is off without a key, without a cap, or with a malformed cap, and never calls Google', async () => {
    for (const env of [
      {},
      { [GOOGLE_PLACES_KEY_ENV]: 'k' },
      { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '0' },
      { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: 'many' },
    ]) {
      const { fetchImpl, seen } = fakePlaces();
      const client = createGooglePlacesPhotoClient({ fetchImpl, env });
      assert.equal(await client.fetchPlacePhotos(PID), null);
      assert.equal(seen.length, 0);
    }
  });

  it('never sends a malformed place id to Google', async () => {
    const { fetchImpl, seen } = fakePlaces();
    const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
    assert.equal(await client.fetchPlacePhotos('../../places/x'), null);
    assert.equal(await client.fetchPlacePhotos(null), null);
    assert.equal(seen.length, 0);
  });

  it('stops at the daily cap, and resets the next UTC day', async () => {
    let t = Date.parse('2026-12-11T10:00:00Z');
    const { fetchImpl, seen } = fakePlaces();
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      now: () => t,
      env: { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '4' },
    });
    assert.ok(await client.fetchPlacePhotos(PID, { count: 1 })); // 2 calls
    assert.ok(
      await client.fetchPlacePhotos('ChIJsecondPlaceId0000', { count: 1 })
    ); // 2 calls, cap reached
    assert.equal(seen.length, 4);
    assert.equal(
      await client.fetchPlacePhotos('ChIJthirdPlaceId00000', { count: 1 }),
      null
    );
    assert.equal(seen.length, 4, 'no call past the cap');
    t = Date.parse('2026-12-12T00:00:01Z');
    assert.ok(
      await client.fetchPlacePhotos('ChIJthirdPlaceId00000', { count: 1 })
    );
    assert.equal(seen.length, 6);
  });

  it('opens the breaker on a quota stop and answers null with no retry storm, then closes by time', async () => {
    let t = Date.parse('2026-12-11T10:00:00Z');
    let quota = true;
    const calls: string[] = [];
    const ok = fakePlaces();
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      calls.push(String(input));
      if (quota) {
        return new Response(
          JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
          { status: 429 }
        );
      }
      return (
        ok.fetchImpl as unknown as (
          i: string,
          o?: RequestInit
        ) => Promise<Response>
      )(input, init);
    }) as unknown as typeof fetch;
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      now: () => t,
      env: ENV,
    });
    assert.equal(await client.fetchPlacePhotos(PID), null);
    assert.equal(client.state().breakerOpen, true);
    for (let i = 0; i < 5; i++)
      assert.equal(await client.fetchPlacePhotos(PID), null);
    assert.equal(
      calls.length,
      1,
      'one failed call, then the breaker holds the rest'
    );
    quota = false;
    t += 31 * 60_000;
    assert.ok(await client.fetchPlacePhotos(PID));
  });

  it('answers null for a refused key (403), a 5xx, a network error and an unknown place (404)', async () => {
    for (const status of [403, 401, 500, 503]) {
      const { fetchImpl } = fakePlaces({ status });
      const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
      assert.equal(await client.fetchPlacePhotos(PID), null, String(status));
    }
    const notFound = fakePlaces({ status: 404 });
    const c404 = createGooglePlacesPhotoClient({
      fetchImpl: notFound.fetchImpl,
      env: ENV,
    });
    assert.equal(await c404.fetchPlacePhotos(PID), null);
    assert.equal(
      c404.state().breakerOpen,
      false,
      'a stale place id is not an outage'
    );
    const boom = createGooglePlacesPhotoClient({
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
      env: ENV,
    });
    assert.equal(await boom.fetchPlacePhotos(PID), null);
    assert.equal(boom.state().breakerOpen, true);
  });

  it('drops a photoUri that is not https on a Google image host', async () => {
    for (const photoUri of [
      'http://lh3.googleusercontent.com/a',
      'https://evil.example/a.jpg',
      'javascript:alert(1)',
    ]) {
      const { fetchImpl } = fakePlaces({ photoUri });
      const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
      assert.equal(await client.fetchPlacePhotos(PID), null, photoUri);
    }
  });

  it('shares one answer between identical requests in flight and keeps nothing afterwards', async () => {
    const { fetchImpl, seen } = fakePlaces();
    const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
    const [a, b] = await Promise.all([
      client.fetchPlacePhotos(PID, { count: 1 }),
      client.fetchPlacePhotos(PID, { count: 1 }),
    ]);
    assert.equal(a, b);
    assert.equal(
      seen.length,
      2,
      'one details call and one photo call for both'
    );
    await client.fetchPlacePhotos(PID, { count: 1 });
    assert.equal(
      seen.length,
      4,
      'a later request asks Google again: no cache outlives the request'
    );
  });

  it('reports whether a call could go out: key, cap, breaker and what is left of the cap', async () => {
    const { fetchImpl } = fakePlaces();
    assert.equal(
      createGooglePlacesPhotoClient({ fetchImpl, env: {} }).available(),
      false
    );
    assert.equal(
      createGooglePlacesPhotoClient({
        fetchImpl,
        env: { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '1' },
      }).available(),
      false,
      'a cap of 1 cannot pay for a cover (2 calls)'
    );
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      env: { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '3' },
    });
    assert.equal(client.available(), true);
    await client.fetchPlacePhotos(PID, { count: 1 });
    assert.equal(client.available(), false, 'two calls spent, one left');
    const quota = createGooglePlacesPhotoClient({
      fetchImpl: fakePlaces({ status: 429 }).fetchImpl,
      env: ENV,
    });
    await quota.fetchPlacePhotos(PID);
    assert.equal(quota.available(), false, 'breaker open');
  });

  it('limits gallery opens to a quarter of the daily cap and leaves the rest to covers', async () => {
    const { fetchImpl, seen } = fakePlaces();
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      env: { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: '20' }, // gallery share: 5 calls, one open
    });
    assert.equal(client.available('gallery'), true);
    assert.ok(
      await client.fetchPlacePhotos(PID, {
        skip: 1,
        count: 4,
        budget: 'gallery',
      })
    );
    assert.equal(seen.length, 5);
    assert.equal(client.available('gallery'), false, 'the share is used up');
    assert.equal(
      await client.fetchPlacePhotos('ChIJsecondPlaceId0000', {
        skip: 1,
        count: 4,
        budget: 'gallery',
      }),
      null
    );
    assert.equal(seen.length, 5, 'no gallery call past its share');
    assert.equal(client.available('cover'), true, 'covers keep the other 15');
    assert.ok(
      await client.fetchPlacePhotos('ChIJthirdPlaceId00000', { count: 1 })
    );
    assert.equal(client.state().galleryToday, 5);
  });

  it('prices a gallery open as the details call plus one call per gallery photo', () => {
    assert.equal(GALLERY_CALLS_PER_OPEN, 1 + GALLERY_PHOTO_COUNT);
  });

  it('keeps the gallery off for a cap too small to pay for one open within its share', async () => {
    const { fetchImpl, seen } = fakePlaces();
    for (const cap of ['4', '19']) {
      const client = createGooglePlacesPhotoClient({
        fetchImpl,
        env: { ...ENV, [GOOGLE_PLACES_DAILY_CAP_ENV]: cap },
      });
      assert.equal(client.available('gallery'), false, `cap ${cap}`);
      assert.equal(
        await client.fetchPlacePhotos(PID, {
          skip: 1,
          count: 4,
          budget: 'gallery',
        }),
        null
      );
    }
    assert.equal(seen.length, 0);
  });

  it('gives the photo calls only what is left of one shared deadline', async () => {
    let t = Date.parse('2026-12-11T10:00:00Z');
    const timeouts: number[] = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      // The signal's remaining time is not readable; the fake clock moves 900 ms per call instead.
      timeouts.push(t);
      t += 900;
      if (String(input).includes('/media')) {
        return Response.json({
          photoUri: 'https://lh3.googleusercontent.com/places/abc=s1200',
        });
      }
      void init;
      return Response.json({
        googleMapsUri: 'https://maps.google.com/?cid=123',
        photos: [{ name: NAME(0), widthPx: 10, heightPx: 10 }],
      });
    }) as unknown as typeof fetch;
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      now: () => t,
      env: ENV,
    });
    // 1,500 ms in all: the details call ends at 900, the photo call still has 600 ms and goes out.
    assert.ok(await client.fetchPlacePhotos(PID, { timeoutMs: 1_500 }));
    assert.equal(timeouts.length, 2);
    // 800 ms in all (the 500 ms floor lifts nothing here): details end at 900, nothing is left.
    t = Date.parse('2026-12-11T11:00:00Z');
    timeouts.length = 0;
    assert.equal(
      await client.fetchPlacePhotos('ChIJsecondPlaceId0000', {
        timeoutMs: 800,
      }),
      null
    );
    assert.equal(
      timeouts.length,
      1,
      'the photo call is not sent past the deadline'
    );
  });

  it('refunds the reserved calls that never went out, so the daily cap does not leak', async () => {
    // Google has two photos, a gallery open reserved five calls: only three went out.
    const few = fakePlaces({ photos: 2 });
    const client = createGooglePlacesPhotoClient({
      fetchImpl: few.fetchImpl,
      env: ENV,
    });
    assert.ok(
      await client.fetchPlacePhotos(PID, {
        skip: 0,
        count: 4,
        budget: 'gallery',
      })
    );
    assert.equal(few.seen.length, 3);
    assert.deepEqual(
      [client.state().spentToday, client.state().galleryToday],
      [3, 3]
    );
    // A place with nothing past the cover: the details call only.
    const none = fakePlaces({ photos: 1 });
    const second = createGooglePlacesPhotoClient({
      fetchImpl: none.fetchImpl,
      env: ENV,
    });
    assert.equal(
      await second.fetchPlacePhotos(PID, {
        skip: 1,
        count: 4,
        budget: 'gallery',
      }),
      null
    );
    assert.deepEqual(
      [second.state().spentToday, second.state().galleryToday],
      [1, 1]
    );
    // An unknown place (404) and a refused key: the details call was spent, the photo calls were not.
    for (const status of [404, 403]) {
      const down = fakePlaces({ status });
      const third = createGooglePlacesPhotoClient({
        fetchImpl: down.fetchImpl,
        env: ENV,
      });
      assert.equal(
        await third.fetchPlacePhotos(PID, {
          skip: 1,
          count: 4,
          budget: 'gallery',
        }),
        null
      );
      assert.equal(down.seen.length, 1);
      assert.deepEqual(
        [third.state().spentToday, third.state().galleryToday],
        [1, 1],
        `status ${status}`
      );
    }
  });

  it('refunds the photo calls a passed deadline cut, and keeps a rolled day out of the new day', async () => {
    let t = Date.parse('2026-12-11T23:59:59.000Z');
    const seen: string[] = [];
    const fetchImpl = (async (input: string) => {
      seen.push(String(input));
      t += 900;
      return Response.json({
        googleMapsUri: 'https://maps.google.com/?cid=123',
        photos: [0, 1, 2].map((i) => ({ name: NAME(i) })),
      });
    }) as unknown as typeof fetch;
    const client = createGooglePlacesPhotoClient({
      fetchImpl,
      now: () => t,
      env: ENV,
    });
    // The details call ends past the 800 ms deadline: no photo call goes out and all three are refunded.
    assert.equal(
      await client.fetchPlacePhotos(PID, { count: 3, timeoutMs: 800 }),
      null
    );
    assert.equal(seen.length, 1);
    assert.equal(client.state().spentToday, 1);
    // A load that crosses midnight must not refund into the new day: a second load reserves on the
    // new day while the first one's details call is still out, then the first one fails.
    const gates: Array<(r: Response) => void> = [];
    const slowFetch = (async () =>
      new Promise<Response>((resolve) => {
        gates.push(resolve);
      })) as unknown as typeof fetch;
    t = Date.parse('2026-12-11T23:59:59.000Z');
    const night = createGooglePlacesPhotoClient({
      fetchImpl: slowFetch,
      now: () => t,
      env: ENV,
    });
    const yesterdays = night.fetchPlacePhotos('ChIJsecondPlaceId0000', {
      count: 3,
      timeoutMs: 10_000,
    });
    t = Date.parse('2026-12-12T00:00:01.000Z');
    const todays = night.fetchPlacePhotos('ChIJthirdPlaceId00000', {
      count: 1,
      timeoutMs: 10_000,
    });
    assert.equal(night.state().spentToday, 2, 'the new day holds its own 2');
    gates[0]?.(new Response('{}', { status: 404 }));
    assert.equal(await yesterdays, null);
    assert.equal(
      night.state().spentToday,
      2,
      "yesterday's refund of 3 does not touch the new day's calls"
    );
    gates[1]?.(new Response('{}', { status: 404 }));
    assert.equal(await todays, null);
    assert.equal(night.state().spentToday, 1, "today's own refund still works");
  });

  it('keeps googleapis.com storage hosts out of the photo allow-list', async () => {
    const { fetchImpl } = fakePlaces({
      photoUri: 'https://storage.googleapis.com/bucket/x.jpg',
    });
    const client = createGooglePlacesPhotoClient({ fetchImpl, env: ENV });
    assert.equal(await client.fetchPlacePhotos(PID), null);
  });

  it('uses plain Node http, not the global fetch Next patches, and sends the key as a header', async () => {
    const seen: {
      url: string | undefined;
      key: string | string[] | undefined;
    }[] = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url, key: req.headers['x-goog-api-key'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    const originalFetch = globalThis.fetch;
    let globalFetchCalls = 0;
    globalThis.fetch = (async () => {
      globalFetchCalls++;
      throw new Error('the bridge must not use the global fetch');
    }) as typeof fetch;
    try {
      const response = await createNodeFetch()(
        `http://127.0.0.1:${port}/v1/places/x`,
        {
          headers: { 'X-Goog-Api-Key': 'k' },
          signal: AbortSignal.timeout(2000),
        }
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(seen[0]?.key, 'k');
      assert.equal(globalFetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      server.close();
    }
  });
});
