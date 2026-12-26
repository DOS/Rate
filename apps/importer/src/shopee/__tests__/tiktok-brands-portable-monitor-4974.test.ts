/**
 * DOS/Rate#4974: TikTok Shop brand coverage (UVGREEN, ICONIX, E-DRA, ARZOPA, Nubia) and
 * portable monitor compatibility clause guard so titles listing compatible devices after
 * "Tương thích với" / "Compatible with" / "Dùng cho" / "Works with" still classify as
 * monitors while accessories and replacement screens stay excluded.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectCategorySlug, isAccessoryTitle, ProductNormalizer } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makeProduct(title: string, categorySlug?: string, platform = 'tiktok'): ShopeeProduct {
  return {
    platform,
    itemId: '4974-item',
    shopId: '4974-shop',
    url: 'https://example.vn/4974',
    title,
    priceMin: 1_500_000,
    priceMax: 1_500_000,
    currency: 'VND',
    historicalSold: 0,
    images: [],
    ratingStar: 0,
    ratingCount: 0,
    models: [],
    attributes: [],
    shop: { shopId: '4974-shop', name: 'Shop', isMall: false },
    reviews: [],
    ...(categorySlug ? { categorySlug } : {}),
  } as ShopeeProduct;
}

const normalizer = new ProductNormalizer();

test('#4974 portable monitor with trailing compatibility clause classifies as monitors with ARZOPA brand', () => {
  const title =
    'ARZOPA Z1C Màn hình di động,1920 * 1080P, Loại IPS, Tương thích với iPad, PC, Mac, Điện thoại, Xbox, Switch, PS4, USB-C và HDMI';
  assert.equal(detectCategorySlug(title), 'monitors');
  const normalized = normalizer.normalize(makeProduct(title));
  assert.equal(normalized.category_slug, 'monitors');
  assert.equal(normalized.brand, 'ARZOPA');
  assert.equal(normalized.model_key, 'arzopa:z1c:unknown');
});

test('#4974 portable monitor compatibility variants (Compatible with / Works with / Dùng cho) classify as monitors', () => {
  const titles = [
    'Màn hình di động ARZOPA Z1C 15.6 inch FHD IPS dùng cho Laptop, iPad, Điện thoại, Switch',
    'Màn hình di động ARZOPA Z1C tương thích với iPad Pro',
    'ARZOPA Z1C Portable Monitor 15.6 inch IPS Compatible with MacBook, iPad, iPhone, PS5',
    'ARZOPA Z1C Portable Monitor 15.6 inch Compatible with Apple iPad',
    'ARZOPA Z1C Portable Monitor 15.6 inch Compatible with Dell Laptop',
    'ARZOPA Z1C Portable Monitor 15.6 inch Works with iPad, Phone, Laptop',
  ];
  for (const title of titles) {
    assert.equal(detectCategorySlug(title), 'monitors', title);
    const normalized = normalizer.normalize(makeProduct(title));
    assert.equal(normalized.brand, 'ARZOPA', title);
    assert.equal(normalized.model_key, 'arzopa:z1c:unknown', title);
  }
});

test('#4974 negative non-monitor guards stay excluded from monitors', () => {
  const nonMonitors = [
    'Miếng dán màn hình cho iPad Pro',
    'Miếng dán màn hình tương thích với iPad Pro',
    'Màn hình thay thế iPad Air',
    'Màn hình thay thế dùng cho iPad Air',
    'Apple iPad Air M2 128GB',
    'Cáp USB-C cho màn hình di động',
    'Cáp USB-C dùng cho màn hình di động',
    'Giá treo màn hình cho laptop',
    'Giá treo màn hình dùng cho laptop',
    'Màn hình OLED dùng cho iPhone 15 Pro Max',
    'Màn hình cảm ứng dùng cho iPad Air 5',
    'Màn hình tương thích với iPad Pro 11',
    'Màn hình LCD 15.6 inch dùng cho Laptop Dell Inspiron 3511',
    'ARZOPA Z1C Portable Monitor case compatible with iPad',
  ];
  for (const title of nonMonitors) {
    assert.notEqual(detectCategorySlug(title), 'monitors', title);
  }
  assert.equal(
    isAccessoryTitle('ARZOPA Z1C Portable Monitor case compatible with iPad', 'monitors'),
    true
  );
});

test('#4974 UVGREEN air purifiers normalize cleanly to UVGREEN brand and SKU keys', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['Máy lọc không khí UVGREEN KA150', 'uvgreen:ka150:unknown'],
    ['Máy lọc không khí UVGREEN KA350', 'uvgreen:ka350:unknown'],
    ['Máy lọc không khí UVGREEN KA600', 'uvgreen:ka600:unknown'],
  ];
  for (const [title, expectedKey] of cases) {
    assert.equal(detectCategorySlug(title), 'air-purifiers', title);
    const normalized = normalizer.normalize(makeProduct(title));
    assert.equal(normalized.category_slug, 'air-purifiers', title);
    assert.equal(normalized.brand, 'UVGREEN', title);
    assert.equal(normalized.model_key, expectedKey, title);
  }
});

test('#4974 ICONIX washing machine normalizes cleanly to ICONIX brand', () => {
  const title = '( NẮP KÍNH ) Máy giặt ICONIX Plus 4,5-5,5 kg ( ổ 2 chấu ) chính hãng';
  assert.equal(detectCategorySlug(title), 'washing-machines');
  const normalized = normalizer.normalize(makeProduct(title));
  assert.equal(normalized.category_slug, 'washing-machines');
  assert.equal(normalized.brand, 'ICONIX');
  assert.ok(normalized.model_key.startsWith('iconix:plus-'), normalized.model_key);
  assert.ok(!normalized.model_key.includes('iconix:iconix'), normalized.model_key);
});

test('#4974 E-DRA / EDRA monitors normalize cleanly to E-DRA brand and code key', () => {
  const titles = [
    'Màn hình Gaming EDRA EGM22F100H 22 inch IPS 100Hz',
    'Màn hình E-DRA EGM22F100H 21.5 inch FHD IPS 100Hz',
  ];
  for (const title of titles) {
    assert.equal(detectCategorySlug(title), 'monitors', title);
    const normalized = normalizer.normalize(makeProduct(title));
    assert.equal(normalized.category_slug, 'monitors', title);
    assert.equal(normalized.brand, 'E-DRA', title);
    assert.equal(normalized.model_key, 'e-dra:egm22f100h:unknown', title);
  }
});

test('#4974 Nubia smartphones normalize cleanly without Gaming or Nubia leaking into the key', () => {
  const title = 'Điện thoại Gaming Nubia Neo 3 4G 8GB/128GB - Hàng Chính Hãng';
  assert.equal(detectCategorySlug(title), 'smartphones');
  const normalized = normalizer.normalize(makeProduct(title));
  assert.equal(normalized.category_slug, 'smartphones');
  assert.equal(normalized.brand, 'Nubia');
  assert.equal(normalized.model_key, 'nubia:neo-3:128gb');

  const redMagic = normalizer.normalize(
    makeProduct('Điện thoại Gaming Red Magic 10 Pro 12GB/256GB')
  );
  assert.equal(redMagic.category_slug, 'smartphones');
  assert.equal(redMagic.brand, 'Nubia');
  assert.equal(redMagic.model_key, 'nubia:red-magic-10-pro:256gb');
});
