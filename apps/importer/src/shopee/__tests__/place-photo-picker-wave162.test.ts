/**
 * DOS/Rate#5560 (Wave 162): deterministic hardening tests for place-photo-picker.
 * Covers post-redirect Wikimedia host verification, URL credential/control/surrogate guards,
 * blocklist bypasses, entity decoding, bounded JSON-LD/HTML parsing, resilient deps error
 * handling, and text/HTML sanitization.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { FetchedImage } from '../logo-picker.js';
import {
  MAX_COMMONS_GEO_RADIUS_M,
  MIN_PHOTO_BYTES,
  classifyWikimediaLicense,
  extractPlacePhotoCandidates,
  foldPlaceText,
  isBlockedOfficialWebsiteHost,
  isBlockedPlacePhotoHost,
  isFreeWikimediaLicense,
  judgePlacePhoto,
  matchesPlaceTokens,
  pickOfficialWebsitePhoto,
  pickWikimediaCommonsPhoto,
  placeNameTokens,
  resolvePlacePhoto,
  stripCommonsHtml,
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

function img(url: string, bytes: Uint8Array = jpeg(1200, 800)): FetchedImage {
  return { url, contentType: 'image/jpeg', bytes };
}

function makeCommonsInfo(overrides: Partial<WikimediaImageInfo> = {}): WikimediaImageInfo {
  return {
    pageId: 101,
    title: 'File:Hotel_Majestic_Saigon_Facade.jpg',
    url: 'https://upload.wikimedia.org/wikipedia/commons/c/c1/Hotel_Majestic_Saigon_Facade.jpg',
    thumbUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/Hotel_Majestic_Saigon_Facade.jpg/1200px-Hotel_Majestic_Saigon_Facade.jpg',
    width: 1600,
    height: 1067,
    mime: 'image/jpeg',
    licenseShortName: 'CC0 1.0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    nonFree: false,
    artist: 'Alice Nguyen',
    credit: 'Own work',
    objectName: 'Hotel Majestic Saigon',
    description: 'Exterior facade',
    ...overrides,
  };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------------------------------ */
/* 1. Wikimedia Commons URL guards, post-redirect host check, judgePlacePhoto, licenseUrl     */
/* ------------------------------------------------------------------------------------------ */

test('#5560 judgePlacePhoto rejects credentials, control chars, lone surrogates, whitespace, and malformed images', () => {
  const insecureUrls = [
    'https://user:pass@hotel.vn/exterior.jpg',
    'https://user@hotel.vn/exterior.jpg',
    'https://:pass@hotel.vn/exterior.jpg',
    'https://@hotel.vn/exterior.jpg',
    'https://hotel.vn/exterior.jpg ',
    ' https://hotel.vn/exterior.jpg',
    'https://hotel.vn/ext\u0000erior.jpg',
    'https://hotel.vn/ext\nerior.jpg',
    'https://hotel.vn/ext\rerior.jpg',
    'https://hotel.vn/ext\u001ferior.jpg',
    'https://hotel.vn/ext\u007ferior.jpg',
    'https://hotel.vn/ext\u0085erior.jpg',
    'https://hotel.vn/ext\u009ferior.jpg',
    'https://hotel.vn/ext\uD800erior.jpg',
    'https://hotel.vn/ext\uDC00erior.jpg',
  ];
  for (const url of insecureUrls) {
    assert.deepEqual(
      judgePlacePhoto(img(url)),
      { ok: false, reason: 'insecure' },
      `expected insecure for ${JSON.stringify(url)}`
    );
  }

  // Non-object / malformed FetchedImage fails closed cleanly
  assert.deepEqual(judgePlacePhoto(null as unknown as FetchedImage), {
    ok: false,
    reason: 'not-an-image',
  });
  assert.deepEqual(judgePlacePhoto(undefined as unknown as FetchedImage), {
    ok: false,
    reason: 'not-an-image',
  });
  assert.deepEqual(
    judgePlacePhoto({
      url: 123,
      contentType: 'image/jpeg',
      bytes: jpeg(1200, 800),
    } as unknown as FetchedImage),
    { ok: false, reason: 'insecure' }
  );
  assert.deepEqual(
    judgePlacePhoto({
      url: 'https://hotel.vn/exterior.jpg',
      contentType: 'image/jpeg',
      bytes: [0xff, 0xd8],
    } as unknown as FetchedImage),
    { ok: false, reason: 'not-an-image' }
  );

  // Throwing getter & revoked proxy
  const throwingImage = Object.defineProperty(
    { contentType: 'image/jpeg', bytes: jpeg(1200, 800) },
    'url',
    {
      get() {
        throw new Error('boom');
      },
    }
  ) as unknown as FetchedImage;
  assert.deepEqual(judgePlacePhoto(throwingImage), { ok: false, reason: 'not-an-image' });

  const { proxy, revoke } = Proxy.revocable(img('https://hotel.vn/exterior.jpg'), {});
  revoke();
  assert.deepEqual(judgePlacePhoto(proxy), { ok: false, reason: 'not-an-image' });

  // Null options at runtime does not crash
  assert.equal(
    judgePlacePhoto(
      img('https://hotel.vn/exterior.jpg'),
      null as unknown as { allowWikimediaUpload?: boolean }
    ).ok,
    true
  );
});

