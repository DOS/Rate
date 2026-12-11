import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  loadPlacePhotoBridge,
  type PlacePhotoBridgeDeps,
} from '../place-photo-bridge-loader';

const PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const COVER = {
  mapsUri: 'https://maps.google.com/?cid=1',
  photos: [
    {
      uri: 'https://lh3.googleusercontent.com/a',
      width: 10,
      height: 10,
      attributions: [],
    },
  ],
};

function deps(over: Partial<PlacePhotoBridgeDeps> = {}) {
  const calls = { id: 0, photos: 0 };
  const d: PlacePhotoBridgeDeps = {
    bridgeAvailable: () => true,
    readGooglePlaceId: async () => {
      calls.id++;
      return PID;
    },
    fetchPhotos: async () => {
      calls.photos++;
      return COVER;
    },
    ...over,
  };
  return { d, calls };
}

const place = (images: unknown[], metadata?: unknown) => ({
  masterId: 'm1',
  images,
  metadata,
});

describe('place photo bridge loader (DOS/Rate#3575)', () => {
  it('loads one cover for a place with no photo of its own', async () => {
    const { d, calls } = deps();
    const bridge = await loadPlacePhotoBridge(place([]), d);
    assert.equal(bridge?.cover?.uri, 'https://lh3.googleusercontent.com/a');
    assert.equal(bridge?.mapsUri, 'https://maps.google.com/?cid=1');
    assert.deepEqual(bridge?.plan, { cover: true, gallery: true });
    assert.equal(calls.photos, 1);
  });

  it('never calls Google, nor reads the place id, for a place with three own photos', async () => {
    const { d, calls } = deps();
    assert.equal(await loadPlacePhotoBridge(place(['a', 'b', 'c']), d), null);
    assert.deepEqual(calls, { id: 0, photos: 0 });
  });

  it('keeps the own photo as the cover for a place with one or two, offering only the gallery', async () => {
    const { d, calls } = deps();
    const bridge = await loadPlacePhotoBridge(place(['a', 'b']), d);
    assert.deepEqual(bridge, {
      plan: { cover: false, gallery: true },
      cover: null,
      mapsUri: `https://www.google.com/maps/place/?q=place_id:${PID}`,
    });
    assert.equal(
      calls.photos,
      0,
      'the gallery loads on open, not with the page'
    );
  });

  it('treats a stored chain logo as no photo and asks for a cover', async () => {
    const { d, calls } = deps();
    const bridge = await loadPlacePhotoBridge(
      place(['https://x/logo.png'], {
        image_source: { kind: 'official_logo' },
      }),
      d
    );
    assert.equal(bridge?.plan.cover, true);
    assert.equal(calls.photos, 1);
  });

  it('is null with no place id, and never throws when a read or Google fails', async () => {
    assert.equal(
      await loadPlacePhotoBridge(
        place([]),
        deps({ readGooglePlaceId: async () => null }).d
      ),
      null
    );
    const failing = deps({
      fetchPhotos: async () => {
        throw new Error('boom');
      },
    }).d;
    assert.equal(await loadPlacePhotoBridge(place([]), failing), null);
    // Google has no photo, or a stop: no cover and no gallery button promising photos.
    const noCover = await loadPlacePhotoBridge(
      place([]),
      deps({ fetchPhotos: async () => null }).d
    );
    assert.equal(
      noCover,
      null,
      'the page keeps its logo or icon, nothing else'
    );
  });

  it('does no bridge work at all while Google is off (no key, cap used, breaker open)', async () => {
    const { d, calls } = deps({ bridgeAvailable: () => false });
    assert.equal(await loadPlacePhotoBridge(place([]), d), null);
    assert.equal(await loadPlacePhotoBridge(place(['a']), d), null);
    assert.deepEqual(calls, { id: 0, photos: 0 }, 'not even the place id read');
  });

  it('falls back to the Google Maps place link when Google sent none', async () => {
    const { d } = deps({
      fetchPhotos: async () => ({ mapsUri: null, photos: COVER.photos }),
    });
    const bridge = await loadPlacePhotoBridge(place([]), d);
    assert.equal(
      bridge?.mapsUri,
      `https://www.google.com/maps/place/?q=place_id:${PID}`
    );
  });

  it('counts approved uploads as own photos: three switch Google off, fewer keep the cover and the gallery', async () => {
    const { d, calls } = deps();
    assert.equal(
      await loadPlacePhotoBridge({ ...place([]), approvedPhotoCount: 3 }, d),
      null
    );
    assert.deepEqual(calls, { id: 0, photos: 0 });
    // Uploads show lower on the page, not in the hero: the empty hero still gets its Google cover.
    const one = await loadPlacePhotoBridge(
      { ...place([]), approvedPhotoCount: 1 },
      d
    );
    assert.ok(one?.cover);
    assert.deepEqual(one?.plan, { cover: true, gallery: true });
    assert.equal(calls.photos, 1);
    // A stored picture plus two uploads is three own photos: Google is off.
    assert.equal(
      await loadPlacePhotoBridge({ ...place(['a']), approvedPhotoCount: 2 }, d),
      null
    );
    assert.equal(calls.photos, 1, 'no further Google call');
  });

  it('asks for the cover budget when there is no own photo and the gallery budget otherwise', async () => {
    const asked: string[] = [];
    const { d } = deps({
      bridgeAvailable: (budget) => {
        asked.push(budget);
        return true;
      },
    });
    await loadPlacePhotoBridge(place([]), d);
    assert.deepEqual(asked, ['cover', 'gallery']);
    asked.length = 0;
    await loadPlacePhotoBridge(place(['a']), d);
    assert.deepEqual(asked, ['gallery', 'gallery']);
  });

  it('hides the gallery button when the gallery share of the cap is used up, keeping the cover', async () => {
    const { d } = deps({ bridgeAvailable: (budget) => budget === 'cover' });
    const bridge = await loadPlacePhotoBridge(place([]), d);
    assert.ok(bridge?.cover);
    assert.deepEqual(bridge?.plan, { cover: true, gallery: false });
    const own = deps({ bridgeAvailable: (budget) => budget === 'cover' });
    assert.equal(
      await loadPlacePhotoBridge(place(['a']), own.d),
      null,
      'nothing to offer: an own cover and no gallery'
    );
  });

  it('sends the cover call on the cover budget with one deadline', async () => {
    let seen: unknown;
    const { d } = deps({
      fetchPhotos: async (_id, options) => {
        seen = options;
        return COVER;
      },
    });
    await loadPlacePhotoBridge(place([]), d);
    assert.deepEqual(seen, {
      skip: 0,
      count: 1,
      timeoutMs: 1_500,
      budget: 'cover',
    });
  });
});
