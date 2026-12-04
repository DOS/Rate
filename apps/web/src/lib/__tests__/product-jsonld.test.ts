import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildItemProductGroupNode } from '../item-page';
import {
  buildOgTruthCardImage,
  buildProductNotesItemList,
  buildVerifiedReviewJsonLdNodes,
  productJsonLdImagesOrCard,
} from '../seo';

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

console.log('product jsonld: ok');
