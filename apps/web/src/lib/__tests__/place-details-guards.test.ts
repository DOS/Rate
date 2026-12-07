import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyItemRelationsToStructuredDataNode,
  buildItemRelationStructuredDataLinks,
  buildOrganizationStructuredData,
  buildPlaceDescription,
  buildPlaceStructuredData,
  buildPlaceTitleCandidates,
  canonicalizeBranchSiblingHrefs,
  extractPlaceDisplayFacts,
  formatPlaceBrandLabel,
  formatPlaceKindLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatPlaceReferencePriceRange,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  resolveCardPricePair,
  resolvePlaceJsonLdType,
  sanitizePlaceAdminCode,
  sanitizePlaceBranchGroupKey,
  sanitizePlaceCoordinates,
  sanitizePlacePhone,
  sanitizePlacePriceTier,
  sanitizePlacePriceUnit,
  sanitizePlaceText,
  sanitizePlaceWebsiteUrl,
  serializeSafeJsonLd,
  type BranchItemLink,
  type PlaceBranchSibling,
} from '../place-details';
import { createHoleWatch } from './sparse-guard';

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomPlaceOptions {
  name = 'Custom Cafe';
  categorySlug = 'cafes';
  canonicalUrl = 'https://rate.vn/cafes/custom-cafe';
}

