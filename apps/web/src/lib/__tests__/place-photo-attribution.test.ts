import assert from 'node:assert/strict';
import { buildPlaceStructuredData } from '../place-details';
import {
  buildPlacePhotoImageJsonLd,
  resolvePlacePhotoAttribution,
} from '../place-photo-attribution';
import { buildProductDetailJsonLd } from '../seo';

const COMMONS_PHOTO_URL =
  'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Metropole_Hanoi.jpg/800px-Metropole_Hanoi.jpg';
const COMMONS_PAGE_URL =
  'https://commons.wikimedia.org/wiki/File:Metropole_Hanoi.jpg';
const CC_BY_SA_URL = 'https://creativecommons.org/licenses/by-sa/4.0/';

const OFFICIAL_PHOTO_URL =
  'https://cdn.sofitel-legend-metropole-hanoi.com/hero.jpg';
const OFFICIAL_PAGE_URL = 'https://www.sofitel-legend-metropole-hanoi.com/en/';

// 1. Wikimedia Commons CC-BY-SA with author and license_url
{
  const metadata = {
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_geosearch',
      commons_page: COMMONS_PAGE_URL,
      license: 'CC BY-SA 4.0',
      license_url: CC_BY_SA_URL,
      author: 'Nguyen Van A',
      credit: 'Own work',
    },
  };

  const resolved = resolvePlacePhotoAttribution(
    `  ${COMMONS_PHOTO_URL}  `,
    metadata
  );
  assert.ok(resolved);
  assert.equal(resolved.kind, 'wikimedia_commons');
  assert.equal(resolved.author, 'Nguyen Van A');
  assert.equal(resolved.displayCredit, null);
  assert.equal(resolved.license, 'CC BY-SA 4.0');
  assert.equal(resolved.licenseUrl, CC_BY_SA_URL);
  assert.equal(resolved.sourceUrl, COMMONS_PAGE_URL);
  assert.equal(
    resolved.creditText,
    'Nguyen Van A, Wikimedia Commons, CC BY-SA 4.0'
  );

  const jsonLd = buildPlacePhotoImageJsonLd(
    COMMONS_PHOTO_URL,
    COMMONS_PHOTO_URL,
    metadata
  );
  assert.deepEqual(jsonLd, {
    '@type': 'ImageObject',
    contentUrl: COMMONS_PHOTO_URL,
    creator: {
      '@type': 'Person',
      name: 'Nguyen Van A',
    },
    creditText: 'Nguyen Van A, Wikimedia Commons, CC BY-SA 4.0',
    license: CC_BY_SA_URL,
    acquireLicensePage: COMMONS_PAGE_URL,
  });
}

// 2. Wikimedia Commons CC0 / Public domain without author or license_url
{
  const metadata = {
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_search',
      commons_page: COMMONS_PAGE_URL,
      license: 'Public domain',
      license_url: null,
      author: null,
      credit: null,
    },
  };

  const resolved = resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, metadata);
  assert.ok(resolved);
  assert.equal(resolved.kind, 'wikimedia_commons');
  assert.equal(resolved.author, null);
  assert.equal(resolved.displayCredit, null);
  assert.equal(resolved.license, 'Public domain');
  assert.equal(resolved.licenseUrl, null);
  assert.equal(resolved.creditText, 'Wikimedia Commons, Public domain');

  const jsonLd = buildPlacePhotoImageJsonLd(
    COMMONS_PHOTO_URL,
    COMMONS_PHOTO_URL,
    metadata
  );
  assert.deepEqual(jsonLd, {
    '@type': 'ImageObject',
    contentUrl: COMMONS_PHOTO_URL,
    creditText: 'Wikimedia Commons, Public domain',
    acquireLicensePage: COMMONS_PAGE_URL,
  });
}

