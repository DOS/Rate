/**
 * DOS/Rate#2298: one model, one key. LG adds a dot and a market code to a model code
 * (`AS60GHWG0.ABAE`, `FB1209S5W.ABWPEVN`), and Sharp lists the colours of one model as
 * `FP-J30E-A/B/P`; chains title the same set either way, which split three live masters in two.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ProductNormalizer,
  foldSharpColourList,
  stripLgMarketSuffix,
} from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const key = (title: string, categorySlug: string) =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 10_000_000,
    priceMax: 10_000_000,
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

test('LG market suffix: the dot and the market code are not part of the key', () => {
  assert.equal(stripLgMarketSuffix('AS60GHWG0.ABAE'), 'AS60GHWG0');
  assert.equal(stripLgMarketSuffix('FB1209S5W.ABWPEVN'), 'FB1209S5W');
  assert.equal(stripLgMarketSuffix('F50BG.APZPLVN'), 'F50BG');
  assert.equal(stripLgMarketSuffix('43UA7350PSB.ATV'), '43UA7350PSB');
  assert.equal(stripLgMarketSuffix('as60ghwg0.abae'), 'as60ghwg0');
  // Unchanged: no dot, a short or digit suffix, nothing left of the code.
  for (const sku of ['AS60GHWG0', 'FB1209S5W', 'GR-B2569.1', 'AB.CDE', '1.2.ABCD', 'OLED55C4PSA']) {
    assert.equal(stripLgMarketSuffix(sku), sku, sku);
  }

  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['air-purifiers', 'Máy lọc không khí LG Puricare 360 Hit AS60GHWG0', 'lg:as60ghwg0:unknown'],
    [
      'air-purifiers',
      'Máy lọc không khí LG AS60GHWG0.ABAE, dtsd 61m2, xx TQ',
      'lg:as60ghwg0:unknown',
    ],
    ['washing-machines', 'Máy giặt lồng ngang LG 9kg FB1209S5W màu trắng', 'lg:fb1209s5w:unknown'],
    ['washing-machines', 'Máy giặt LG Inverter 9 kg FB1209S5W.ABWPEVN', 'lg:fb1209s5w:unknown'],
    ['refrigerators', 'Tủ lạnh LG Inverter 502 lít F50BG.APZPLVN', 'lg:f50bg:unknown'],
    ['tvs', 'Smart Tivi LG 43UA7350PSB.ATV', 'lg:43ua7350psb:unknown'],
  ];
  for (const [category, title, expected] of cases) {
    assert.equal(key(title, category), expected, title);
  }
});

test('LG: other brands keep their dotted suffix', () => {
  // The same shape under another brand is not folded: only LG's market codes are known.
  assert.equal(
    key('Tủ lạnh Hitachi Inverter 510 lít R-FVX510PGV9.GBK', 'refrigerators'),
    'hitachi:r-fvx510pgv9gbk:unknown'
  );
});

test('Sharp colour list: A/B/P is the first colour, a single colour is unchanged', () => {
  assert.equal(foldSharpColourList('FP-J30E-A-B-P'), 'FP-J30E-A');
  assert.equal(foldSharpColourList('FP-J30E-A-B'), 'FP-J30E-A');
  for (const sku of [
    'FP-J30E-A',
    'FP-J30E-B',
    'FP-J30E',
    'AH-X10Z-B',
    '2T-C50FN1X',
    'KC-G50EV-W',
  ]) {
    assert.equal(foldSharpColourList(sku), sku, sku);
  }
  for (const [title, expected] of [
    ['Máy lọc không khí Sharp FP-J30E-A 50W', 'sharp:fp-j30e-a:unknown'],
    [
      'Máy Lọc Không Khí Sharp FP-J30E-A/B/P diệt khuẩn, khử mùi, diện tích lọc 23m2',
      'sharp:fp-j30e-a:unknown',
    ],
    ['Máy lọc không khí Sharp FP-J30E-B', 'sharp:fp-j30e-b:unknown'],
  ] as const) {
    assert.equal(key(title, 'air-purifiers'), expected, title);
  }
  // Another brand's slash list is not a Sharp colour list.
  assert.notEqual(
    key('Máy lọc không khí Daikin MC30YVM7-A/B/P', 'air-purifiers'),
    'daikin:mc30yvm7-a:unknown'
  );
});
