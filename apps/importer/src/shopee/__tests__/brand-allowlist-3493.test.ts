/**
 * DOS/Rate#3493: five drafts carried the fallback brand "Khác" (key `khac:...`) because the
 * normalizer did not list Sakura, Naruko, Roler or Mijia. A `khac:` product can never match a
 * sourced seed, so it never publishes. These tests pin the brand and the key a crawl produces
 * for the five Production titles, the two mixed masters splitting by model, and the guards
 * that keep the new entries from relabelling unrelated products.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function product(title: string, categorySlug: string, platform = 'tiki'): ShopeeProduct {
  return {
    platform,
    itemId: '3493-item',
    shopId: '3493-shop',
    url: 'https://example.vn/3493',
    title,
    priceMin: 1_000_000,
    priceMax: 1_000_000,
    currency: 'VND',
    historicalSold: 0,
    images: [],
    ratingStar: 0,
    ratingCount: 0,
    models: [],
    attributes: [],
    shop: { shopId: '3493-shop', name: 'Shop', isMall: false },
    reviews: [],
    categorySlug,
  } as ShopeeProduct;
}

const normalizer = new ProductNormalizer();
const run = (title: string, categorySlug: string, platform?: string) =>
  normalizer.normalize(product(title, categorySlug, platform));

const FIVE_DRAFTS: ReadonlyArray<{
  title: string;
  categorySlug: string;
  platform: string;
  brand: string;
  slug: string;
}> = [
  {
    title: 'Kem Chống Nắng Sakura Physical Daily Defense SPF 50 PA 60g',
    categorySlug: 'cosmetics',
    platform: 'tiki',
    brand: 'Sakura',
    slug: 'sakura-kem-chong-nang-physical-daily-defense-spf-50-pa-60g',
  },
  {
    title: 'Sữa Rửa Mặt Trắng Da Sakura Brightening Cleanser 100ml',
    categorySlug: 'cosmetics',
    platform: 'tiki',
    brand: 'Sakura',
    slug: 'sakura-sua-rua-mat-trang-da-brightening-cleanser-100ml',
  },
  {
    title: 'Kem Chống Nắng SPF50 Naruko Trà Tràm Tea Tree Anti-Acne Sunscreen SPF50 30ml',
    categorySlug: 'cosmetics',
    platform: 'tiki',
    brand: 'Naruko',
    slug: 'naruko-kem-chong-nang-spf50-tra-tram-tea-tree-anti-acne-sunscreen-30ml',
  },
  {
    title: 'Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)',
    categorySlug: 'air-conditioners',
    platform: 'cellphones',
    brand: 'Xiaomi',
    slug: 'xiaomi-mijia-pro-eco-star-10',
  },
  {
    title: 'Máy lạnh Mijia Pro Eco Star 1.5 HP Inverter 2025 (12K)',
    categorySlug: 'air-conditioners',
    platform: 'cellphones',
    brand: 'Xiaomi',
    slug: 'xiaomi-mijia-pro-eco-star-15',
  },
  {
    title: 'Máy lọc không khí 2 mặt ROLER RAP-3001',
    categorySlug: 'air-purifiers',
    platform: 'mediamart',
    brand: 'Roler',
    slug: 'roler-rap-3001',
  },
  {
    title: 'Máy lọc không khí 2 mặt ROLER RAP-3002D',
    categorySlug: 'air-purifiers',
    platform: 'mediamart',
    brand: 'Roler',
    slug: 'roler-rap-3002d',
  },
];

test('the five Khác drafts get their real brand and no longer key as khac:', () => {
  for (const tc of FIVE_DRAFTS) {
    const n = run(tc.title, tc.categorySlug, tc.platform);
    assert.equal(n.brand, tc.brand, tc.title);
    assert.equal(n.slug, tc.slug, tc.title);
    assert.ok(!n.slug.startsWith('khac-'), tc.title);
  }
});

test('the two mixed masters split by model: 1.0 HP vs 1.5 HP, RAP-3001 vs RAP-3002D', () => {
  const slug = (i: number) =>
    run(FIVE_DRAFTS[i].title, FIVE_DRAFTS[i].categorySlug, FIVE_DRAFTS[i].platform).slug;
  assert.notEqual(slug(3), slug(4));
  assert.notEqual(slug(5), slug(6));
});

test('Mijia without the Xiaomi word and Xiaomi Mijia land on the same master', () => {
  const bare = run(
    'Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)',
    'air-conditioners',
    'cellphones'
  );
  const full = run(
    'Máy lạnh Xiaomi Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)',
    'air-conditioners',
    'cellphones'
  );
  assert.equal(bare.brand, 'Xiaomi');
  assert.equal(bare.slug, full.slug);
});

test('Sakura as a scent or edition word does not become the brand', () => {
  for (const title of [
    'Sữa rửa mặt hương Sakura 100ml',
    'Kem dưỡng da mùi Sakura 50ml',
    'Sữa tắm Jeju Sakura 300ml',
    'Dưỡng thể Sakura scent 200ml',
    'Nước hoa hồng Sakura Blossom Edition 150ml',
  ]) {
    assert.equal(run(title, 'cosmetics').brand, 'Khác', title);
  }
});

test('a listed brand in the same title still wins over Sakura', () => {
  assert.equal(
    run('Kem chống nắng La Roche-Posay Anthelios Sakura 50ml', 'cosmetics').brand,
    'La Roche-Posay'
  );
});

test('the structured brand hint beats a Sakura word in the title (Sakura is only a last resort)', () => {
  for (const [title, hint] of [
    ['Sữa tắm Lifebuoy Sakura 500ml', 'Lifebuoy'],
    ['Kem dưỡng Hatomugi Sakura 200g', 'Hatomugi'],
    ['Dầu gội Tsubaki Sakura 450ml', 'Tsubaki'],
  ] as const) {
    const n = normalizer.normalize({
      ...product(title, 'cosmetics'),
      brand: hint,
    } as ShopeeProduct);
    assert.equal(n.brand, hint, title);
    assert.ok(!n.slug.startsWith('sakura-'), title);
  }
  // Cherry-blossom wording is a scent, not the brand.
  assert.equal(run('Nước hoa hồng Cherry Blossom Sakura 150ml', 'cosmetics').brand, 'Khác');
  // With no hint at all, Sakura as the brand word is still the brand.
  assert.equal(run('Sakura Matcha tea 100g', 'cosmetics').brand, 'Sakura');
});

test('the new brands only apply inside their own categories and spellings', () => {
  // Sakura and Naruko are cosmetics brands here: other Wave E1 categories do not take them.
  assert.equal(run('Máy hút mùi Sakura 70cm', 'air-conditioners').brand, 'Khác');
  // Roler is not "Roller", and Roler only counts in the appliance categories.
  assert.equal(run('Máy lọc không khí Roller RAP-3001', 'air-purifiers').brand, 'Khác');
  assert.equal(run('Máy lọc không khí Roler RAP-3001', 'air-purifiers').brand, 'Roler');
});