// 3. Wikimedia Commons keeps author null when Artist is missing (never promotes credit to Person creator),
//    upgrades http:// license_url to https://, and accepts wikipedia.org / wikimedia.org license_url
{
  const wikiLicenseUrl =
    'https://en.wikipedia.org/wiki/Public_domain#Photographs';
  const metadata = {
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_search',
      commons_page: COMMONS_PAGE_URL,
      license: 'CC BY 3.0',
      license_url: wikiLicenseUrl,
      author: '',
      credit: 'Archive Photo Credit',
    },
  };

  const resolved = resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, metadata);
  assert.ok(resolved);
  assert.equal(resolved.kind, 'wikimedia_commons');
  assert.equal(resolved.author, null);
  assert.equal(resolved.displayCredit, 'Archive Photo Credit');
  assert.equal(resolved.licenseUrl, wikiLicenseUrl);
  assert.equal(
    resolved.creditText,
    'Archive Photo Credit, Wikimedia Commons, CC BY 3.0'
  );

  const jsonLd = buildPlacePhotoImageJsonLd(
    COMMONS_PHOTO_URL,
    COMMONS_PHOTO_URL,
    metadata
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(jsonLd, 'creator'), false);
  assert.equal(
    jsonLd.creditText,
    'Archive Photo Credit, Wikimedia Commons, CC BY 3.0'
  );

  // Generic "Own work" credit with null author does not become Person creator or noisy creditText
  const ownWorkResolved = resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, {
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_geosearch',
      commons_page: COMMONS_PAGE_URL,
      license: 'CC0',
      license_url: 'http://creativecommons.org/publicdomain/zero/1.0/',
      author: null,
      credit: 'Own work',
    },
  });
  assert.ok(ownWorkResolved);
  assert.equal(ownWorkResolved.kind, 'wikimedia_commons');
  assert.equal(ownWorkResolved.author, null);
  assert.equal(ownWorkResolved.displayCredit, null);
  assert.equal(
    ownWorkResolved.licenseUrl,
    'https://creativecommons.org/publicdomain/zero/1.0/'
  );
  assert.equal(ownWorkResolved.creditText, 'Wikimedia Commons, CC0');
}

// 4. Official website attribution (og:image / twitter:image / jsonld)
{
  for (const via of [
    'official_og_image',
    'official_twitter_image',
    'official_jsonld',
  ]) {
    const metadata = {
      image_source: {
        kind: 'free_place_photo',
        url: OFFICIAL_PHOTO_URL,
        via,
        page: OFFICIAL_PAGE_URL,
        same_site: true,
      },
    };

    const resolved = resolvePlacePhotoAttribution(OFFICIAL_PHOTO_URL, metadata);
    assert.ok(resolved, via);
    assert.equal(resolved.kind, 'official_website');
    assert.equal(resolved.sourceUrl, OFFICIAL_PAGE_URL);
    assert.equal(resolved.host, 'sofitel-legend-metropole-hanoi.com');

    // Official website photos keep plain absolute URL in JSON-LD (not ImageObject).
    const jsonLd = buildPlacePhotoImageJsonLd(
      OFFICIAL_PHOTO_URL,
      OFFICIAL_PHOTO_URL,
      metadata
    );
    assert.equal(jsonLd, OFFICIAL_PHOTO_URL);
  }
}

// 5. URL mismatch returns null and falls back to plain absoluteSrc in JSON-LD
{
  const metadata = {
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_geosearch',
      commons_page: COMMONS_PAGE_URL,
      license: 'CC BY-SA 4.0',
      license_url: CC_BY_SA_URL,
      author: 'Photographer',
    },
  };

  const otherUrl = 'https://cdn.example.com/other-photo.jpg';
  assert.equal(resolvePlacePhotoAttribution(otherUrl, metadata), null);
  assert.equal(
    buildPlacePhotoImageJsonLd(otherUrl, otherUrl, metadata),
    otherUrl
  );
}

