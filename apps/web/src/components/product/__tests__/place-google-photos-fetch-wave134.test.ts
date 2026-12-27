import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToString } from 'react-dom/server';
import PlaceGooglePhotos, {
  fetchPlaceGooglePhotosGallery,
  isPlaceGooglePhotosJsonContentType,
  loadPlaceGooglePhotosGallery,
  MAX_GALLERY_PHOTOS,
  MAX_PHOTO_ATTRIBUTIONS,
  parsePlaceGooglePhotosPayload,
  type PlaceGooglePhotosLabels,
} from '../PlaceGooglePhotos';

const here = dirname(fileURLToPath(import.meta.url));
const componentSourcePath = join(here, '..', 'PlaceGooglePhotos.tsx');

const VALID_MASTER_ID = '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d';
const FALLBACK_MAPS_URI = 'https://maps.google.com/?cid=123';
const OVERRIDE_MAPS_URI = 'https://maps.google.com/?cid=999';

const LABELS: PlaceGooglePhotosLabels = {
  photoBy: 'Photo: {name}',
  viewOnMaps: 'View on Google Maps',
  source: 'Google Maps',
  more: 'View more map photos',
  hide: 'Hide photos',
  loading: 'Loading photos...',
  none: 'No more photos yet.',
};

function renderPlaceGooglePhotos(
  props: Omit<React.ComponentProps<typeof PlaceGooglePhotos>, 'children'>,
  child: React.ReactNode = React.createElement('div', null, 'fallback')
): string {
  return renderToString(
    React.createElement(
      PlaceGooglePhotos,
      props as unknown as React.ComponentProps<typeof PlaceGooglePhotos>,
      child
    )
  );
}

function createMockResponse(options: {
  readonly status: number;
  readonly ok?: boolean;
  readonly contentType?: string | null;
  readonly omitHeaders?: boolean;
  readonly headersThrow?: boolean;
  readonly jsonImpl?: () => Promise<unknown>;
  readonly omitJson?: boolean;
  readonly onCancel?: () => void;
}): Response {
  const headers = options.omitHeaders
    ? undefined
    : options.headersThrow
      ? ({
          get: () => {
            throw new Error('headers read failure');
          },
        } as unknown as Headers)
      : ({
          get: (name: string) =>
            name.toLowerCase() === 'content-type'
              ? (options.contentType ?? null)
              : null,
        } as unknown as Headers);

  const res: Record<string, unknown> = {
    ok: options.ok ?? (options.status >= 200 && options.status < 300),
    status: options.status,
    headers,
    body: {
      cancel: async () => {
        options.onCancel?.();
      },
    },
  };

  if (!options.omitJson) {
    res.json =
      options.jsonImpl ??
      (async () => {
        throw new Error('json() should not be called');
      });
  }

  return res as unknown as Response;
}

describe('isPlaceGooglePhotosJsonContentType (DOS/Rate#5190)', () => {
  it('accepts application/json and application/*+json with optional parameters', () => {
    for (const contentType of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; charset=UTF-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
    ]) {
      assert.equal(
        isPlaceGooglePhotosJsonContentType(
          createMockResponse({ status: 200, contentType })
        ),
        true,
        `expected JSON content-type to be accepted: ${contentType}`
      );
    }
  });

  it('rejects non-JSON, comma-joined, malformed, missing, oversized, and throwing content-type headers', () => {
    for (const contentType of [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'text/foo+json',
      'application/+json',
      'application/octet-stream',
      'application/json, text/html',
      'application/json; charset=utf-8, text/html',
      'application/json\r\nX-Injected: 1',
      'application/json; a=\uD800',
      `application/json; p=${'a'.repeat(520)}`,
      '',
      null,
    ]) {
      assert.equal(
        isPlaceGooglePhotosJsonContentType(
          createMockResponse({ status: 200, contentType })
        ),
        false,
        `expected content-type to be rejected: ${String(contentType)}`
      );
    }

    assert.equal(
      isPlaceGooglePhotosJsonContentType(
        createMockResponse({ status: 200, omitHeaders: true })
      ),
      false
    );
    assert.equal(
      isPlaceGooglePhotosJsonContentType(
        createMockResponse({ status: 200, headersThrow: true })
      ),
      false
    );
    assert.equal(isPlaceGooglePhotosJsonContentType(null), false);
    assert.equal(isPlaceGooglePhotosJsonContentType(undefined), false);
  });
});

