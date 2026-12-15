import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToString } from 'react-dom/server';
import PlacePhotoGallerySection from '../../places/PlacePhotoInteractivePanel';
import PlaceGooglePhotos, {
  type GooglePhotoView,
  type PlaceGooglePhotosLabels,
} from '../PlaceGooglePhotos';

const labels: PlaceGooglePhotosLabels = {
  photoBy: 'Ảnh: {name}',
  viewOnMaps: 'Xem trên Google Maps',
  source: 'Google Maps',
  more: 'Xem thêm ảnh từ bản đồ',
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
    const relMatches = out.match(/rel="noopener noreferrer nofollow"/g) ?? [];
    assert.equal(
      relMatches.length,
      2,
      'both author link and Google Maps link must enforce rel="noopener noreferrer nofollow"'
    );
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
    assert.match(out, /<button[^>]*>Xem thêm ảnh từ bản đồ<\/button>/);
    assert.ok(
      !out.includes('Đang tải'),
      'nothing is loading until the user clicks'
    );
    assert.ok(!html({ showGallery: false }).includes('Xem thêm ảnh'));
  });

  it('sanitizes hostile author.url, mapsUri, and cover.uri via safeExternalHttpUrl', () => {
    const hostileCases = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://user:pass@maps.google.com/maps/contrib/1',
      'https://maps.google.com/bad\uD800surrogate',
      'https://maps.google.com/ctrl\u0000char',
      'http://localhost:3000/maps',
      'http://127.0.0.1/maps',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/maps',
      `https://maps.google.com/?q=${'a'.repeat(500)}`,
    ];

    for (const hostileUrl of hostileCases) {
      const out = html({
        cover: {
          ...cover,
          attributions: [{ name: 'Hostile Author', url: hostileUrl }],
        },
        mapsUri: hostileUrl,
      });
      assert.equal(
        out.includes('<a '),
        false,
        `must not render <a> for hostile URL: ${hostileUrl}`
      );
      assert.ok(
        out.includes('<span>Hostile Author</span>'),
        `must render plain <span> fallback for author with hostile URL: ${hostileUrl}`
      );
      assert.ok(
        out.includes('<span>Google Maps</span>'),
        `must render plain <span> fallback for mapsUri with hostile URL: ${hostileUrl}`
      );
    }

    const hostileCoverOut = html({
      cover: {
        ...cover,
        uri: 'javascript:alert(1)',
      },
    });
    assert.ok(
      hostileCoverOut.includes('own-hero'),
      'unsafe cover.uri must fall back cleanly to own hero'
    );
    assert.equal(
      hostileCoverOut.includes('<img'),
      false,
      'unsafe cover.uri must not render <img>'
    );
  });
});

describe('place photo interactive panel URL sanitization (DOS/Rate#4064)', () => {
  const basePhoto = {
    place_id: 'place-1',
    uploader_display_name: 'Minh',
    source: 'review' as const,
    review_id: null,
    width: 800,
    height: 600,
    status: 'approved' as const,
    is_primary: false,
    created_at: '2026-12-01T00:00:00Z',
  };

  it('sanitizes photo.url and photo.thumb_url across safe, partial-unsafe, and fully-unsafe photos', () => {
    const out = renderToString(
      React.createElement(PlacePhotoGallerySection, {
        placeId: 'place-1',
        placeName: 'Highlands Coffee',
        locale: 'en',
        initialOwnPhotoCount: 4,
        initialPhotos: [
          {
            ...basePhoto,
            id: 'photo-safe',
            url: 'https://cdn.rate.vn/place-photos/p1/full.webp',
            thumb_url: 'https://cdn.rate.vn/place-photos/p1/thumb.webp',
          },
          {
            ...basePhoto,
            id: 'photo-bad-href',
            url: 'javascript:alert(1)',
            thumb_url: 'https://cdn.rate.vn/place-photos/p1/thumb-2.webp',
          },
          {
            ...basePhoto,
            id: 'photo-bad-thumb',
            url: 'https://cdn.rate.vn/place-photos/p1/full-3.webp',
            thumb_url: 'http://127.0.0.1/secret.webp',
          },
          {
            ...basePhoto,
            id: 'photo-safe-relative',
            url: '/__e2e-mock-place-photo.png',
            thumb_url: '/__e2e-mock-place-photo.png',
          },
          {
            ...basePhoto,
            id: 'photo-protocol-relative-evil',
            url: '//evil.example/full.webp',
            thumb_url: '/\\evil.example/thumb.webp',
          },
          {
            ...basePhoto,
            id: 'photo-both-bad',
            url: 'https://user:pass@cdn.rate.vn/p1/full.webp',
            thumb_url: 'data:image/svg+xml,<svg/>',
          },
        ],
      })
    );

    assert.ok(
      out.includes('href="https://cdn.rate.vn/place-photos/p1/full.webp"'),
      'safe photo.url renders external <a>'
    );
    assert.ok(
      out.includes('href="/__e2e-mock-place-photo.png"') &&
        out.includes('src="/__e2e-mock-place-photo.png"'),
      'safe same-origin root-relative photo path renders cleanly'
    );
    assert.ok(
      out.includes('rel="noopener noreferrer nofollow"'),
      'safe photo link enforces rel="noopener noreferrer nofollow"'
    );
    assert.ok(
      out.includes('src="https://cdn.rate.vn/place-photos/p1/thumb.webp"') &&
        out.includes('src="https://cdn.rate.vn/place-photos/p1/thumb-2.webp"'),
      'safe thumbnails render <img> even when photo.url is rejected'
    );
    assert.equal(
      out.includes('javascript:') ||
        out.includes('127.0.0.1') ||
        out.includes('user:pass') ||
        out.includes('data:image/svg+xml') ||
        out.includes('evil.example'),
      false,
      'hostile URLs must never appear in rendered HTML'
    );
    assert.equal(
      out.includes('full-3.webp'),
      false,
      'empty anchor without safe thumbnail must not render'
    );
    const externalAnchors = out.match(/target="_blank"/g) ?? [];
    assert.equal(
      externalAnchors.length,
      2,
      'only photos with both safe url and safe thumb_url render an external anchor'
    );
    const imgTags = out.match(/<img\b/g) ?? [];
    assert.equal(
      imgTags.length,
      3,
      'only photos with safe thumb_url render <img>'
    );
  });
});
