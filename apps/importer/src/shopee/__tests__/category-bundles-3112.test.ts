/**
 * DOS/Rate#3112: a phone listed with a watch or band after a separator that is not a gift word
 * ("|", "và", "combo", "free", "quà"), a Huawei phone without the brand, and an iQOO phone keep
 * the phone category; a real watch listing stays a smartwatch. Ceramic back wordings of an Apple
 * Watch are not a ceramic case.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { detectCategorySlug } from '../product-normalizer.js';
import { namesCeramicCase } from '../variant-attributes.js';

const PHONE_BUNDLES = [
  'OPPO Find X8 Pro | OPPO Watch 3',
  'OPPO Reno12 5G | tặng OPPO Band 2',
  'Samsung Galaxy S24 Ultra combo Galaxy Watch7',
  'Samsung Galaxy S24 Ultra và Galaxy Watch7',
  'iPhone 15 Pro Max free Apple Watch SE',
  'Xiaomi 14T quà Xiaomi Smart Band 9',
  'Redmi Note 13 Pro | Redmi Watch 5',
  'Honor Magic6 Pro và Honor Band 9',
  'vivo V40 combo vivo Watch 3',
  'realme 12 Pro | realme Watch 3',
  'POCO X6 Pro và Poco Band',
  'iQOO Neo 9 Pro tặng vivo Watch',
  'iQOO 12 | vivo Watch 3',
  'iQOO Z9 combo vivo Band 2',
  'Huawei P60 Pro | Huawei Watch GT 4',
  'Huawei Mate 60 Pro và Huawei Band 9',
  'Mate X5 tặng Huawei Band 9',
  'P60 Pro tặng Huawei Band 9',
  'Mate 60 Pro + Huawei Watch GT 4',
  'Nova 12 SE | Huawei Band 9',
  'Điện thoại Nova 12 tặng Huawei Band 8',
  'Huawei P-Smart 2021 tặng Huawei Band',
];

const WATCHES = [
  'OPPO Watch X',
  'Oppo Band 2 | Chính hãng',
  'Honor Band 9 và dây đeo',
  'Honor Watch 4 combo dây đeo',
  'Huawei Watch GT 5 | Bảo hành 12 tháng',
  'Huawei Band 9 free dây đeo',
  'Samsung Galaxy Watch7 và Galaxy Buds',
  'Xiaomi Smart Band 9 | Mi Band 9',
  'Fitbit Charge 6 và dây đeo',
  'vivo Watch 3 | Eco',
  'Redmi Watch 5 Active combo ốp',
  'Poco Watch | Chính hãng',
];

test('a phone bundled by a separator that is not a gift word stays a phone', () => {
  for (const title of PHONE_BUNDLES) assert.equal(detectCategorySlug(title), 'smartphones', title);
});

test('a watch listing with a separator stays a smartwatch', () => {
  for (const title of WATCHES) assert.equal(detectCategorySlug(title), 'smartwatches', title);
});

test('a bundle of two non-phone products reads as the first', () => {
  assert.equal(detectCategorySlug('Honor Pad 9 và Honor Band 9'), 'tablets');
  assert.equal(detectCategorySlug('Combo Honor Pad 9 và Honor Band 9'), 'tablets');
  assert.equal(detectCategorySlug('Honor Pad X9 combo Honor Band 9'), 'tablets');
  assert.equal(detectCategorySlug('Huawei MatePad 11.5 và Huawei Band 9'), 'tablets');
  assert.equal(detectCategorySlug('Combo iPad Gen 10 và Fitbit Charge 6'), 'tablets');
});

test('words that look like the new markers do not cut a title', () => {
  for (const [title, slug] of [
    ['Huawei FreeBuds Pro 3', 'earbuds'],
    ['Redmi Buds 6 Pro', 'earbuds'],
    ['Huawei Watch GT 5 Pro Free Size', 'smartwatches'],
    ['Huawei MatePad Pro 13.2', 'tablets'],
    ['Xiaomi Pad 6 | 8GB 256GB', 'tablets'],
    ['Tai nghe AirPods Pro 2 | Chính hãng', 'earbuds'],
    ['Máy ảnh Sony Alpha 7 IV combo lens', 'cameras'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('a brandless Mate or P word inside a longer title is not a Huawei phone', () => {
  for (const title of [
    'Smart Band Mate 60 tặng ốp',
    'Dây đeo P60 tặng Huawei Band 9',
    'Ốp Nova 12 tặng Huawei Watch GT 4',
  ])
    assert.notEqual(detectCategorySlug(title), 'smartphones', title);
});

test('an iQOO phone is a phone, its watch gift does not matter', () => {
  assert.equal(detectCategorySlug('iQOO Neo 9 Pro 12GB 256GB'), 'smartphones');
  assert.equal(detectCategorySlug('iQOO 13 kèm vivo Watch 3'), 'smartphones');
});

const WATCH12 = 'Apple Watch Series 12 42mm Cellular';

test('a ceramic back or glass wording is not a ceramic case', () => {
  for (const tail of [
    'mặt lưng bằng gốm',
    'lưng gốm',
    'lưng bằng gốm',
    'Lưng ceramic',
    'Ceramic and sapphire crystal back',
    'ceramic & sapphire crystal back',
    'Ceramic – Shield',
    'Ceramic — Shield',
    'Ceramic-Shield',
    'Ceramic Shield',
  ])
    assert.equal(namesCeramicCase(`${WATCH12} ${tail}`), false, tail);
});

test('a ceramic case wording stays a ceramic case', () => {
  for (const tail of [
    'viền gốm',
    'vỏ gốm',
    'Ceramic',
    'case ceramic, lưng sapphire',
    'vỏ gốm, mặt lưng gốm',
    'Ceramic case with sapphire crystal',
  ])
    assert.equal(namesCeramicCase(`${WATCH12} ${tail}`), true, tail);
});