describe('parsePlaceGooglePhotosPayload hardening (DOS/Rate#5190)', () => {
  it('normalizes valid photos, coerces dimensions, deduplicates sanitized URIs, and validates mapsUri', () => {
    const parsed = parsePlaceGooglePhotosPayload(
      {
        mapsUri: `  ${OVERRIDE_MAPS_URI}  `,
        photos: [
          {
            uri: 'https://lh3.googleusercontent.com/places/p1=s1200',
            width: 4000,
            height: 3000,
            attributions: [
              {
                name: 'An Nguyen',
                url: 'https://maps.google.com/maps/contrib/1',
              },
              { name: '$& Bình', url: null },
            ],
          },
          // Duplicate after host lowercasing + whitespace trimming
          {
            uri: '  https://LH3.GOOGLEUSERCONTENT.COM/places/p1=s1200  ',
            width: 999,
            height: 999,
            attributions: [{ name: 'Duplicate', url: null }],
          },
          // Second distinct photo with invalid dimensions and missing attributions
          {
            uri: 'https://lh3.googleusercontent.com/places/p2=s1200',
            width: 0,
            height: -50,
          },
          // Fractional, non-finite, and string dimensions coerce to null
          {
            uri: 'https://lh3.googleusercontent.com/places/p3=s1200',
            width: 1200.5,
            height: Number.POSITIVE_INFINITY,
            attributions: null,
          },
          {
            uri: 'https://lh3.googleusercontent.com/places/p4=s1200',
            width: '800',
            height: Number.NaN,
            attributions: { notAnArray: true },
          },
        ],
      },
      FALLBACK_MAPS_URI
    );

    assert.equal(parsed.mapsUri, OVERRIDE_MAPS_URI);
    assert.equal(parsed.photos.length, 4);

    assert.deepEqual(parsed.photos[0], {
      uri: 'https://lh3.googleusercontent.com/places/p1=s1200',
      width: 4000,
      height: 3000,
      attributions: [
        { name: 'An Nguyen', url: 'https://maps.google.com/maps/contrib/1' },
        { name: '$& Bình', url: null },
      ],
    });

    assert.deepEqual(parsed.photos[1], {
      uri: 'https://lh3.googleusercontent.com/places/p2=s1200',
      width: null,
      height: null,
      attributions: [],
    });

    assert.deepEqual(parsed.photos[2], {
      uri: 'https://lh3.googleusercontent.com/places/p3=s1200',
      width: null,
      height: null,
      attributions: [],
    });

    assert.deepEqual(parsed.photos[3], {
      uri: 'https://lh3.googleusercontent.com/places/p4=s1200',
      width: null,
      height: null,
      attributions: [],
    });

    // Normalized photos with missing/non-array attributions render cleanly without crashing Attribution.
    for (const photo of parsed.photos) {
      const html = renderPlaceGooglePhotos({
        masterId: VALID_MASTER_ID,
        alt: 'Place A',
        cover: photo,
        mapsUri: parsed.mapsUri,
        showGallery: false,
        labels: LABELS,
      });
      assert.ok(html.includes(photo.uri));
    }
  });

  it('rejects non-plain top-level envelopes, inherited properties, throwing getters, and revoked proxies', () => {
    class FakePayload {
      photos = [
        {
          uri: 'https://lh3.googleusercontent.com/places/class=s1200',
          width: 800,
          height: 600,
          attributions: [],
        },
      ];
      mapsUri = OVERRIDE_MAPS_URI;
    }

    const revoked = Proxy.revocable(
      {
        photos: [
          {
            uri: 'https://lh3.googleusercontent.com/places/revoked=s1200',
            width: 800,
            height: 600,
            attributions: [],
          },
        ],
      },
      {}
    );
    revoked.revoke();

    const inheritedTop = Object.create({
      mapsUri: OVERRIDE_MAPS_URI,
      photos: [
        {
          uri: 'https://lh3.googleusercontent.com/places/inherited=s1200',
          width: 800,
          height: 600,
          attributions: [],
        },
      ],
    });

    for (const invalid of [
      null,
      undefined,
      'json',
      42,
      true,
      [],
      new Date(),
      new FakePayload(),
      inheritedTop,
      revoked.proxy,
    ]) {
      const parsed = parsePlaceGooglePhotosPayload(invalid, FALLBACK_MAPS_URI);
      assert.deepEqual(parsed, { photos: [], mapsUri: FALLBACK_MAPS_URI });
    }

    // Null-prototype top-level object is accepted.
    const nullProtoPayload = Object.create(null) as Record<string, unknown>;
    nullProtoPayload.mapsUri = OVERRIDE_MAPS_URI;
    nullProtoPayload.photos = [
      Object.assign(Object.create(null), {
        uri: 'https://lh3.googleusercontent.com/places/nullproto=s1200',
        width: 1000,
        height: 750,
        attributions: [
          Object.assign(Object.create(null), {
            name: 'Null Proto Author',
            url: 'https://maps.google.com/maps/contrib/7',
          }),
        ],
      }),
    ];
    const nullProtoParsed = parsePlaceGooglePhotosPayload(
      nullProtoPayload,
      FALLBACK_MAPS_URI
    );
    assert.equal(nullProtoParsed.mapsUri, OVERRIDE_MAPS_URI);
    assert.equal(nullProtoParsed.photos.length, 1);
    assert.equal(
      nullProtoParsed.photos[0]?.attributions[0]?.name,
      'Null Proto Author'
    );

    // Throwing getters at every level never throw and safely fall back.
    const throwingRoot: Record<string, unknown> = {};
    Object.defineProperty(throwingRoot, 'photos', {
      enumerable: true,
      get() {
        throw new Error('photos getter exploded');
      },
    });
    Object.defineProperty(throwingRoot, 'mapsUri', {
      enumerable: true,
      get() {
        throw new Error('mapsUri getter exploded');
      },
    });
    assert.deepEqual(
      parsePlaceGooglePhotosPayload(throwingRoot, FALLBACK_MAPS_URI),
      { photos: [], mapsUri: FALLBACK_MAPS_URI }
    );

    // Throwing getters inside photo array and photo/attribution entries.
    const photoWithThrowingFields: Record<string, unknown> = {
      uri: 'https://lh3.googleusercontent.com/places/safe-fields=s1200',
    };
    Object.defineProperty(photoWithThrowingFields, 'width', {
      enumerable: true,
      get() {
        throw new Error('width getter exploded');
      },
    });
    Object.defineProperty(photoWithThrowingFields, 'height', {
      enumerable: true,
      get() {
        throw new Error('height getter exploded');
      },
    });
    Object.defineProperty(photoWithThrowingFields, 'attributions', {
      enumerable: true,
      get() {
        throw new Error('attributions getter exploded');
      },
    });

    const throwingUriPhoto: Record<string, unknown> = {};
    Object.defineProperty(throwingUriPhoto, 'uri', {
      enumerable: true,
      get() {
        throw new Error('uri getter exploded');
      },
    });

    const throwingAttributionName: Record<string, unknown> = {
      url: 'https://maps.google.com/maps/contrib/2',
    };
    Object.defineProperty(throwingAttributionName, 'name', {
      enumerable: true,
      get() {
        throw new Error('name getter exploded');
      },
    });

    const throwingAttributionUrl: Record<string, unknown> = {
      name: 'Valid Author With Throwing URL',
    };
    Object.defineProperty(throwingAttributionUrl, 'url', {
      enumerable: true,
      get() {
        throw new Error('url getter exploded');
      },
    });

    const inheritedAttr = Object.create({
      name: 'Inherited Author',
      url: 'https://maps.google.com/maps/contrib/9',
    });

    const photosArray: unknown[] = [];
    Object.defineProperty(photosArray, '0', {
      enumerable: true,
      get() {
        throw new Error('array slot 0 exploded');
      },
    });
    photosArray[1] = throwingUriPhoto;
    photosArray[2] = photoWithThrowingFields;
    photosArray[3] = {
      uri: 'https://lh3.googleusercontent.com/places/mixed-attrs=s1200',
      width: 640,
      height: 480,
      attributions: [
        null,
        'string-author',
        inheritedAttr,
        throwingAttributionName,
        throwingAttributionUrl,
        {
          name: '   \u0000\t  ',
          url: 'https://maps.google.com/maps/contrib/3',
        },
        {
          name: 'Hostile\nURL\uD800Author',
          url: 'javascript:alert(1)',
        },
        {
          name: 'Private IP Author',
          url: 'http://127.0.0.1/contrib',
        },
      ],
    };

    const resilient = parsePlaceGooglePhotosPayload(
      { photos: photosArray, mapsUri: 'javascript:alert(1)' },
      FALLBACK_MAPS_URI
    );
    assert.equal(resilient.mapsUri, FALLBACK_MAPS_URI);
    assert.equal(resilient.photos.length, 2);
    assert.deepEqual(resilient.photos[0], {
      uri: 'https://lh3.googleusercontent.com/places/safe-fields=s1200',
      width: null,
      height: null,
      attributions: [],
    });
    assert.deepEqual(resilient.photos[1], {
      uri: 'https://lh3.googleusercontent.com/places/mixed-attrs=s1200',
      width: 640,
      height: 480,
      attributions: [
        { name: 'Valid Author With Throwing URL', url: null },
        { name: 'Hostile URLAuthor', url: null },
        { name: 'Private IP Author', url: null },
      ],
    });
  });

  it('bounds photo and attribution counts, skips sparse holes, and rejects hostile URIs and fallback mapsUri', () => {
    const manyPhotos: unknown[] = new Array(50);
    for (let i = 0; i < MAX_GALLERY_PHOTOS + 8; i += 1) {
      manyPhotos[i * 2] = {
        uri: `https://lh3.googleusercontent.com/places/p-${i}=s1200`,
        width: 800,
        height: 600,
        attributions: Array.from(
          { length: MAX_PHOTO_ATTRIBUTIONS + 5 },
          (_, j) => ({
            name: `Author ${j}`,
            url: `https://maps.google.com/maps/contrib/${j}`,
          })
        ),
      };
    }

    const bounded = parsePlaceGooglePhotosPayload(
      {
        photos: manyPhotos,
        mapsUri: `https://maps.google.com/?q=${'a'.repeat(2_049)}`,
      },
      'javascript:alert(1)'
    );

    assert.equal(bounded.photos.length, MAX_GALLERY_PHOTOS);
    assert.equal(
      bounded.photos[0]?.attributions.length,
      MAX_PHOTO_ATTRIBUTIONS
    );
    assert.equal(bounded.mapsUri, null);

    const hostilePhotos = parsePlaceGooglePhotosPayload(
      {
        photos: [
          { uri: 'javascript:alert(1)', attributions: [] },
          { uri: 'data:image/png;base64,AAAA', attributions: [] },
          { uri: 'http://localhost:3000/img.jpg', attributions: [] },
          { uri: 'http://127.0.0.1/img.jpg', attributions: [] },
          {
            uri: 'https://user:pass@lh3.googleusercontent.com/img.jpg',
            attributions: [],
          },
          {
            uri: `https://lh3.googleusercontent.com/places/${'a'.repeat(2_050)}`,
            attributions: [],
          },
        ],
        mapsUri: 'http://169.254.169.254/latest/meta-data',
      },
      FALLBACK_MAPS_URI
    );
    assert.deepEqual(hostilePhotos, {
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
  });
});

describe('fetchPlaceGooglePhotosGallery envelope, body cleanup, and abort races (DOS/Rate#5190)', () => {
  it('exports loadPlaceGooglePhotosGallery alias and sends hardened request options', async () => {
    assert.equal(loadPlaceGooglePhotosGallery, fetchPlaceGooglePhotosGallery);

    const controller = new AbortController();
    let seenUrl: string | URL | Request | undefined;
    let seenInit: RequestInit | undefined;

    const result = await fetchPlaceGooglePhotosGallery({
      masterId: 'place/with spaces',
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: controller.signal,
      fetchImpl: (async (input, init) => {
        seenUrl = input;
        seenInit = init;
        return new Response(
          JSON.stringify({
            mapsUri: OVERRIDE_MAPS_URI,
            photos: [
              {
                uri: 'https://lh3.googleusercontent.com/places/g1=s1200',
                width: 1200,
                height: 900,
                attributions: [
                  {
                    name: 'Minh',
                    url: 'https://maps.google.com/maps/contrib/10',
                  },
                ],
              },
            ],
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/vnd.rate+json; charset=utf-8',
            },
          }
        );
      }) as typeof fetch,
    });

    assert.equal(
      seenUrl,
      '/api/v1/rate/places/place%2Fwith%20spaces/google-photos?skip=1'
    );
    assert.equal(seenInit?.method, 'GET');
    assert.equal(seenInit?.credentials, 'same-origin');
    assert.equal(seenInit?.cache, 'no-store');
    assert.equal(seenInit?.redirect, 'error');
    assert.ok(seenInit?.signal instanceof AbortSignal);
    assert.notEqual(seenInit?.signal, controller.signal);

    assert.deepEqual(result, {
      status: 'ok',
      mapsUri: OVERRIDE_MAPS_URI,
      photos: [
        {
          uri: 'https://lh3.googleusercontent.com/places/g1=s1200',
          width: 1200,
          height: 900,
          attributions: [
            { name: 'Minh', url: 'https://maps.google.com/maps/contrib/10' },
          ],
        },
      ],
    });
  });

  it('rejects 204/205, non-JSON 200 (text/html), and non-2xx responses while cancelling unread bodies', async () => {
    for (const status of [204, 205]) {
      let cancelled = false;
      let jsonCalled = false;
      const result = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          createMockResponse({
            status,
            ok: true,
            contentType: 'application/json',
            onCancel: () => {
              cancelled = true;
            },
            jsonImpl: async () => {
              jsonCalled = true;
              return { photos: [] };
            },
          })) as typeof fetch,
      });

      assert.deepEqual(result, {
        status: 'error',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
      assert.equal(cancelled, true, `status ${status} must cancel unread body`);
      assert.equal(jsonCalled, false, `status ${status} must skip json()`);
    }

    for (const contentType of [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'application/json, text/html',
      'application/json; charset=utf-8, text/html',
      null,
    ]) {
      let cancelled = false;
      let jsonCalled = false;
      const result = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          createMockResponse({
            status: 200,
            ok: true,
            contentType,
            onCancel: () => {
              cancelled = true;
            },
            jsonImpl: async () => {
              jsonCalled = true;
              return { photos: [] };
            },
          })) as typeof fetch,
      });

      assert.deepEqual(result, {
        status: 'error',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
      assert.equal(
        cancelled,
        true,
        `non-JSON content-type=${String(contentType)} must cancel unread body`
      );
      assert.equal(
        jsonCalled,
        false,
        `non-JSON content-type=${String(contentType)} must skip json()`
      );
    }

    for (const [status, ok] of [
      [400, false],
      [404, false],
      [429, false],
      [500, false],
      [502, false],
      [503, false],
      [304, true],
    ] as const) {
      let cancelled = false;
      let jsonCalled = false;
      const result = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          createMockResponse({
            status,
            ok,
            contentType: 'application/json',
            onCancel: () => {
              cancelled = true;
            },
            jsonImpl: async () => {
              jsonCalled = true;
              return { photos: [] };
            },
          })) as typeof fetch,
      });

      assert.deepEqual(result, {
        status: 'error',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
      assert.equal(cancelled, true, `status ${status} must cancel unread body`);
      assert.equal(jsonCalled, false, `status ${status} must skip json()`);
    }
  });

  it('cancels unread body on invalid/throwing/missing json(), non-plain roots, and network errors', async () => {
    let invalidCancelled = false;
    const invalidJson = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          onCancel: () => {
            invalidCancelled = true;
          },
          jsonImpl: async () => {
            throw new SyntaxError('Unexpected token <');
          },
        })) as typeof fetch,
    });
    assert.deepEqual(invalidJson, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(invalidCancelled, true);

    let missingJsonCancelled = false;
    const missingJson = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () =>
        createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          omitJson: true,
          onCancel: () => {
            missingJsonCancelled = true;
          },
        })) as typeof fetch,
    });
    assert.deepEqual(missingJson, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
    assert.equal(missingJsonCancelled, true);

    for (const badRoot of [
      null,
      [],
      'ok',
      123,
      {},
      { photos: null, mapsUri: OVERRIDE_MAPS_URI },
      { photos: 'not-an-array', mapsUri: OVERRIDE_MAPS_URI },
    ]) {
      const res = await fetchPlaceGooglePhotosGallery({
        masterId: VALID_MASTER_ID,
        skipCover: false,
        fallbackMapsUri: FALLBACK_MAPS_URI,
        fetchImpl: (async () =>
          new Response(JSON.stringify(badRoot), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      });
      assert.deepEqual(res, {
        status: 'error',
        photos: [],
        mapsUri: FALLBACK_MAPS_URI,
      });
    }

    const netErr = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.deepEqual(netErr, {
      status: 'error',
      photos: [],
      mapsUri: FALLBACK_MAPS_URI,
    });
  });

  it('suppresses aborted and stale resolutions and cancels unread bodies across all abort timings', async () => {
    // 1. Pre-aborted signal skips fetch entirely
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchCalled = false;
    const preResult = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: preAborted.signal,
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ photos: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    assert.deepEqual(preResult, { status: 'aborted' });
    assert.equal(fetchCalled, false);

    // 2. Abort / Hide / unmount while fetch is in flight cancels unread body and skips json()
    let stale = false;
    let postFetchCancelled = false;
    let postFetchJsonCalled = false;
    const postFetchResult = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      isStale: () => stale,
      fetchImpl: (async () => {
        stale = true;
        return createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          onCancel: () => {
            postFetchCancelled = true;
          },
          jsonImpl: async () => {
            postFetchJsonCalled = true;
            return { photos: [] };
          },
        });
      }) as typeof fetch,
    });
    assert.deepEqual(postFetchResult, { status: 'aborted' });
    assert.equal(postFetchCancelled, true);
    assert.equal(postFetchJsonCalled, false);

    // 3. Abort while response.json() is stalled cancels unread body and settles immediately
    const midReadController = new AbortController();
    let midReadCancelled = false;
    const midReadPromise = fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: midReadController.signal,
      fetchImpl: (async () =>
        createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          onCancel: () => {
            midReadCancelled = true;
          },
          jsonImpl: () => new Promise(() => {}),
        })) as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    midReadController.abort();
    const midReadResult = await midReadPromise;
    assert.deepEqual(midReadResult, { status: 'aborted' });
    assert.equal(midReadCancelled, true);

    // 4. Sequence token invalidation after json() resolves suppresses stale result
    let seq = 1;
    const capturedSeq = seq;
    const postJsonStaleResult = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: true,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      isStale: () => seq !== capturedSeq,
      fetchImpl: (async () =>
        createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          jsonImpl: async () => {
            seq += 1;
            return {
              photos: [
                {
                  uri: 'https://lh3.googleusercontent.com/places/stale=s1200',
                  width: 800,
                  height: 600,
                  attributions: [],
                },
              ],
            };
          },
        })) as typeof fetch,
    });
    assert.deepEqual(postJsonStaleResult, { status: 'aborted' });

    // 5. Fetch rejection due to abort returns aborted (not error)
    const rejectController = new AbortController();
    const abortRejectResult = await fetchPlaceGooglePhotosGallery({
      masterId: VALID_MASTER_ID,
      skipCover: false,
      fallbackMapsUri: FALLBACK_MAPS_URI,
      signal: rejectController.signal,
      fetchImpl: (async () => {
        rejectController.abort();
        throw new DOMException('Aborted', 'AbortError');
      }) as typeof fetch,
    });
    assert.deepEqual(abortRejectResult, { status: 'aborted' });
  });
});

