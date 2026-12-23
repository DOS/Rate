/**
 * DOS/Rate#4676: deterministic unit tests for place-photo-picker (zero live network).
 * Covers source priority, OTA/aggregator host rejection, tiny/placeholder/logo rejection,
 * and Wikimedia Commons geosearch/search/license validation.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { FetchedImage } from '../logo-picker.js';
import {
  MAX_PHOTO_BYTES,
  MIN_PHOTO_BYTES,
  classifyWikimediaLicense,
  extractPlacePhotoCandidates,
  isBlockedOfficialWebsiteHost,
  isBlockedPlacePhotoHost,
  isFreeWikimediaLicense,
  judgePlacePhoto,
  matchesPlaceTokens,
  pickOfficialWebsitePhoto,
  pickWikimediaCommonsPhoto,
  resolvePlacePhoto,
  type PlacePhotoDeps,
  type WikimediaImageInfo,
} from '../place-photo-picker.js';

function pad(bytes: number[], to = MIN_PHOTO_BYTES + 200): Uint8Array {
  const out = new Uint8Array(Math.max(to, bytes.length));
  out.set(bytes);
  return out;
}

function jpeg(w: number, h: number, size = MIN_PHOTO_BYTES + 200): Uint8Array {
  return pad(
    [
      0xff,
      0xd8,
      0xff,
      0xc0,
      0,
      17,
      8,
      (h >> 8) & 255,
      h & 255,
      (w >> 8) & 255,
      w & 255,
      3,
      1,
      0x22,
      0,
    ],
    size
  );
}

function png(w: number, h: number, size = MIN_PHOTO_BYTES + 200): Uint8Array {
  const b = new Array<number>(24).fill(0);
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((v, i) => {
    b[i] = v;
  });
  [w, h].forEach((v, i) => {
    b[16 + i * 4] = (v >>> 24) & 255;
    b[17 + i * 4] = (v >>> 16) & 255;
    b[18 + i * 4] = (v >>> 8) & 255;
    b[19 + i * 4] = v & 255;
  });
  return pad(b, size);
}

function gif(w: number, h: number): Uint8Array {
  return pad([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    w & 255,
    (w >> 8) & 255,
    h & 255,
    (h >> 8) & 255,
  ]);
}

function svg(): Uint8Array {
  return new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><rect width="800" height="600"/></svg>'
  );
}

function img(url: string, bytes: Uint8Array, contentType = 'image/jpeg'): FetchedImage {
  return { url, contentType, bytes };
}

test('#4676 host blocking: rejects all OTA, aggregator, Google, and social hosts', () => {
  const blocked = [
    'booking.com',
    'cf.bstatic.com',
    'www.agoda.com',
    'pix8.agoda.net',
    'www.tripadvisor.com',
    'www.tripadvisor.com.vn',
    'media-cdn.tripadvisor.co.uk',
    'dynamic-media-cdn.tacdn.com',
    'www.traveloka.com',
    'www.expedia.com',
    'www.expedia.fr',
    'www.hotels.com',
    'www.airbnb.com',
    'www.airbnb.com.vn',
    'a0.muscache.com',
    'maps.google.com',
    'lh5.googleusercontent.com',
    'www.facebook.com',
    'scontent.fbcdn.net',
    'www.instagram.com',
    'www.tiktok.com',
    'www.klook.com',
    'res.klook.com',
    'mytour.vn',
    'cdn.mytour.com',
    'www.ivivu.com',
    'www.vntrip.vn',
    'upload.wikimedia.org',
  ];
  for (const host of blocked) {
    assert.equal(isBlockedPlacePhotoHost(host), true, `expected ${host} to be blocked`);
    assert.equal(
      isBlockedOfficialWebsiteHost(host),
      true,
      `expected website ${host} to be blocked`
    );
  }

  assert.equal(isBlockedPlacePhotoHost('rexhotelsaigon.com'), false);
  assert.equal(isBlockedPlacePhotoHost('cdn.majesticsaigon.com.vn'), false);
  assert.equal(
    isBlockedPlacePhotoHost('upload.wikimedia.org', { allowWikimediaUpload: true }),
    false
  );
  assert.equal(isBlockedPlacePhotoHost('booking.com', { allowWikimediaUpload: true }), true);
});

test('#4676 extractPlacePhotoCandidates: preserves og:image -> twitter:image -> JSON-LD order', () => {
  const html = `
    <html>
      <head>
        <script type="application/ld+json">
          {"@type":"Hotel","name":"Rex Hotel","image":[{"@type":"ImageObject","url":"/img/ld-facade.jpg"}]}
        </script>
        <meta name="twitter:image" content="https://rexhotelsaigon.com/img/tw-lobby.jpg" />
        <meta property="og:image" content="/img/og-exterior.jpg" />
      </head>
    </html>
  `;
  const candidates = extractPlacePhotoCandidates(html, 'https://rexhotelsaigon.com/en/');
  assert.deepEqual(candidates, [
    { url: 'https://rexhotelsaigon.com/img/og-exterior.jpg', source: 'official_og_image' },
    { url: 'https://rexhotelsaigon.com/img/tw-lobby.jpg', source: 'official_twitter_image' },
    { url: 'https://rexhotelsaigon.com/img/ld-facade.jpg', source: 'official_jsonld' },
  ]);
});

test('#4676 judgePlacePhoto: rejects pixels, tiny files, small icons, logos, placeholders, SVGs, strips, and http', () => {
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/exterior.jpg', jpeg(1200, 800))), {
    ok: true,
    info: { format: 'jpeg', width: 1200, height: 800 },
  });
  assert.deepEqual(judgePlacePhoto(img('http://hotel.vn/exterior.jpg', jpeg(1200, 800))), {
    ok: false,
    reason: 'insecure',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/pixel.png', png(1, 1))), {
    ok: false,
    reason: 'placeholder',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/img/no-image.jpg', jpeg(1200, 800))), {
    ok: false,
    reason: 'placeholder',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/assets/hotel-logo.png', png(800, 600))), {
    ok: false,
    reason: 'logo-or-icon',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/favicon.png', png(512, 512))), {
    ok: false,
    reason: 'logo-or-icon',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/tiny.jpg', jpeg(800, 600, 500))), {
    ok: false,
    reason: 'tiny-file',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/thumb.jpg', jpeg(200, 200))), {
    ok: false,
    reason: 'too-small',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/banner.jpg', jpeg(1800, 300))), {
    ok: false,
    reason: 'bad-aspect',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/anim.gif', gif(800, 600))), {
    ok: false,
    reason: 'not-a-photo',
  });
  assert.deepEqual(judgePlacePhoto(img('https://hotel.vn/vector.svg', svg(), 'image/svg+xml')), {
    ok: false,
    reason: 'not-a-photo',
  });
  assert.deepEqual(
    judgePlacePhoto(img('https://hotel.vn/404.jpg', new TextEncoder().encode('<html>404</html>'))),
    { ok: false, reason: 'not-an-image' }
  );
  assert.deepEqual(judgePlacePhoto(img('https://cf.bstatic.com/photo.jpg', jpeg(1200, 800))), {
    ok: false,
    reason: 'blocked-host',
  });
});

test('#4676 Source 1: refuses blocked website host and post-redirect OTA host, falls through rejected og:image to JSON-LD', async () => {
  let fetchedPages = 0;
  const blockedSite = await pickOfficialWebsitePhoto('https://www.booking.com/hotel/vn/rex.html', {
    fetchPage: async () => {
      fetchedPages += 1;
      return null;
    },
    fetchImage: async () => null,
  });
  assert.equal(blockedSite.photo, null);
  assert.equal(fetchedPages, 0);
  assert.equal(blockedSite.rejected[0]?.reason, 'blocked-host');

  const html = `
    <meta property="og:image" content="https://hotel.vn/assets/logo.png" />
    <meta name="twitter:image" content="https://media-cdn.tripadvisor.com/photo.jpg" />
    <script type="application/ld+json">{"@type":"Hotel","image":"https://hotel.vn/photos/lobby.jpg"}</script>
  `;
  const result = await pickOfficialWebsitePhoto('https://hotel.vn', {
    fetchPage: async () => ({ url: 'https://hotel.vn/', html }),
    fetchImage: async url => {
      if (url.endsWith('logo.png')) return img(url, png(600, 600), 'image/png');
      if (url.endsWith('lobby.jpg')) return img(url, jpeg(1200, 800));
      return null;
    },
  });
  assert.equal(result.photo?.source, 'official_jsonld');
  assert.equal(result.photo?.url, 'https://hotel.vn/photos/lobby.jpg');
  assert.equal(result.photo?.sameSite, true);
  assert.deepEqual(
    result.rejected.map(r => r.reason),
    ['logo-or-icon', 'blocked-host']
  );
});

test('#4676 Wikimedia Commons license and token matching guards', () => {
  // Public domain / CC0 pass by default (no UI attribution required)
  assert.equal(classifyWikimediaLicense('CC0 1.0'), 'public-domain');
  assert.equal(classifyWikimediaLicense('Public domain'), 'public-domain');
  assert.equal(classifyWikimediaLicense('PD-self'), 'public-domain');
  assert.equal(isFreeWikimediaLicense('CC0 1.0'), true);
  assert.equal(isFreeWikimediaLicense('Public domain'), true);
  assert.equal(isFreeWikimediaLicense('PD-self'), true);

  // CC-BY / CC-BY-SA require explicit attribution UI opt-in
  assert.equal(classifyWikimediaLicense('CC BY-SA 4.0'), 'attribution-required');
  assert.equal(classifyWikimediaLicense('CC BY 3.0'), 'attribution-required');
  assert.equal(classifyWikimediaLicense('CC-BY-4.0'), 'attribution-required');
  assert.equal(isFreeWikimediaLicense('CC BY-SA 4.0'), false);
  assert.equal(isFreeWikimediaLicense('CC BY-SA 4.0', false, { allowAttribution: true }), true);
  assert.equal(isFreeWikimediaLicense('CC BY 3.0', false, { allowAttribution: true }), true);
  assert.equal(isFreeWikimediaLicense('CC-BY-4.0', false, { allowAttribution: true }), true);

  // Disallowed licenses always fail even when attribution is enabled
  assert.equal(isFreeWikimediaLicense('CC BY-NC-SA 4.0', false, { allowAttribution: true }), false);
  assert.equal(isFreeWikimediaLicense('CC BY-ND 3.0', false, { allowAttribution: true }), false);
  assert.equal(isFreeWikimediaLicense('Fair use', false, { allowAttribution: true }), false);
  assert.equal(isFreeWikimediaLicense('Copyrighted', false, { allowAttribution: true }), false);
  assert.equal(isFreeWikimediaLicense('CC BY 4.0', true, { allowAttribution: true }), false);
  assert.equal(isFreeWikimediaLicense(null), false);

  // ReDoS regression: pathological repeated hyphens after "pd\t" must fail immediately
  const pathological = `pd\t${'--'.repeat(50)}!`;
  assert.equal(classifyWikimediaLicense(pathological), 'rejected');
  assert.equal(isFreeWikimediaLicense(pathological), false);

  assert.equal(
    matchesPlaceTokens('Hotel Majestic Saigon', 'File:Hotel Majestic Saigon 2024.jpg', 'geosearch'),
    true
  );
  assert.equal(
    matchesPlaceTokens('Hotel Majestic Saigon', 'File:Nguyen Hue Walking Street.jpg', 'geosearch'),
    false
  );
  // Multi-word Vietnamese locality phrases must NOT trigger false syllable matches
  assert.equal(
    matchesPlaceTokens('Minh Tam Hotel', 'File:Downtown Ho Chi Minh City.jpg', 'geosearch'),
    false
  );
  assert.equal(
    matchesPlaceTokens('Da Nang Riverside Hotel', 'File:Da Nang Dragon Bridge.jpg', 'geosearch'),
    false
  );
  assert.equal(
    matchesPlaceTokens(
      'InterContinental Hanoi Landmark72',
      'File:Landmark72 Hanoi Tower.jpg',
      'geosearch'
    ),
    false
  );
  assert.equal(
    matchesPlaceTokens(
      'InterContinental Hanoi Landmark72',
      'File:InterContinental Hanoi Landmark72 exterior.jpg',
      'search'
    ),
    true
  );
});

test('#4676 Source 2 Wikimedia Commons: geosearch <= 250m rejects CC-BY by default, accepts with allowAttributionLicenses, and rejects description-only or locality-syllable matches', async () => {
  const infos: WikimediaImageInfo[] = [
    {
      pageId: 10,
      title: 'File:Downtown_Ho_Chi_Minh_City.jpg',
      url: 'https://upload.wikimedia.org/wikipedia/commons/a/a1/Downtown_Ho_Chi_Minh_City.jpg',
      thumbUrl:
        'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a1/Downtown_Ho_Chi_Minh_City.jpg/1200px-Downtown_Ho_Chi_Minh_City.jpg',
      width: 1600,
      height: 1200,
      mime: 'image/jpeg',
      licenseShortName: 'CC0 1.0',
      licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      nonFree: false,
      artist: 'Alice',
      credit: 'Own work',
      objectName: 'Ho Chi Minh City',
      description: 'View near Hotel Majestic Saigon',
    },
    {
      pageId: 11,
      title: 'File:Hotel_Majestic_NonFree.jpg',
      url: 'https://upload.wikimedia.org/wikipedia/commons/b/b1/Hotel_Majestic_NonFree.jpg',
      thumbUrl:
        'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b1/Hotel_Majestic_NonFree.jpg/1200px-Hotel_Majestic_NonFree.jpg',
      width: 1600,
      height: 1200,
      mime: 'image/jpeg',
      licenseShortName: 'CC BY-NC 4.0',
      licenseUrl: null,
      nonFree: false,
      artist: 'Bob',
      credit: null,
      objectName: 'Hotel Majestic',
      description: 'Non-commercial only',
    },
    {
      pageId: 12,
      title: 'File:Hotel_Majestic_Saigon_Facade.jpg',
      url: 'https://upload.wikimedia.org/wikipedia/commons/c/c1/Hotel_Majestic_Saigon_Facade.jpg',
      thumbUrl:
        'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/Hotel_Majestic_Saigon_Facade.jpg/1200px-Hotel_Majestic_Saigon_Facade.jpg',
      width: 1600,
      height: 1067,
      mime: 'image/jpeg',
      licenseShortName: 'CC BY-SA 4.0',
      licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0',
      nonFree: false,
      artist: '<a href="https://commons.wikimedia.org/wiki/User:Minh">Minh Nguyen</a>',
      credit: '<span>Own work</span>',
      objectName: 'Hotel Majestic Saigon',
      description: 'Exterior facade on Dong Khoi street',
    },
  ];

  const baseDeps = {
    searchCommonsGeo: async () => [
      { pageId: 10, title: 'File:Downtown_Ho_Chi_Minh_City.jpg', distMeters: 40 },
      { pageId: 11, title: 'File:Hotel_Majestic_NonFree.jpg', distMeters: 60 },
      { pageId: 12, title: 'File:Hotel_Majestic_Saigon_Facade.jpg', distMeters: 95 },
      { pageId: 99, title: 'File:Hotel_Majestic_Too_Far.jpg', distMeters: 310 },
    ],
    fetchCommonsImageInfo: async (ids: readonly number[]) =>
      infos.filter(i => ids.includes(i.pageId)),
    fetchImage: async (url: string) => img(url, jpeg(1200, 800)),
  };

  // Default mode (allowAttributionLicenses=false): CC BY-SA 4.0 is rejected as attribution-required
  const defaultResult = await pickWikimediaCommonsPhoto(
    {
      name: 'Hotel Majestic Saigon',
      website: null,
      geoLat: 10.7735,
      geoLng: 106.7059,
      cityOrProvince: 'Ho Chi Minh City',
    },
    baseDeps
  );
  assert.equal(defaultResult.photo, null);
  assert.deepEqual(
    defaultResult.rejected.map(r => r.reason),
    ['name-mismatch', 'non-free-license', 'attribution-required']
  );

  // With attribution UI enabled: CC BY-SA 4.0 is accepted with full attribution metadata
  const result = await pickWikimediaCommonsPhoto(
    {
      name: 'Hotel Majestic Saigon',
      website: null,
      geoLat: 10.7735,
      geoLng: 106.7059,
      cityOrProvince: 'Ho Chi Minh City',
    },
    { ...baseDeps, allowAttributionLicenses: true }
  );

  assert.equal(result.photo?.source, 'wikimedia_commons_geosearch');
  assert.equal(
    result.photo?.url,
    'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/Hotel_Majestic_Saigon_Facade.jpg/1200px-Hotel_Majestic_Saigon_Facade.jpg'
  );
  assert.deepEqual(result.photo?.commons, {
    fileTitle: 'File:Hotel_Majestic_Saigon_Facade.jpg',
    pageUrl: 'https://commons.wikimedia.org/wiki/File:Hotel_Majestic_Saigon_Facade.jpg',
    license: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0',
    author: 'Minh Nguyen',
    credit: 'Own work',
    distanceMeters: 95,
  });
  assert.deepEqual(
    result.rejected.map(r => r.reason),
    ['name-mismatch', 'non-free-license']
  );

  // Oversized image (>= MAX_PHOTO_BYTES) is rejected as too-large
  assert.deepEqual(
    judgePlacePhoto(img('https://hotel.vn/huge.jpg', jpeg(1200, 800, MAX_PHOTO_BYTES))),
    { ok: false, reason: 'too-large' }
  );
});

test('#4676 resolvePlacePhoto: Source 1 wins over Source 2; falls back to Source 2 text search when Source 1 fails', async () => {
  let commonsCalled = false;
  const depsWithSite: PlacePhotoDeps = {
    fetchPage: async () => ({
      url: 'https://caravellehotel.com/',
      html: '<meta property="og:image" content="https://caravellehotel.com/media/hero.jpg" />',
    }),
    fetchImage: async url => img(url, jpeg(1200, 630)),
    searchCommonsGeo: async () => {
      commonsCalled = true;
      return [];
    },
    searchCommonsText: async () => {
      commonsCalled = true;
      return [];
    },
  };

  const fromSite = await resolvePlacePhoto(
    {
      name: 'Caravelle Saigon',
      website: 'https://caravellehotel.com',
      geoLat: 10.7765,
      geoLng: 106.7037,
      cityOrProvince: 'Ho Chi Minh City',
    },
    depsWithSite
  );
  assert.equal(fromSite.photo?.source, 'official_og_image');
  assert.equal(commonsCalled, false);

  const fromSearch = await resolvePlacePhoto(
    {
      name: 'Caravelle Saigon',
      website: 'https://www.facebook.com/caravellesaigon',
      geoLat: null,
      geoLng: null,
      cityOrProvince: 'Ho Chi Minh City',
    },
    {
      fetchPage: async () => null,
      fetchImage: async url => img(url, jpeg(1200, 800)),
      searchCommonsText: async query => {
        assert.equal(query, '"Caravelle Saigon" Ho Chi Minh City');
        return [
          {
            pageId: 21,
            title: 'File:Caravelle_Hotel_Saigon.jpg',
            url: 'https://upload.wikimedia.org/wikipedia/commons/d/d1/Caravelle_Hotel_Saigon.jpg',
            thumbUrl:
              'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d1/Caravelle_Hotel_Saigon.jpg/1200px-Caravelle_Hotel_Saigon.jpg',
            width: 1200,
            height: 800,
            mime: 'image/jpeg',
            licenseShortName: 'CC0',
            licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
            nonFree: false,
            artist: 'Public Contributor',
            credit: null,
            objectName: 'Caravelle Hotel',
            description: 'Caravelle Saigon facade',
          },
        ];
      },
    }
  );
  assert.equal(fromSearch.photo?.source, 'wikimedia_commons_search');
  assert.equal(fromSearch.photo?.commons?.license, 'CC0');
  assert.equal(fromSearch.rejected[0]?.reason, 'blocked-host');
});