// 6. Security & edge-case rejections (XSS, non-HTTPS, wrong host, control chars, lone surrogates, prototype pollution)
{
  // Reject non-https and javascript:/data: URLs
  for (const badUrl of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://commons.wikimedia.org/wiki/File:Metropole_Hanoi.jpg',
    'https://evil.example/wiki/File:Metropole_Hanoi.jpg',
    'https://commons.wikimedia.org.evil.example/wiki/File:Metropole_Hanoi.jpg',
    'https://user:pass@commons.wikimedia.org/wiki/File:Metropole_Hanoi.jpg',
    `https://commons.wikimedia.org/wiki/File:Bad\u0000Name.jpg`,
    `https://commons.wikimedia.org/wiki/File:Bad\uD800Name.jpg`,
  ]) {
    const metadata = {
      image_source: {
        kind: 'free_place_photo',
        url: COMMONS_PHOTO_URL,
        via: 'wikimedia_commons_geosearch',
        commons_page: badUrl,
        license: 'CC BY-SA 4.0',
        license_url: CC_BY_SA_URL,
        author: 'Photographer',
      },
    };
    assert.equal(
      resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, metadata),
      null,
      `should reject commons_page: ${badUrl}`
    );
  }

  // Untrusted or malicious license_url degrades safely to null without leaking href
  for (const badLicenseUrl of [
    'javascript:alert(1)',
    'data:text/html,evil',
    'https://evil-creativecommons.org/licenses/by-sa/4.0/',
    'https://creativecommons.org.evil.example/licenses/by-sa/4.0/',
    'https://evil.example/license',
  ]) {
    const metadata = {
      image_source: {
        kind: 'free_place_photo',
        url: COMMONS_PHOTO_URL,
        via: 'wikimedia_commons_geosearch',
        commons_page: COMMONS_PAGE_URL,
        license: 'CC BY-SA 4.0',
        license_url: badLicenseUrl,
        author: 'Photographer',
      },
    };
    const resolved = resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, metadata);
    assert.ok(resolved);
    assert.equal(resolved.kind, 'wikimedia_commons');
    assert.equal(
      resolved.licenseUrl,
      null,
      `should drop unsafe license_url: ${badLicenseUrl}`
    );

    const jsonLd = buildPlacePhotoImageJsonLd(
      COMMONS_PHOTO_URL,
      COMMONS_PHOTO_URL,
      metadata
    ) as Record<string, unknown>;
    assert.equal(Object.hasOwn(jsonLd, 'license'), false);
  }

  // Reject unsafe official website page URLs
  for (const badPage of [
    'javascript:alert(1)',
    'data:text/html,hi',
    'http://sofitel-legend-metropole-hanoi.com/',
    'https://localhost/hotel',
    'https://127.0.0.1/hotel',
    'https://user:pass@sofitel-legend-metropole-hanoi.com/',
    null,
  ]) {
    const metadata = {
      image_source: {
        kind: 'free_place_photo',
        url: OFFICIAL_PHOTO_URL,
        via: 'official_og_image',
        page: badPage,
      },
    };
    assert.equal(
      resolvePlacePhotoAttribution(OFFICIAL_PHOTO_URL, metadata),
      null,
      `should reject official page: ${String(badPage)}`
    );
  }

  // Reject non-https photo src, wrong kind, inherited prototype properties, null/array metadata
  assert.equal(
    resolvePlacePhotoAttribution('http://example.com/a.jpg', {
      image_source: {
        kind: 'free_place_photo',
        url: 'http://example.com/a.jpg',
        via: 'official_og_image',
        page: OFFICIAL_PAGE_URL,
      },
    }),
    null
  );
  assert.equal(
    resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, {
      image_source: {
        kind: 'other_kind',
        url: COMMONS_PHOTO_URL,
        via: 'wikimedia_commons_geosearch',
        commons_page: COMMONS_PAGE_URL,
        license: 'CC BY-SA 4.0',
      },
    }),
    null
  );
  const protoCarrier = Object.create({
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_geosearch',
      commons_page: COMMONS_PAGE_URL,
      license: 'CC BY-SA 4.0',
    },
  });
  assert.equal(
    resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, protoCarrier),
    null
  );
  assert.equal(resolvePlacePhotoAttribution(null, {}), null);
  assert.equal(resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, null), null);
  assert.equal(resolvePlacePhotoAttribution(COMMONS_PHOTO_URL, []), null);
}

// 7. Falls back cleanly for local device photo paths
{
  const localSrc = '/img/devices/apple-iphone-16-128gb.jpg';
  const absSrc = 'https://rate.vn/img/devices/apple-iphone-16-128gb.jpg';
  assert.equal(buildPlacePhotoImageJsonLd(localSrc, absSrc, null), absSrc);
}

// 8. Place JSON-LD graph carries the Wikimedia ImageObject on Hotel / Place nodes
{
  const metadata = {
    image_source: {
      kind: 'free_place_photo',
      url: COMMONS_PHOTO_URL,
      via: 'wikimedia_commons_geosearch',
      commons_page: COMMONS_PAGE_URL,
      license: 'CC BY-SA 4.0',
      license_url: CC_BY_SA_URL,
      author: 'Nguyen Van A',
      credit: 'Own work',
    },
  };
  const entityNode = buildPlaceStructuredData({
    name: 'Metropole Hanoi',
    categorySlug: 'hotels',
    canonicalUrl: 'https://rate.vn/hotels/metropole-hanoi',
    image: buildPlacePhotoImageJsonLd(
      COMMONS_PHOTO_URL,
      COMMONS_PHOTO_URL,
      metadata
    ),
    imageUrl: COMMONS_PHOTO_URL,
  });
  const graphDoc = buildProductDetailJsonLd({
    name: 'Metropole Hanoi',
    canonicalUrl: 'https://rate.vn/hotels/metropole-hanoi',
    locale: 'vi',
    entityNode,
  }) as { '@graph': readonly Record<string, unknown>[] };
  const hotelNode = graphDoc['@graph'].find((n) => n['@type'] === 'Hotel');
  assert.ok(hotelNode);
  assert.deepEqual(hotelNode.image, {
    '@type': 'ImageObject',
    contentUrl: COMMONS_PHOTO_URL,
    creator: {
      '@type': 'Person',
      name: 'Nguyen Van A',
    },
    creditText: 'Nguyen Van A, Wikimedia Commons, CC BY-SA 4.0',
    license: CC_BY_SA_URL,
    acquireLicensePage: COMMONS_PAGE_URL,
  });
}

console.log('✅ place-photo-attribution passed');
