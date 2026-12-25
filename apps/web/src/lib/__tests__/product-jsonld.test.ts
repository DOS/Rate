import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCanonicalMasterHrefs,
  buildItemProductGroupNode,
  buildPeerCompareLink,
  buildPeerItemSlugMap,
  canonicalizeMasterRouteHrefs,
  freshItemFromStats,
  freshItemGroupStats,
  isPeerItemGroupingDegraded,
  itemFromStats,
  itemVariantLabel,
  resolveCanonicalItemHref,
  resolveCanonicalItemTarget,
  resolveCanonicalPeerSlug,
  resolvePeerCompareToken,
  resolvePeerVersusHref,
  withoutCurrentItemPeers,
  withoutItemSiblings,
} from '../item-page';
import {
  buildExpertAggregateRatingJsonLd,
  buildExpertReviewJsonLdNodes,
  buildOgTruthCardImage,
  buildProductDetailJsonLd,
  buildProductNotesItemList,
  buildVerifiedReviewJsonLdNodes,
  productJsonLdImagesOrCard,
  serializeJsonLd,
} from '../seo';
import {
  buildOrganizationStructuredData,
  buildPlaceStructuredData,
} from '../place-details';

// #2251: a product with no photo names the share card as its image.
const card = buildOgTruthCardImage({
  type: 'product',
  slug: 'apple-airpods-5',
  locale: 'vi',
  alt: 'AirPods 5',
}).url;
assert.equal(card.startsWith('https://rate.vn/api/v1/rate/og?'), true, card);
assert.deepEqual(productJsonLdImagesOrCard([], card), [card]);
const photos = ['https://rate.vn/a.webp', { '@type': 'ImageObject' }];
assert.deepEqual(productJsonLdImagesOrCard(photos, card), photos);

// The group and its sizes carry the image, availability, and gated itemCondition (#2689).
const group = buildItemProductGroupNode({
  itemKey: 'casper:jc-09iu36',
  name: 'Casper JC-09IU36',
  brand: 'Casper',
  canonicalUrl: 'https://rate.vn/air-conditioners/casper-jc-09iu36',
  description: 'x',
  images: productJsonLdImagesOrCard([], card),
  categorySlug: 'air-conditioners',
  category: '  Air\u0000 Conditioners  ',
  positiveNotes: buildProductNotesItemList(['Fast cooling', 'Quiet inverter']),
  negativeNotes: buildProductNotesItemList(['Plastic remote']),
  review: buildVerifiedReviewJsonLdNodes([
    {
      include_in_rating: true,
      verdict: 'authentic',
      author_name: 'Anh Tuan',
      rating_star: 5,
      comment: 'Cools a 20m2 bedroom very fast.',
      created_at: '2026-11-05T10:00:00Z',
    },
  ]),
  variants: [
    {
      variantKey: '1hp',
      label: '1 HP',
      minPrice: 5_000_000,
      maxPrice: 6_000_000,
      sellerCount: 2,
    },
  ],
});
assert.deepEqual(group.image, [card]);
assert.equal(group.category, 'Air Conditioners');
assert.ok(group.positiveNotes);
assert.ok(group.negativeNotes);
assert.ok(Array.isArray(group.review) && group.review.length === 1);
const variants = group.hasVariant as Array<{
  image?: unknown[];
  offers?: Record<string, unknown>;
}>;
assert.deepEqual(variants[0]!.image, [card]);
assert.equal(variants[0]!.offers?.availability, 'https://schema.org/InStock');
assert.equal(
  variants[0]!.offers?.itemCondition,
  'https://schema.org/NewCondition'
);

// Non-physical categories never receive itemCondition: NewCondition (#2689).
for (const nonPhysicalCategory of [
  'vps-hosting',
  'credit-cards',
  'banks',
  'restaurants',
  'real-estate-projects',
]) {
  const nonPhysicalGroup = buildItemProductGroupNode({
    itemKey: `test:${nonPhysicalCategory}`,
    name: 'Test Non-Physical',
    brand: 'Test',
    canonicalUrl: `https://rate.vn/${nonPhysicalCategory}/test`,
    description: 'x',
    images: [],
    categorySlug: nonPhysicalCategory,
    variants: [
      {
        variantKey: 'base',
        label: 'Base',
        minPrice: 200_000,
        maxPrice: 300_000,
        sellerCount: 1,
      },
    ],
  });
  const nonPhysicalVariants = nonPhysicalGroup.hasVariant as Array<{
    offers?: Record<string, unknown>;
  }>;
  assert.equal(
    nonPhysicalVariants[0]!.offers?.availability,
    'https://schema.org/InStock'
  );
  assert.equal(
    'itemCondition' in (nonPhysicalVariants[0]!.offers ?? {}),
    false
  );
}

// The product page no longer emits the importer model key as sku (#2251)
// and wires rich Product / AggregateOffer fields (#2689).
const page = readFileSync(
  new URL('../../app/[locale]/smartphones/[slug]/page.tsx', import.meta.url),
  'utf8'
);
assert.equal(/sku:\s*product\.model_key/.test(page), false);
assert.match(page, /isPhysicalProductCategory/);
assert.match(page, /sanitizeJsonLdOffers/);
assert.match(page, /buildProductNotesItemList/);
assert.match(page, /buildVerifiedReviewJsonLdNodes/);
assert.match(page, /buildExpertAggregateRatingJsonLd/);
assert.match(page, /buildExpertReviewJsonLdNodes/);
assert.match(page, /buildProductDetailJsonLd/);
assert.match(page, /updatedAtCandidates/);
assert.match(page, /speakableSelectors/);
assert.match(page, /sameAs:\s*sameAsCandidates/);

