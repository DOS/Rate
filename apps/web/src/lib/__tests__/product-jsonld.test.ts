import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildItemProductGroupNode } from '../item-page';
import { buildOgTruthCardImage, productJsonLdImagesOrCard } from '../seo';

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

// The group and its sizes carry the image.
const group = buildItemProductGroupNode({
  itemKey: 'casper:jc-09iu36',
  name: 'Casper JC-09IU36',
  brand: 'Casper',
  canonicalUrl: 'https://rate.vn/air-conditioners/casper-jc-09iu36',
  description: 'x',
  images: productJsonLdImagesOrCard([], card),
  variants: [
    {
      variantKey: '1hp',
      label: '1 HP',
      minPrice: 5,
      maxPrice: 6,
      sellerCount: 2,
    },
  ],
});
assert.deepEqual(group.image, [card]);
const variants = group.hasVariant as Record<string, unknown>[];
assert.deepEqual(variants[0]!.image, [card]);

// The product page no longer emits the importer model key as sku (#2251).
const page = readFileSync(
  new URL('../../app/[locale]/smartphones/[slug]/page.tsx', import.meta.url),
  'utf8'
);
assert.equal(/sku:\s*product\.model_key/.test(page), false);

console.log('product jsonld: ok');
