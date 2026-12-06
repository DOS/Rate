/**
 * DOS/Rate#3098 (residuals 2 and 3 of #1441): brand lines with no category pattern no longer
 * fall to the phone default, and an own size that follows a gifted Apple product's bare name
 * is kept. A gift never decides the category (#1407, #1422); phones must not be eaten.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const keyOf = (categorySlug: string, title: string): string =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 5_000_000,
    priceMax: 5_000_000,
    priceBeforeDiscount: 0,
    currency: 'VND',
    stock: 1,
    historicalSold: 1,
    ratingStar: 5,
    ratingCount: 1,
    images: [],
    models: [],
    attributes: [],
    shop: { shopId: '2' },
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]).model_key;

test('smartwatch lines with no pattern of their own are smartwatches', () => {
  for (const title of [
    'Redmi Watch 5 Active',
    'Xiaomi Redmi Watch 5',
    'Xiaomi Watch S3',
    'Mi Watch Lite',
    'Poco Watch',
    'Xiaomi Smart Band 9',
    'Redmi Smart Band Pro',
    'Xiaomi Mi Band 8',
    'Samsung Galaxy Fit3',
    'Samsung Galaxy Fit 3 Bluetooth',
    'Google Pixel Watch 3',
    'Pixel Watch 2 LTE',
    'Redmi Watch 5 tặng dây đeo',
    'Xiaomi Smart Band 9 | tặng miếng dán',
  ]) {
    assert.equal(detectCategorySlug(title), 'smartwatches', title);
  }
});

test('Galaxy Book is a laptop, the OPPO, vivo, OnePlus, POCO and realme Pads are tablets', () => {
  for (const title of [
    'Samsung Galaxy Book4 Pro',
    'Samsung Galaxy Book5 360 tặng chuột',
    'Galaxy Book3 Ultra',
  ]) {
    assert.equal(detectCategorySlug(title), 'laptops', title);
  }
  for (const title of [
    'OPPO Pad 3',
    'OPPO Pad Neo 128GB',
    'vivo Pad 3 Pro',
    'OnePlus Pad 2',
    'One Plus Pad Go',
    'Poco Pad',
    'Realme Pad Mini',
    'OPPO Pad 3 tặng bao da',
  ]) {
    assert.equal(detectCategorySlug(title), 'tablets', title);
  }
});

test('phones stay phones, with and without a gift that names one of these lines', () => {
  for (const title of [
    'Xiaomi 14T Pro',
    'Redmi Note 13 Pro',
    'Redmi 13C',
    'Redmi 13C tặng Smart Band 8',
    'Redmi Note 13 + Redmi Watch 5',
    'Xiaomi 14T + Redmi Watch 5',
    'Samsung Galaxy A55 5G',
    'Samsung Galaxy A55 tặng Galaxy Fit3',
    'Samsung Galaxy S24 tặng Galaxy Book4',
    'Galaxy Z Fold6 tặng Galaxy Watch7',
    'OPPO Reno12 5G',
    'OPPO Reno12 tặng OPPO Pad Neo',
    'OPPO Find X8 | tặng Pad',
    'vivo V40',
    'vivo V40 tặng vivo Pad 3',
    'OnePlus 12',
    'OnePlus 12 tặng OnePlus Pad Go',
    'Poco X6 Pro',
    'Realme 12 Pro',
    'Google Pixel 9 Pro',
    '[Tặng Smart Band 9] Xiaomi 14T Pro',
    'Samsung Galaxy Fitness band',
  ]) {
    assert.equal(detectCategorySlug(title), 'smartphones', title);
  }
});

test('categories that were right stay right', () => {
  const cases: Array<[string, string]> = [
    ['Xiaomi Redmi Pad 2 Pro', 'tablets'],
    ['Samsung Galaxy Tab S10 FE', 'tablets'],
    ['Redmi Buds 6 Pro', 'earbuds'],
    ['Samsung Galaxy Buds3 Pro', 'earbuds'],
    ['Samsung Galaxy Watch8 44mm', 'smartwatches'],
    ['Huawei Watch GT 5', 'smartwatches'],
    ['Apple Watch Series 10', 'smartwatches'],
    ['MacBook Air M3', 'laptops'],
    ['iPad Air M2', 'tablets'],
    ['Màn hình Samsung Odyssey G5', 'monitors'],
  ];
  for (const [title, slug] of cases) assert.equal(detectCategorySlug(title), slug, title);
});

test('the new categories keep the brand:model key of these titles', () => {
  assert.equal(
    keyOf('smartwatches', 'Redmi Watch 5 Active'),
    'xiaomi:redmi-watch-5-active:unknown'
  );
  assert.equal(keyOf('smartwatches', 'Xiaomi Mi Band 8'), 'xiaomi:mi-band-8:unknown');
});

test('an own size right after a gifted Apple product is kept (MacBook Air M3 tặng AirPods 4 15 inch)', () => {
  const plain = keyOf('laptops', 'MacBook Air M3 15 inch 16GB 512GB');
  assert.equal(plain, 'apple:macbook-air-m3-15:512gb');
  assert.equal(keyOf('laptops', 'MacBook Air M3 tặng AirPods 4 15 inch 16GB 512GB'), plain);
  assert.equal(keyOf('laptops', 'MacBook Air M3 + AirPods 4 15 inch 16GB 512GB'), plain);
  assert.equal(
    keyOf('tablets', 'iPad Air M3 tặng AirPods 4 13 inch 256GB'),
    keyOf('tablets', 'iPad Air M3 13 inch 256GB')
  );
});

test('a size before the gift, or none, behaves as before', () => {
  assert.equal(
    keyOf('laptops', 'MacBook Air M3 13 inch tặng AirPods 4 512GB'),
    'apple:macbook-air-m3-13:512gb'
  );
  // The gift's own storage and generation never become the product's.
  assert.equal(keyOf('laptops', 'MacBook Air M3 tặng iPhone 15'), 'apple:macbook-air-m3:unknown');
  assert.equal(
    keyOf('laptops', 'MacBook Air M3 tặng AirPods 4 512GB'),
    'apple:macbook-air-m3:512gb'
  );
});

test("a size the gift names is still not the product's", () => {
  // An accessory for the other product, or a gifted accessory with a size, loses it.
  assert.equal(
    keyOf('laptops', 'MacBook Air M3 tặng ốp iPhone 15 inch 512GB'),
    'apple:macbook-air-m3:512gb'
  );
  assert.equal(
    keyOf('laptops', 'MacBook Air M3 tặng AirPods 4 kèm ốp 13 inch 512GB'),
    'apple:macbook-air-m3:512gb'
  );
  assert.equal(
    keyOf('laptops', 'MacBook Pro M4 Pro tặng iPad 11 inch 14 inch 512GB'),
    'apple:macbook-pro-m4-pro:512gb'
  );
  // Watches keep the old rule: the rest after a gift with no end marker is the gift.
  assert.equal(
    keyOf('smartwatches', 'Apple Watch Series 10 tặng AirPods 4 46mm'),
    'apple:watch-series-10:64gb'
  );
});

test('a gifted iPad, MacBook or iPhone never lends its size to the product', () => {
  for (const [category, title, expected] of [
    ['laptops', 'MacBook Air M3 tặng iPad Air 13 inch', 'apple:macbook-air-m3:unknown'],
    ['laptops', 'MacBook Air 15 M3 tặng iPad Air 13 inch', 'apple:macbook-air-m3-15:unknown'],
    ['laptops', 'MacBook Pro M4 tặng iPad Pro 13 inch', 'apple:macbook-pro-m4:unknown'],
    ['tablets', 'iPad Pro M4 tặng MacBook Air 13 inch', 'apple:ipad-pro-m4:unknown'],
    ['laptops', 'MacBook Air M3 tặng iPhone 15 inch', 'apple:macbook-air-m3:unknown'],
  ] as const) {
    assert.equal(keyOf(category, title), expected, title);
  }
});

test('the new name patterns need a word end: bandage, padlock and watchdog are not these lines', () => {
  assert.equal(detectCategorySlug('Smart Bandage 5cm'), 'smartphones');
  assert.equal(detectCategorySlug('Oppo Padlock khóa'), 'smartphones');
  assert.equal(detectCategorySlug('Xiaomi Watchdog camera'), 'smartphones');
  assert.equal(detectCategorySlug('Xiaomi Smart Band 9'), 'smartwatches');
  assert.equal(detectCategorySlug('OPPO Pad 3'), 'tablets');
  assert.equal(detectCategorySlug('Galaxy Book4 Pro'), 'laptops');
});
