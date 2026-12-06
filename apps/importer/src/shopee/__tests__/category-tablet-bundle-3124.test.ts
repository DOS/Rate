/**
 * DOS/Rate#3124: a tablet head with a watch or band after a separator or gift word is a tablet,
 * not a phone or a watch; "Samsung Tab S9" (no "Galaxy") and "Mate Pad" (a space) are tablets.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { detectCategorySlug } from '../product-normalizer.js';

const TABLETS = [
  'Samsung Tab S9',
  'Samsung Tab S9 Ultra 5G',
  'Samsung Tab A9+',
  'Huawei Mate Pad 11.5',
  'Huawei Mate  Pad SE',
  'HuaweiMatePad 11',
  'Galaxy Tab S9 FE',
  'iPad Air M2',
  'Xiaomi Pad 6',
  'Lenovo Tab P12',
];

const TAILS = [
  'Galaxy Watch 6',
  'Galaxy Watch7 LTE',
  'Galaxy Fit3',
  'Apple Watch SE',
  'Redmi Watch 4',
  'Xiaomi Smart Band 9',
  'Mi Band 8',
  'Huawei Band 9',
  'Huawei Watch GT 4',
  'Honor Band 9',
  'OPPO Watch X',
  'vivo Watch 3',
  'Fitbit Charge 6',
  'Band',
];

const JOINERS = [' | ', ' và ', ' combo ', ' free ', ' quà ', ' tặng ', ' kèm ', ' + '];

test('a tablet head with a watch or band tail is a tablet', () => {
  for (const head of TABLETS)
    for (const tail of TAILS)
      for (const joiner of JOINERS) {
        const title = `${head}${joiner}${tail}`;
        assert.equal(detectCategorySlug(title), 'tablets', title);
      }
});

test('a laptop or earbuds head with a watch tail takes its own category', () => {
  for (const [title, slug] of [
    ['Samsung Galaxy Book4 | Galaxy Watch7', 'laptops'],
    ['MacBook Air M3 combo Apple Watch SE', 'laptops'],
    ['Laptop Dell Inspiron 15 và Redmi Watch 4', 'laptops'],
    ['Tai nghe Galaxy Buds2 Pro | Galaxy Watch7', 'earbuds'],
    ['AirPods Pro 2 quà Apple Watch SE', 'earbuds'],
    ['Màn hình Dell 27 inch free Galaxy Watch7', 'monitors'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('a watch, a phone and a brand label keep their category', () => {
  for (const [title, slug] of [
    ['Galaxy Watch7 | Galaxy Tab S9', 'smartwatches'],
    ['Xiaomi Smart Band 9 và Xiaomi Pad 6', 'smartwatches'],
    ['Samsung Galaxy S24 Ultra | Galaxy Watch7', 'smartphones'],
    ['Samsung Galaxy S24 Ultra tặng Samsung Tab A9', 'smartphones'],
    ['Samsung | Galaxy Watch7 LTE', 'smartwatches'],
    ['Samsung | Galaxy Tab S9', 'tablets'],
    ['Samsung Tabletop Speaker', 'smartphones'],
    ['Samsung Galaxy S24', 'smartphones'],
    ['Huawei Mate 60 Pro', 'smartphones'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('words that only contain "mate pad" or "samsung tab" are not tablets', () => {
  for (const title of [
    'Intimate pad giấy',
    'Băng vệ sinh Intimate Pad',
    'Bàn di chuột Ultimate Pad',
    'Lót chuột Logitech Ultimate Pad',
    'Miếng lót chuột Teammate Pad',
    'Classmate pad',
    'Roommate padded',
    'Mate padlock',
    'Huawei Mate Padlock',
    'Climate Pad điều hòa',
    'Samsung Tabletop Speaker',
    'Samsung Tabs',
  ])
    assert.notEqual(detectCategorySlug(title), 'tablets', title);
});