describe('place-details presentation guards', () => {
  it('guards scalar sanitizers against non-strings, unsafe keys, unsafe URLs, and non-finite coordinates', () => {
    assert.equal(sanitizePlaceText(null), null);
    assert.equal(sanitizePlaceText('hello', 0), null);
    assert.equal(sanitizePlaceText('hello', -5), null);
    assert.equal(
      sanitizePlaceText('hello\u0000world', Number.NaN),
      'hello world'
    );

    for (const key of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
    ]) {
      assert.equal(sanitizePlaceBranchGroupKey(key), null);
      assert.equal(sanitizePlaceAdminCode(key), null);
      assert.equal(formatVietnamProvinceLabel(key, 'vi'), null);
      assert.equal(formatVietnamDistrictLabel(key, 'vi'), null);
      assert.equal(formatPlaceKindLabel(key, 'vi'), null);
    }

    assert.equal(sanitizePlacePriceTier(123), null);
    assert.equal(sanitizePlacePriceUnit(123), null);
    assert.equal(formatPlaceBrandLabel(null, 'vi'), '');
    assert.equal(formatPlaceBrandLabel('Independent', 'vi'), 'Độc lập');
    assert.equal(
      formatPlaceLocationDisplay('constructor', 'toString', 'en'),
      null
    );
    assert.equal(formatPlaceLocationBadge('__proto__', 'valueOf', 'en'), null);
    assert.equal(resolvePlaceJsonLdType('__proto__'), 'LocalBusiness');

    for (const badUrl of [
      null,
      123,
      'javascript:alert(1)',
      'data:text/html,hi',
      'http://localhost/cafe',
      'http://127.0.0.1/cafe',
      'http://0.0.0.0/cafe',
      'http://[::1]/cafe',
      'https://shop.local/cafe',
      'https://shop.localhost/cafe',
      'https://shop.internal/cafe',
      'https://user:pass@example.com/cafe',
      'https://example.com:8443/cafe',
      'https://example.com/has space',
      'https://example.com/\u0007bell',
    ]) {
      assert.equal(sanitizePlaceWebsiteUrl(badUrl), null);
    }
    assert.equal(
      sanitizePlaceWebsiteUrl('https://highlandscoffee.com.vn/'),
      'https://highlandscoffee.com.vn/'
    );

    assert.equal(sanitizePlacePhone('123'), null);
    assert.equal(sanitizePlacePhone('tel:1234567'), null);
    assert.deepEqual(sanitizePlacePhone('+84 28 3823 6688'), {
      display: '+84 28 3823 6688',
      href: 'tel:+842838236688',
    });

    assert.equal(sanitizePlaceCoordinates(Number.NaN, 106), null);
    assert.equal(sanitizePlaceCoordinates(10, Number.POSITIVE_INFINITY), null);
    assert.equal(sanitizePlaceCoordinates(91, 106), null);
    assert.equal(sanitizePlaceCoordinates(10, -181), null);
    const zeroCoords = sanitizePlaceCoordinates(-0, -0);
    assert.ok(zeroCoords !== null);
    assert.equal(Object.is(zeroCoords.lat, 0), true);
    assert.equal(Object.is(zeroCoords.lng, 0), true);
    assert.equal(zeroCoords.latText, '0.000000');
    assert.equal(zeroCoords.lngText, '0.000000');
  });

  it('guards title, description, price range, and card price pair helpers against non-plain records and throwing getters', () => {
    assert.deepEqual(buildPlaceTitleCandidates(null as never), []);
    assert.deepEqual(
      buildPlaceTitleCandidates(new CustomPlaceOptions() as never),
      []
    );
    assert.equal(buildPlaceDescription(new CustomPlaceOptions() as never), '');
    assert.equal(
      formatPlaceReferencePriceRange(new CustomPlaceOptions() as never),
      null
    );
    assert.deepEqual(resolveCardPricePair(new CustomPlaceOptions() as never), {
      minPrice: 0,
      maxPrice: 0,
      fromPlace: false,
    });

    const throwing = {};
    defineRaw(throwing, 'name', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    defineRaw(throwing, 'priceMin', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    defineRaw(throwing, 'masterMinPrice', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.deepEqual(buildPlaceTitleCandidates(throwing as never), []);
    assert.equal(buildPlaceDescription(throwing as never), '');
    assert.equal(formatPlaceReferencePriceRange(throwing as never), null);
    assert.deepEqual(resolveCardPricePair(throwing as never), {
      minPrice: 0,
      maxPrice: 0,
      fromPlace: false,
    });

    const inherited = Object.create({
      name: 'Inherited Cafe',
      categorySlug: 'cafes',
      priceMin: 50_000,
    });
    assert.deepEqual(buildPlaceTitleCandidates(inherited), []);
    assert.equal(buildPlaceDescription(inherited), '');
    assert.equal(formatPlaceReferencePriceRange(inherited), null);

    const descWithBadNumbers = buildPlaceDescription({
      name: 'Pho Thin',
      categorySlug: 'restaurants',
      ratingStars: Number.POSITIVE_INFINITY,
      ratingCount: Number.NaN,
      locale: 'en',
    });
    assert.equal(descWithBadNumbers.includes('Infinity'), false);
    assert.equal(descWithBadNumbers.includes('NaN'), false);

    assert.deepEqual(
      resolveCardPricePair({
        masterMinPrice: Number.NaN,
        masterMaxPrice: Number.POSITIVE_INFINITY,
        placeSummary: {
          price_min: 50_000,
          price_max: 120_000,
        },
      }),
      {
        minPrice: 50_000,
        maxPrice: 120_000,
        fromPlace: true,
      }
    );
  });

  it('guards serializeSafeJsonLd against circular references, BigInt, and XSS payloads', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(serializeSafeJsonLd(circular), 'null');
    assert.equal(serializeSafeJsonLd({ n: BigInt(42) }), 'null');
    assert.equal(
      serializeSafeJsonLd({
        toJSON() {
          throw new Error('boom');
        },
      }),
      'null'
    );
    const safe = serializeSafeJsonLd({ text: '</script>&\u2028\u2029' });
    assert.equal(safe.includes('<'), false);
    assert.equal(safe.includes('>'), false);
    assert.equal(safe.includes('&'), false);
  });

  it('guards relation links, structured data builders, and display facts against sparse arrays and throwing getters', () => {
    const watch = createHoleWatch();
    const sparseForward = new Array<Record<string, unknown>>(10_000_000);
    sparseForward[10] = {
      relation_type: 'part_of_chain',
      item: {
        name: 'Highlands Coffee',
        slug: 'highlands-coffee',
        category_slug: 'chains',
      },
    };
    const links = buildItemRelationStructuredDataLinks({
      schemaType: 'CafeOrCoffeeShop',
      itemRelations: {
        forward: watch.track(sparseForward),
        reverse: [],
      } as never,
      baseUrl: 'https://rate.vn',
      selfUrl: 'https://rate.vn/cafes/highlands-q1',
    });
    assert.deepEqual(links.branchOf, {
      '@type': 'Organization',
      name: 'Highlands Coffee',
      url: 'https://rate.vn/chains/highlands-coffee',
    });

    const nodeWithDangerousKey: Record<string, unknown> = {
      '@type': 'CafeOrCoffeeShop',
      name: 'Highlands Q1',
      url: 'https://rate.vn/cafes/highlands-q1',
    };
    defineRaw(nodeWithDangerousKey, 'constructor', {
      enumerable: true,
      value: 'evil',
    });
    const merged = applyItemRelationsToStructuredDataNode(
      nodeWithDangerousKey,
      {
        forward: watch.track(sparseForward),
        reverse: [],
      } as never
    );
    assert.equal(Object.hasOwn(merged, 'constructor'), false);
    assert.ok(merged.branchOf);

    assert.deepEqual(
      buildOrganizationStructuredData(new CustomPlaceOptions() as never),
      {}
    );
    assert.deepEqual(
      buildPlaceStructuredData(new CustomPlaceOptions() as never),
      {}
    );

    const org = buildOrganizationStructuredData({
      name: 'Vietcombank',
      canonicalUrl: 'https://rate.vn/banks/vietcombank',
      officialWebsite: 'http://localhost/evil',
      foundingYear: Number.NaN,
      ratingValue: Number.POSITIVE_INFINITY,
      ratingCount: 10,
      itemRelations: {
        forward: watch.track(sparseForward),
        reverse: [],
      } as never,
    });
    assert.equal(org.sameAs, undefined);
    assert.equal(org.foundingDate, undefined);
    assert.equal(org.aggregateRating, undefined);

    const sparseBranches = new Array<PlaceBranchSibling>(10_000_000);
    sparseBranches[9_999_999] = {
      master_id: 'b-1',
      slug: 'branch-1',
      name: 'Branch 1',
      href: '/cafes/branch-1',
      address: null,
      province_code: 'ho-chi-minh',
      district_code: 'quan-1',
      price_min: null,
      price_max: null,
      price_tier: null,
      price_unit: null,
      rating_score: null,
      total_reviews: 0,
    };
    const facts = extractPlaceDisplayFacts({
      placeDetail: {
        star_rating: Number.POSITIVE_INFINITY,
        website: 'javascript:alert(1)',
        geo_lat: Number.NaN,
        geo_lng: 106.7,
      } as never,
      branches: watch.track(sparseBranches),
      categorySlug: 'cafes',
      locale: 'vi',
    });
    assert.equal(facts.safeStarRating, null);
    assert.equal(facts.safeWebsite, null);
    assert.equal(facts.coords, null);
    assert.equal(facts.hasPlaceFacts, true);

    const sparseVariants = new Array<{
      id: string;
      slug: string;
      variant_key: string | null;
    }>(10_000_000);
    sparseVariants[1] = {
      id: 'b-1',
      slug: 'branch-1',
      variant_key: null,
    };
    const branchLinks = new Map<string, BranchItemLink>([
      [
        'b-1',
        {
          item: { slug: 'highlands-q1' },
          variants: watch.track(sparseVariants),
        },
      ],
    ]);
    const canonicalBranches = canonicalizeBranchSiblingHrefs(
      watch.track(sparseBranches),
      branchLinks
    );
    assert.equal(canonicalBranches.length, 1);
    assert.equal(canonicalBranches[0]!.href, '/cafes/highlands-q1');

    const throwingMap = new Map<string, BranchItemLink>();
    throwingMap.get = () => {
      throw new Error('map boom');
    };
    const fallbackBranches = canonicalizeBranchSiblingHrefs(
      [sparseBranches[9_999_999]!],
      throwingMap
    );
    assert.equal(fallbackBranches.length, 1);
    assert.equal(fallbackBranches[0]!.href, '/cafes/branch-1');
    watch.assertNoHoleScan();
  });

  it('survives Object.prototype descriptor pollution cleanly', () => {
    const pollutedGetter = () => 'polluted';
    const pollutedSetter = () => {
      throw new Error('polluted setter');
    };
    defineRaw(Object.prototype, 'get', {
      configurable: true,
      writable: true,
      value: pollutedGetter,
    });
    defineRaw(Object.prototype, 'set', {
      configurable: true,
      writable: true,
      value: pollutedSetter,
    });
    defineRaw(Object.prototype, 'website', {
      configurable: true,
      get: pollutedGetter,
    });
    try {
      const out = canonicalizeBranchSiblingHrefs(
        [
          {
            master_id: 'b-1',
            slug: 'branch-1',
            name: 'Branch 1',
            href: '/cafes/branch-1',
            address: null,
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            price_min: null,
            price_max: null,
            price_tier: null,
            price_unit: null,
            rating_score: null,
            total_reviews: 0,
          },
        ],
        new Map()
      );
      assert.equal(out.length, 1);
      assert.equal(out[0]!.slug, 'branch-1');
    } finally {
      delete (Object.prototype as Record<string, unknown>).get;
      delete (Object.prototype as Record<string, unknown>).set;
      delete (Object.prototype as Record<string, unknown>).website;
    }
  });
});
