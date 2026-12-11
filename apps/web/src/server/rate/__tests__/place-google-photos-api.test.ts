import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  loadPlacePhotoBridge,
  type PlacePhotoBridgeDeps,
} from '../place-photo-bridge-loader';
import {
  GALLERY_PHOTO_COUNT,
  handleGooglePhotosRequest,
  type GalleryDeps,
} from '../place-google-photos-api';

const ID = '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d';
const PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const SET = {
  mapsUri: 'https://maps.google.com/?cid=1',
  photos: [
    {
      uri: 'https://lh3.googleusercontent.com/a',
      width: 1,
      height: 1,
      attributions: [],
    },
  ],
};

function deps(over: Partial<GalleryDeps> = {}) {
  const asked: { skip: number; count: number }[] = [];
  const d: GalleryDeps = {
    loadPlace: async () => ({
      googlePlaceId: PID,
      storedPhotoCount: 0,
      approvedPhotoCount: 0,
    }),
    fetchPhotos: async (_id, options) => {
      asked.push(options);
      return SET;
    },
    allow: () => true,
    ...over,
  };
  return { d, asked };
}

const req = (qs = '') =>
  new Request(`https://rate.vn/api/v1/rate/places/${ID}/google-photos${qs}`);

describe('google photos gallery route (DOS/Rate#3575)', () => {
  it('returns the gallery photos, uncacheable, after the cover when skip=1', async () => {
    const { d, asked } = deps();
    const res = await handleGooglePhotosRequest(req('?skip=1'), ID, d);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    const body = (await res.json()) as { photos: unknown[]; mapsUri: string };
    assert.equal(body.photos.length, 1);
    assert.deepEqual(asked, [{ skip: 1, count: GALLERY_PHOTO_COUNT }]);
  });

  it('does not call Google for a place with three own photos, or without a place id', async () => {
    for (const place of [
      { googlePlaceId: PID, storedPhotoCount: 3, approvedPhotoCount: 0 },
      { googlePlaceId: PID, storedPhotoCount: 0, approvedPhotoCount: 3 },
      { googlePlaceId: PID, storedPhotoCount: 1, approvedPhotoCount: 2 },
      { googlePlaceId: null, storedPhotoCount: 0, approvedPhotoCount: 0 },
    ]) {
      const { d, asked } = deps({ loadPlace: async () => place });
      const res = await handleGooglePhotosRequest(req(), ID, d);
      assert.deepEqual(await res.json(), { photos: [], mapsUri: null });
      assert.equal(asked.length, 0);
    }
  });

  it('answers an empty gallery, never an error, when Google has nothing (cap, breaker, no key)', async () => {
    const { d } = deps({ fetchPhotos: async () => null });
    const res = await handleGooglePhotosRequest(req(), ID, d);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      photos: [],
      mapsUri: `https://www.google.com/maps/place/?q=place_id:${PID}`,
    });
  });

  it('is 404 for a bad id or a place that is not published, 429 when rate limited', async () => {
    assert.equal(
      (await handleGooglePhotosRequest(req(), 'not-a-uuid', deps().d)).status,
      404
    );
    const missing = deps({ loadPlace: async () => null });
    assert.equal(
      (await handleGooglePhotosRequest(req(), ID, missing.d)).status,
      404
    );
    assert.equal(missing.asked.length, 0);
    const limited = deps({ allow: () => false });
    assert.equal(
      (await handleGooglePhotosRequest(req(), ID, limited.d)).status,
      429
    );
    assert.equal(limited.asked.length, 0);
  });

  it('takes no Google place id from the client: only the master id decides what is fetched', async () => {
    const { d, asked } = deps();
    await handleGooglePhotosRequest(
      req('?placeId=ChIJattackerchosen000&skip=0'),
      ID,
      d
    );
    assert.equal(asked.length, 1);
  });
  it('offers the gallery exactly when the page offers its button, for every mix of stored photos and uploads', async () => {
    const SET_ONE = SET;
    const pageDeps: PlacePhotoBridgeDeps = {
      bridgeAvailable: () => true,
      readGooglePlaceId: async () => PID,
      fetchPhotos: async () => SET_ONE,
    };
    for (let stored = 0; stored <= 4; stored++) {
      for (let uploads = 0; uploads <= 4; uploads++) {
        const bridge = await loadPlacePhotoBridge(
          {
            masterId: 'm1',
            images: Array.from({ length: stored }, (_, i) => `https://x/${i}`),
            approvedPhotoCount: uploads,
          },
          pageDeps
        );
        const { d, asked } = deps({
          loadPlace: async () => ({
            googlePlaceId: PID,
            storedPhotoCount: stored,
            approvedPhotoCount: uploads,
          }),
        });
        await handleGooglePhotosRequest(req(), ID, d);
        assert.equal(
          asked.length === 1,
          bridge?.plan.gallery === true,
          `stored ${stored}, uploads ${uploads}`
        );
      }
    }
    // Three uploads and no stored picture: no button on the page and an empty gallery here.
    const { d, asked } = deps({
      loadPlace: async () => ({
        googlePlaceId: PID,
        storedPhotoCount: 0,
        approvedPhotoCount: 3,
      }),
    });
    assert.deepEqual(
      await (await handleGooglePhotosRequest(req(), ID, d)).json(),
      {
        photos: [],
        mapsUri: null,
      }
    );
    assert.equal(asked.length, 0);
  });
});
