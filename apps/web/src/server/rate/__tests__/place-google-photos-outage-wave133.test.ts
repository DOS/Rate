import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  handleGooglePhotosRequest,
  loadGalleryPlace,
  type GalleryDeps,
  type LoadGalleryPlaceClient,
} from '../place-google-photos-api';
import {
  getPlaceGooglePlaceId,
  type PlaceGoogleIdClient,
} from '../place-google-id';

const PLACE_ID = '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d';
const OTHER_PLACE_ID = '7a9e1b44-2c10-4f88-8b21-1f5d3e9a4c6b';
const GOOGLE_PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';

const GOOGLE_PHOTO_SET = {
  mapsUri: 'https://maps.google.com/?cid=1',
  photos: [
    {
      uri: 'https://lh3.googleusercontent.com/a',
      width: 800,
      height: 600,
      attributions: [],
    },
  ],
};

function makeMasterProductsClient(
  resultOrFactory: unknown | (() => unknown)
): LoadGalleryPlaceClient {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () =>
                (typeof resultOrFactory === 'function'
                  ? (resultOrFactory as () => unknown)()
                  : resultOrFactory) as never,
            }),
          }),
        }),
      }),
    }),
  };
}

function makePlaceDetailsClient(
  resultOrFactory: unknown | (() => unknown)
): PlaceGoogleIdClient {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            (typeof resultOrFactory === 'function'
              ? (resultOrFactory as () => unknown)()
              : resultOrFactory) as never,
        }),
      }),
    }),
  };
}

function makeRequest(qs = ''): Request {
  return new Request(
    `https://rate.vn/api/v1/rate/places/${PLACE_ID}/google-photos${qs}`
  );
}

function makeGalleryDeps(loadPlace: GalleryDeps['loadPlace']): {
  deps: GalleryDeps;
  fetchCalls: number;
} {
  const state = { fetchCalls: 0 };
  const deps: GalleryDeps = {
    loadPlace,
    fetchPhotos: async () => {
      state.fetchCalls += 1;
      return GOOGLE_PHOTO_SET;
    },
    allow: () => true,
  };
  return {
    deps,
    get fetchCalls() {
      return state.fetchCalls;
    },
  };
}

function makeSummaryResult(ownPhotoCount: number, degraded = false) {
  return {
    summary: {
      ownPhotoCount,
      photos: [],
    },
    degraded,
  };
}

