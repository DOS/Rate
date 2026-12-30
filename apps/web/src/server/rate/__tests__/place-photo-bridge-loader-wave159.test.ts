import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COVER_TIMEOUT_MS,
  loadPlacePhotoBridge,
  type PlacePhotoBridgeDeps,
} from '../place-photo-bridge-loader';

const PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const FALLBACK_MAPS = `https://www.google.com/maps/place/?q=place_id:${PID}`;
const VALID_COVER = {
  uri: 'https://lh3.googleusercontent.com/cover-1',
  width: 800,
  height: 600,
  attributions: [
    {
      name: 'Jane Doe',
      url: 'https://maps.google.com/maps/contrib/123',
    },
  ],
};
const VALID_SET = {
  mapsUri: 'https://maps.google.com/?cid=42',
  photos: [VALID_COVER],
};

function makeDeps(over: Partial<PlacePhotoBridgeDeps> = {}) {
  const calls = {
    available: [] as string[],
    id: [] as string[],
    photos: [] as Array<{ placeId: string; options: unknown }>,
  };
  const d: PlacePhotoBridgeDeps = {
    bridgeAvailable: (budget) => {
      calls.available.push(budget);
      return true;
    },
    readGooglePlaceId: async (masterId) => {
      calls.id.push(masterId);
      return PID;
    },
    fetchPhotos: async (placeId, options) => {
      calls.photos.push({ placeId, options });
      return VALID_SET;
    },
    ...over,
  };
  return { d, calls };
}

function makePlace(
  over: Partial<{
    masterId: string;
    images: readonly unknown[] | null | undefined;
    metadata?: unknown;
    approvedPhotoCount?: number;
  }> = {}
) {
  return {
    masterId: 'm1',
    images: [],
    ...over,
  };
}

// Just under the default COVER_TIMEOUT_MS: a loader that ignored the short test
// deadline would wait the full default, while a slow CI runner still passes (DOS/Rate#6861).
const BOUNDED_WAIT_CEILING_MS = COVER_TIMEOUT_MS - 100;