test('#5560 Wikimedia Commons enforces post-redirect upload.wikimedia.org host and guards candidateUrl parsing', async () => {
  const input = {
    name: 'Hotel Majestic Saigon',
    website: null,
    geoLat: null,
    geoLng: null,
    cityOrProvince: 'Ho Chi Minh City',
  };

  // 1. Redirect from upload.wikimedia.org to an unblocked third-party host MUST be rejected
  const redirectedToEvil = await pickWikimediaCommonsPhoto(input, {
    searchCommonsText: async () => [makeCommonsInfo()],
    fetchImage: async () => img('https://unblocked-attacker.example/stolen-photo.jpg'),
  });
  assert.equal(redirectedToEvil.photo, null);
  assert.deepEqual(
    redirectedToEvil.rejected.map(r => r.reason),
    ['blocked-host']
  );

  // 2. Redirect to trailing-dot or non-default-port upload.wikimedia.org MUST be rejected
  for (const badRedirect of [
    'https://upload.wikimedia.org./wikipedia/commons/c/c1/Hotel_Majestic_Saigon_Facade.jpg',
    'https://upload.wikimedia.org:8443/wikipedia/commons/c/c1/Hotel_Majestic_Saigon_Facade.jpg',
    'https://upload.wikimedia.org.evil.example/wikipedia/commons/a.jpg',
  ]) {
    const res = await pickWikimediaCommonsPhoto(input, {
      searchCommonsText: async () => [makeCommonsInfo()],
      fetchImage: async () => img(badRedirect),
    });
    assert.equal(res.photo, null, `expected rejection for redirect ${badRedirect}`);
    assert.deepEqual(
      res.rejected.map(r => r.reason),
      ['blocked-host']
    );
  }

  // 3. Valid redirect staying on upload.wikimedia.org succeeds
  const validRedirect = await pickWikimediaCommonsPhoto(input, {
    searchCommonsText: async () => [makeCommonsInfo()],
    fetchImage: async () =>
      img('https://upload.wikimedia.org/wikipedia/commons/c/c1/Final_Redirected_Majestic.jpg'),
  });
  assert.equal(
    validRedirect.photo?.url,
    'https://upload.wikimedia.org/wikipedia/commons/c/c1/Final_Redirected_Majestic.jpg'
  );

  // 4. Malformed candidateUrl, credentials, control chars, lone surrogates do not throw and fall through
  const mixedCandidates = await pickWikimediaCommonsPhoto(input, {
    searchCommonsText: async () => [
      makeCommonsInfo({ pageId: 1, thumbUrl: 'not a valid url at all', url: 'not a valid url' }),
      makeCommonsInfo({
        pageId: 2,
        thumbUrl: 'https://upload.wikimedia.org/wiki/bad\u0000.jpg',
      }),
      makeCommonsInfo({
        pageId: 3,
        thumbUrl: 'https://upload.wikimedia.org/wiki/bad\uD800.jpg',
      }),
      makeCommonsInfo({
        pageId: 4,
        thumbUrl: 'https://user:pass@upload.wikimedia.org/wiki/a.jpg',
      }),
      makeCommonsInfo({
        pageId: 5,
        thumbUrl: 'https://upload.wikimedia.org:8443/wiki/a.jpg',
      }),
      makeCommonsInfo({ pageId: 6 }),
    ],
    fetchImage: async url => img(url),
  });
  assert.equal(mixedCandidates.photo?.source, 'wikimedia_commons_search');
  assert.deepEqual(
    mixedCandidates.rejected.map(r => r.reason),
    ['blocked-host', 'insecure', 'insecure', 'insecure', 'blocked-host']
  );
});

