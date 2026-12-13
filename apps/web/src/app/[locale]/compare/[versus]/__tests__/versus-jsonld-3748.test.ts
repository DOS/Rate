import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildVersusItemListSchema } from '../page';

describe('Compare Versus JSON-LD typed ListItem.item nodes (DOS/Rate#3748)', () => {
  it('emits Product ListItem.item nodes with canonical cookie-only URLs and 5-star ratings', () => {
    const schema = buildVersusItemListSchema(
      'iPhone 16 Pro Max',
      'Samsung Galaxy S24 Ultra',
      [
        {
          name: 'iPhone 16 Pro Max',
          brand: 'Apple',
          userScore5: 4.85,
          authenticReviewCount: 34,
          product: {
            slug: 'iphone-16-pro-max-256gb',
            item_slug: 'iphone-16-pro-max',
            name: 'iPhone 16 Pro Max',
            model: 'iPhone 16 Pro Max',
            entity_type: 'product',
            brand: 'Apple',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            specifications: {},
            thumbnail: 'https://cdn.example.com/iphone-16-pro-max.webp',
          },
        },
        {
          name: 'Samsung Galaxy S24 Ultra',
          brand: 'Samsung',
          userScore5: 4.72,
          authenticReviewCount: 0,
          product: {
            slug: 'samsung-galaxy-s24-ultra-256gb',
            item_slug: 'samsung-galaxy-s24-ultra',
            name: 'Samsung Galaxy S24 Ultra',
            model: 'SM-S928B',
            entity_type: 'product',
            brand: 'Samsung',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            specifications: {},
          },
        },
      ]
    );

    assert.equal(schema['@type'], 'ItemList');
    assert.equal(schema.numberOfItems, 2);
    assert.equal(schema.itemListElement.length, 2);

    const [first, second] = schema.itemListElement;
    assert.equal(first!.position, 1);
    assert.equal(first!.url, 'https://rate.vn/smartphones/iphone-16-pro-max');
    assert.deepEqual(first!.item, {
      '@type': 'Product',
      name: 'iPhone 16 Pro Max',
      url: 'https://rate.vn/smartphones/iphone-16-pro-max',
      brand: { '@type': 'Brand', name: 'Apple' },
      image: 'https://cdn.example.com/iphone-16-pro-max.webp',
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: 4.85,
        reviewCount: 34,
        bestRating: 5,
        worstRating: 1,
      },
    });

    assert.equal(second!.position, 2);
    assert.equal(
      second!.url,
      'https://rate.vn/smartphones/samsung-galaxy-s24-ultra'
    );
    assert.deepEqual(second!.item, {
      '@type': 'Product',
      name: 'Samsung Galaxy S24 Ultra',
      url: 'https://rate.vn/smartphones/samsung-galaxy-s24-ultra',
      brand: { '@type': 'Brand', name: 'Samsung' },
    });
  });

  it('emits LocalBusiness, Service, and Organization typed item nodes matching entity_type', () => {
    const placeSchema = buildVersusItemListSchema(
      'Phở 10 Lý Quốc Sư',
      'Phở Thìn Bờ Hồ',
      [
        {
          name: 'Phở 10 Lý Quốc Sư',
          userScore5: 4.6,
          authenticReviewCount: 19,
          product: {
            slug: 'pho-10-ly-quoc-su',
            name: 'Phở 10 Lý Quốc Sư',
            model: 'Phở 10',
            entity_type: 'place',
            brand: 'Independent',
            category_id: null,
            metadata: { category_slug: 'restaurants' },
            specifications: {},
          },
        },
        {
          name: 'Phở Thìn Bờ Hồ',
          userScore5: 9.2,
          authenticReviewCount: 12,
          product: {
            slug: 'pho-thin-bo-ho',
            name: 'Phở Thìn Bờ Hồ',
            model: 'Phở Thìn',
            entity_type: 'place',
            brand: 'Independent',
            category_id: null,
            metadata: { category_slug: 'restaurants' },
            specifications: {},
          },
        },
      ]
    );
    assert.equal(
      placeSchema.itemListElement[0]!.item['@type'],
      'LocalBusiness'
    );
    assert.equal(placeSchema.itemListElement[0]!.item.brand, undefined);
    assert.deepEqual(placeSchema.itemListElement[0]!.item.aggregateRating, {
      '@type': 'AggregateRating',
      ratingValue: 4.6,
      reviewCount: 19,
      bestRating: 5,
      worstRating: 1,
    });
    // Rejects invalid 10-scale ratingValue (> 5)
    assert.equal(
      placeSchema.itemListElement[1]!.item.aggregateRating,
      undefined
    );

    const orgAndServiceSchema = buildVersusItemListSchema(
      'Vietcombank',
      'FPT Fiber',
      [
        {
          name: 'Vietcombank',
          product: {
            slug: 'vietcombank',
            name: 'Vietcombank',
            model: 'Vietcombank',
            entity_type: 'organization',
            brand: 'Vietcombank',
            category_id: null,
            metadata: { category_slug: 'banks' },
            specifications: {},
          },
        },
        {
          name: 'FPT Fiber',
          product: {
            slug: 'fpt-fiber',
            name: 'FPT Fiber',
            model: 'FPT Fiber',
            entity_type: 'service',
            brand: 'FPT Telecom',
            category_id: null,
            metadata: { category_slug: 'internet-telecom' },
            specifications: {},
          },
        },
      ]
    );
    assert.equal(
      orgAndServiceSchema.itemListElement[0]!.item['@type'],
      'Organization'
    );
    assert.equal(
      orgAndServiceSchema.itemListElement[0]!.url,
      'https://rate.vn/banks/vietcombank'
    );
    assert.equal(
      orgAndServiceSchema.itemListElement[1]!.item['@type'],
      'Service'
    );
    assert.equal(
      orgAndServiceSchema.itemListElement[1]!.url,
      'https://rate.vn/internet-telecom/fpt-fiber'
    );
    for (const el of orgAndServiceSchema.itemListElement) {
      assert.equal(/\/(?:en|cs)\//.test(el.url), false);
      assert.equal(/\/(?:en|cs)\//.test(el.item.url), false);
    }
  });
});
