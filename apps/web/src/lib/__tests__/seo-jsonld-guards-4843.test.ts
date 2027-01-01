import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { buildItemProductGroupNode } from '../item-page';
import {
  buildOrganizationStructuredData,
  buildPlaceStructuredData,
  type PlaceDetail,
} from '../place-details';
import {
  SITE_URL,
  buildProductDetailJsonLd,
  buildProductNotesItemList,
  buildVerifiedReviewJsonLdNodes,
  serializeJsonLd,
} from '../seo';

function makePlaceDetail(over: Partial<PlaceDetail> = {}): PlaceDetail {
  return {
    master_id: 'place-4843',
    place_key: 'place-4843',
    branch_group_key: 'group-4843',
    geo_lat: null,
    geo_lng: null,
    geohash7: null,
    address: null,
    province_code: 'hcm',
    district_code: 'q1',
    price_min: null,
    price_max: null,
    price_tier: null,
    price_unit: null,
    opening_hours: null,
    phone: null,
    website: null,
    cuisine: null,
    star_rating: null,
    overture_confidence: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

describe('JSON-LD Brand, variantless ProductGroup, and lodging starRating guards (DOS/Rate#4843)', () => {
  it('omits empty/whitespace/null/inherited Brand nodes in buildItemProductGroupNode for both ProductGroup and Product fallback', () => {
    for (const emptyBrand of ['', '   ', '\u0000\t\n ', null, undefined]) {
      const pricedNode = buildItemProductGroupNode({
        itemKey: 'unbranded:phone',
        name: 'Unbranded Phone',
        brand: emptyBrand as unknown as string,
        canonicalUrl: `${SITE_URL}/smartphones/unbranded-phone`,
        description: 'Unbranded flagship phone',
        images: [`${SITE_URL}/img/phone.webp`],
        categorySlug: 'smartphones',
        variants: [
          {
            variantKey: '256gb',
            label: '256GB',
            minPrice: 12_990_000,
            maxPrice: 13_490_000,
            sellerCount: 2,
          },
        ],
      });
      assert.equal(pricedNode['@type'], 'ProductGroup');
      assert.equal(
        'brand' in pricedNode,
        false,
        `priced ProductGroup must omit brand for ${JSON.stringify(emptyBrand)}`
      );

      const unpricedNode = buildItemProductGroupNode({
        itemKey: 'unbranded:phone',
        name: 'Unbranded Phone',
        brand: emptyBrand as unknown as string,
        canonicalUrl: `${SITE_URL}/smartphones/unbranded-phone`,
        description: 'Unbranded flagship phone',
        images: [`${SITE_URL}/img/phone.webp`],
        categorySlug: 'smartphones',
        variants: [
          {
            variantKey: '256gb',
            label: '256GB',
            minPrice: 0,
            maxPrice: 0,
            sellerCount: 0,
          },
        ],
      });
      assert.equal(unpricedNode['@type'], 'Product');
      assert.equal(
        'brand' in unpricedNode,
        false,
        `unpriced Product fallback must omit brand for ${JSON.stringify(emptyBrand)}`
      );
    }

    const inheritedBrandInput = Object.assign(
      Object.create({ brand: 'InheritedBrand' }),
      {
        itemKey: 'inherited:phone',
        name: 'Inherited Brand Phone',
        canonicalUrl: `${SITE_URL}/smartphones/inherited-brand-phone`,
        description: 'desc',
        images: [],
        variants: [
          {
            variantKey: '128gb',
            label: '128GB',
            minPrice: 9_000_000,
            maxPrice: 9_500_000,
            sellerCount: 1,
          },
        ],
      }
    );
    const inheritedNode = buildItemProductGroupNode(inheritedBrandInput);
    assert.equal('brand' in inheritedNode, false);

    const cleanedNode = buildItemProductGroupNode({
      itemKey: 'apple:iphone-17',
      name: 'Apple iPhone 17',
      brand: '  Apple\u0000  ',
      canonicalUrl: `${SITE_URL}/smartphones/apple-iphone-17`,
      description: 'desc',
      images: [],
      variants: [
        {
          variantKey: '256gb',
          label: '256GB',
          minPrice: 24_990_000,
          maxPrice: 25_990_000,
          sellerCount: 3,
        },
      ],
    });
    assert.deepEqual(cleanedNode.brand, { '@type': 'Brand', name: 'Apple' });
  });

  it('strips empty/hostile Brand nodes in buildProductDetailJsonLd rawEntityNode, nested variants, and fallback branches', () => {
    const { proxy: revokedBrand, revoke } = Proxy.revocable(
      { '@type': 'Brand', name: 'Revoked' },
      {}
    );
    revoke();

    const inheritedBrandName = Object.assign(
      Object.create({ name: 'ProtoBrand' }),
      { '@type': 'Brand' }
    );

    for (const badBrand of [
      { '@type': 'Brand', name: '' },
      { '@type': 'Brand', name: '   \u0000  ' },
      { '@type': 'Brand' },
      { '@type': 'Organization', name: '' },
      '',
      '   ',
      null,
      [],
      revokedBrand,
      inheritedBrandName,
    ]) {
      const doc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/empty-brand-phone`,
        locale: 'en',
        name: 'Empty Brand Phone',
        entityNode: {
          '@type': 'Product',
          name: 'Empty Brand Phone',
          brand: badBrand,
          url: `${SITE_URL}/smartphones/empty-brand-phone`,
        },
      });
      const product = (doc['@graph'] as Array<Record<string, unknown>>).find(
        (n) => n['@type'] === 'Product'
      )!;
      assert.ok(product);
      assert.equal(
        'brand' in product,
        false,
        `rawEntityNode must omit invalid/empty brand`
      );
    }

    // Valid Brand object, Organization brand, and plain string brand are normalized cleanly.
    const normalizedBrandDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/sony-xperia`,
      locale: 'en',
      name: 'Sony Xperia',
      entityNode: {
        '@type': 'Product',
        name: 'Sony Xperia',
        brand: {
          '@type': 'Brand',
          name: '  Sony\u0000  ',
          '@context': 'https://schema.org',
        },
        url: `${SITE_URL}/smartphones/sony-xperia`,
      },
    });
    const sonyProduct = (
      normalizedBrandDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Product')!;
    assert.deepEqual(sonyProduct.brand, { '@type': 'Brand', name: 'Sony' });

    const orgBrandDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/apple-phone`,
      locale: 'en',
      name: 'Apple Phone',
      entityNode: {
        '@type': 'Product',
        name: 'Apple Phone',
        brand: { '@type': 'Organization', name: 'Apple' },
      },
    });
    const appleProduct = (
      orgBrandDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Product')!;
    assert.deepEqual(appleProduct.brand, {
      '@type': 'Organization',
      name: 'Apple',
    });

    const stringBrandDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/samsung-phone`,
      locale: 'en',
      name: 'Samsung Phone',
      entityNode: {
        '@type': 'Product',
        name: 'Samsung Phone',
        brand: '  Samsung  ',
      },
    });
    const samsungProduct = (
      stringBrandDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Product')!;
    assert.deepEqual(samsungProduct.brand, {
      '@type': 'Brand',
      name: 'Samsung',
    });

    // Nested hasVariant products also strip empty brand nodes.
    const variantBrandDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/variant-brand`,
      locale: 'en',
      name: 'Variant Brand Phone',
      entityNode: {
        '@type': 'ProductGroup',
        name: 'Variant Brand Phone',
        brand: { '@type': 'Brand', name: '' },
        variesBy: ['https://schema.org/size'],
        hasVariant: [
          {
            '@type': 'Product',
            name: 'Variant Brand Phone 128GB',
            brand: { '@type': 'Brand', name: '   ' },
          },
          {
            '@type': 'Product',
            name: 'Variant Brand Phone 256GB',
            brand: { '@type': 'Brand', name: '  Xiaomi  ' },
          },
        ],
      },
    });
    const groupNode = (
      variantBrandDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'ProductGroup')!;
    assert.equal('brand' in groupNode, false);
    const variants = groupNode.hasVariant as Array<Record<string, unknown>>;
    assert.equal('brand' in variants[0]!, false);
    assert.deepEqual(variants[1]!.brand, {
      '@type': 'Brand',
      name: 'Xiaomi',
    });

    // Fallback branch (without entityNode) also omits empty/whitespace brands.
    const fallbackEmptyDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/fallback-empty`,
      locale: 'en',
      name: 'Fallback Empty Brand',
      brand: '   ',
    });
    const fallbackProduct = (
      fallbackEmptyDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Product')!;
    assert.equal('brand' in fallbackProduct, false);
  });

  it('never emits variantless ProductGroup in buildItemProductGroupNode or buildProductDetailJsonLd', () => {
    const unpricedItem = buildItemProductGroupNode({
      itemKey: 'apple:iphone-air',
      name: 'Apple iPhone Air',
      brand: 'Apple',
      canonicalUrl: `${SITE_URL}/smartphones/apple-iphone-air`,
      description: 'Upcoming model with no store prices yet.',
      images: [`${SITE_URL}/img/iphone-air.webp`],
      categorySlug: 'smartphones',
      category: 'Smartphones',
      countryOfOrigin: { '@type': 'Country', name: 'China' },
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: 4.5,
        reviewCount: 4,
        bestRating: 5,
        worstRating: 1,
      },
      positiveNotes: buildProductNotesItemList(['Thin titanium frame']),
      negativeNotes: buildProductNotesItemList(['Small battery']),
      variants: [
        {
          variantKey: '256gb',
          label: '256GB',
          minPrice: 0,
          maxPrice: 0,
          sellerCount: 0,
        },
        {
          variantKey: '512gb',
          label: '512GB',
          minPrice: Number.NaN,
          maxPrice: 0,
          sellerCount: 0,
        },
        {
          variantKey: '   ',
          label: 'Blank Key',
          minPrice: 20_000_000,
          maxPrice: 21_000_000,
          sellerCount: 1,
        },
      ],
    });
    assert.equal(unpricedItem['@type'], 'Product');
    assert.equal('variesBy' in unpricedItem, false);
    assert.equal('productGroupID' in unpricedItem, false);
    assert.equal('hasVariant' in unpricedItem, false);
    assert.deepEqual(unpricedItem.brand, { '@type': 'Brand', name: 'Apple' });
    assert.equal(unpricedItem.category, 'Smartphones');
    assert.deepEqual(unpricedItem.countryOfOrigin, {
      '@type': 'Country',
      name: 'China',
    });
    assert.deepEqual(unpricedItem.image, [`${SITE_URL}/img/iphone-air.webp`]);
    assert.ok(unpricedItem.aggregateRating);
    assert.ok(unpricedItem.positiveNotes);
    assert.ok(unpricedItem.negativeNotes);

    // Passing unpriced group + empty brand through buildProductDetailJsonLd produces clean Product @graph.
    const unpricedUnbranded = buildItemProductGroupNode({
      itemKey: 'generic:item',
      name: 'Generic Item',
      brand: '',
      canonicalUrl: `${SITE_URL}/smartphones/generic-item`,
      description: 'No offers yet.',
      images: [],
      variants: [],
    });
    const endToEndDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/generic-item`,
      locale: 'en',
      name: 'Generic Item',
      entityNode: unpricedUnbranded,
    });
    const serialized = serializeJsonLd(endToEndDoc);
    assert.equal(serialized.includes('ProductGroup'), false);
    assert.equal(serialized.includes('variesBy'), false);
    assert.equal(serialized.includes('hasVariant'), false);
    assert.equal(serialized.includes('"@type":"Brand"'), false);

    // Direct rawEntityNode ProductGroup with missing, empty, or all-invalid hasVariant downgrades to Product.
    for (const rawHasVariant of [undefined, [], [null, 'bad', 123]]) {
      const downgradedDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/variantless-raw-group`,
        locale: 'en',
        name: 'Variantless Raw Group',
        entityNode: {
          '@type': 'ProductGroup',
          name: 'Variantless Raw Group',
          brand: { '@type': 'Brand', name: 'Nokia' },
          productGroupID: 'nokia:variantless',
          variesBy: ['https://schema.org/size'],
          ...(rawHasVariant !== undefined ? { hasVariant: rawHasVariant } : {}),
        },
      });
      const graph = downgradedDoc['@graph'] as Array<Record<string, unknown>>;
      assert.equal(
        graph.some((n) => n['@type'] === 'ProductGroup'),
        false
      );
      const entity = graph.find((n) => n['@type'] === 'Product')!;
      assert.ok(entity);
      assert.equal(
        entity['@id'],
        `${SITE_URL}/smartphones/variantless-raw-group#product`
      );
      assert.equal('variesBy' in entity, false);
      assert.equal('productGroupID' in entity, false);
      assert.equal('hasVariant' in entity, false);
      assert.deepEqual(entity.brand, { '@type': 'Brand', name: 'Nokia' });
    }
  });

  it('emits explicit bestRating: 5 and worstRating: 1 on lodging starRating JSON-LD', () => {
    const hotelNode = buildPlaceStructuredData({
      name: 'Caravelle Saigon',
      categorySlug: 'hotels',
      canonicalUrl: `${SITE_URL}/hotels/caravelle-saigon`,
      placeDetail: makePlaceDetail({ star_rating: 5 }),
      ratingValue: 4.6,
      ratingCount: 42,
    });
    assert.deepEqual(hotelNode.starRating, {
      '@type': 'Rating',
      ratingValue: 5,
      bestRating: 5,
      worstRating: 1,
    });

    const homestayNode = buildPlaceStructuredData({
      name: 'Hoi An River Homestay',
      categorySlug: 'homestays',
      canonicalUrl: `${SITE_URL}/homestays/hoi-an-river-homestay`,
      placeDetail: makePlaceDetail({ star_rating: null }),
      starRating: 3.5,
    });
    assert.deepEqual(homestayNode.starRating, {
      '@type': 'Rating',
      ratingValue: 3.5,
      bestRating: 5,
      worstRating: 1,
    });

    // End-to-end through buildProductDetailJsonLd preserves explicit 5-star bounds.
    const hotelGraph = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/hotels/caravelle-saigon`,
      locale: 'en',
      name: 'Caravelle Saigon',
      entityNode: hotelNode,
    });
    const hotelEntity = (
      hotelGraph['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Hotel')!;
    assert.deepEqual(hotelEntity.starRating, {
      '@type': 'Rating',
      ratingValue: 5,
      bestRating: 5,
      worstRating: 1,
    });
    const serialized = serializeJsonLd(hotelGraph);
    assert.equal(serialized.includes('"bestRating":10'), false);
  });

  it('guards smartphones/[slug]/page.tsx against unconditional empty Brand JSON-LD nodes', () => {
    const pageSrc = readFileSync(
      new URL(
        '../../app/[locale]/smartphones/[slug]/page.tsx',
        import.meta.url
      ),
      'utf8'
    );
    assert.match(
      pageSrc,
      /const\s+cleanProductBrand\s*=\s*cleanJsonLdText\(\s*product\.brand\s*,\s*120\s*\)/,
      'smartphones/[slug]/page.tsx must sanitize product.brand with cleanJsonLdText before emitting Brand JSON-LD'
    );
    assert.equal(
      /brand:\s*\{\s*['"]@type['"]:\s*['"]Brand['"],\s*name:\s*product\.brand/.test(
        pageSrc
      ),
      false,
      'smartphones/[slug]/page.tsx must never emit an unconditional Brand node from raw product.brand'
    );
    assert.match(
      pageSrc,
      /\.\.\.\(cleanProductBrand\s*\?\s*\{\s*brand:\s*\{\s*['"]@type['"]:\s*['"]Brand['"],\s*name:\s*cleanProductBrand,\s*\},\s*\}\s*:\s*\{\}\)/,
      'smartphones/[slug]/page.tsx must conditionally emit Brand JSON-LD only when cleanProductBrand is non-empty'
    );
    assert.match(
      pageSrc,
      /\.\.\.\(cleanProductBrand\s*\?\s*\{\s*provider:\s*\{\s*['"]@type['"]:\s*['"]Organization['"],\s*name:\s*cleanProductBrand,\s*\},\s*\}\s*:\s*\{\}\)/,
      'smartphones/[slug]/page.tsx must conditionally emit Service provider JSON-LD only when cleanProductBrand is non-empty'
    );
    assert.match(
      pageSrc,
      /const\s+resolvedItemBrand\s*=\s*itemPage\s*\?\s*cleanJsonLdText\(itemPage\.item\.brand,\s*120\)\s*\|\|\s*cleanProductBrand\s*:\s*cleanProductBrand/,
      'smartphones/[slug]/page.tsx must clean itemPage.item.brand before falling back to cleanProductBrand'
    );
  });

  it('strictly allowlists Brand and Service provider fields against cyclic/hostile/XSS payloads', () => {
    const { proxy: revokedNested, revoke } = Proxy.revocable({}, {});
    revoke();

    const hostileBrand: Record<string, unknown> = {
      '@type': 'Brand',
      name: '  Sony  ',
      url: 'javascript:alert(1)',
      logo: 'data:text/html,<script>alert(1)</script>',
      sameAs: ['http://127.0.0.1/internal', 'https://www.sony.com'],
      extraNested: { '@context': 'https://evil.example', bad: revokedNested },
      big: BigInt(42),
      'bad\u0000key': 'bad\uD800val',
    };
    hostileBrand.self = hostileBrand;

    const brandDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/sony-hardened`,
      locale: 'en',
      name: 'Sony Hardened',
      entityNode: {
        '@type': 'Product',
        name: 'Sony Hardened',
        brand: hostileBrand,
      },
    });
    const brandSerialized = serializeJsonLd(brandDoc);
    assert.notEqual(brandSerialized, '{}');
    assert.equal(brandSerialized.includes('javascript:'), false);
    assert.equal(brandSerialized.includes('data:text/html'), false);
    assert.equal(brandSerialized.includes('127.0.0.1'), false);
    assert.equal(brandSerialized.includes('evil.example'), false);
    const brandEntity = (
      brandDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Product')!;
    assert.deepEqual(brandEntity.brand, {
      '@type': 'Brand',
      name: 'Sony',
      sameAs: ['https://www.sony.com/'],
    });

    // Service.provider strips empty/hostile entries and normalizes single/array providers.
    const emptyProviderDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/vps-hosting/unbranded-vps`,
      locale: 'en',
      name: 'Unbranded VPS',
      entityNode: {
        '@type': 'Service',
        name: 'Unbranded VPS',
        provider: { '@type': 'Organization', name: '   ' },
      },
    });
    const emptyService = (
      emptyProviderDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Service')!;
    assert.equal('provider' in emptyService, false);

    const mixedProviderDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/vps-hosting/multi-provider-vps`,
      locale: 'en',
      name: 'Multi Provider VPS',
      entityNode: {
        '@type': 'Service',
        name: 'Multi Provider VPS',
        provider: [
          { '@type': 'Organization', name: '' },
          {
            '@type': 'Organization',
            name: '  Viettel IDC  ',
            url: 'https://viettelidc.com.vn',
            evil: BigInt(1),
          },
          {
            '@type': 'Organization',
            name: 'FPT Cloud',
            url: 'javascript:alert(1)',
          },
        ],
      },
    });
    const mixedService = (
      mixedProviderDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Service')!;
    assert.deepEqual(mixedService.provider, [
      {
        '@type': 'Organization',
        name: 'Viettel IDC',
        url: 'https://viettelidc.com.vn/',
      },
      {
        '@type': 'Organization',
        name: 'FPT Cloud',
      },
    ]);
  });

  it('sanitizes starRating in buildProductDetailJsonLd and downgrades empty-object ProductGroup variants while preserving retail IDs', () => {
    // 1. Unbounded Hotel starRating gets explicit bestRating: 5 and worstRating: 1.
    const unboundedHotelDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/hotels/unbounded-hotel`,
      locale: 'en',
      name: 'Unbounded Hotel',
      entityNode: {
        '@type': 'Hotel',
        name: 'Unbounded Hotel',
        starRating: { '@type': 'Rating', ratingValue: 4 },
      },
    });
    const unboundedHotel = (
      unboundedHotelDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Hotel')!;
    assert.deepEqual(unboundedHotel.starRating, {
      '@type': 'Rating',
      ratingValue: 4,
      bestRating: 5,
      worstRating: 1,
    });

    // 2. Non-5-star bounds, out-of-range values, non-lodging entities, and cyclic/revoked starRating are stripped.
    const cyclicStar: Record<string, unknown> = {
      '@type': 'Rating',
      ratingValue: 4,
    };
    cyclicStar.self = cyclicStar;
    const { proxy: revokedStar, revoke: revokeStar } = Proxy.revocable({}, {});
    revokeStar();

    for (const [entityType, rawStar] of [
      ['Hotel', { '@type': 'Rating', ratingValue: 8, bestRating: 10 }],
      ['Hotel', { '@type': 'Rating', ratingValue: 4, bestRating: 10 }],
      ['Hotel', { '@type': 'Rating', ratingValue: 0, worstRating: 0 }],
      ['Hotel', { '@type': 'Rating', ratingValue: 6 }],
      ['Hotel', revokedStar],
      ['Product', { '@type': 'Rating', ratingValue: 5 }],
      ['Restaurant', { '@type': 'Rating', ratingValue: 5 }],
    ] as const) {
      const doc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/hotels/bad-star-check`,
        locale: 'en',
        name: 'Bad Star Check',
        entityNode: {
          '@type': entityType,
          name: 'Bad Star Check',
          starRating: rawStar,
        },
      });
      assert.notEqual(serializeJsonLd(doc), '{}');
      const entity = (doc['@graph'] as Array<Record<string, unknown>>).find(
        (n) => n['@type'] === entityType
      )!;
      assert.equal(
        'starRating' in entity,
        false,
        `starRating must be stripped for ${entityType} with invalid payload`
      );
    }

    // Cyclic extra keys on a valid Hotel starRating are dropped cleanly via allowlist.
    const cyclicHotelDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/hotels/cyclic-star-hotel`,
      locale: 'en',
      name: 'Cyclic Star Hotel',
      entityNode: {
        '@type': 'Hotel',
        name: 'Cyclic Star Hotel',
        starRating: cyclicStar,
      },
    });
    assert.notEqual(serializeJsonLd(cyclicHotelDoc), '{}');
    const cyclicHotel = (
      cyclicHotelDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Hotel')!;
    assert.deepEqual(cyclicHotel.starRating, {
      '@type': 'Rating',
      ratingValue: 4,
      bestRating: 5,
      worstRating: 1,
    });

    // 3. Empty/malformed plain objects in hasVariant trigger Product downgrade and preserve valid Product SKU/MPN.
    const emptyObjGroupDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/empty-obj-variants`,
      locale: 'en',
      name: 'Empty Obj Variants',
      entityNode: {
        '@type': 'ProductGroup',
        name: 'Empty Obj Variants',
        sku: 'nokia-3310',
        mpn: 'TA-1030',
        variesBy: ['https://schema.org/size'],
        productGroupID: 'nokia:3310',
        hasVariant: [
          {},
          { '@context': 'https://schema.org' },
          { '@type': 'Product' },
          { '@type': 'Organization', name: 'Not a product' },
        ],
      },
    });
    const downgradedProduct = (
      emptyObjGroupDoc['@graph'] as Array<Record<string, unknown>>
    ).find((n) => n['@type'] === 'Product')!;
    assert.ok(downgradedProduct);
    assert.equal('hasVariant' in downgradedProduct, false);
    assert.equal('variesBy' in downgradedProduct, false);
    assert.equal('productGroupID' in downgradedProduct, false);
    assert.equal(downgradedProduct.sku, 'nokia-3310');
    assert.equal(downgradedProduct.mpn, 'TA-1030');
  });

  it('preserves valid single-object ProductGroup.hasVariant as a normalized array while downgrading invalid single-object hasVariant (DOS/Rate#4851)', () => {
    const futureValidUntil = new Date(Date.now() + 90 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    // 1. Valid single-object Product in hasVariant preserves ProductGroup and normalizes to a 1-element array.
    const singleVariantDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/apple-iphone-17`,
      locale: 'en',
      name: 'Apple iPhone 17',
      defaultOfferPriceValidUntil: futureValidUntil,
      entityNode: {
        '@type': 'ProductGroup',
        name: 'Apple iPhone 17',
        brand: { '@type': 'Brand', name: 'Apple' },
        productGroupID: 'apple:iphone-17',
        variesBy: ['https://schema.org/size'],
        hasVariant: {
          '@type': 'Product',
          '@context': 'https://schema.org',
          name: '  Apple iPhone 17 256GB  ',
          sku: 'apple-iphone-17-256gb',
          brand: { '@type': 'Brand', name: '   ' },
          offers: {
            '@type': 'Offer',
            price: 24_990_000,
            priceCurrency: 'VND',
            availability: 'https://schema.org/InStock',
          },
        },
      },
    });
    const singleVariantGraph = singleVariantDoc['@graph'] as Array<
      Record<string, unknown>
    >;
    const preservedGroup = singleVariantGraph.find(
      (n) => n['@type'] === 'ProductGroup'
    )!;
    assert.ok(preservedGroup);
    assert.equal(
      preservedGroup['@id'],
      `${SITE_URL}/smartphones/apple-iphone-17#product`
    );
    assert.equal(preservedGroup.productGroupID, 'apple:iphone-17');
    assert.deepEqual(preservedGroup.variesBy, ['https://schema.org/size']);
    assert.ok(Array.isArray(preservedGroup.hasVariant));
    const variants = preservedGroup.hasVariant as Array<
      Record<string, unknown>
    >;
    assert.equal(variants.length, 1);
    assert.equal(variants[0]!['@type'], 'Product');
    assert.equal('@context' in variants[0]!, false);
    assert.equal(variants[0]!.name, 'Apple iPhone 17 256GB');
    assert.equal(variants[0]!.sku, 'apple-iphone-17-256gb');
    assert.equal('brand' in variants[0]!, false);
    assert.equal(
      (variants[0]!.offers as Record<string, unknown>).priceValidUntil,
      futureValidUntil
    );

    // 2. Invalid or hostile single-object hasVariant still downgrades ProductGroup cleanly to Product.
    const { proxy: revokedVariant, revoke: revokeVariant } = Proxy.revocable(
      { '@type': 'Product', name: 'Revoked Variant' },
      {}
    );
    revokeVariant();

    for (const invalidSingleVariant of [
      {},
      { '@type': 'Product' },
      { '@type': 'Organization', name: 'Not a Product' },
      revokedVariant,
    ]) {
      const downgradedDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/invalid-single-variant`,
        locale: 'en',
        name: 'Invalid Single Variant',
        entityNode: {
          '@type': 'ProductGroup',
          name: 'Invalid Single Variant',
          productGroupID: 'test:invalid-single',
          variesBy: ['https://schema.org/size'],
          hasVariant: invalidSingleVariant,
        },
      });
      const graph = downgradedDoc['@graph'] as Array<Record<string, unknown>>;
      assert.equal(
        graph.some((n) => n['@type'] === 'ProductGroup'),
        false
      );
      const fallbackProduct = graph.find((n) => n['@type'] === 'Product')!;
      assert.ok(fallbackProduct);
      assert.equal('hasVariant' in fallbackProduct, false);
      assert.equal('variesBy' in fallbackProduct, false);
      assert.equal('productGroupID' in fallbackProduct, false);
    }
  });

  it('enforces ProductGroup priceValidUntil parity and zero top-level positiveNotes/negativeNotes on non-Product entities (DOS/Rate#4939)', () => {
    const futureValidUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const pros = buildProductNotesItemList(['Fast charging', 'Crisp OLED']);
    const cons = buildProductNotesItemList(['No charger in box']);
    const reviewWithNotes = buildVerifiedReviewJsonLdNodes([
      {
        include_in_rating: true,
        verdict: 'authentic',
        author_name: 'Minh Nguyen',
        rating_star: 5,
        comment: 'Reliable service and transparent fees.',
        writer_pros: ['Transparent fees'],
        writer_cons: ['Peak-hour queue'],
        created_at: '2026-11-20T09:00:00Z',
      },
    ]);

    // 1. ProductGroup keeps priceValidUntil on every variant offer and keeps top-level positiveNotes/negativeNotes.
    const productGroupNode = buildItemProductGroupNode({
      itemKey: 'samsung:galaxy-s26',
      name: 'Samsung Galaxy S26',
      brand: 'Samsung',
      canonicalUrl: `${SITE_URL}/smartphones/samsung-galaxy-s26`,
      description: 'Flagship Android smartphone',
      images: [`${SITE_URL}/img/s26.webp`],
      categorySlug: 'smartphones',
      priceValidUntil: futureValidUntil,
      positiveNotes: pros,
      negativeNotes: cons,
      review: reviewWithNotes,
      variants: [
        {
          variantKey: '256gb',
          label: '256GB',
          minPrice: 22_990_000,
          maxPrice: 24_490_000,
          sellerCount: 3,
        },
        {
          variantKey: '512gb',
          label: '512GB',
          minPrice: 26_990_000,
          maxPrice: 28_490_000,
          sellerCount: 2,
        },
      ],
    });
    const productGroupVariants = productGroupNode.hasVariant as Array<{
      offers: Record<string, unknown>;
    }>;
    assert.equal(productGroupVariants.length, 2);
    for (const variant of productGroupVariants) {
      assert.equal(variant.offers.priceValidUntil, futureValidUntil);
    }
    assert.ok(productGroupNode.positiveNotes);
    assert.ok(productGroupNode.negativeNotes);

    // 2. LocalBusiness subtypes never emit top-level positiveNotes/negativeNotes even if passed dynamically.
    for (const categorySlug of [
      'restaurants',
      'cafes',
      'hotels',
      'dental-clinics',
      'gyms',
      'spas',
    ]) {
      const placeNode = buildPlaceStructuredData({
        name: `Sample ${categorySlug}`,
        categorySlug,
        canonicalUrl: `${SITE_URL}/${categorySlug}/sample-place`,
        placeDetail: makePlaceDetail(),
        ratingValue: 4.6,
        ratingCount: 12,
        positiveNotes: pros,
        negativeNotes: cons,
        review: reviewWithNotes,
      } as Parameters<typeof buildPlaceStructuredData>[0]);
      assert.equal(
        'positiveNotes' in placeNode,
        false,
        `${categorySlug}: top-level positiveNotes must be omitted`
      );
      assert.equal(
        'negativeNotes' in placeNode,
        false,
        `${categorySlug}: top-level negativeNotes must be omitted`
      );
      const placeGraph = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/${categorySlug}/sample-place`,
        locale: 'vi',
        name: `Sample ${categorySlug}`,
        entityNode: placeNode,
      });
      const graphEntity = placeGraph['@graph'].find(
        (n) => (n as Record<string, unknown>)['@type'] === placeNode['@type']
      ) as Record<string, unknown>;
      assert.equal('positiveNotes' in graphEntity, false);
      assert.equal('negativeNotes' in graphEntity, false);
      assert.ok(Array.isArray(graphEntity.review));
      assert.equal(
        (graphEntity.aggregateRating as Record<string, unknown>).bestRating,
        5
      );
    }

    // 3. Organization and BankOrCreditUnion never emit top-level positiveNotes/negativeNotes.
    for (const schemaType of ['Organization', 'BankOrCreditUnion'] as const) {
      const orgNode = buildOrganizationStructuredData({
        name: `Sample ${schemaType}`,
        canonicalUrl: `${SITE_URL}/banks/sample-org`,
        schemaType,
        ratingValue: 4.3,
        ratingCount: 18,
        positiveNotes: pros,
        negativeNotes: cons,
        review: reviewWithNotes,
      } as Parameters<typeof buildOrganizationStructuredData>[0]);
      assert.equal('positiveNotes' in orgNode, false);
      assert.equal('negativeNotes' in orgNode, false);
      assert.ok(Array.isArray(orgNode.review));
      assert.equal(
        (orgNode.aggregateRating as Record<string, unknown>).bestRating,
        5
      );
    }

    // 4. Service branch in smartphones/[slug]/page.tsx omits top-level positiveNotes/negativeNotes.
    const detailPageSource = readFileSync(
      new URL(
        '../../app/[locale]/smartphones/[slug]/page.tsx',
        import.meta.url
      ),
      'utf8'
    );
    const serviceBranch = detailPageSource.match(
      /isServiceEntity\s*\?\s*\{([\s\S]*?)\}\s*:\s*\(itemGroupNode/
    );
    assert.ok(serviceBranch, 'Service JSON-LD branch must exist');
    assert.equal(serviceBranch[1]!.includes('positiveNotes'), false);
    assert.equal(serviceBranch[1]!.includes('negativeNotes'), false);
    assert.ok(serviceBranch[1]!.includes('review: jsonLdReviews'));
  });
});