describe('PlaceGooglePhotos component race guards, in-flight dedup, and SSR invariants (DOS/Rate#5190)', () => {
  it('wires abortRef, requestSeqRef, inFlightRef, closeGallery, and [masterId]/unmount cleanup in source', () => {
    const src = readFileSync(componentSourcePath, 'utf8');

    assert.match(
      src,
      /\babortRef\s*=\s*useRef<AbortController\s*\|\s*null>\(null\)/
    );
    assert.match(src, /\brequestSeqRef\s*=\s*useRef\(0\)/);
    assert.match(src, /\binFlightRef\s*=\s*useRef\(false\)/);
    assert.match(
      src,
      /if\s*\(\s*inFlightRef\.current\s*\)\s*\{\s*return;\s*\}/
    );
    assert.match(
      src,
      /const closeGallery\s*=\s*\(\)\s*=>\s*\{[\s\S]*?requestSeqRef\.current\s*\+=\s*1;[\s\S]*?inFlightRef\.current\s*=\s*false;[\s\S]*?abortRef\.current\?\.abort\(\);[\s\S]*?abortRef\.current\s*=\s*null;[\s\S]*?setGallery\(\{\s*status:\s*'closed'\s*\}\);[\s\S]*?\};/
    );
    assert.match(
      src,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?abortRef\.current\?\.abort\(\);[\s\S]*?\},\s*\[masterId\]\);/
    );
    assert.match(src, /credentials:\s*'same-origin'/);
    assert.match(src, /cache:\s*'no-store'/);
    assert.match(src, /redirect:\s*'error'/);
    assert.match(src, /cancelUnreadResponseBody\(response\)/);

    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      'PlaceGooglePhotos.tsx must contain zero em-dashes, en-dashes, or HTML dash entities'
    );
  });

  it('preserves SSR HTML output with closed gallery button and external URL sanitization', () => {
    const out = renderPlaceGooglePhotos(
      {
        masterId: VALID_MASTER_ID,
        alt: 'Place A',
        cover: {
          uri: 'https://lh3.googleusercontent.com/places/cover=s1200',
          width: 1200,
          height: 900,
          attributions: [
            {
              name: 'An Nguyen',
              url: 'https://maps.google.com/maps/contrib/1',
            },
          ],
        },
        mapsUri: FALLBACK_MAPS_URI,
        showGallery: true,
        labels: LABELS,
      },
      React.createElement('div', { id: 'fallback' }, 'fallback')
    );

    assert.match(out, /<button[^>]*>View more map photos<\/button>/);
    assert.equal(out.includes(LABELS.loading), false);
    assert.equal(out.includes(LABELS.hide), false);
    assert.ok(out.includes('rel="noopener noreferrer nofollow"'));
  });
});
