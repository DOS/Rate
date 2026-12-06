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

test('a brand or shop label before the separator does not decide the category', () => {
  for (const [title, slug] of [
    ['Samsung | Galaxy Watch7 LTE', 'smartwatches'],
    ['Samsung Chính hãng | Galaxy Watch 7', 'smartwatches'],
    ['Xiaomi | Redmi Watch 5 Active', 'smartwatches'],
    ['OPPO Official | OPPO Watch X', 'smartwatches'],
    ['vivo Official Store | vivo Watch 3', 'smartwatches'],
    ['Xiaomi Chính Hãng | Smart Band 9', 'smartwatches'],
    ['Honor | Honor Band 9', 'smartwatches'],
    ['Samsung 2024 | Galaxy Fit3', 'smartwatches'],
    ['Samsung combo Galaxy Watch 7', 'smartwatches'],
    ['Xiaomi combo Redmi Watch 5', 'smartwatches'],
    ['Xiaomi và Redmi Watch 5', 'smartwatches'],
    ['Xiaomi Free Ship Smart Band 9', 'smartwatches'],
    ['Xiaomi Combo Smart Band 9 + dây', 'smartwatches'],
    ['Samsung 2 trong 1 | Galaxy Watch7', 'smartwatches'],
    ['Pixel | Pixel Watch 3', 'smartwatches'],
    ['Samsung | Tivi QLED 55 inch', 'tvs'],
    ['Samsung | Máy giặt Inverter 9kg', 'washing-machines'],
    ['Samsung | Tủ lạnh 300L', 'refrigerators'],
    ['Samsung | Màn hình Odyssey G5', 'monitors'],
    ['Xiaomi Official Store | Redmi Buds 4', 'earbuds'],
    ['OPPO | Tai nghe Enco Air3', 'earbuds'],
    ['Motorola | Tai nghe', 'earbuds'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
  // a phone brand with its model is still the product
  for (const title of [
    'Pixel 9 | Pixel Watch 3',
    'Samsung Galaxy S24 Ultra | Galaxy Watch7',
    'Xiaomi 14T quà Xiaomi Smart Band 9',
    'Redmi Note 13 Pro | Redmi Watch 5',
    'iQOO 12 | vivo Watch 3',
  ])
    assert.equal(detectCategorySlug(title), 'smartphones', title);
});

test('a brandless Huawei model counts only in a title that names Huawei', () => {
  for (const title of [
    'P30 tặng Smart Tivi Samsung',
    'P60 | Tai nghe',
    'Nova 12 | Tivi 55 inch',
    'Mate 60 | Laptop',
    'Pura 70 | Galaxy Watch7',
    'Mate xanh | Tivi',
  ])
    assert.notEqual(detectCategorySlug(title), 'smartphones', title);
  assert.equal(detectCategorySlug('Nova 12 | Huawei Band 9'), 'smartphones');
});

test('a hostile run of spaces or separators grows linearly, not with its square', () => {
  // No absolute millisecond bound (CI machines differ): compare n with 4n. A linear scan takes
  // about 4 times as long, a quadratic one about 16 times. The floor keeps a sub-10 ms base
  // from turning timer noise into a ratio.
  const shapes: Array<(n: number) => string> = [
    n => `iPhone 15${' '.repeat(n)}x`,
    n => `Samsung Galaxy S24${' '.repeat(n)}x`,
    n => `Mate 60${' '.repeat(n)}x`,
    n => `Nova${' '.repeat(n)}x`,
    n => `quà${' '.repeat(n)}x`,
    n => `huawei${'- '.repeat(n / 2)}x`,
    n => `${'Samsung | '.repeat(n / 10)}Galaxy Watch`,
  ];
  const best = (title: string): number => {
    let fastest = Infinity;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      detectCategorySlug(title);
      fastest = Math.min(fastest, performance.now() - started);
    }
    return fastest;
  };
  for (const shape of shapes) {
    const small = best(shape(50_000));
    const large = best(shape(200_000));
    assert.ok(
      large < 10 * Math.max(small, 10),
      `${shape(5).slice(0, 12)}: ${small.toFixed(1)} ms at n, ${large.toFixed(1)} ms at 4n`
    );
  }
});

test('a case and back wording that names a ceramic case stays a ceramic case', () => {
  for (const tail of [
    'vỏ và lưng gốm',
    'Vỏ & lưng ceramic',
    'viền + lưng gốm',
    'Vỏ, lưng gốm',
    'Vỏ/lưng gốm',
    'Vỏ và lưng ceramic cao cấp',
  ])
    assert.equal(namesCeramicCase(`${WATCH12} ${tail}`), true, tail);
  for (const tail of ['Ceramic\u2011Shield', 'Ceramic\u2212Shield', 'Ceramic \u2012 Shield'])
    assert.equal(namesCeramicCase(`${WATCH12} ${tail}`), false, tail);
});
