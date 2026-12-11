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
      mapsUri: null,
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
    const noCover = await loadPlacePhotoBridge(
      place([]),
      deps({ fetchPhotos: async () => null }).d
    );
    assert.equal(
      noCover?.cover,
      null,
      'quota, breaker or error: no cover, the page keeps its logo or icon'
    );
  });
});