test('#5560 Wikimedia Commons validates licenseUrl via new URL and nulls malformed or credentialed URLs', async () => {
  const input = {
    name: 'Hotel Majestic Saigon',
    website: null,
    geoLat: null,
    geoLng: null,
    cityOrProvince: 'Ho Chi Minh City',
  };

  const invalidLicenseUrls: Array<string | null> = [
    'https://[invalid-ipv6',
    'https://user:pass@creativecommons.org/publicdomain/zero/1.0/',
    'https://@creativecommons.org/publicdomain/zero/1.0/',
    'javascript:alert(1)',
    'ftp://creativecommons.org/zero',
    'https://creativecommons.org/zero\u0000/',
    'https://creativecommons.org/zero\uD800/',
    `https://creativecommons.org/${'a'.repeat(3000)}`,
  ];

  for (const badLicenseUrl of invalidLicenseUrls) {
    const res = await pickWikimediaCommonsPhoto(input, {
      searchCommonsText: async () => [makeCommonsInfo({ licenseUrl: badLicenseUrl })],
      fetchImage: async url => img(url),
    });
    assert.ok(res.photo, `photo should still be accepted for bad licenseUrl ${badLicenseUrl}`);
    assert.equal(
      res.photo?.commons?.licenseUrl,
      null,
      `expected null licenseUrl for ${JSON.stringify(badLicenseUrl)}`
    );
  }

  const validHttp = await pickWikimediaCommonsPhoto(input, {
    searchCommonsText: async () => [
      makeCommonsInfo({ licenseUrl: '  http://creativecommons.org/publicdomain/zero/1.0/  ' }),
    ],
    fetchImage: async url => img(url),
  });
  assert.equal(
    validHttp.photo?.commons?.licenseUrl,
    'http://creativecommons.org/publicdomain/zero/1.0/'
  );
});

test('#5560 TOCTOU fetched.url getter cannot bypass judgePlacePhoto or Wikimedia redirect check', async () => {
  let reads = 0;
  const mutatingFetched = {
    contentType: 'image/jpeg',
    bytes: jpeg(1200, 800),
    get url(): string {
      reads += 1;
      return reads === 1
        ? 'https://upload.wikimedia.org/wikipedia/commons/c/c1/Hotel_Majestic_Saigon_Facade.jpg'
        : 'https://evil.example/swapped.jpg';
    },
  } as unknown as FetchedImage;

  const res = await pickWikimediaCommonsPhoto(
    {
      name: 'Hotel Majestic Saigon',
      website: null,
      geoLat: null,
      geoLng: null,
      cityOrProvince: 'Ho Chi Minh City',
    },
    {
      searchCommonsText: async () => [makeCommonsInfo()],
      fetchImage: async () => mutatingFetched,
    }
  );
  assert.equal(reads, 1, 'fetched.url getter must be read only once');
  assert.equal(
    res.photo?.url,
    'https://upload.wikimedia.org/wikipedia/commons/c/c1/Hotel_Majestic_Saigon_Facade.jpg'
  );
});

