import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GOOGLE_BRIDGE_MAX_OWN_PHOTOS,
  countOwnPlacePhotos,
  countStoredPlacePhotos,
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

  it('counts a real photo stored beside a chain logo, and approved uploads', () => {
    const logo = 'https://cdn/logo.png';
    const meta = { image_source: { kind: 'official_logo', url: logo } };
    assert.equal(
      countOwnPlacePhotos({
        images: [logo, 'https://a/1.jpg', 'https://a/2.jpg', 'https://a/3.jpg'],
        metadata: meta,
      }),
      3,
      'the logo is not a photo, the three real ones are'
    );
    assert.equal(
      countOwnPlacePhotos({ images: [logo], metadata: meta }),
      0,
      'the logo alone'
    );
    assert.equal(
      countOwnPlacePhotos({
        images: [logo, 'https://a/1.jpg'],
        metadata: { image_source: { kind: 'official_logo' } },
      }),
      0,
      'a logo with no known address: every stored image is taken for it'
    );
    assert.equal(
      countOwnPlacePhotos({ images: [], approvedPhotoCount: 3 }),
      3,
      'approved uploads count'
    );
    assert.equal(
      countOwnPlacePhotos({
        images: ['https://a/1.jpg'],
        approvedPhotoCount: 2,
      }),
      3
    );
    for (const bad of [-4, Number.NaN, null, undefined]) {
      assert.equal(
        countOwnPlacePhotos({ images: [], approvedPhotoCount: bad }),
        0
      );
    }
  });

  it('wants the cover while the hero has no stored picture, even with uploads below', () => {
    assert.deepEqual(
      planGoogleBridge({
        googlePlaceId: PID,
        ownPhotoCount: 2,
        heroPhotoCount: 0,
      }),
      { cover: true, gallery: true }
    );
    assert.deepEqual(
      planGoogleBridge({
        googlePlaceId: PID,
        ownPhotoCount: 2,
        heroPhotoCount: 1,
      }),
      { cover: false, gallery: true }
    );
    assert.deepEqual(
      planGoogleBridge({
        googlePlaceId: PID,
        ownPhotoCount: 3,
        heroPhotoCount: 0,
      }),
      { cover: false, gallery: false },
      'three own photos switch Google off whatever the hero shows'
    );
    assert.equal(
      countStoredPlacePhotos({
        images: ['https://cdn/logo.png', 'https://a/1.jpg'],
        metadata: {
          image_source: { kind: 'official_logo', url: 'https://cdn/logo.png' },
        },
      }),
      1
    );
  });
});
