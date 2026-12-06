/**
 * DOS/Rate#3102 (follow-up of #3098): the band and watch lines of Huawei, Honor, OPPO, vivo,
 * realme, POCO, Redmi/Xiaomi, Fitbit and Samsung Gear are smartwatches; phones of the same
 * brands stay phones, also when their gift is one of these bands or watches (#1407, #1422).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectCategorySlug } from '../product-normalizer.js';

const POSITIVE = [
  'Huawei Band 9',
  'Huawei Band 8 NFC',
  'Honor Band 9',
  'Honor Watch 4',
  'Honor Watch GS 3',
  'Honor Watch Pro',
  'Honor Choice Watch',
  'Honor Magic Watch 2',
  'Honor MagicWatch 2',
  'OPPO Watch X',
  'OPPO Watch 3 Pro',
  'Oppo Band 2',
  'OPPO Band Style',
  'vivo Watch 3',
  'vivo Band 2',
  'realme Watch 3 Pro',
  'realme Watch S',
  'realme Band 2',
  'Poco Band',
  'Xiaomi Band 9 Pro',
  'Xiaomi Band 9',
  'Redmi Band 2',
  'Redmi Band Pro',
  'Fitbit Charge 6',
  'Fitbit Versa 4',
  'Fitbit Sense 2',
  'Fitbit Inspire 3',
  'Fitbit Luxe',
  'Fitbit Ionic',
  'Samsung Gear Fit2 Pro',
  'Samsung Gear S3 Frontier',
  'Samsung Gear Sport',
  'Samsung Galaxy Gear',
  'Gear Fit 2',
  'Huawei Watch GT 5',
  'Huawei Watch Fit 3',
  'Huawei Band 9 tặng dây đeo',
  'Fitbit Charge 6 tặng ốp',
  'Vòng đeo tay thông minh Honor Band 9',
];

const PHONES = [
  'Huawei P60 Pro',
  'Huawei Nova 12 SE',
  'Huawei Mate 60 Pro',
  'Huawei Pura 70',
  'Honor 200 Pro',
  'Honor Magic6 Pro',
  'Honor X9b',
  'Honor 90 Lite',
  'OPPO Reno12 5G',
  'OPPO Find X8 Pro',
  'OPPO A3 Pro',
  'OPPO F27',
  'vivo V40',
  'vivo Y200',
  'vivo X200 Pro',
  'realme 12 Pro+',
  'realme C67',
  'realme GT 6',
  'realme Narzo 70',
  'POCO X6 Pro',
  'POCO F6',
  'POCO M6',
  'Xiaomi 14T',
  'Redmi Note 13 Pro',
  'Redmi 13C',
  'Samsung Galaxy A55',
  'Samsung Galaxy S24 Ultra',
  'Samsung Galaxy Z Flip6',
  'Samsung Galaxy M35',
];

test('band and watch lines of the other brands are smartwatches', () => {
  for (const title of POSITIVE) assert.equal(detectCategorySlug(title), 'smartwatches', title);
});

test('phones of the same brands stay phones', () => {
  for (const title of PHONES) assert.equal(detectCategorySlug(title), 'smartphones', title);
});

test('a phone whose gift is a band or watch of its brand stays a phone', () => {
  const gifts: Array<[string, string]> = [
    ['Huawei P60', 'Huawei Band 9'],
    ['Huawei Nova 12 SE', 'Huawei Watch GT 5'],
    ['Huawei Mate 60 Pro', 'Huawei Band 8'],
    ['Honor 200', 'Honor Watch 4'],
    ['Honor Magic6 Pro', 'Honor Band 9'],
    ['OPPO Reno12', 'OPPO Watch X'],
    ['OPPO A3', 'Oppo Band 2'],
    ['vivo V40', 'vivo Watch 3'],
    ['vivo Y200', 'vivo Band 2'],
    ['realme 12 Pro', 'realme Watch 3'],
    ['realme C67', 'realme Band 2'],
    ['POCO X6 Pro', 'Poco Band'],
    ['Xiaomi 14T', 'Xiaomi Band 9 Pro'],
    ['Redmi Note 13', 'Redmi Band 2'],
    ['Samsung Galaxy A55', 'Samsung Gear Fit2'],
    ['Samsung Galaxy S24', 'Fitbit Charge 6'],
    ['Samsung Galaxy Z Flip6', 'Samsung Gear S3'],
    ['Huawei Mate X6', 'Huawei Band 9'],
    ['Huawei Mate XT Ultimate', 'Huawei Band'],
    ['Huawei Mate XTs', 'Huawei Band 9'],
    ['Huawei Mate X3', 'Huawei Watch GT 5'],
    ['Huawei P Smart 2021', 'Huawei Band'],
    ['Huawei P smart Z', 'Huawei Band 4'],
    ['Huawei Mate S', 'Huawei Band'],
    ['Huawei Ascend Mate7', 'Huawei Band'],
    ['Huawei GR5 2017', 'Huawei Band'],
    ['Huawei-P60', 'Huawei Band 9'],
    ['Điện thoại Huawei Mate X6', 'Huawei Band 9'],
  ];
  for (const [phone, gift] of gifts) {
    for (const joiner of ['tặng', 'kèm', '+', '|']) {
      const title = joiner === '|' ? `${phone} | tặng ${gift}` : `${phone} ${joiner} ${gift}`;
      assert.equal(detectCategorySlug(title), 'smartphones', title);
    }
  }
});

test('words that only start like the new names are not these lines', () => {
  for (const title of [
    'Smart Bandage',
    'Smart Bandwidth Router',
    'Xiaomi Watchdog camera',
    'Huawei Bandwidth Router',
    'Honor Bandana',
    'Vivo Paddle',
    'Fitbitter case',
    'Samsung Galaxy Gear VR',
    'Samsung Gear VR',
    'Samsung Gear 360 camera',
    'Samsung Galaxy Gear 360',
    'Samsung Galaxy Gear IconX',
    'Fitbit Aria Air Scale',
    'Fitbit Zip tracker',
    'Tivi Gear S3',
    'Màn hình Gear Sport',
    'Balo Gear Sport 30L',
    'Máy ảnh Sony Alpha Gear S1',
  ]) {
    assert.notEqual(detectCategorySlug(title), 'smartwatches', title);
  }
});

test('lines that were right stay right', () => {
  const cases: Array<[string, string]> = [
    ['Huawei MatePad 11.5', 'tablets'],
    ['Huawei FreeBuds Pro 3', 'earbuds'],
    ['Honor Pad X9', 'tablets'],
    ['Samsung Galaxy Watch8', 'smartwatches'],
    ['Apple Watch Series 10', 'smartwatches'],
    ['Garmin Forerunner 265', 'smartwatches'],
    ['Amazfit GTR 4', 'smartwatches'],
    ['Xiaomi Smart Band 9', 'smartwatches'],
    ['Redmi Buds 6 Pro', 'earbuds'],
  ];
  for (const [title, slug] of cases) assert.equal(detectCategorySlug(title), slug, title);
});