/* ------------------------------------------------------------------------------------------ */
/* 2. Host blocklist, codePoint entity decoding, and null-prototype NAMED_ENTITIES            */
/* ------------------------------------------------------------------------------------------ */

test('#5560 isBlockedPlacePhotoHost guards non-strings, whitespace, control/surrogate chars, and multi-trailing dots', () => {
  for (const bad of [
    null,
    undefined,
    123,
    {},
    [],
    '',
    '   ',
    '  booking.com  ',
    '\tcf.bstatic.com\n',
    'booking.com.',
    'booking.com..',
    'booking.com...',
    'www.agoda.com..',
    'hotel.vn..',
    '.hotel.vn',
    'a..hotel.vn',
    'hot el.vn',
    'hotel.vn\u0000',
    'hotel.vn\uD800',
  ]) {
    assert.equal(
      isBlockedPlacePhotoHost(bad as unknown as string),
      true,
      `expected blocked for ${JSON.stringify(bad)}`
    );
    assert.equal(
      isBlockedOfficialWebsiteHost(bad as unknown as string),
      true,
      `expected blocked official website for ${JSON.stringify(bad)}`
    );
  }

  assert.equal(
    isBlockedPlacePhotoHost('upload.wikimedia.org..', { allowWikimediaUpload: true }),
    true
  );
  assert.equal(
    isBlockedPlacePhotoHost('  upload.wikimedia.org  ', { allowWikimediaUpload: true }),
    false
  );
  assert.equal(isBlockedPlacePhotoHost('  rexhotelsaigon.com  '), false);
  assert.equal(isBlockedPlacePhotoHost('rexhotelsaigon.com.'), false);
  assert.equal(
    isBlockedPlacePhotoHost('booking.com', null as unknown as { allowWikimediaUpload?: boolean }),
    true
  );
});