function toNullProtoRecord<T extends Record<string, unknown>>(source: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(source)) {
    out[key] = value;
  }
  return out as T;
}

async function runItemPageGuardTests(): Promise<void> {
  // 1. Array-shaped variants, image objects, creators, and option inputs are
  //    rejected/ignored cleanly (DOS/Rate#2790).
  assert.equal(itemVariantLabel([] as never), '');
  assert.deepEqual(itemFromStats([] as never), {
    minPrice: 0,
    maxPrice: 0,
    sellerCount: 0,
  });
  assert.deepEqual(
    itemFromStats([
      ['bad'] as never,
      { min_price: 2_000_000, max_price: 2_500_000, merchant_count: 3 },
    ]),
    { minPrice: 2_000_000, maxPrice: 2_500_000, sellerCount: 3 }
  );
  assert.deepEqual(
    freshItemFromStats([[] as never, { product: [] as never, offers: [] }]),
    { minPrice: 0, maxPrice: 0, sellerCount: 0 }
  );
  assert.deepEqual(
    await freshItemGroupStats(
      [
        [] as never,
        { min_price: 1_500_000, max_price: 1_800_000, merchant_count: 2 },
      ],
      async () => [] as never
    ),
    { minPrice: 1_500_000, maxPrice: 1_800_000, sellerCount: 2 }
  );
  assert.deepEqual(
    withoutItemSiblings([[] as never, { slug: 'rival-phone' }], ['self-phone']),
    [{ slug: 'rival-phone' }]
  );
  assert.equal(resolveCanonicalPeerSlug([] as never), '');
  assert.equal(resolveCanonicalItemHref([] as never), '/smartphones');
  assert.deepEqual(
    withoutCurrentItemPeers(
      [[] as never, { slug: 'rival-phone', item_variants: [[] as never] }],
      [] as never
    ),
    [{ slug: 'rival-phone', item_variants: [[] as never] }]
  );
  assert.equal(buildPeerItemSlugMap([] as never, [[] as never]), null);
  assert.equal(isPeerItemGroupingDegraded([] as never), false);
  assert.equal(
    resolvePeerVersusHref('alpha', 'beta', [] as never, [] as never),
    '/compare/alpha-vs-beta'
  );
  assert.equal(resolvePeerCompareToken([] as never), '');
  assert.deepEqual(buildPeerCompareLink('smartphones', [[] as never]), {
    href: '/compare?cat=smartphones&slugs=',
    count: 0,
    tokens: [],
  });
  assert.deepEqual(buildCanonicalMasterHrefs([[] as never], new Map()), {});
  assert.deepEqual(canonicalizeMasterRouteHrefs([[] as never], new Map()), [
    [],
  ]);

  const arrayRejectedRoot = buildItemProductGroupNode([] as never);
  assert.equal(arrayRejectedRoot['@type'], 'Product');
  assert.equal('brand' in arrayRejectedRoot, false);
  assert.equal('variesBy' in arrayRejectedRoot, false);
  assert.equal('productGroupID' in arrayRejectedRoot, false);
  assert.equal('hasVariant' in arrayRejectedRoot, false);

  const arrayRejectedChildren = buildItemProductGroupNode({
    itemKey: 'test:array-guards',
    name: 'Array Guard Phone',
    brand: 'TestBrand',
    canonicalUrl: 'https://rate.vn/smartphones/array-guard-phone',
    description: 'desc',
    images: [
      ['bad-image'] as never,
      {
        '@type': 'ImageObject',
        contentUrl: 'https://rate.vn/hero.jpg',
        creator: ['bad-creator'] as never,
      },
    ],
    variants: [
      ['bad-variant'] as never,
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 10_000_000,
        maxPrice: 11_000_000,
        sellerCount: 2,
        images: [
          ['bad-variant-image'] as never,
          {
            '@type': 'ImageObject',
            contentUrl: 'https://rate.vn/variant.jpg',
            creator: ['bad-variant-creator'] as never,
          },
        ],
      },
    ],
    aggregateRating: ['bad-rating'] as never,
    positiveNotes: ['bad-positive'] as never,
    negativeNotes: ['bad-negative'] as never,
    review: [['bad-review'] as never],
  });
  const arrayGroupImages = arrayRejectedChildren.image as Array<
    Record<string, unknown>
  >;
  assert.equal(arrayGroupImages.length, 1);
  assert.equal(arrayGroupImages[0]!.contentUrl, 'https://rate.vn/hero.jpg');
  assert.equal('creator' in arrayGroupImages[0]!, false);
  const arrayGroupVariants = arrayRejectedChildren.hasVariant as Array<{
    image?: Array<Record<string, unknown>>;
    url?: string;
  }>;
  assert.equal(arrayGroupVariants.length, 1);
  assert.equal(
    new URL(arrayGroupVariants[0]!.url!).searchParams.get('v'),
    '256gb'
  );
  assert.equal(arrayGroupVariants[0]!.image!.length, 1);
  assert.equal(
    arrayGroupVariants[0]!.image![0]!.contentUrl,
    'https://rate.vn/variant.jpg'
  );
  assert.equal('creator' in arrayGroupVariants[0]!.image![0]!, false);
  assert.equal('aggregateRating' in arrayRejectedChildren, false);
  assert.equal('positiveNotes' in arrayRejectedChildren, false);
  assert.equal('negativeNotes' in arrayRejectedChildren, false);
  assert.equal('review' in arrayRejectedChildren, false);

  // 2. Prototype-inherited properties via Object.create(...) are ignored cleanly.
  assert.equal(
    itemVariantLabel(
      Object.create({
        variant_key: '256gb',
        variant_name: '256GB',
        storage_gb: 256,
      })
    ),
    ''
  );
  assert.deepEqual(
    itemFromStats([
      Object.create({
        min_price: 5_000_000,
        max_price: 6_000_000,
        merchant_count: 3,
      }),
    ]),
    { minPrice: 0, maxPrice: 0, sellerCount: 0 }
  );
  assert.deepEqual(
    freshItemFromStats([
      Object.create({
        product: {
          min_price: 5_000_000,
          max_price: 6_000_000,
          merchant_count: 2,
        },
        offers: [],
      }),
      {
        product: Object.create({
          min_price: 5_000_000,
          max_price: 6_000_000,
          merchant_count: 2,
        }),
        offers: [],
      },
    ]),
    { minPrice: 0, maxPrice: 0, sellerCount: 0 }
  );
  assert.deepEqual(
    await freshItemGroupStats(
      [
        Object.create({
          min_price: 5_000_000,
          max_price: 6_000_000,
          merchant_count: 2,
        }),
      ],
      async () =>
        Object.create({
          product: { min_price: 5_000_000, max_price: 6_000_000 },
          offers: [],
        })
    ),
    { minPrice: 0, maxPrice: 0, sellerCount: 0 }
  );
  assert.deepEqual(
    withoutItemSiblings([Object.create({ slug: 'proto-peer' })], ['other']),
    []
  );
  assert.equal(
    resolveCanonicalPeerSlug(
      Object.create({ slug: 'proto-slug', item_slug: 'proto-item' })
    ),
    ''
  );
  assert.deepEqual(
    resolveCanonicalItemTarget(
      Object.create({
        slug: 'proto-slug',
        categorySlug: 'tablets',
        itemSlug: 'proto-item',
        variantKey: '256gb',
        variantCount: 2,
      })
    ),
    {
      href: '/smartphones',
      categorySlug: 'smartphones',
      itemSlug: null,
      variantKey: null,
    }
  );
  assert.deepEqual(
    withoutCurrentItemPeers(
      [Object.create({ slug: 'proto-peer', item_slug: 'proto-item' })],
      Object.create({ productSlug: 'self-slug' })
    ),
    []
  );
  assert.equal(
    buildPeerItemSlugMap(
      Object.create({ slug: 'self-slug', itemSlug: 'self-item' }),
      [Object.create({ slug: 'peer-slug', item_slug: 'peer-item' })]
    ),
    null
  );
  assert.equal(
    isPeerItemGroupingDegraded(
      Object.create({
        currentItemSlug: 'self-item',
        itemModelActive: false,
        degraded: true,
      })
    ),
    false
  );
  assert.equal(
    resolvePeerVersusHref(
      'alpha',
      'beta',
      Object.create({ alpha: 'same-item', beta: 'same-item' }),
      Object.create({ degraded: true })
    ),
    '/compare/alpha-vs-beta'
  );
  assert.equal(
    resolvePeerCompareToken(
      Object.create({
        slug: 'proto-slug',
        item_slug: 'proto-item',
        variant_key: '256gb',
      })
    ),
    ''
  );
  assert.deepEqual(
    buildPeerCompareLink('smartphones', [
      Object.create({ slug: 'proto-slug', item_slug: 'proto-item' }),
    ]),
    { href: '/compare?cat=smartphones&slugs=', count: 0, tokens: [] }
  );
  assert.deepEqual(
    buildCanonicalMasterHrefs(
      [Object.create({ id: 'm1', slug: 's1', categorySlug: 'smartphones' })],
      new Map()
    ),
    {}
  );
  const protoRouteRow = Object.create({
    masterId: 'm1',
    masterSlug: 's1',
    masterRouteHref: '/smartphones/s1',
  });
  const protoLinks = new Map([
    [
      'm1',
      {
        item: { slug: 'item-1' },
        variants: [{ id: 'm1', slug: 's1', variant_key: 'standard' }],
      },
    ],
  ]);
  assert.equal(
    canonicalizeMasterRouteHrefs([protoRouteRow], protoLinks)[0],
    protoRouteRow
  );

  const protoOptionsBase = {
    categorySlug: 'smartphones',
    category: 'Inherited Category',
    isPhysicalProduct: true,
    aggregateRating: { '@type': 'AggregateRating', ratingValue: 4.9 },
    positiveNotes: buildProductNotesItemList(['Inherited pro']),
    negativeNotes: buildProductNotesItemList(['Inherited con']),
    review: buildVerifiedReviewJsonLdNodes([
      {
        include_in_rating: true,
        verdict: 'authentic',
        author_name: 'Proto Reviewer',
        rating_star: 5,
        comment: 'Inherited review',
        created_at: '2026-11-05T10:00:00Z',
      },
    ]),
  };
  const protoInput = Object.assign(Object.create(protoOptionsBase), {
    itemKey: 'test:proto',
    name: 'Proto Phone',
    brand: 'TestBrand',
    canonicalUrl: 'https://rate.vn/smartphones/proto-phone',
    description: 'desc',
    images: [
      Object.create({
        '@type': 'ImageObject',
        contentUrl: 'https://rate.vn/proto-only-image.jpg',
      }),
      Object.assign(
        Object.create({
          creator: { '@type': 'Person', name: 'Inherited Creator' },
        }),
        {
          '@type': 'ImageObject',
          contentUrl: 'https://rate.vn/own-image-inherited-creator.jpg',
        }
      ),
      {
        '@type': 'ImageObject',
        contentUrl: 'https://rate.vn/own-image-proto-creator.jpg',
        creator: Object.create({ '@type': 'Person', name: 'Proto Creator' }),
      },
    ],
    variants: [
      Object.create({
        variantKey: '128gb',
        label: '128GB',
        minPrice: 9_000_000,
        maxPrice: 10_000_000,
        sellerCount: 4,
      }),
      Object.assign(Object.create({ variantKey: '256gb', label: '256GB' }), {
        minPrice: 10_000_000,
      }),
      Object.assign(
        Object.create({
          maxPrice: 99_000_000,
          sellerCount: 50,
          images: ['https://rate.vn/proto-variant-img.jpg'],
        }),
        {
          variantKey: '512gb',
          label: '512GB',
          minPrice: 15_000_000,
        }
      ),
    ],
  });
  const protoGroup = buildItemProductGroupNode(protoInput);
  assert.equal('category' in protoGroup, false);
  assert.equal('aggregateRating' in protoGroup, false);
  assert.equal('positiveNotes' in protoGroup, false);
  assert.equal('negativeNotes' in protoGroup, false);
  assert.equal('review' in protoGroup, false);
  const protoImages = protoGroup.image as Array<Record<string, unknown>>;
  assert.equal(protoImages.length, 2);
  assert.equal(
    protoImages[0]!.contentUrl,
    'https://rate.vn/own-image-inherited-creator.jpg'
  );
  assert.equal('creator' in protoImages[0]!, false);
  assert.equal(
    protoImages[1]!.contentUrl,
    'https://rate.vn/own-image-proto-creator.jpg'
  );
  assert.equal('creator' in protoImages[1]!, false);
  const protoVariants = protoGroup.hasVariant as Array<{
    sku: string;
    url: string;
    image?: Array<Record<string, unknown>>;
    offers: Record<string, unknown>;
  }>;
  assert.equal(protoVariants.length, 1);
  assert.equal(protoVariants[0]!.sku, 'test:proto:512gb');
  assert.equal(
    protoVariants[0]!.url,
    'https://rate.vn/smartphones/proto-phone?v=512gb'
  );
  assert.equal(protoVariants[0]!.offers.lowPrice, 15_000_000);
  assert.equal(protoVariants[0]!.offers.highPrice, 15_000_000);
  assert.equal(protoVariants[0]!.offers.offerCount, 1);
  assert.equal('itemCondition' in protoVariants[0]!.offers, false);
  assert.equal(protoVariants[0]!.image!.length, 2);

  // Dangerous keys in ImageObject / creator are never copied.
  const pollutedImage = JSON.parse(
    '{"@type":"ImageObject","contentUrl":"https://rate.vn/safe.jpg","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","creator":{"@type":"Person","name":"Safe","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad"}}'
  ) as Record<string, unknown>;
  const safeFromPolluted = buildItemProductGroupNode({
    itemKey: 'test:polluted',
    name: 'Safe Phone',
    brand: 'SafeBrand',
    canonicalUrl: 'https://rate.vn/smartphones/safe-phone',
    description: 'desc',
    images: [pollutedImage],
    variants: [
      {
        variantKey: '128gb',
        label: '128GB',
        minPrice: 8_000_000,
        maxPrice: 9_000_000,
        sellerCount: 1,
      },
    ],
  });
  const safeImg = (
    safeFromPolluted.image as Array<Record<string, unknown>>
  )[0]!;
  assert.equal(
    Object.prototype.hasOwnProperty.call(safeImg, '__proto__'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(safeImg, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(safeImg, 'prototype'),
    false
  );
  const safeCreator = safeImg.creator as Record<string, unknown>;
  assert.equal(
    Object.prototype.hasOwnProperty.call(safeCreator, '__proto__'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(safeCreator, 'constructor'),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(safeCreator, 'prototype'),
    false
  );
  assert.equal(safeCreator.name, 'Safe');

  // 3. Valid Object.create(null) records produce identical canonical URLs,
  //    stats, labels, and ProductGroup JSON-LD.
  const plainVariant = {
    variant_key: '1024gb',
    variant_name: null,
    storage_gb: 1024,
  };
  assert.equal(
    itemVariantLabel(toNullProtoRecord(plainVariant)),
    itemVariantLabel(plainVariant)
  );

  const plainStatsRows = [
    { min_price: 11_000_000, max_price: 13_000_000, merchant_count: 4 },
    { min_price: 14_000_000, max_price: 16_000_000, merchant_count: 2 },
  ];
  assert.deepEqual(
    itemFromStats(plainStatsRows.map(toNullProtoRecord)),
    itemFromStats(plainStatsRows)
  );
  const plainFreshInputs = plainStatsRows.map((row) => ({
    product: row,
    offers: [],
  }));
  assert.deepEqual(
    freshItemFromStats(
      plainFreshInputs.map((entry) =>
        toNullProtoRecord({
          product: toNullProtoRecord(entry.product),
          offers: entry.offers,
        })
      )
    ),
    freshItemFromStats(plainFreshInputs)
  );
  assert.deepEqual(
    await freshItemGroupStats(
      plainStatsRows.map(toNullProtoRecord),
      async (v) =>
        toNullProtoRecord({
          product: v as unknown as {
            min_price?: unknown;
            max_price?: unknown;
            merchant_count?: unknown;
          },
          offers: [],
        })
    ),
    await freshItemGroupStats(plainStatsRows, async (v) => ({
      product: v as unknown as {
        min_price?: unknown;
        max_price?: unknown;
        merchant_count?: unknown;
      },
      offers: [],
    }))
  );

  const plainHrefInput = {
    slug: 'apple-iphone-17-256gb',
    categorySlug: 'smartphones',
    itemSlug: 'apple-iphone-17',
    itemCategorySlug: 'smartphones',
    variantKey: '256gb',
    variantCount: 2,
  };
  assert.deepEqual(
    resolveCanonicalItemTarget(toNullProtoRecord(plainHrefInput)),
    resolveCanonicalItemTarget(plainHrefInput)
  );
  assert.equal(
    resolveCanonicalItemHref(toNullProtoRecord(plainHrefInput)),
    resolveCanonicalItemHref(plainHrefInput)
  );
  assert.equal(
    resolveCanonicalPeerSlug(
      toNullProtoRecord({
        slug: 'apple-iphone-17-256gb',
        item_slug: 'apple-iphone-17',
      })
    ),
    resolveCanonicalPeerSlug({
      slug: 'apple-iphone-17-256gb',
      item_slug: 'apple-iphone-17',
    })
  );
  const plainCompareRow = {
    id: 'v-256',
    slug: 'apple-iphone-17-256gb',
    item_slug: 'apple-iphone-17',
    variant_key: '256gb',
    item_variants: [
      toNullProtoRecord({ id: 'v-128', variant_key: '128gb' }),
      toNullProtoRecord({ id: 'v-256', variant_key: '256gb' }),
    ],
  };
  assert.equal(
    resolvePeerCompareToken(toNullProtoRecord(plainCompareRow)),
    resolvePeerCompareToken(plainCompareRow)
  );
  assert.deepEqual(
    buildPeerCompareLink('smartphones', [toNullProtoRecord(plainCompareRow)]),
    buildPeerCompareLink('smartphones', [plainCompareRow])
  );
  const nullProtoSlugMap = toNullProtoRecord({
    'a-128gb': 'item-a',
    'b-256gb': 'item-b',
  });
  assert.equal(
    resolvePeerVersusHref(
      'a-128gb',
      'b-256gb',
      nullProtoSlugMap,
      toNullProtoRecord({ degraded: false })
    ),
    '/compare/item-a-vs-item-b'
  );

  const plainGroupInput = {
    itemKey: 'apple:iphone-17',
    name: 'Apple iPhone 17',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-17',
    description: 'Flagship phone',
    categorySlug: 'smartphones',
    category: 'Smartphones',
    images: [
      {
        '@type': 'ImageObject',
        contentUrl: 'https://rate.vn/img/devices/iphone-17.jpg',
        creator: { '@type': 'Person', name: 'Studio Author' },
        license: 'https://creativecommons.org/licenses/by-sa/4.0/',
      },
    ],
    variants: [
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 24_990_000,
        maxPrice: 26_990_000,
        sellerCount: 4,
      },
    ],
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: 4.8,
      reviewCount: 12,
    },
  };
  const nullProtoGroupInput = toNullProtoRecord({
    ...plainGroupInput,
    images: [
      toNullProtoRecord({
        '@type': 'ImageObject',
        contentUrl: 'https://rate.vn/img/devices/iphone-17.jpg',
        creator: toNullProtoRecord({
          '@type': 'Person',
          name: 'Studio Author',
        }),
        license: 'https://creativecommons.org/licenses/by-sa/4.0/',
      }),
    ],
    variants: [toNullProtoRecord(plainGroupInput.variants[0]!)],
    aggregateRating: toNullProtoRecord(plainGroupInput.aggregateRating),
  });
  assert.deepEqual(
    buildItemProductGroupNode(nullProtoGroupInput),
    buildItemProductGroupNode(plainGroupInput)
  );
  const throwingCategoryInput = {
    ...plainGroupInput,
  } as Record<string, unknown>;
  Object.defineProperty(throwingCategoryInput, 'category', {
    enumerable: true,
    get() {
      throw new Error('boom-category');
    },
  });
  assert.equal(
    'category' in buildItemProductGroupNode(throwingCategoryInput as never),
    false
  );

  // 4. DOS/Rate#3870: Buyer-primary precedence vs strict 5-star expert fallback
  //    across ProductGroup, Product, Service, Place, and Organization JSON-LD.
  const expertCitations = [
    {
      sourceName: 'GSMArena',
      normalizedScore5: 4.4,
      normalizedScore10: 8.8,
      testedVariantNote: 'Global 256GB review unit.',
      publishedAt: '2026-10-20T00:00:00Z',
    },
    {
      sourceName: 'Notebookcheck',
      normalizedScore5: 4.1,
      normalizedScore10: 8.2,
      testedVariantNote: 'Excellent display brightness and thermals.',
      publishedAt: '2026-10-18T00:00:00Z',
    },
  ];
  const expertReviewsFromCitations = buildExpertReviewJsonLdNodes(
    expertCitations,
    'Editorial overview fallback.',
    8.5
  );
  const expertAggFromCitations = buildExpertAggregateRatingJsonLd(
    8.5,
    expertCitations.length
  );
  assert.deepEqual(expertAggFromCitations, {
    '@type': 'AggregateRating',
    ratingValue: 4.3,
    reviewCount: 2,
    bestRating: 5,
    worstRating: 1,
  });

  // 4a. ProductGroup with 0 buyer reviews falls back to 5-star expert aggregateRating & Organization reviews.
  const expertFallbackGroup = buildItemProductGroupNode({
    itemKey: 'sony:xperia-1-vii',
    name: 'Sony Xperia 1 VII',
    brand: 'Sony',
    canonicalUrl: 'https://rate.vn/smartphones/sony-xperia-1-vii',
    description: 'Camera flagship',
    images: [],
    categorySlug: 'smartphones',
    variants: [
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 28_990_000,
        maxPrice: 29_990_000,
        sellerCount: 2,
      },
    ],
    aggregateRating: expertAggFromCitations,
    review: expertReviewsFromCitations,
  });
  const expertGroupGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/smartphones/sony-xperia-1-vii',
    locale: 'vi',
    name: 'Sony Xperia 1 VII',
    entityNode: expertFallbackGroup,
  });
  const expertGroupEntity = expertGroupGraph['@graph'].find(
    (node) => (node as Record<string, unknown>)['@type'] === 'ProductGroup'
  ) as Record<string, unknown>;
  assert.deepEqual(expertGroupEntity.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.3,
    reviewCount: 2,
    bestRating: 5,
    worstRating: 1,
  });
  const expertGroupReviews = expertGroupEntity.review as Array<{
    author: { '@type': string; name: string };
    reviewRating: {
      ratingValue: number;
      bestRating: number;
      worstRating: number;
    };
  }>;
  assert.equal(expertGroupReviews.length, 2);
  assert.equal(expertGroupReviews[0]!.author['@type'], 'Organization');
  assert.equal(expertGroupReviews[0]!.author.name, 'GSMArena');
  assert.equal(expertGroupReviews[0]!.reviewRating.bestRating, 5);
  assert.equal(expertGroupReviews[0]!.reviewRating.worstRating, 1);

  // 4b. Buyer-primary precedence: when buyer reviews exist, buyer rating + Person reviews stay primary.
  const buyerReviews = buildVerifiedReviewJsonLdNodes([
    {
      include_in_rating: true,
      verdict: 'authentic',
      author_name: 'Minh Nguyen',
      rating_star: 5,
      comment: 'Verified buyer review takes precedence over expert fallback.',
      created_at: '2026-11-01T00:00:00Z',
    },
  ]);
  const buyerPrimaryGroup = buildItemProductGroupNode({
    itemKey: 'apple:iphone-17-pro',
    name: 'Apple iPhone 17 Pro',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-17-pro',
    description: 'Flagship',
    images: [],
    categorySlug: 'smartphones',
    variants: [
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 29_990_000,
        maxPrice: 31_990_000,
        sellerCount: 3,
      },
    ],
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: 4.9,
      reviewCount: 15,
      bestRating: 5,
      worstRating: 1,
    },
    review: buyerReviews,
  });
  const buyerPrimaryGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-17-pro',
    locale: 'vi',
    name: 'Apple iPhone 17 Pro',
    entityNode: buyerPrimaryGroup,
  });
  const buyerPrimaryEntity = buyerPrimaryGraph['@graph'].find(
    (node) => (node as Record<string, unknown>)['@type'] === 'ProductGroup'
  ) as Record<string, unknown>;
  assert.deepEqual(buyerPrimaryEntity.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.9,
    reviewCount: 15,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(
    (
      (buyerPrimaryEntity.review as Array<Record<string, unknown>>)[0]!
        .author as Record<string, unknown>
    )['@type'],
    'Person'
  );

  // 4c. Summary-only expert fallback on Place, Organization, and Service branches.
  const summaryOnlyReviews = buildExpertReviewJsonLdNodes(
    [],
    'Consistent fiber uptime and transparent billing.',
    8.4
  );
  const summaryOnlyAgg = buildExpertAggregateRatingJsonLd(
    8.4,
    summaryOnlyReviews.length
  );
  assert.deepEqual(summaryOnlyAgg, {
    '@type': 'AggregateRating',
    ratingValue: 4.2,
    reviewCount: 1,
    bestRating: 5,
    worstRating: 1,
  });

  const expertPlaceNode = buildPlaceStructuredData({
    name: 'Test Expert Cafe',
    categorySlug: 'cafes',
    canonicalUrl: 'https://rate.vn/cafes/test-expert-cafe',
    ratingValue: summaryOnlyAgg!.ratingValue,
    ratingCount: summaryOnlyAgg!.reviewCount,
    review: summaryOnlyReviews,
  });
  const expertPlaceGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/cafes/test-expert-cafe',
    locale: 'vi',
    name: 'Test Expert Cafe',
    entityNode: expertPlaceNode,
  });
  const expertPlaceEntity = expertPlaceGraph['@graph'].find(
    (node) => (node as Record<string, unknown>)['@type'] === 'CafeOrCoffeeShop'
  ) as Record<string, unknown>;
  assert.deepEqual(expertPlaceEntity.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.2,
    ratingCount: 1,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(
    (
      (expertPlaceEntity.review as Array<Record<string, unknown>>)[0]!
        .author as Record<string, unknown>
    ).name,
    'Rate'
  );

  const expertServiceGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/vps-hosting/test-expert-vps',
    locale: 'vi',
    name: 'Test Expert VPS',
    entityNode: {
      '@type': 'Service',
      name: 'Test Expert VPS',
      url: 'https://rate.vn/vps-hosting/test-expert-vps',
      aggregateRating: summaryOnlyAgg,
      review: summaryOnlyReviews,
    },
  });
  const expertServiceEntity = expertServiceGraph['@graph'].find(
    (node) => (node as Record<string, unknown>)['@type'] === 'Service'
  ) as Record<string, unknown>;
  assert.deepEqual(expertServiceEntity.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.2,
    reviewCount: 1,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(
    (
      (expertServiceEntity.review as Array<Record<string, unknown>>)[0]!
        .author as Record<string, unknown>
    )['@type'],
    'Organization'
  );

  const expertOrgNode = buildOrganizationStructuredData({
    name: 'Test Expert Bank',
    canonicalUrl: 'https://rate.vn/banks/test-expert-bank',
    schemaType: 'BankOrCreditUnion',
    ratingValue: summaryOnlyAgg!.ratingValue,
    ratingCount: summaryOnlyAgg!.reviewCount,
    review: summaryOnlyReviews,
  });
  const expertOrgGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/banks/test-expert-bank',
    locale: 'vi',
    name: 'Test Expert Bank',
    entityNode: expertOrgNode,
  });
  const expertOrgEntity = expertOrgGraph['@graph'].find(
    (node) => (node as Record<string, unknown>)['@type'] === 'BankOrCreditUnion'
  ) as Record<string, unknown>;
  assert.deepEqual(expertOrgEntity.aggregateRating, {
    '@type': 'AggregateRating',
    ratingValue: 4.2,
    ratingCount: 1,
    bestRating: 5,
    worstRating: 1,
  });
  assert.equal(
    (
      (expertOrgEntity.review as Array<Record<string, unknown>>)[0]!
        .author as Record<string, unknown>
    )['@type'],
    'Organization'
  );

  // 4d. 0-buyer + 0-expert items omit both aggregateRating and review completely.
  const unreviewedGroup = buildItemProductGroupNode({
    itemKey: 'brand:unreviewed',
    name: 'Unreviewed Phone',
    brand: 'Brand',
    canonicalUrl: 'https://rate.vn/smartphones/unreviewed-phone',
    description: 'No reviews yet',
    images: [],
    categorySlug: 'smartphones',
    variants: [
      {
        variantKey: '128gb',
        label: '128GB',
        minPrice: 5_000_000,
        maxPrice: 5_500_000,
        sellerCount: 1,
      },
    ],
    aggregateRating: buildExpertAggregateRatingJsonLd(null, 0) ?? null,
    review: buildExpertReviewJsonLdNodes([], null, null),
  });
  const unreviewedGraph = buildProductDetailJsonLd({
    canonicalUrl: 'https://rate.vn/smartphones/unreviewed-phone',
    locale: 'vi',
    name: 'Unreviewed Phone',
    entityNode: unreviewedGroup,
  });
  const unreviewedEntity = unreviewedGraph['@graph'].find(
    (node) => (node as Record<string, unknown>)['@type'] === 'ProductGroup'
  ) as Record<string, unknown>;
  assert.equal('aggregateRating' in unreviewedEntity, false);
  assert.equal('review' in unreviewedEntity, false);
  const serializedUnreviewed = serializeJsonLd(unreviewedGraph);
  assert.equal(serializedUnreviewed.includes('AggregateRating'), false);
  assert.equal(serializedUnreviewed.includes('"bestRating":10'), false);

  // 5. DOS/Rate#4624: PDV @graph links BreadcrumbList @id "<canonical>#breadcrumb"
  //    from WebPage.breadcrumb across Product, Restaurant (Place), and BankOrCreditUnion.
  for (const sample of [
    {
      canonicalUrl: 'https://rate.vn/smartphones/iphone-16-pro',
      name: 'iPhone 16 Pro',
      entityNode: {
        '@type': 'Product',
        name: 'iPhone 16 Pro',
        url: 'https://rate.vn/smartphones/iphone-16-pro',
      },
    },
    {
      canonicalUrl: 'https://rate.vn/restaurants/pho-thin-lo-duc',
      name: 'Pho Thin Lo Duc',
      entityNode: buildPlaceStructuredData({
        name: 'Pho Thin Lo Duc',
        categorySlug: 'restaurants',
        canonicalUrl: 'https://rate.vn/restaurants/pho-thin-lo-duc',
        ratingValue: 4.5,
        ratingCount: 12,
      }),
    },
    {
      canonicalUrl: 'https://rate.vn/banks/vietcombank',
      name: 'Vietcombank',
      entityNode: buildOrganizationStructuredData({
        name: 'Vietcombank',
        canonicalUrl: 'https://rate.vn/banks/vietcombank',
        schemaType: 'BankOrCreditUnion',
        ratingValue: 4.1,
        ratingCount: 8,
      }),
    },
  ]) {
    const graphDoc = buildProductDetailJsonLd({
      canonicalUrl: sample.canonicalUrl,
      locale: 'vi',
      name: sample.name,
      breadcrumbs: [
        { name: 'Trang chu', item: 'https://rate.vn' },
        { name: sample.name, item: sample.canonicalUrl },
      ],
      entityNode: sample.entityNode,
    });
    const breadcrumbNode = graphDoc['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === 'BreadcrumbList'
    ) as Record<string, unknown> | undefined;
    const webPageNode = graphDoc['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === 'WebPage'
    ) as Record<string, unknown> | undefined;
    assert.ok(breadcrumbNode, `${sample.canonicalUrl}: BreadcrumbList missing`);
    assert.equal(
      breadcrumbNode!['@id'],
      `${sample.canonicalUrl}#breadcrumb`,
      `${sample.canonicalUrl}: BreadcrumbList @id must match <canonical>#breadcrumb`
    );
    assert.ok(webPageNode, `${sample.canonicalUrl}: WebPage missing`);
    assert.deepEqual(
      webPageNode!.breadcrumb,
      { '@id': `${sample.canonicalUrl}#breadcrumb` },
      `${sample.canonicalUrl}: WebPage.breadcrumb must reference <canonical>#breadcrumb`
    );
  }
  // 6. DOS/Rate#4939: ProductGroup.hasVariant[].offers.priceValidUntil parity
  //    and zero top-level positiveNotes/negativeNotes on non-Product entities.
  const futureGroupValidUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const futureVariantValidUntil = new Date(
    Date.now() + 20 * 24 * 60 * 60 * 1000
  )
    .toISOString()
    .slice(0, 10);
  const pricedGroupWithValidity = buildItemProductGroupNode({
    itemKey: 'apple:iphone-17-pro',
    name: 'Apple iPhone 17 Pro',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-17-pro',
    description: 'Flagship smartphone',
    images: ['https://rate.vn/img/iphone-17-pro.webp'],
    categorySlug: 'smartphones',
    priceValidUntil: `  ${futureGroupValidUntil}  `,
    positiveNotes: buildProductNotesItemList(['Bright LTPO display']),
    negativeNotes: buildProductNotesItemList(['High launch price']),
    variants: [
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 28_990_000,
        maxPrice: 30_490_000,
        sellerCount: 4,
      },
      {
        variantKey: '512gb',
        label: '512GB',
        minPrice: 34_990_000,
        maxPrice: 36_490_000,
        sellerCount: 3,
        priceValidUntil: futureVariantValidUntil,
      },
      {
        variantKey: '1tb',
        label: '1TB',
        minPrice: 40_990_000,
        maxPrice: 42_990_000,
        sellerCount: 2,
        priceValidUntil: '2026-02-31',
      },
    ],
  });
  assert.equal(pricedGroupWithValidity['@type'], 'ProductGroup');
  assert.ok(pricedGroupWithValidity.positiveNotes);
  assert.ok(pricedGroupWithValidity.negativeNotes);
  const pricedVariantsWithValidity =
    pricedGroupWithValidity.hasVariant as Array<{
      offers: Record<string, unknown>;
    }>;
  assert.equal(pricedVariantsWithValidity.length, 3);
  assert.equal(
    pricedVariantsWithValidity[0]!.offers.priceValidUntil,
    futureGroupValidUntil
  );
  assert.equal(
    pricedVariantsWithValidity[1]!.offers.priceValidUntil,
    futureVariantValidUntil
  );
  // Invalid per-variant calendar date falls back to validated group-level priceValidUntil.
  assert.equal(
    pricedVariantsWithValidity[2]!.offers.priceValidUntil,
    futureGroupValidUntil
  );

  // Invalid, past, far-future, control-char, lone-surrogate, inherited, and throwing priceValidUntil are omitted.
  for (const badValidUntil of [
    '',
    '   ',
    '2026/12/31',
    '2026-12-31T00:00:00Z',
    '2026-02-31',
    '2024-01-01',
    '2099-01-01',
    `\u0000${futureGroupValidUntil}`,
    `${futureGroupValidUntil}\uD800`,
    null,
    12345,
  ]) {
    const invalidDateGroup = buildItemProductGroupNode({
      itemKey: 'test:bad-date',
      name: 'Test Bad Date',
      brand: 'Test',
      canonicalUrl: 'https://rate.vn/smartphones/test-bad-date',
      description: 'desc',
      images: [],
      categorySlug: 'smartphones',
      priceValidUntil: badValidUntil as never,
      variants: [
        {
          variantKey: '128gb',
          label: '128GB',
          minPrice: 5_000_000,
          maxPrice: 5_500_000,
          sellerCount: 1,
        },
      ],
    });
    const invalidDateVariants = invalidDateGroup.hasVariant as Array<{
      offers: Record<string, unknown>;
    }>;
    assert.equal('priceValidUntil' in invalidDateVariants[0]!.offers, false);
  }

  const inheritedValidUntilInput = Object.assign(
    Object.create({ priceValidUntil: futureGroupValidUntil }),
    {
      itemKey: 'test:inherited-date',
      name: 'Test Inherited Date',
      brand: 'Test',
      canonicalUrl: 'https://rate.vn/smartphones/test-inherited-date',
      description: 'desc',
      images: [],
      categorySlug: 'smartphones',
      variants: [
        {
          variantKey: '128gb',
          label: '128GB',
          minPrice: 5_000_000,
          maxPrice: 5_500_000,
          sellerCount: 1,
        },
      ],
    }
  );
  const inheritedDateVariants = buildItemProductGroupNode(
    inheritedValidUntilInput as never
  ).hasVariant as Array<{ offers: Record<string, unknown> }>;
  assert.equal('priceValidUntil' in inheritedDateVariants[0]!.offers, false);

  // Null-prototype input preserves valid priceValidUntil cleanly.
  const nullProtoValidUntilGroup = buildItemProductGroupNode(
    toNullProtoRecord({
      itemKey: 'test:null-proto-date',
      name: 'Null Proto Phone',
      brand: 'Test',
      canonicalUrl: 'https://rate.vn/smartphones/null-proto-phone',
      description: 'desc',
      images: [],
      categorySlug: 'smartphones',
      priceValidUntil: futureGroupValidUntil,
      variants: [
        toNullProtoRecord({
          variantKey: '256gb',
          label: '256GB',
          minPrice: 10_000_000,
          maxPrice: 11_000_000,
          sellerCount: 2,
        }),
      ],
    }) as never
  );
  assert.equal(
    (
      nullProtoValidUntilGroup.hasVariant as Array<{
        offers: Record<string, unknown>;
      }>
    )[0]!.offers.priceValidUntil,
    futureGroupValidUntil
  );

  // Unpriced Product fallback never leaks priceValidUntil without offers.
  const unpricedWithValidUntil = buildItemProductGroupNode({
    itemKey: 'test:unpriced-valid-until',
    name: 'Unpriced Item',
    brand: 'Test',
    canonicalUrl: 'https://rate.vn/smartphones/unpriced-item',
    description: 'desc',
    images: [],
    priceValidUntil: futureGroupValidUntil,
    variants: [],
  });
  assert.equal(unpricedWithValidUntil['@type'], 'Product');
  assert.equal('priceValidUntil' in unpricedWithValidUntil, false);
  assert.equal('offers' in unpricedWithValidUntil, false);
}

void runItemPageGuardTests()
  .then(() => {
    console.log('✅ product-jsonld passed');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
