/**
 * DOS/Rate#3676: a Lazada "Galaxy Buds3 Pro" listing carried brand "Apple" and sold returned,
 * defective units. Two gaps: a title ending "cho Android iPhone" took Apple's brand and
 * `apple:iphone:unknown` key from the earlier Samsung name, and a listing whose every variant
 * is a defective unit passed the title-only condition check.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectVariantCondition, ProductNormalizer } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function product(title: string): ShopeeProduct {
  return {
    platform: 'lazada',
    itemId: '3676-item',
    shopId: '3676-shop',
    url: 'https://www.lazada.vn/products/pdp-i3676.html',
    title,
    priceMin: 5_497_000,
    priceMax: 5_497_000,
    currency: 'VND',
    historicalSold: 0,
    images: [],
    ratingStar: 0,
    ratingCount: 0,
    models: [],
    attributes: [],
    shop: { shopId: '3676-shop', name: 'Shop', isMall: false },
    reviews: [],
  } as unknown as ShopeeProduct;
}

test('#3676 a compatibility iPhone after another brand does not make the product Apple', () => {
  const normalizer = new ProductNormalizer();
  const cases: Array<[string, string, string]> = [
    [
      'Tai nghe Bluetooth Samsung Galaxy Buds3 Pro không dây true wireless chống nước giảm tiếng ồn dual driver dual amplifier cho Android iPhone',
      'Samsung',
      'samsung:galaxy-buds3-pro:unknown',
    ],
    [
      'Tai nghe Bluetooth Samsung Galaxy Buds3 Pro không dây true wireless cho iPhone',
      'Samsung',
      'samsung:galaxy-buds3-pro:unknown',
    ],
    [
      'Tai nghe Bluetooth Sony WF-1000XM5 chống ồn cho Android iPhone',
      'Sony',
      'sony:wf-1000xm5:unknown',
    ],
  ];
  for (const [title, brand, key] of cases) {
    const candidate = normalizer.normalize(product(title));
    assert.equal(candidate.brand, brand, title);
    assert.equal(candidate.model_key, key, title);
  }
});

test('#3676 an Apple title and a bare compatibility phrase keep their brand', () => {
  const normalizer = new ProductNormalizer();
  for (const title of [
    'Tai nghe Apple AirPods Pro 2 cho iPhone',
    'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    'Tai nghe Bluetooth true wireless cho Android iPhone',
  ]) {
    assert.equal(normalizer.normalize(product(title)).brand, 'Apple', title);
  }
});

test('#3676 detectVariantCondition: only a listing whose every variant is defective is not new', () => {
  const defective = [
    {
      modelId: '1',
      name: 'Galaxy Buds3 Pro-Interstellar Silver có lỗi khi mở - chưa sử dụng',
      price: 1,
    },
    {
      modelId: '2',
      name: 'Galaxy Buds3 Pro - Quicksand White, mở ra có lỗi - chưa qua sử dụng',
      price: 1,
    },
  ];
  assert.equal(detectVariantCondition(defective), 'like_new_99');
  assert.equal(detectVariantCondition([{ name: 'Hàng lỗi giá rẻ' }]), 'like_new_99');
  assert.equal(detectVariantCondition([{ name: 'Đã mở hộp, kiểm tra' }]), 'like_new_99');
  // One good variant, a promise, no variants, a nameless variant and junk input stay new.
  assert.equal(detectVariantCondition([defective[0], { name: 'Silver' }]), 'new');
  assert.equal(detectVariantCondition([{ name: 'Silver, không có lỗi' }]), 'new');
  assert.equal(detectVariantCondition([{ name: 'Silver, không bị lỗi' }]), 'new');
  for (const name of [
    'Bảo hành 12 tháng, nếu có lỗi 1 đổi 1',
    'Đen - nếu bị lỗi đổi mới trong 7 ngày',
    'Hoàn tiền nếu hàng lỗi',
    'Silver, không  có lỗi',
  ]) {
    assert.equal(detectVariantCondition([{ name }]), 'new', name);
  }
  assert.equal(detectVariantCondition([]), 'new');
  assert.equal(detectVariantCondition([{ modelId: 'x' }]), 'new');
  assert.equal(detectVariantCondition(undefined), 'new');
  assert.equal(detectVariantCondition('có lỗi'), 'new');
  assert.equal(detectVariantCondition([null, 7]), 'new');
});