describe('place photo bridge loader hardening (Wave 159 / DOS/Rate#5518)', () => {
  describe('shared bounded outer deadline', () => {
    it('aborts when readGooglePlaceId stalls past deadlineMs and suppresses late rejections', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      const stalled: { reject: ((err: Error) => void) | null } = {
        reject: null,
      };
      try {
        const { d, calls } = makeDeps({
          deadlineMs: 25,
          readGooglePlaceId: () =>
            new Promise<string | null>((_resolve, reject) => {
              stalled.reject = reject;
            }),
        });
        const started = Date.now();
        const result = await loadPlacePhotoBridge(makePlace(), d);
        const elapsed = Date.now() - started;

        assert.equal(result, null);
        assert.ok(
          elapsed < BOUNDED_WAIT_CEILING_MS,
          `expected bounded wait, got ${elapsed}ms`
        );
        assert.equal(calls.photos.length, 0);

        stalled.reject?.(new Error('late readGooglePlaceId failure'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('aborts when fetchPhotos stalls past remaining deadline, keeps cover timeoutMs=1500, and suppresses late rejections', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      const stalled: { reject: ((err: Error) => void) | null } = {
        reject: null,
      };
      let seenOptions: unknown = null;
      try {
        const { d } = makeDeps({
          deadlineMs: 30,
          fetchPhotos: (_placeId, options) => {
            seenOptions = options;
            return new Promise((_resolve, reject) => {
              stalled.reject = reject;
            });
          },
        });
        const started = Date.now();
        const result = await loadPlacePhotoBridge(makePlace(), d);
        const elapsed = Date.now() - started;

        assert.equal(result, null);
        assert.ok(
          elapsed < BOUNDED_WAIT_CEILING_MS,
          `expected bounded wait, got ${elapsed}ms`
        );
        assert.deepEqual(seenOptions, {
          skip: 0,
          count: 1,
          timeoutMs: COVER_TIMEOUT_MS,
          budget: 'cover',
        });

        stalled.reject?.(new Error('late fetchPhotos failure'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('always clears deadline timers on fast resolve, fast reject, and timeout', async () => {
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      let created = 0;
      let cleared = 0;
      globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
        created += 1;
        return origSetTimeout(...args);
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((id: Parameters<typeof clearTimeout>[0]) => {
        cleared += 1;
        return origClearTimeout(id);
      }) as typeof clearTimeout;
      try {
        const ok = await loadPlacePhotoBridge(makePlace(), makeDeps().d);
        assert.equal(ok?.cover?.uri, VALID_COVER.uri);
        assert.equal(created, 2);
        assert.equal(cleared, 2);

        const rejected = await loadPlacePhotoBridge(
          makePlace(),
          makeDeps({
            fetchPhotos: async () => {
              throw new Error('upstream boom');
            },
          }).d
        );
        assert.equal(rejected, null);
        assert.equal(created, 4);
        assert.equal(cleared, 4);

        const timedOut = await loadPlacePhotoBridge(
          makePlace(),
          makeDeps({
            deadlineMs: 15,
            readGooglePlaceId: () => new Promise<string | null>(() => {}),
          }).d
        );
        assert.equal(timedOut, null);
        assert.equal(created, 5);
        assert.equal(cleared, 5);
      } finally {
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      }
    });

    it('enforces a shared deadline across readGooglePlaceId and fetchPhotos', async () => {
      let fakeNow = 10_000;
      const { d, calls } = makeDeps({
        deadlineMs: 100,
        now: () => fakeNow,
        readGooglePlaceId: async () => {
          fakeNow += 100;
          return PID;
        },
      });
      const result = await loadPlacePhotoBridge(makePlace(), d);
      assert.equal(result, null);
      assert.equal(
        calls.photos.length,
        0,
        'must not invoke fetchPhotos once readGooglePlaceId exhausts the shared deadline'
      );
    });

    it('gives fetchPhotos only the remaining shared budget after readGooglePlaceId', async () => {
      let fakeNow = 50_000;
      const { d } = makeDeps({
        deadlineMs: 1_500,
        now: () => fakeNow,
        readGooglePlaceId: async () => {
          fakeNow += 1_475;
          return PID;
        },
        fetchPhotos: () => new Promise(() => {}),
      });
      const started = Date.now();
      const result = await loadPlacePhotoBridge(makePlace(), d);
      const elapsed = Date.now() - started;
      assert.equal(result, null);
      assert.ok(
        elapsed < BOUNDED_WAIT_CEILING_MS,
        `expected remaining ~25ms timeout, got ${elapsed}ms`
      );
    });

    it('clamps oversized deadlineMs to COVER_TIMEOUT_MS', async () => {
      let fakeNow = 1_000;
      const { d, calls } = makeDeps({
        deadlineMs: 60_000,
        now: () => fakeNow,
        readGooglePlaceId: async () => {
          fakeNow += COVER_TIMEOUT_MS;
          return PID;
        },
      });
      const result = await loadPlacePhotoBridge(makePlace(), d);
      assert.equal(result, null);
      assert.equal(calls.photos.length, 0);
    });

    it('handles backward clock jumps safely without failing or extending beyond deadlineMs', async () => {
      let callsNow = 0;
      const { d } = makeDeps({
        deadlineMs: 50,
        now: () => {
          callsNow += 1;
          return callsNow === 1 ? 10_000 : 9_500;
        },
      });
      const result = await loadPlacePhotoBridge(makePlace(), d);
      assert.equal(result?.cover?.uri, VALID_COVER.uri);
    });

    it('fails closed on invalid deadlineMs, hostile now(), synchronous throws, and hostile thenables', async () => {
      for (const badDeadline of [
        0,
        -1,
        -0,
        NaN,
        Infinity,
        1.5,
        '50',
        null,
        {},
      ]) {
        const { d, calls } = makeDeps({
          deadlineMs: badDeadline as unknown as number,
        });
        assert.equal(await loadPlacePhotoBridge(makePlace(), d), null);
        assert.equal(calls.id.length, 0);
      }

      for (const badNow of [
        () => NaN,
        () => Infinity,
        () => -Infinity,
        () => '123' as unknown as number,
        () => {
          throw new Error('clock broke');
        },
        'not-a-fn' as unknown as () => number,
      ]) {
        const { d, calls } = makeDeps({ now: badNow });
        assert.equal(await loadPlacePhotoBridge(makePlace(), d), null);
        assert.equal(calls.id.length, 0);
      }

      const syncThrowId = makeDeps({
        readGooglePlaceId: () => {
          throw new Error('sync id error');
        },
      });
      assert.equal(
        await loadPlacePhotoBridge(makePlace(), syncThrowId.d),
        null
      );

      const syncThrowFetch = makeDeps({
        fetchPhotos: () => {
          throw new Error('sync fetch error');
        },
      });
      assert.equal(
        await loadPlacePhotoBridge(makePlace(), syncThrowFetch.d),
        null
      );

      const hostileThenable = {
        get then() {
          throw new Error('hostile thenable');
        },
      };
      const hostileFetch = makeDeps({
        fetchPhotos: () => hostileThenable as unknown as Promise<null>,
      });
      assert.equal(
        await loadPlacePhotoBridge(makePlace(), hostileFetch.d),
        null
      );
    });
  });

  describe('place input sanitization', () => {
    it('rejects non-plain, null, array, own-__proto__, and revoked Proxy place objects', async () => {
      const revoked = Proxy.revocable(makePlace(), {});
      revoked.revoke();
      const withProto = Object.defineProperty(makePlace(), '__proto__', {
        value: {},
        enumerable: true,
        configurable: true,
      });
      class CustomPlace {
        masterId = 'm1';
        images: unknown[] = [];
      }

      for (const bad of [
        null,
        undefined,
        'm1',
        123,
        [],
        new Date(),
        new CustomPlace(),
        withProto,
        revoked.proxy,
      ]) {
        const { d, calls } = makeDeps();
        assert.equal(
          await loadPlacePhotoBridge(
            bad as unknown as Parameters<typeof loadPlacePhotoBridge>[0],
            d
          ),
          null
        );
        assert.equal(calls.available.length, 0);
        assert.equal(calls.id.length, 0);
      }
    });

    it('sanitizes masterId: accepts m1 and 128-char ids, rejects empty/whitespace/oversized/control/surrogates', async () => {
      const ok128 = await loadPlacePhotoBridge(
        makePlace({ masterId: 'a'.repeat(128) }),
        makeDeps().d
      );
      assert.equal(ok128?.cover?.uri, VALID_COVER.uri);

      for (const badId of [
        '',
        '   ',
        ' m1',
        'm1 ',
        'a'.repeat(129),
        'm1\u0000',
        'm1\n',
        'm1\t',
        'm1\u007f',
        'm1\uD800',
        '\uDC00m1',
        123,
        null,
        undefined,
      ]) {
        const { d, calls } = makeDeps();
        assert.equal(
          await loadPlacePhotoBridge(
            makePlace({ masterId: badId as unknown as string }),
            d
          ),
          null
        );
        assert.equal(calls.available.length, 0);
        assert.equal(calls.id.length, 0);
      }
    });

    it('rejects sparse, oversized, non-array, subclassed, and hostile images arrays', async () => {
      // eslint-disable-next-line no-sparse-arrays
      const sparse = [, 'https://example.com/a.jpg'];
      const holey = new Array(2);
      const oversized = Array.from({ length: 1_001 }, (_, i) => `img-${i}`);
      class SubArray<T> extends Array<T> {}
      const sub = new SubArray<string>();
      sub.push('a');
      const withProto = Object.defineProperty(['a'], '__proto__', {
        value: {},
        enumerable: true,
        configurable: true,
      });
      const throwingElem: unknown[] = [];
      Object.defineProperty(throwingElem, '0', {
        get() {
          throw new Error('boom');
        },
        enumerable: true,
      });
      const writeOnlyElem: unknown[] = [];
      Object.defineProperty(writeOnlyElem, '0', {
        set() {},
        enumerable: true,
      });

      for (const badImages of [
        sparse,
        holey,
        oversized,
        sub,
        withProto,
        throwingElem,
        writeOnlyElem,
        'https://example.com/a.jpg',
        { 0: 'a', length: 1 },
        42,
      ]) {
        const { d, calls } = makeDeps();
        assert.equal(
          await loadPlacePhotoBridge(
            makePlace({ images: badImages as unknown as readonly unknown[] }),
            d
          ),
          null
        );
        assert.equal(calls.available.length, 0);
        assert.equal(calls.id.length, 0);
      }

      // null and undefined images are accepted as empty
      const withNull = await loadPlacePhotoBridge(
        makePlace({ images: null }),
        makeDeps().d
      );
      assert.equal(withNull?.cover?.uri, VALID_COVER.uri);
      const withUndef = await loadPlacePhotoBridge(
        makePlace({ images: undefined }),
        makeDeps().d
      );
      assert.equal(withUndef?.cover?.uri, VALID_COVER.uri);
    });

    it('validates approvedPhotoCount as a non-negative safe integer and rejects hostile metadata', async () => {
      for (const badCount of [
        -1,
        -0,
        1.5,
        NaN,
        Infinity,
        -Infinity,
        Number.MAX_SAFE_INTEGER + 1,
        '1',
        null,
        {},
      ]) {
        const { d, calls } = makeDeps();
        assert.equal(
          await loadPlacePhotoBridge(
            makePlace({ approvedPhotoCount: badCount as unknown as number }),
            d
          ),
          null
        );
        assert.equal(calls.available.length, 0);
        assert.equal(calls.id.length, 0);
      }

      const throwingMeta = Object.defineProperty({}, 'image_source', {
        get() {
          throw new Error('meta getter boom');
        },
        enumerable: true,
      });
      const throwingSource = {
        image_source: Object.defineProperty({}, 'kind', {
          get() {
            throw new Error('kind getter boom');
          },
          enumerable: true,
        }),
      };
      for (const badMeta of [
        'bad',
        [],
        new Date(),
        throwingMeta,
        throwingSource,
        { image_source: 'bad' },
      ]) {
        const { d, calls } = makeDeps();
        assert.equal(
          await loadPlacePhotoBridge(makePlace({ metadata: badMeta }), d),
          null
        );
        assert.equal(calls.id.length, 0);
      }
    });

    it('rejects throwing getters and write-only accessors on place properties', async () => {
      for (const key of [
        'masterId',
        'images',
        'metadata',
        'approvedPhotoCount',
      ]) {
        const throwingPlace = makePlace();
        Object.defineProperty(throwingPlace, key, {
          get() {
            throw new Error(`boom:${key}`);
          },
          enumerable: true,
          configurable: true,
        });
        const writeOnlyPlace = makePlace();
        Object.defineProperty(writeOnlyPlace, key, {
          set() {},
          enumerable: true,
          configurable: true,
        });
        const { d, calls } = makeDeps();
        assert.equal(await loadPlacePhotoBridge(throwingPlace, d), null);
        assert.equal(await loadPlacePhotoBridge(writeOnlyPlace, d), null);
        assert.equal(calls.id.length, 0);
      }
    });
  });

  describe('deps validation, strict bridgeAvailable, and googlePlaceId sanitization', () => {
    it('rejects malformed deps, missing methods, revoked function proxies, and throwing getters', async () => {
      const revokedDeps = Proxy.revocable(makeDeps().d, {});
      revokedDeps.revoke();
      const revokedFn = Proxy.revocable(() => true, {});
      revokedFn.revoke();
      const withProto = Object.defineProperty(makeDeps().d, '__proto__', {
        value: {},
        enumerable: true,
        configurable: true,
      });
      const throwingDeps = Object.defineProperty(makeDeps().d, 'fetchPhotos', {
        get() {
          throw new Error('deps getter boom');
        },
        enumerable: true,
        configurable: true,
      });

      for (const badDeps of [
        null,
        'deps',
        42,
        [],
        {},
        withProto,
        revokedDeps.proxy,
        throwingDeps,
        { ...makeDeps().d, bridgeAvailable: 'yes' },
        { ...makeDeps().d, readGooglePlaceId: null },
        { ...makeDeps().d, fetchPhotos: 123 },
        { ...makeDeps().d, bridgeAvailable: revokedFn.proxy },
      ]) {
        assert.equal(
          await loadPlacePhotoBridge(
            makePlace(),
            badDeps as unknown as PlacePhotoBridgeDeps
          ),
          null
        );
      }
    });

    it('requires strict bridgeAvailable(...) === true on both cover and gallery checks', async () => {
      for (const truthy of [1, 'true', {}, [], Symbol('ok')]) {
        const { d, calls } = makeDeps({
          bridgeAvailable: () => truthy as unknown as boolean,
        });
        assert.equal(await loadPlacePhotoBridge(makePlace(), d), null);
        assert.equal(calls.id.length, 0);
      }

      const { d: galleryTruthy } = makeDeps({
        bridgeAvailable: (budget) =>
          (budget === 'cover' ? true : 'yes') as unknown as boolean,
      });
      const res = await loadPlacePhotoBridge(makePlace(), galleryTruthy);
      assert.deepEqual(res?.plan, { cover: true, gallery: false });

      const { d: galleryThrows } = makeDeps({
        bridgeAvailable: (budget) => {
          if (budget === 'gallery') throw new Error('breaker boom');
          return true;
        },
      });
      const resThrows = await loadPlacePhotoBridge(makePlace(), galleryThrows);
      assert.deepEqual(resThrows?.plan, { cover: true, gallery: false });
    });

    it('sanitizes googlePlaceId via sanitizeGooglePlaceId and blocks hostile IDs before fetchPhotos', async () => {
      for (const badPid of [
        '',
        'short',
        '../evil/path/12345',
        `${PID} `,
        ` ${PID}`,
        `${PID}\n`,
        `${PID}\u0000`,
        `${PID}\uD800`,
        `${PID}?foo=1`,
        'a'.repeat(256),
        123456789012,
        { toString: () => PID },
      ]) {
        const { d, calls } = makeDeps({
          readGooglePlaceId: async () => badPid as unknown as string,
        });
        assert.equal(await loadPlacePhotoBridge(makePlace(), d), null);
        assert.equal(calls.photos.length, 0);
      }
    });
  });

  describe('fetchPhotos set, cover, and mapsUri validation', () => {
    it('rejects malformed photo sets, non-array photos, sparse photos, and oversized arrays', async () => {
      class SubArray<T> extends Array<T> {}
      const subPhotos = new SubArray<typeof VALID_COVER>();
      subPhotos.push(VALID_COVER);
      // eslint-disable-next-line no-sparse-arrays
      const sparsePhotos = [, VALID_COVER];
      const throwingPhotos: unknown[] = [];
      Object.defineProperty(throwingPhotos, '0', {
        get() {
          throw new Error('cover getter boom');
        },
        enumerable: true,
      });
      const throwingSetMaps = Object.defineProperty(
        { photos: [VALID_COVER] },
        'mapsUri',
        {
          get() {
            throw new Error('mapsUri getter boom');
          },
          enumerable: true,
        }
      );
      const setWithProto = Object.defineProperty(
        { ...VALID_SET },
        '__proto__',
        {
          value: {},
          enumerable: true,
          configurable: true,
        }
      );
      const oversizedPhotos = Array.from({ length: 513 }, () => VALID_COVER);

      for (const badSet of [
        null,
        undefined,
        'set',
        [],
        new Date(),
        setWithProto,
        throwingSetMaps,
        {},
        { photos: null },
        { photos: 'not-array' },
        { photos: subPhotos },
        { photos: [] },
        { photos: sparsePhotos },
        { photos: throwingPhotos },
        { photos: oversizedPhotos },
      ]) {
        const { d } = makeDeps({
          fetchPhotos: async () => badSet as unknown as typeof VALID_SET,
        });
        assert.equal(await loadPlacePhotoBridge(makePlace(), d), null);
      }
    });

    it('rejects cover photos with unsafe, non-https, credentialed, whitespace, control-char, lone-surrogate, or oversized uri', async () => {
      for (const badUri of [
        '',
        '   ',
        'http://lh3.googleusercontent.com/a',
        'javascript:alert(1)',
        'data:image/png;base64,AAAA',
        'file:///etc/passwd',
        '//lh3.googleusercontent.com/a',
        'https:lh3.googleusercontent.com/a',
        ' https://lh3.googleusercontent.com/a',
        'https://lh3.googleusercontent.com/a ',
        'https://user:pass@lh3.googleusercontent.com/a',
        'https://user@lh3.googleusercontent.com/a',
        'https://:@lh3.googleusercontent.com/a',
        'https://evil.com\\@lh3.googleusercontent.com/a',
        'https://lh3.googleusercontent.com/a\n',
        'https://lh3.googleusercontent.com/a\u0000',
        'https://lh3.googleusercontent.com/\uD800',
        `https://lh3.googleusercontent.com/${'a'.repeat(2_048)}`,
        'https://',
        123,
        null,
        undefined,
      ]) {
        const { d } = makeDeps({
          fetchPhotos: async () => ({
            mapsUri: VALID_SET.mapsUri,
            photos: [{ ...VALID_COVER, uri: badUri as unknown as string }],
          }),
        });
        assert.equal(
          await loadPlacePhotoBridge(makePlace(), d),
          null,
          `expected uri rejection for ${String(badUri)}`
        );
      }
    });

    it('validates cover dimensions and sanitizes/bounds attributions', async () => {
      const manyAttributions = Array.from({ length: 80 }, (_, idx) => ({
        name: `  Author\t${idx}\n\u0000\uD800  `,
        url:
          idx % 3 === 0
            ? `https://maps.google.com/maps/contrib/${idx}`
            : idx % 3 === 1
              ? 'javascript:alert(1)'
              : 'http://maps.google.com/insecure',
      }));
      const { d } = makeDeps({
        fetchPhotos: async () => ({
          mapsUri: VALID_SET.mapsUri,
          photos: [
            {
              uri: VALID_COVER.uri,
              width: -10,
              height: 1.5,
              attributions: [
                { name: '   ', url: 'https://maps.google.com/empty' },
                {
                  name: 'a'.repeat(200),
                  url: 'https://user:pass@maps.google.com/cred',
                },
                ...manyAttributions,
              ],
            },
          ],
        }),
      });
      const res = await loadPlacePhotoBridge(makePlace(), d);
      assert.ok(res?.cover);
      assert.equal(res.cover.width, null);
      assert.equal(res.cover.height, null);
      assert.equal(res.cover.attributions.length, 10);
      assert.equal(res.cover.attributions[0]?.name.length, 120);
      assert.equal(res.cover.attributions[0]?.url, null);
      assert.deepEqual(res.cover.attributions[1], {
        name: 'Author 0',
        url: 'https://maps.google.com/maps/contrib/0',
      });
      assert.deepEqual(res.cover.attributions[2], {
        name: 'Author 1',
        url: null,
      });
      assert.deepEqual(res.cover.attributions[3], {
        name: 'Author 2',
        url: null,
      });
    });

    it('accepts valid https mapsUri (including /@lat,lng paths) and falls back on empty, invalid, or unsafe mapsUri', async () => {
      const atPathMaps = 'https://www.google.com/maps/@10.762,106.66,15z';
      const { d: okAt } = makeDeps({
        fetchPhotos: async () => ({
          mapsUri: atPathMaps,
          photos: [VALID_COVER],
        }),
      });
      const resAt = await loadPlacePhotoBridge(makePlace(), okAt);
      assert.equal(resAt?.mapsUri, atPathMaps);

      for (const badMapsUri of [
        null,
        undefined,
        '',
        '   ',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'http://maps.google.com/?cid=1',
        '//maps.google.com/?cid=1',
        'https://user:pass@maps.google.com/?cid=1',
        'https://:@maps.google.com/?cid=1',
        'https://maps.google.com/?cid=1\n',
        'https://maps.google.com/?cid=\uD800',
        `https://maps.google.com/${'x'.repeat(2_048)}`,
        'not-a-url',
        123,
      ]) {
        const { d } = makeDeps({
          fetchPhotos: async () => ({
            mapsUri: badMapsUri as unknown as string | null,
            photos: [VALID_COVER],
          }),
        });
        const res = await loadPlacePhotoBridge(makePlace(), d);
        assert.equal(
          res?.mapsUri,
          FALLBACK_MAPS,
          `expected fallback mapsUri for ${String(badMapsUri)}`
        );
      }
    });
  });

  describe('prototype pollution isolation', () => {
    it('ignores polluted Object.prototype fields across place, deps, and photo sets', async () => {
      const proto = Object.prototype as Record<string, unknown>;
      const keys = [
        'masterId',
        'images',
        'approvedPhotoCount',
        'image_source',
        'photos',
        'mapsUri',
        'uri',
        'width',
        'height',
        'attributions',
        'deadlineMs',
      ];
      try {
        proto.masterId = 'polluted';
        proto.images = ['a', 'b', 'c'];
        proto.approvedPhotoCount = 99;
        proto.image_source = { kind: 'official_logo' };
        proto.photos = [VALID_COVER];
        proto.mapsUri = 'https://evil.example/maps';
        proto.uri = 'https://evil.example/photo.jpg';
        proto.width = 999;
        proto.height = 999;
        proto.attributions = [
          { name: 'Polluted', url: 'https://evil.example' },
        ];
        proto.deadlineMs = 1;

        // Place missing own masterId must NOT inherit polluted masterId.
        const noMaster = await loadPlacePhotoBridge(
          { images: [] } as unknown as Parameters<
            typeof loadPlacePhotoBridge
          >[0],
          makeDeps().d
        );
        assert.equal(noMaster, null);

        // Set missing own mapsUri must fall back to googleMapsPlaceUrl, NOT polluted mapsUri.
        const { d: noMapsDeps } = makeDeps({
          fetchPhotos: async () =>
            ({
              photos: [
                { uri: VALID_COVER.uri },
              ] as unknown as typeof VALID_SET.photos,
            }) as unknown as typeof VALID_SET,
        });
        const res = await loadPlacePhotoBridge(makePlace(), noMapsDeps);
        assert.ok(res);
        assert.equal(res.mapsUri, FALLBACK_MAPS);
        assert.equal(res.cover?.width, null);
        assert.equal(res.cover?.height, null);
        assert.deepEqual(res.cover?.attributions, []);
      } finally {
        for (const key of keys) {
          Reflect.deleteProperty(proto, key);
        }
      }
    });
  });
});
