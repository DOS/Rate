/**
 * DOS/Rate#3100: an Apple Watch with a ceramic case keys apart from the aluminium and titanium
 * ones, so a ceramic listing never lands on a master that states aluminium specs.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer, watchVariantQualifier } from '../product-normalizer.js';
import {
  conflictingVariantAttributes,
  namesCeramicCase,
  readVariantAttributes,
} from '../variant-attributes.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string): string =>
  normalizer.normalize({
    categorySlug: 'smartwatches',
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 1_000_000,
    priceMax: 1_000_000,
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

test('a ceramic case keys to its own Item, with or without a radio word', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    [
      'Apple Watch Series 12 42mm Gốm Cellular',
      'apple:watch-series-12-42mm-cellular-ceramic:unknown',
    ],
    [
      'Apple Watch Series 12 42mm Ceramic 5G Pearl White',
      'apple:watch-series-12-42mm-cellular-ceramic:unknown',
    ],
    [
      'Apple Watch Series 12 42mm Viền Gốm Trắng Ngọc Trai',
      'apple:watch-series-12-42mm-ceramic:unknown',
    ],
    [
      'Apple Watch Series 12 42mm viền gom LTE',
      'apple:watch-series-12-42mm-cellular-ceramic:unknown',
    ],
  ];
  for (const [title, key] of cases) assert.equal(keyOf(title), key, title);
});

test('aluminium, titanium and GPS titles keep their keys', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    // "Ceramic Shield" is the aluminium front glass, not a case.
    [
      'Apple Watch Series 12 42mm Cellular kính Ceramic Shield 2',
      'apple:watch-series-12-42mm-cellular:unknown',
    ],
    ['Apple Watch Series 12 42mm viền nhôm Ceramic Shield', 'apple:watch-series-12-42mm:unknown'],
    [
      'Apple Watch Series 12 42mm Cellular Titanium',
      'apple:watch-series-12-42mm-cellular-titanium:unknown',
    ],
    ['Apple Watch Series 12 42mm Cellular', 'apple:watch-series-12-42mm-cellular:unknown'],
    ['Apple Watch Series 12 GPS 42mm viền nhôm', 'apple:watch-series-12-42mm:unknown'],
    // GPS + Cellular offers both radios: the base watch (#1422), unless a case word names a case
    // that only comes with cellular: the material wins over the GPS word (DOS/Rate#3490).
    [
      'Apple Watch Series 12 GPS + Cellular 42mm Ceramic',
      'apple:watch-series-12-42mm-cellular-ceramic:unknown',
    ],
    // The live Topzone title that sat on the aluminium 46mm master at 26.19M.
    [
      'Apple Watch Series 12 GPS + Cellular 46mm viền Ceramic dây silicone',
      'apple:watch-series-12-46mm-cellular-ceramic:unknown',
    ],
    [
      'Apple Watch Series 12 GPS + Cellular 46mm viền Titan dây Milan',
      'apple:watch-series-12-46mm-cellular-titanium:unknown',
    ],
    // A titanium BAND on an aluminium GPS watch, or a bare "Titan" beside GPS, is not a case.
    [
      'Apple Watch Series 12 Viền Nhôm GPS 46mm Dây quấn Milan Titan M/L',
      'apple:watch-series-12-46mm:unknown',
    ],
    [
      'Apple Watch Series 12 GPS + Cellular 46mm dây Milan Titan',
      'apple:watch-series-12-46mm:unknown',
    ],
    [
      'Apple Watch Series 12 GPS + Cellular 46mm viền nhôm viền Titan',
      'apple:watch-series-12-46mm:unknown',
    ],
    // A size or option list ("45mm Sport Band, 46mm Titanium Case") is not a case claim.
    [
      'Apple Watch Series 11 GPS + Cellular 45mm Sport Band, 46mm Titanium Case',
      'apple:watch-series-11-46mm:64gb',
    ],
    // A ceramic back or shield beside GPS + Cellular stays the base watch.
    [
      'Apple Watch Series 12 GPS + Cellular 46mm Ceramic Shield',
      'apple:watch-series-12-46mm:unknown',
    ],
    // A titanium word keeps the previous key: "ceramic back" is a spec phrase of a titanium watch.
    [
      'Apple Watch Series 12 42mm Cellular Titanium Ceramic',
      'apple:watch-series-12-42mm-cellular-titanium:unknown',
    ],
    [
      'Apple Watch Series 10 46mm LTE Titanium mặt lưng ceramic',
      'apple:watch-series-10-46mm-cellular-titanium:64gb',
    ],
    ['Apple Watch Series 12 42mm Titan Ceramic', 'apple:watch-series-12-42mm:unknown'],
  ];
  for (const [title, key] of cases) assert.equal(keyOf(title), key, title);
});

test('ceramic is untouched outside the Apple Watch line', () => {
  assert.equal(
    watchVariantQualifier('Apple', 'Watch Ultra 3 49mm', 'Apple Watch Ultra 3 Ceramic Cellular'),
    ''
  );
  assert.equal(watchVariantQualifier('Garmin', 'Fenix 8', 'Garmin Fenix 8 Ceramic LTE'), '');
  assert.equal(
    watchVariantQualifier('Samsung', 'Galaxy Watch8 44mm', 'Samsung Galaxy Watch8 Ceramic'),
    ''
  );
});

test('an accessory beside a ceramic word is not a ceramic case', () => {
  const base = 'apple:watch-series-9:unknown';
  for (const title of [
    'Apple Watch Series 9 Kính cường lực ceramic',
    'Apple Watch Series 9 phim dán ceramic',
    'Apple Watch Series 9 Dây đeo gốm',
    'Apple Watch Series 9 Ốp gốm',
    'Apple Watch Series 9 ceramic coating',
    'Apple Watch Series 9 kính ceramic 9H',
  ]) {
    assert.equal(keyOf(title), base, title);
  }
  // Series 9 to 11 have no ceramic case: a ceramic back, glass or coating there is not one, and
  // an aluminium word rules it out on any series.
  for (const title of [
    'Apple Watch Series 10 46mm Mặt lưng Ceramic',
    'Apple Watch Series 10 46mm Ceramic-Shield',
    'Apple Watch Series 11 42mm Ion-X Ceramic glass',
    'Apple Watch Series 11 42mm kính Ion-X phủ gốm',
    'Apple Watch Series 9 45mm nhôm viền đen, mặt lưng gốm',
    'Apple Watch Series 10 46mm Viền Gốm',
    'Apple Watch Ceramic Series 5',
  ]) {
    assert.doesNotMatch(keyOf(title), /ceramic/, title);
  }
  assert.equal(
    keyOf('Apple Watch Series 12 42mm nhôm mặt lưng gốm'),
    'apple:watch-series-12-42mm:unknown'
  );
  // A band or glass after the case word still describes the watch.
  assert.equal(
    keyOf('Apple Watch Series 12 42mm Viền Gốm dây Milan'),
    'apple:watch-series-12-42mm-ceramic:unknown'
  );
  assert.equal(
    keyOf('Apple Watch Series 12 42mm Vỏ gốm kính sapphire'),
    'apple:watch-series-12-42mm-ceramic:unknown'
  );
});

test('namesCeramicCase reads the case, not the glass', () => {
  const w = 'Apple Watch Series 12 42mm';
  for (const yes of ['viền gốm', 'Ceramic case', 'CERAMIC', 'vỏ gom', 'Gốm Trắng']) {
    assert.equal(namesCeramicCase(`${w} ${yes}`), true, yes);
  }
  for (const no of [
    'Ceramic Shield 2',
    'ceramic shield',
    'Ceramic-Shield',
    'gomi',
    'dây gốmx',
    'nhôm gốm',
    'gồm',
    '',
  ]) {
    assert.equal(namesCeramicCase(`${w} ${no}`), false, no);
  }
  // Only a Series 12 or later: Series 11 and an unnumbered watch have no ceramic case.
  assert.equal(namesCeramicCase('Apple Watch Series 11 42mm viền gốm'), false);
  assert.equal(namesCeramicCase('Apple Watch viền gốm'), false);
  assert.equal(namesCeramicCase('Apple Watch Series 13 46mm viền gốm'), true);
});

test('the matcher keeps ceramic apart from aluminium and titanium', () => {
  assert.equal(readVariantAttributes('Apple Watch Series 12 42mm Gốm').material, 'ceramic');
  assert.equal(
    readVariantAttributes('Apple Watch Series 12 42mm Cellular Ceramic').material,
    'ceramic'
  );
  assert.equal(
    readVariantAttributes('Apple Watch Series 12 42mm Cellular Titanium Ceramic').material,
    'titanium'
  );
  // The material word wins over GPS + Cellular, and the watch is then cellular (DOS/Rate#3490).
  const gpsCeramic = readVariantAttributes('Apple Watch Series 12 GPS + Cellular Ceramic');
  assert.equal(gpsCeramic.material, 'ceramic');
  assert.equal(gpsCeramic.connectivity, 'cellular');
  assert.deepEqual(
    conflictingVariantAttributes(
      'Apple Watch Series 12 GPS + Cellular 46mm viền Ceramic',
      'Apple Watch Series 12 46mm Cellular Ceramic',
      'smartwatches'
    ),
    []
  );
  assert.deepEqual(
    conflictingVariantAttributes(
      'Apple Watch Series 12 GPS + Cellular 46mm viền Ceramic',
      'Apple Watch Series 12 GPS 46mm viền nhôm',
      'smartwatches'
    ),
    ['connectivity', 'material']
  );
  assert.equal(
    readVariantAttributes('Apple Watch Series 12 GPS + Cellular 46mm dây Milan Titan').material,
    null
  );
  assert.equal(
    readVariantAttributes('Apple Watch Series 12 Cellular Ceramic Shield').material,
    null
  );
  const watch = (a: string, b: string) => conflictingVariantAttributes(a, b, 'smartwatches');
  assert.deepEqual(
    watch('Apple Watch Series 12 42mm Cellular Ceramic', 'Apple Watch Series 12 42mm Cellular'),
    ['material']
  );
  assert.deepEqual(
    watch(
      'Apple Watch Series 12 42mm Cellular Ceramic',
      'Apple Watch Series 12 42mm Cellular Titanium'
    ),
    ['material']
  );
  assert.deepEqual(
    watch('Apple Watch Series 12 42mm Cellular Ceramic', 'Apple Watch Series 12 42mm Gốm 5G'),
    []
  );
  // Aluminium with Ceramic Shield glass is still aluminium.
  assert.deepEqual(
    watch('Apple Watch Series 12 42mm Cellular Ceramic Shield', 'Apple Watch Series 12 42mm 5G'),
    []
  );
});