describe('Wave 133: place google-photos bridge PostgREST outage hardening (#5176)', () => {
  describe('loadGalleryPlace & handleGooglePhotosRequest', () => {
    it('returns null (404) ONLY on genuine empty master_products lookup with valid status', async () => {
      for (const envelope of [
        { data: null, error: null, status: 200 },
        { data: null, error: null, status: '200' },
        { data: null, error: null },
      ]) {
        let summaryCalls = 0;
        let googleIdCalls = 0;
        const place = await loadGalleryPlace(PLACE_ID, {
          client: makeMasterProductsClient(envelope),
          getPlacePhotosSummaryResult: async () => {
            summaryCalls += 1;
            return makeSummaryResult(0, false);
          },
          getPlaceGooglePlaceId: async () => {
            googleIdCalls += 1;
            return GOOGLE_PID;
          },
        });
        assert.equal(place, null);
        assert.equal(summaryCalls, 0);
        assert.equal(googleIdCalls, 0);

        const harness = makeGalleryDeps((id) =>
          loadGalleryPlace(id, {
            client: makeMasterProductsClient(envelope),
            getPlacePhotosSummaryResult: async () =>
              makeSummaryResult(0, false),
            getPlaceGooglePlaceId: async () => GOOGLE_PID,
          })
        );
        const res = await handleGooglePhotosRequest(
          makeRequest(),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 404);
        assert.equal(
          res.headers.get('cache-control'),
          'private, no-store, max-age=0'
        );
        assert.deepEqual(await res.json(), { error: 'Not found' });
        assert.equal(harness.fetchCalls, 0);
      }
    });

    it('loads valid published place and allows genuine missing-schema / zero-upload responses', async () => {
      const place = await loadGalleryPlace(PLACE_ID, {
        client: makeMasterProductsClient({
          data: {
            id: PLACE_ID,
            status: 'published',
            entity_type: 'place',
            images: [
              'https://example.com/logo.png',
              'https://example.com/a.jpg',
            ],
            metadata: {
              image_source: {
                kind: 'official_logo',
                url: 'https://example.com/logo.png',
              },
            },
          },
          error: null,
          status: 200,
        }),
        getPlacePhotosSummaryResult: async () => makeSummaryResult(0, false),
        getPlaceGooglePlaceId: async () => GOOGLE_PID,
      });

      assert.deepEqual(place, {
        storedPhotoCount: 1,
        approvedPhotoCount: 0,
        googlePlaceId: GOOGLE_PID,
      });

      const harness = makeGalleryDeps(async () => place);
      const res = await handleGooglePhotosRequest(
        makeRequest('?skip=1'),
        PLACE_ID,
        harness.deps
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'private, no-store, max-age=0'
      );
      assert.equal(harness.fetchCalls, 1);
      const body = (await res.json()) as { photos: unknown[]; mapsUri: string };
      assert.equal(body.photos.length, 1);
    });

    it('returns null without querying DB when masterId is not a valid UUID', async () => {
      let queried = false;
      const place = await loadGalleryPlace('not-a-uuid', {
        client: makeMasterProductsClient(() => {
          queried = true;
          return { data: null, error: null, status: 200 };
        }),
      });
      assert.equal(place, null);
      assert.equal(queried, false);
    });

    it('fails closed on PostgREST error -> fail-open 200 empty gallery with 0 Google API calls (never false 404)', async () => {
      const throwingErrorObj = Object.defineProperty({}, 'message', {
        get() {
          throw new Error('message getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const errorEnvelopes: Array<{ label: string; envelope: unknown }> = [
        {
          label: '503 error',
          envelope: {
            data: null,
            error: { message: 'upstream timeout\n\x00' },
            status: 503,
          },
        },
        {
          label: '200 with PostgREST error',
          envelope: {
            data: null,
            error: { message: 'connection pool exhausted' },
            status: 200,
          },
        },
        {
          label: 'omitted status with error',
          envelope: {
            data: { id: PLACE_ID, images: [] },
            error: { message: 'partial failure' },
          },
        },
        {
          label: 'falsy non-null error string',
          envelope: { data: null, error: '', status: 200 },
        },
        {
          label: 'error with throwing message getter',
          envelope: { data: null, error: throwingErrorObj, status: 500 },
        },
      ];

      for (const { label, envelope } of errorEnvelopes) {
        let summaryCalls = 0;
        let googleIdCalls = 0;
        await assert.rejects(
          () =>
            loadGalleryPlace(PLACE_ID, {
              client: makeMasterProductsClient(envelope),
              getPlacePhotosSummaryResult: async () => {
                summaryCalls += 1;
                return makeSummaryResult(0, false);
              },
              getPlaceGooglePlaceId: async () => {
                googleIdCalls += 1;
                return GOOGLE_PID;
              },
            }),
          `expected loadGalleryPlace to throw for ${label}`
        );
        assert.equal(summaryCalls, 0, `${label} must not read place_photos`);
        assert.equal(googleIdCalls, 0, `${label} must not read place_details`);

        const harness = makeGalleryDeps((id) =>
          loadGalleryPlace(id, {
            client: makeMasterProductsClient(envelope),
            getPlacePhotosSummaryResult: async () =>
              makeSummaryResult(0, false),
            getPlaceGooglePlaceId: async () => GOOGLE_PID,
          })
        );
        const res = await handleGooglePhotosRequest(
          makeRequest(),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label} must fail open with HTTP 200`);
        assert.equal(
          res.headers.get('cache-control'),
          'private, no-store, max-age=0'
        );
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(
          harness.fetchCalls,
          0,
          `${label} must make 0 Google Places API calls`
        );
      }
    });

    it('rejects errorless failure/outage HTTP statuses (0, 204, 205, 1xx, 3xx, 4xx, 5xx, invalid) on master_products', async () => {
      const badStatuses: unknown[] = [
        0,
        '0',
        100,
        199,
        204,
        '204',
        205,
        '205',
        301,
        304,
        400,
        401,
        404,
        429,
        500,
        502,
        503,
        '503',
        504,
        null,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -0,
        200.5,
        '',
        '200abc',
        '200\n',
        {},
      ];

      for (const status of badStatuses) {
        for (const data of [null, { id: PLACE_ID, images: [] }]) {
          const envelope = { data, error: null, status };
          await assert.rejects(
            () =>
              loadGalleryPlace(PLACE_ID, {
                client: makeMasterProductsClient(envelope),
                getPlacePhotosSummaryResult: async () =>
                  makeSummaryResult(0, false),
                getPlaceGooglePlaceId: async () => GOOGLE_PID,
              }),
            `expected throw for status=${String(status)} data=${data === null ? 'null' : 'row'}`
          );

          const harness = makeGalleryDeps((id) =>
            loadGalleryPlace(id, {
              client: makeMasterProductsClient(envelope),
              getPlacePhotosSummaryResult: async () =>
                makeSummaryResult(0, false),
              getPlaceGooglePlaceId: async () => GOOGLE_PID,
            })
          );
          const res = await handleGooglePhotosRequest(
            makeRequest(),
            PLACE_ID,
            harness.deps
          );
          assert.equal(res.status, 200);
          assert.equal(
            res.headers.get('cache-control'),
            'private, no-store, max-age=0'
          );
          assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
          assert.equal(harness.fetchCalls, 0);
        }
      }
    });

    it('rejects malformed envelopes and non-plain / missing-id / mismatched-id rows', async () => {
      const { proxy: revokedEnvelope, revoke: revokeEnvelope } =
        Proxy.revocable({}, {});
      revokeEnvelope();

      const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable({}, {});
      revokeRow();

      const throwingDataEnv = Object.defineProperty({ error: null }, 'data', {
        get() {
          throw new Error('data getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingStatusEnv = Object.defineProperty(
        { data: null, error: null },
        'status',
        {
          get() {
            throw new Error('status getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingIdRow = Object.defineProperty({}, 'id', {
        get() {
          throw new Error('id getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const malformedCases: Array<{ label: string; envelope: unknown }> = [
        { label: 'null envelope', envelope: null },
        { label: 'undefined envelope', envelope: undefined },
        { label: 'primitive envelope', envelope: 'ok' },
        { label: 'array envelope', envelope: [] },
        { label: 'empty envelope {}', envelope: {} },
        { label: 'missing own data', envelope: { error: null, status: 200 } },
        {
          label: 'undefined data',
          envelope: { data: undefined, error: null, status: 200 },
        },
        {
          label: 'delegated envelope',
          envelope: Object.create({ data: null, error: null, status: 200 }),
        },
        { label: 'revoked proxy envelope', envelope: revokedEnvelope },
        { label: 'throwing data getter', envelope: throwingDataEnv },
        { label: 'throwing status getter', envelope: throwingStatusEnv },
        {
          label: 'array row',
          envelope: { data: [{ id: PLACE_ID }], error: null, status: 200 },
        },
        {
          label: 'primitive row',
          envelope: { data: PLACE_ID, error: null, status: 200 },
        },
        {
          label: 'Date row',
          envelope: { data: new Date(), error: null, status: 200 },
        },
        {
          label: 'delegated row',
          envelope: {
            data: Object.create({ id: PLACE_ID, images: [] }),
            error: null,
            status: 200,
          },
        },
        {
          label: 'revoked proxy row',
          envelope: { data: revokedRow, error: null, status: 200 },
        },
        {
          label: 'missing id row',
          envelope: { data: { images: [] }, error: null, status: 200 },
        },
        {
          label: 'empty id row',
          envelope: {
            data: { id: '   ', images: [] },
            error: null,
            status: 200,
          },
        },
        {
          label: 'mismatched id row',
          envelope: {
            data: { id: OTHER_PLACE_ID, images: [] },
            error: null,
            status: 200,
          },
        },
        {
          label: 'throwing id getter',
          envelope: { data: throwingIdRow, error: null, status: 200 },
        },
      ];

      for (const { label, envelope } of malformedCases) {
        await assert.rejects(
          () =>
            loadGalleryPlace(PLACE_ID, {
              client: makeMasterProductsClient(envelope),
              getPlacePhotosSummaryResult: async () =>
                makeSummaryResult(0, false),
              getPlaceGooglePlaceId: async () => GOOGLE_PID,
            }),
          `expected throw for ${label}`
        );

        const harness = makeGalleryDeps((id) =>
          loadGalleryPlace(id, {
            client: makeMasterProductsClient(envelope),
            getPlacePhotosSummaryResult: async () =>
              makeSummaryResult(0, false),
            getPlaceGooglePlaceId: async () => GOOGLE_PID,
          })
        );
        const res = await handleGooglePhotosRequest(
          makeRequest(),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label} must return fail-open 200`);
        assert.equal(
          res.headers.get('cache-control'),
          'private, no-store, max-age=0'
        );
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(harness.fetchCalls, 0);
      }
    });

    it('guards row.images and row.metadata via own-property reads against throwing getters and spoofing', async () => {
      const throwingImagesRow = Object.defineProperty(
        { id: PLACE_ID },
        'images',
        {
          get() {
            throw new Error('images getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingElementImages: unknown[] = [];
      Object.defineProperty(throwingElementImages, '0', {
        get() {
          throw new Error('images[0] getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingMetadataRow = Object.defineProperty(
        { id: PLACE_ID, images: [] },
        'metadata',
        {
          get() {
            throw new Error('metadata getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingImageSourceMeta = Object.defineProperty(
        {},
        'image_source',
        {
          get() {
            throw new Error('image_source getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingKindSource = Object.defineProperty({}, 'kind', {
        get() {
          throw new Error('kind getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const badRows: Array<{ label: string; row: unknown }> = [
        { label: 'throwing images getter', row: throwingImagesRow },
        {
          label: 'throwing images element getter',
          row: { id: PLACE_ID, images: throwingElementImages },
        },
        {
          label: 'non-array images',
          row: { id: PLACE_ID, images: 'https://example.com/1.jpg' },
        },
        { label: 'throwing metadata getter', row: throwingMetadataRow },
        {
          label: 'non-plain metadata',
          row: { id: PLACE_ID, images: [], metadata: ['bad'] },
        },
        {
          label: 'throwing metadata.image_source getter',
          row: { id: PLACE_ID, images: [], metadata: throwingImageSourceMeta },
        },
        {
          label: 'throwing metadata.image_source.kind getter',
          row: {
            id: PLACE_ID,
            images: [],
            metadata: { image_source: throwingKindSource },
          },
        },
      ];

      for (const { label, row } of badRows) {
        const harness = makeGalleryDeps((id) =>
          loadGalleryPlace(id, {
            client: makeMasterProductsClient({
              data: row,
              error: null,
              status: 200,
            }),
            getPlacePhotosSummaryResult: async () =>
              makeSummaryResult(0, false),
            getPlaceGooglePlaceId: async () => GOOGLE_PID,
          })
        );
        const res = await handleGooglePhotosRequest(
          makeRequest(),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label} must fail open with 200`);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(harness.fetchCalls, 0);
      }

      // Inherited Object.prototype.image_source must never spoof official_logo to zero out 3 stored images.
      const proto = Object.prototype as Record<string, unknown>;
      Object.defineProperty(proto, 'image_source', {
        value: { kind: 'official_logo' },
        configurable: true,
        writable: true,
      });
      try {
        const harness = makeGalleryDeps((id) =>
          loadGalleryPlace(id, {
            client: makeMasterProductsClient({
              data: {
                id: PLACE_ID,
                images: [
                  'https://example.com/1.jpg',
                  'https://example.com/2.jpg',
                  'https://example.com/3.jpg',
                ],
                metadata: {},
              },
              error: null,
              status: 200,
            }),
            getPlacePhotosSummaryResult: async () =>
              makeSummaryResult(0, false),
            getPlaceGooglePlaceId: async () => GOOGLE_PID,
          })
        );
        const res = await handleGooglePhotosRequest(
          makeRequest(),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(
          harness.fetchCalls,
          0,
          'prototype-inherited image_source must not bypass >= 3 stored photo guard'
        );
      } finally {
        delete proto.image_source;
      }
    });

    it('fails closed when getPlacePhotosSummaryResult is degraded, throws, or returns malformed data (0 Google API calls)', async () => {
      const validRowEnvelope = {
        data: {
          id: PLACE_ID,
          status: 'published',
          entity_type: 'place',
          images: [],
          metadata: null,
        },
        error: null,
        status: 200,
      };

      const throwingDegraded = Object.defineProperty(
        { summary: { ownPhotoCount: 0, photos: [] } },
        'degraded',
        {
          get() {
            throw new Error('degraded getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingCount = Object.defineProperty({}, 'ownPhotoCount', {
        get() {
          throw new Error('ownPhotoCount getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const failingSummaryCases: Array<{
        label: string;
        loader: () => Promise<unknown>;
      }> = [
        {
          label: 'degraded: true with ownPhotoCount: 0',
          loader: async () => makeSummaryResult(0, true),
        },
        {
          label: 'thrown Error from getPlacePhotosSummaryResult',
          loader: async () => {
            throw new Error('place_photos query timed out');
          },
        },
        {
          label: 'thrown non-Error string',
          loader: async () => {
            throw 'upstream reset';
          },
        },
        {
          label: 'null summary result',
          loader: async () => null,
        },
        {
          label: 'missing degraded flag',
          loader: async () => ({ summary: { ownPhotoCount: 0, photos: [] } }),
        },
        {
          label: 'non-boolean degraded flag',
          loader: async () => ({
            degraded: 'false',
            summary: { ownPhotoCount: 0, photos: [] },
          }),
        },
        {
          label: 'negative ownPhotoCount',
          loader: async () => ({
            degraded: false,
            summary: { ownPhotoCount: -1, photos: [] },
          }),
        },
        {
          label: 'NaN ownPhotoCount',
          loader: async () => ({
            degraded: false,
            summary: { ownPhotoCount: Number.NaN, photos: [] },
          }),
        },
        {
          label: 'delegated summary result',
          loader: async () => Object.create(makeSummaryResult(0, false)),
        },
        {
          label: 'throwing degraded getter',
          loader: async () => throwingDegraded,
        },
        {
          label: 'throwing ownPhotoCount getter',
          loader: async () => ({ degraded: false, summary: throwingCount }),
        },
      ];

      for (const { label, loader } of failingSummaryCases) {
        let googleIdCalls = 0;
        await assert.rejects(
          () =>
            loadGalleryPlace(PLACE_ID, {
              client: makeMasterProductsClient(validRowEnvelope),
              getPlacePhotosSummaryResult: loader as never,
              getPlaceGooglePlaceId: async () => {
                googleIdCalls += 1;
                return GOOGLE_PID;
              },
            }),
          `expected loadGalleryPlace to throw for ${label}`
        );
        assert.equal(
          googleIdCalls,
          0,
          `${label} must fail closed before calling getPlaceGooglePlaceId`
        );

        const harness = makeGalleryDeps((id) =>
          loadGalleryPlace(id, {
            client: makeMasterProductsClient(validRowEnvelope),
            getPlacePhotosSummaryResult: loader as never,
            getPlaceGooglePlaceId: async () => GOOGLE_PID,
          })
        );
        const res = await handleGooglePhotosRequest(
          makeRequest(),
          PLACE_ID,
          harness.deps
        );
        assert.equal(res.status, 200, `${label} must fail open with HTTP 200`);
        assert.equal(
          res.headers.get('cache-control'),
          'private, no-store, max-age=0'
        );
        assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
        assert.equal(
          harness.fetchCalls,
          0,
          `${label} must NEVER trigger paid Google Places API calls`
        );
      }
    });
  });

  describe('getPlaceGooglePlaceId', () => {
    it('returns sanitized Google place id on valid 2xx or omitted status', async () => {
      for (const envelope of [
        { data: { google_place_id: GOOGLE_PID }, error: null, status: 200 },
        { data: { google_place_id: GOOGLE_PID }, error: null, status: '200' },
        { data: { google_place_id: GOOGLE_PID }, error: null, status: 206 },
        { data: { google_place_id: GOOGLE_PID }, error: null },
      ]) {
        const id = await getPlaceGooglePlaceId(PLACE_ID, {
          client: makePlaceDetailsClient(envelope),
        });
        assert.equal(id, GOOGLE_PID);
      }
    });

    it('returns null cleanly on genuine empty place_details lookup', async () => {
      const id = await getPlaceGooglePlaceId(PLACE_ID, {
        client: makePlaceDetailsClient({
          data: null,
          error: null,
          status: 200,
        }),
      });
      assert.equal(id, null);
    });

    it('rejects non-2xx, 0, 204, 205, and invalid statuses even when stale google_place_id is present', async () => {
      const badStatuses: unknown[] = [
        0,
        '0',
        100,
        204,
        '204',
        205,
        '205',
        302,
        400,
        404,
        429,
        500,
        503,
        '503',
        null,
        Number.NaN,
        -0,
        200.5,
        '200\n',
        'invalid',
      ];

      for (const status of badStatuses) {
        const id = await getPlaceGooglePlaceId(PLACE_ID, {
          client: makePlaceDetailsClient({
            data: { google_place_id: GOOGLE_PID },
            error: null,
            status,
          }),
        });
        assert.equal(
          id,
          null,
          `expected null for place_details status=${String(status)}`
        );
      }
    });

    it('rejects non-null errors, malformed envelopes, non-plain rows, prototype-inherited IDs, and throwing getters', async () => {
      const { proxy: revokedEnvelope, revoke: revokeEnvelope } =
        Proxy.revocable({}, {});
      revokeEnvelope();

      const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable({}, {});
      revokeRow();

      const throwingEnvelope = Object.defineProperty(
        { error: null, status: 200 },
        'data',
        {
          get() {
            throw new Error('data getter exploded');
          },
          enumerable: true,
          configurable: true,
        }
      );

      const throwingRow = Object.defineProperty({}, 'google_place_id', {
        get() {
          throw new Error('google_place_id getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const throwingError = Object.defineProperty({}, 'message', {
        get() {
          throw new Error('error message getter exploded');
        },
        enumerable: true,
        configurable: true,
      });

      const badCases: Array<{ label: string; envelope: unknown }> = [
        {
          label: 'non-null error alongside stale data',
          envelope: {
            data: { google_place_id: GOOGLE_PID },
            error: { message: 'db error\n\x00' },
            status: 200,
          },
        },
        {
          label: 'falsy non-null error string',
          envelope: {
            data: { google_place_id: GOOGLE_PID },
            error: '',
            status: 200,
          },
        },
        {
          label: 'throwing error message getter',
          envelope: {
            data: { google_place_id: GOOGLE_PID },
            error: throwingError,
            status: 500,
          },
        },
        { label: 'null envelope', envelope: null },
        { label: 'array envelope', envelope: [] },
        { label: 'empty envelope {}', envelope: {} },
        { label: 'missing data prop', envelope: { error: null, status: 200 } },
        {
          label: 'delegated envelope',
          envelope: Object.create({
            data: { google_place_id: GOOGLE_PID },
            error: null,
            status: 200,
          }),
        },
        { label: 'revoked envelope', envelope: revokedEnvelope },
        { label: 'throwing envelope data getter', envelope: throwingEnvelope },
        {
          label: 'array row',
          envelope: {
            data: [{ google_place_id: GOOGLE_PID }],
            error: null,
            status: 200,
          },
        },
        {
          label: 'delegated row with inherited google_place_id',
          envelope: {
            data: Object.create({ google_place_id: GOOGLE_PID }),
            error: null,
            status: 200,
          },
        },
        {
          label: 'revoked row',
          envelope: { data: revokedRow, error: null, status: 200 },
        },
        {
          label: 'throwing google_place_id getter',
          envelope: { data: throwingRow, error: null, status: 200 },
        },
      ];

      for (const { label, envelope } of badCases) {
        const id = await getPlaceGooglePlaceId(PLACE_ID, {
          client: makePlaceDetailsClient(envelope),
        });
        assert.equal(id, null, `expected null for ${label}`);
      }

      // Prototype-polluted Object.prototype.google_place_id must be ignored on empty plain row `{}`.
      const proto = Object.prototype as Record<string, unknown>;
      Object.defineProperty(proto, 'google_place_id', {
        value: GOOGLE_PID,
        configurable: true,
        writable: true,
      });
      try {
        const id = await getPlaceGooglePlaceId(PLACE_ID, {
          client: makePlaceDetailsClient({
            data: {},
            error: null,
            status: 200,
          }),
        });
        assert.equal(
          id,
          null,
          'prototype-inherited google_place_id must never be accepted'
        );
      } finally {
        delete proto.google_place_id;
      }

      // Client rejection fails open to null
      const rejected = await getPlaceGooglePlaceId(PLACE_ID, {
        client: makePlaceDetailsClient(() => {
          throw new Error('ECONNRESET');
        }),
      });
      assert.equal(rejected, null);
    });
  });
});
