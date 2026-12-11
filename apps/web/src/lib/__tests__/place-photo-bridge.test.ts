import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GOOGLE_BRIDGE_MAX_OWN_PHOTOS,
  countOwnPlacePhotos,
  hasOfficialLogoImage,
  planGoogleBridge,
  sanitizeGooglePlaceId,
} from '../place-photo-bridge';

const PID = 'ChIJN1t_tDeuEmsRUsoyG83frY4';

describe('place photo bridge rules (DOS/Rate#3575)', () => {
  it('switches Google off from three own photos', () => {
    assert.equal(GOOGLE_BRIDGE_MAX_OWN_PHOTOS, 3);
    assert.deepEqual(
      planGoogleBridge({ googlePlaceId: PID, ownPhotoCount: 3 }),
      {
        cover: false,
        gallery: false,
      }
    );
    assert.deepEqual(
      planGoogleBridge({ googlePlaceId: PID, ownPhotoCount: 9 }),
      {
        cover: false,
        gallery: false,
      }
    );
  });

  it('shows a Google cover only for a place with no photo of its own', () => {
    assert.deepEqual(
      planGoogleBridge({ googlePlaceId: PID, ownPhotoCount: 0 }),
      {
        cover: true,
        gallery: true,
      }
    );
    for (const own of [1, 2]) {
      assert.deepEqual(
        planGoogleBridge({ googlePlaceId: PID, ownPhotoCount: own }),
        {
          cover: false,
          gallery: true,
        }
      );
    }
  });

  it('does nothing without a valid place id', () => {
    for (const bad of [
      null,
      undefined,
      '',
      'short',
      'has space in it x',
      `${PID}/../x`,
    ]) {
      assert.deepEqual(
        planGoogleBridge({ googlePlaceId: bad, ownPhotoCount: 0 }),
        {
          cover: false,
          gallery: false,
        }
      );
    }
    assert.equal(sanitizeGooglePlaceId(PID), PID);
    assert.equal(sanitizeGooglePlaceId(42), null);
  });

  it('counts stored images but not a chain logo standing in for a photo', () => {
    assert.equal(
      countOwnPlacePhotos({
        images: ['https://a/1.jpg', ' ', 7, 'https://a/2.jpg'],
      }),
      2
    );
    assert.equal(countOwnPlacePhotos({ images: null }), 0);
    const logoMeta = { image_source: { kind: 'official_logo' } };
    assert.equal(hasOfficialLogoImage(logoMeta), true);
    assert.equal(
      countOwnPlacePhotos({
        images: ['https://a/logo.png'],
        metadata: logoMeta,
      }),
      0
    );
    assert.equal(
      countOwnPlacePhotos({
        images: ['https://a/p.jpg'],
        metadata: { image_source: { kind: 'upload' } },
      }),
      1
    );
  });
});
