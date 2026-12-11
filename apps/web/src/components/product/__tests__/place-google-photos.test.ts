import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToString } from 'react-dom/server';
import PlaceGooglePhotos, {
  type GooglePhotoView,
  type PlaceGooglePhotosLabels,
} from '../PlaceGooglePhotos';

const labels: PlaceGooglePhotosLabels = {
  photoBy: 'Ảnh: {name}',
  viewOnMaps: 'Xem trên Google Maps',
  source: 'Google Maps',
  more: 'Xem thêm ảnh từ Google Maps',
  hide: 'Ẩn ảnh',
  loading: 'Đang tải ảnh…',
  none: 'Chưa có thêm ảnh.',
};
const cover: GooglePhotoView = {
  uri: 'https://lh3.googleusercontent.com/places/abc=s1200',
  width: 4000,
  height: 3000,
  attributions: [
    { name: 'An Nguyen', url: 'https://maps.google.com/maps/contrib/1' },
    { name: '$& Bình', url: null },
  ],
};
const MAPS = 'https://maps.google.com/?cid=123';

function html(
  props: Partial<
    Omit<React.ComponentProps<typeof PlaceGooglePhotos>, 'children'>
  >
) {
  return renderToString(
    React.createElement(
      PlaceGooglePhotos,
      {
        masterId: '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d',
        alt: 'Quán A',
        cover,
        mapsUri: MAPS,
        showGallery: true,
        labels,
        ...props,
      } as React.ComponentProps<typeof PlaceGooglePhotos>,
      React.createElement('div', { id: 'own-hero' }, 'own hero')
    )
  );
}

describe('place google photos component (DOS/Rate#3575)', () => {
  it('renders the cover with the author links, the Google Maps link and the mark in the HTML', () => {
    const out = html({});
    assert.match(
      out,
      /src="https:\/\/lh3\.googleusercontent\.com\/places\/abc=s1200"/
    );
    assert.match(
      out,
      /href="https:\/\/maps\.google\.com\/maps\/contrib\/1"[^>]*>An Nguyen</
    );
    assert.ok(out.includes(`href="${MAPS}"`), 'the Google Maps link');
    assert.ok(
      out.includes('>Google Maps</a>'),
      'the Google Maps mark is the link text'
    );
    assert.match(out, /rel="noopener noreferrer"/);
    assert.ok(!out.includes('own-hero'), 'the Google cover replaces the hero');
  });

  it('shows every author, and a name with replacement tokens is printed as it is', () => {
    const out = html({});
    assert.match(out, /Ảnh: /);
    assert.match(out, /An Nguyen<\/a>, <span>\$&amp; Bình<\/span>/);
  });

  it('shows the own hero and no attribution when there is no cover', () => {
    const out = html({ cover: null });
    assert.match(out, /own-hero/);
    assert.ok(!out.includes('googleusercontent'));
    assert.ok(!out.includes('Ảnh: '));
  });

  it('offers the gallery as a closed button and fetches nothing on render', () => {
    const out = html({});
    assert.match(out, /<button[^>]*>Xem thêm ảnh từ Google Maps<\/button>/);
    assert.ok(
      !out.includes('Đang tải'),
      'nothing is loading until the user clicks'
    );
    assert.ok(!html({ showGallery: false }).includes('Xem thêm ảnh'));
  });
});