test('#5560 codePoint rejects UTF-16 surrogates and C0/C1 control chars, and NAMED_ENTITIES uses null-prototype lookup', () => {
  // Lone surrogates & C0/DEL/C1 numeric entities are stripped rather than decoded
  const stripped = stripCommonsHtml(
    'Minh &#x00;&#x01;&#x1F;&#x7F;&#x80;&#x85;&#x9F;&#xD800;&#55296;&#xDFFF;&#57343; &#x41; &#x1F3E8; &amp; &quot;Nguyen&quot;'
  );
  assert.equal(stripped, 'Minh A \u{1F3E8} & "Nguyen"');
  assert.equal(hasLoneSurrogate(stripped ?? ''), false);
  assert.equal(/\p{Cc}/u.test(stripped ?? ''), false);

  // Entity-encoded whitespace controls become spaces in stripCommonsHtml so words do not fuse
  assert.equal(stripCommonsHtml('Alice&#10;Nguyen&#9;Jr&#13;Sr'), 'Alice Nguyen Jr Sr');

  // Meta attribute decoding drops all control/surrogate entities cleanly (including &#10;)
  const html =
    '<meta property="og:image" content="https://hotel.vn/img&#xD800;&#x00;&#10;&#x85;.jpg?a=1&amp;b=2" />';
  const candidates = extractPlacePhotoCandidates(html, 'https://hotel.vn/');
  assert.deepEqual(candidates, [
    { url: 'https://hotel.vn/img.jpg?a=1&b=2', source: 'official_og_image' },
  ]);

  // Verify Object.prototype properties matching [a-z]{2,5} are never resolved by NAMED_ENTITIES
  const proto = Object.prototype as Record<string, unknown>;
  const key = 'zzqx';
  Object.defineProperty(proto, key, {
    value: 'POLLUTED',
    configurable: true,
    writable: true,
  });
  try {
    assert.equal(stripCommonsHtml(`Hello &${key}; world`), `Hello &${key}; world`);
  } finally {
    delete proto[key];
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 3. Bounded JSON-LD recursion/output, surrogate-safe HTML slicing, block/attr caps          */
/* ------------------------------------------------------------------------------------------ */

test('#5560 extractPlacePhotoCandidates bounds JSON-LD recursion, output count, script block size, attr count, and surrogate-safe HTML slicing', () => {
  // 1. Deeply nested image arrays must not overflow call stack
  let nested: unknown = 'https://hotel.vn/deep.jpg';
  for (let i = 0; i < 60; i += 1) {
    nested = [nested];
  }
  const deepHtml = `<script type="application/ld+json">${JSON.stringify({ image: nested })}</script>`;
  assert.deepEqual(extractPlacePhotoCandidates(deepHtml, 'https://hotel.vn/'), []);

  // 2. Wide JSON-LD graph is bounded and fast
  const wideGraph = Array.from({ length: 100 }, (_, i) => ({
    '@type': 'Hotel',
    image: Array.from({ length: 10 }, (_, j) => `https://hotel.vn/img-${i}-${j}.jpg`),
  }));
  const wideHtml = `<script type="application/ld+json">${JSON.stringify({ '@graph': wideGraph })}</script>`;
  const wideCandidates = extractPlacePhotoCandidates(wideHtml, 'https://hotel.vn/');
  assert.equal(wideCandidates.length, 12);

  // 3. Oversized JSON-LD block (> 100 KB) is skipped cleanly; following smaller block still works
  const hugePadding = 'x'.repeat(110_000);
  const bigBlockHtml = `
    <script type="application/ld+json">{"@type":"Hotel","description":"${hugePadding}","image":"https://hotel.vn/huge.jpg"}</script>
    <script type="application/ld+json">{"@type":"Hotel","image":"https://hotel.vn/small.jpg"}</script>
  `;
  assert.deepEqual(extractPlacePhotoCandidates(bigBlockHtml, 'https://hotel.vn/'), [
    { url: 'https://hotel.vn/small.jpg', source: 'official_jsonld' },
  ]);

  // 4. parseAttrs attribute count is capped so excessive dummy attributes do not spin
  const manyDummyAttrs = Array.from({ length: 80 }, (_, i) => `data-a${i}="v"`).join(' ');
  const stuffedMetaHtml = `
    <meta ${manyDummyAttrs} property="og:image" content="https://hotel.vn/past-cap.jpg" />
    <meta property="og:image" content="https://hotel.vn/normal.jpg" />
  `;
  assert.deepEqual(extractPlacePhotoCandidates(stuffedMetaHtml, 'https://hotel.vn/'), [
    { url: 'https://hotel.vn/normal.jpg', source: 'official_og_image' },
  ]);

  // 5. HTML slicing at 400_000 chars avoids splitting a UTF-16 surrogate pair
  const prefix = '<meta property="og:image" content="https://hotel.vn/hero.jpg" />';
  const boundaryHtml = `${prefix}${'a'.repeat(399_999 - prefix.length)}\uD83D\uDE00<meta name="twitter:image" content="https://hotel.vn/after.jpg" />`;
  assert.deepEqual(extractPlacePhotoCandidates(boundaryHtml, 'https://hotel.vn/'), [
    { url: 'https://hotel.vn/hero.jpg', source: 'official_og_image' },
  ]);

  // 6. Non-string inputs and control/surrogate URLs degrade cleanly
  assert.deepEqual(extractPlacePhotoCandidates(null as unknown as string, 'https://hotel.vn/'), []);
  assert.deepEqual(
    extractPlacePhotoCandidates(
      '<meta property="og:image" content="/a.jpg" />',
      'https://hotel.vn/\uD800'
    ),
    []
  );
  assert.deepEqual(
    extractPlacePhotoCandidates(
      '<meta property="og:image" content="https://hotel.vn/bad\uD800.jpg" />',
      'https://hotel.vn/'
    ),
    []
  );
});

/* ------------------------------------------------------------------------------------------ */
/* 4. Resilient deps error handling, negative distMeters, Map lookup, and malformed records   */
/* ------------------------------------------------------------------------------------------ */

test('#5560 rejected deps calls degrade cleanly to fetch-failed / fallthrough instead of aborting resolvePlacePhoto', async () => {
  // 1. fetchPage rejects -> records fetch-failed on Source 1 and falls through to Source 2
  const fromFallback = await resolvePlacePhoto(
    {
      name: 'Hotel Majestic Saigon',
      website: 'https://majesticsaigon.com',
      geoLat: 10.7735,
      geoLng: 106.7059,
      cityOrProvince: 'Ho Chi Minh City',
    },
    {
      fetchPage: async () => {
        throw new Error('ECONNRESET');
      },
      fetchImage: async url => img(url),
      searchCommonsGeo: async () => {
        throw new Error('geo API 503');
      },
      fetchCommonsImageInfo: async () => {
        throw new Error('should not be called');
      },
      searchCommonsText: async () => [makeCommonsInfo()],
    }
  );
  assert.equal(fromFallback.photo?.source, 'wikimedia_commons_search');
  assert.equal(fromFallback.rejected[0]?.reason, 'fetch-failed');

  // 2. fetchCommonsImageInfo rejects -> falls through to searchCommonsText
  const fromTextAfterInfoThrow = await pickWikimediaCommonsPhoto(
    {
      name: 'Hotel Majestic Saigon',
      website: null,
      geoLat: 10.7735,
      geoLng: 106.7059,
      cityOrProvince: 'Ho Chi Minh City',
    },
    {
      searchCommonsGeo: async () => [
        { pageId: 101, title: 'File:Hotel_Majestic_Saigon_Facade.jpg', distMeters: 50 },
      ],
      fetchCommonsImageInfo: async () => {
        throw new Error('timeout');
      },
      searchCommonsText: async () => [makeCommonsInfo()],
      fetchImage: async url => img(url),
    }
  );
  assert.equal(fromTextAfterInfoThrow.photo?.source, 'wikimedia_commons_search');

  // 3. fetchImage rejects on first candidate -> records fetch-failed and succeeds on second candidate
  let imageAttempts = 0;
  const siteSecondWins = await pickOfficialWebsitePhoto('https://hotel.vn', {
    fetchPage: async () => ({
      url: 'https://hotel.vn/',
      html: `
        <meta property="og:image" content="https://hotel.vn/first.jpg" />
        <meta name="twitter:image" content="https://hotel.vn/second.jpg" />
      `,
    }),
    fetchImage: async url => {
      imageAttempts += 1;
      if (imageAttempts === 1) throw new Error('socket hang up');
      return img(url);
    },
  });
  assert.equal(siteSecondWins.photo?.url, 'https://hotel.vn/second.jpg');
  assert.deepEqual(
    siteSecondWins.rejected.map(r => r.reason),
    ['fetch-failed']
  );

  // 4. searchCommonsText rejects -> returns null cleanly instead of throwing
  const allRejected = await pickWikimediaCommonsPhoto(
    {
      name: 'Hotel Majestic Saigon',
      website: null,
      geoLat: null,
      geoLng: null,
      cityOrProvince: 'Ho Chi Minh City',
    },
    {
      searchCommonsText: async () => {
        throw new Error('502 Bad Gateway');
      },
      fetchImage: async () => {
        throw new Error('502 Bad Gateway');
      },
    }
  );
  assert.equal(allRejected.photo, null);
});

test('#5560 pickWikimediaCommonsPhoto rejects negative distMeters, validates arrays/records, maps infos in O(N+M), and guards info fields', async () => {
  const input = {
    name: 'Hotel Majestic Saigon',
    website: null,
    geoLat: 10.7735,
    geoLng: 106.7059,
    cityOrProvince: 'Ho Chi Minh City',
  };

  // Negative distMeters, NaN, > radius, and malformed geoHit entries are ignored; valid closer hit wins
  const fetchedIds: number[] = [];
  const geoResult = await pickWikimediaCommonsPhoto(input, {
    searchCommonsGeo: async () =>
      [
        null,
        'bad-entry',
        { pageId: 1, title: 'File:Hotel_Majestic_Neg.jpg', distMeters: -5 },
        { pageId: 2, title: 'File:Hotel_Majestic_NaN.jpg', distMeters: Number.NaN },
        {
          pageId: 3,
          title: 'File:Hotel_Majestic_TooFar.jpg',
          distMeters: MAX_COMMONS_GEO_RADIUS_M + 1,
        },
        { pageId: 20, title: 'File:Hotel_Majestic_Farther.jpg', distMeters: 120 },
        { pageId: 10, title: 'File:Hotel_Majestic_Closer.jpg', distMeters: 35 },
        { pageId: 10, title: 'File:Hotel_Majestic_Closer_Dup.jpg', distMeters: 80 },
      ] as unknown as readonly { pageId: number; title: string; distMeters: number }[],
    fetchCommonsImageInfo: async ids => {
      fetchedIds.push(...ids);
      return [
        null,
        makeCommonsInfo({ pageId: 20, title: 'File:Hotel_Majestic_Farther.jpg' }),
        makeCommonsInfo({
          pageId: 10,
          title: 'File:Hotel_Majestic_Closer.jpg',
          thumbUrl: '   ', // blank thumbUrl falls back to url
        }),
      ] as unknown as readonly WikimediaImageInfo[];
    },
    fetchImage: async url => img(url),
  });
  assert.deepEqual(fetchedIds, [10, 20]);
  assert.equal(geoResult.photo?.commons?.fileTitle, 'File:Hotel_Majestic_Closer.jpg');
  assert.equal(geoResult.photo?.commons?.distanceMeters, 35);

  // Non-array deps responses & malformed info fields degrade cleanly without throwing
  const nonArrayRes = await pickWikimediaCommonsPhoto(input, {
    searchCommonsGeo: async () => ({ not: 'an array' }) as unknown as readonly never[],
    fetchCommonsImageInfo: async () => ({ not: 'an array' }) as unknown as readonly never[],
    searchCommonsText: async () =>
      [
        null,
        42,
        makeCommonsInfo({
          pageId: 30,
          mime: null as unknown as string,
        }),
        makeCommonsInfo({
          pageId: 31,
          title: null as unknown as string,
        }),
        makeCommonsInfo({
          pageId: 32,
          nonFree: 'yes' as unknown as boolean,
        }),
        makeCommonsInfo({
          pageId: 33,
          licenseShortName: 123 as unknown as string,
        }),
        makeCommonsInfo({ pageId: 34 }),
      ] as unknown as readonly WikimediaImageInfo[],
    fetchImage: async url => img(url),
  });
  assert.equal(nonArrayRes.photo?.source, 'wikimedia_commons_search');
  assert.deepEqual(
    nonArrayRes.rejected.map(r => r.reason),
    ['not-a-photo', 'name-mismatch', 'non-free-license', 'non-free-license']
  );

  // Long ObjectName (> 2,048 chars) does not break matching when title already matches
  const longObjectNameRes = await pickWikimediaCommonsPhoto(input, {
    searchCommonsText: async () => [
      makeCommonsInfo({
        objectName: `Hotel Majestic Saigon ${'extra '.repeat(600)}`,
      }),
    ],
    fetchImage: async url => img(url),
  });
  assert.equal(longObjectNameRes.photo?.source, 'wikimedia_commons_search');

  // Non-object input/deps fail closed cleanly
  assert.deepEqual(
    await resolvePlacePhoto(
      null as unknown as Parameters<typeof resolvePlacePhoto>[0],
      null as unknown as PlacePhotoDeps
    ),
    { photo: null, rejected: [], candidates: 0 }
  );
});

/* ------------------------------------------------------------------------------------------ */
/* 5. Precompiled stripLocalityPhrases & guards on text/HTML helpers                          */
/* ------------------------------------------------------------------------------------------ */

test('#5560 foldPlaceText, placeNameTokens, matchesPlaceTokens, stripCommonsHtml, and classifyWikimediaLicense guard malformed inputs', () => {
  // foldPlaceText
  assert.equal(foldPlaceText(null as unknown as string), '');
  assert.equal(foldPlaceText(undefined as unknown as string), '');
  assert.equal(foldPlaceText(123 as unknown as string), '');
  assert.equal(foldPlaceText('Khách Sạn Đà Nẵng'), 'khach san da nang');
  const foldedDirty = foldPlaceText('Hotel\u0000\u0085\uD800Majestic');
  assert.equal(/\p{Cc}/u.test(foldedDirty), false);
  assert.equal(hasLoneSurrogate(foldedDirty), false);
  assert.ok(foldPlaceText('a'.repeat(50_000)).length <= 2_048);

  // placeNameTokens
  assert.deepEqual(placeNameTokens(null as unknown as string), []);
  assert.deepEqual(placeNameTokens('Hotel\u0000Majestic'), []);
  assert.deepEqual(placeNameTokens('Hotel\uD800Majestic'), []);
  assert.deepEqual(placeNameTokens('a'.repeat(5_000)), []);

  // matchesPlaceTokens guards & repeated precompiled locality phrase stripping
  assert.equal(matchesPlaceTokens(null as unknown as string, 'Hotel Majestic'), false);
  assert.equal(matchesPlaceTokens('Hotel Majestic', null as unknown as string), false);
  assert.equal(matchesPlaceTokens('Hotel\u0000Majestic', 'Hotel Majestic'), false);
  assert.equal(matchesPlaceTokens('Hotel Majestic', 'Hotel\uD800Majestic'), false);
  assert.equal(matchesPlaceTokens('a'.repeat(5_000), 'a'.repeat(5_000)), false);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(matchesPlaceTokens('Minh Tam Hotel', 'File:Downtown Ho Chi Minh City.jpg'), false);
    assert.equal(
      matchesPlaceTokens('Hotel Majestic Saigon', 'File:Hotel Majestic Saigon 2024.jpg'),
      true
    );
  }

  // stripCommonsHtml
  assert.equal(stripCommonsHtml(null), null);
  assert.equal(stripCommonsHtml(undefined), null);
  assert.equal(stripCommonsHtml(123 as unknown as string), null);
  assert.equal(stripCommonsHtml('\u0000\u0007\u0085\uDC00\uD800'), null);
  assert.equal(stripCommonsHtml('\uD800\u0000\uDC00'), null);
  assert.equal(stripCommonsHtml('<p>Minh\n\tNguyen</p>'), 'Minh Nguyen');
  const hugeHtml = `${'a'.repeat(16_380)}<a href="unclosed`;
  const strippedHuge = stripCommonsHtml(hugeHtml);
  assert.ok(strippedHuge && strippedHuge.length <= 16_384);
  assert.equal(strippedHuge?.includes('<a'), false);

  // classifyWikimediaLicense / isFreeWikimediaLicense
  assert.equal(classifyWikimediaLicense(123 as unknown as string), 'rejected');
  assert.equal(classifyWikimediaLicense('CC0\u00001.0'), 'rejected');
  assert.equal(classifyWikimediaLicense('CC0\uD8001.0'), 'rejected');
  assert.equal(classifyWikimediaLicense(`CC0 ${'1'.repeat(300)}`), 'rejected');
  assert.equal(classifyWikimediaLicense('CC0 1.0', 'true' as unknown as boolean), 'rejected');
  assert.equal(
    isFreeWikimediaLicense('CC BY 4.0', false, null as unknown as { allowAttribution?: boolean }),
    false
  );
});
