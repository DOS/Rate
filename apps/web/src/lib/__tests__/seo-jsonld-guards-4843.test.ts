import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { buildItemProductGroupNode } from '../item-page';
import { buildPlaceStructuredData, type PlaceDetail } from '../place-details';
import {
  SITE_URL,
  buildProductDetailJsonLd,
  buildProductNotesItemList,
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
  });
});
