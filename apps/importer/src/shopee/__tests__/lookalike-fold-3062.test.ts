/**
 * DOS/Rate#3062: a seller title written with look-alike letters ("Watᴄh SE 3 GPЅ") failed keying
 * and turned a Lazada cycle red. Look-alikes fold to ASCII before a title is keyed; Vietnamese
 * letters with diacritics and the characters a name displays (m², ™) are left as they are.
 */
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { foldLookalikes } from '../lookalike-fold.js';
import {
  ProductNormalizer,
  detectCategorySlug,
  isAccessoryTitle,
  type NormalizedProductCandidate,
} from '../product-normalizer.js';
import { readVariantAttributes } from '../variant-attributes.js';

const REPORTED = 'Apple Watᴄh SE 3 GPЅ 44mm Aluminium Case - Sport Band';
const PLAIN = 'Apple Watch SE 3 GPS 44mm Aluminium Case - Sport Band';

const normalizer = new ProductNormalizer();
const candidateFor = (title: string, categorySlug?: string): NormalizedProductCandidate =>
  normalizer.normalize({
    ...(categorySlug ? { categorySlug } : {}),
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
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);

test('the reported title folds to plain ASCII', () => {
  assert.equal(foldLookalikes(REPORTED), PLAIN);
  assert.equal(foldLookalikes(PLAIN), PLAIN);
});

test('the reported title keys exactly like its plain twin, not as an iPhone', () => {
  const lookalike = candidateFor(REPORTED);
  const plain = candidateFor(PLAIN);
  assert.equal(lookalike.item_key, plain.item_key);
  assert.equal(lookalike.model_key, plain.model_key);
  assert.equal(lookalike.name, plain.name);
  assert.equal(lookalike.brand, 'Apple');
  assert.notEqual(lookalike.model_key, 'apple:iphone:unknown');
  assert.match(lookalike.model_key, /^apple:watch-se-3-44mm:/);
  assert.equal(lookalike.category_slug, plain.category_slug);
  assert.equal(lookalike.category_slug, 'smartwatches');
});

test('every entry point that reads a raw title folds it', () => {
  assert.equal(detectCategorySlug(REPORTED), detectCategorySlug(PLAIN));
  assert.equal(isAccessoryTitle(REPORTED), isAccessoryTitle(PLAIN));
  assert.deepEqual(
    readVariantAttributes('Apple Watᴄh Series 11 LTE 46mm'),
    readVariantAttributes('Apple Watch Series 11 LTE 46mm')
  );
  assert.equal(readVariantAttributes('Apple Watᴄh Series 11 GPЅ + Cellular').connectivity, null);
});

test('Latin small capitals, Cyrillic and Greek look-alikes fold to ASCII', () => {
  assert.equal(foldLookalikes('ꜱᴀᴍꜱᴜɴɢ ɢᴀʟᴀxʏ'), 'samsung galaxy');
  assert.equal(foldLookalikes('ЅАМЅUNG Galaxy Ѕ25'), 'SAMSUNG Galaxy S25');
  assert.equal(foldLookalikes('\u0391pple \u039cacBook \u03a1ro'), 'Apple MacBook Pro');
  assert.equal(foldLookalikes('iPhоne 15 Рro'), 'iPhone 15 Pro');
  assert.equal(foldLookalikes('ıPhone'), 'iPhone');
});

test('full-width, mathematical, enclosed and ligature letters fold to ASCII', () => {
  assert.equal(foldLookalikes('Ｓamsung　Ｇalaxy　２５６ＧＢ'), 'Samsung Galaxy 256GB');
  assert.equal(foldLookalikes('𝗦𝗮𝗺𝘀𝘂𝗻𝗴 𝑮𝒂𝒍𝒂𝒙𝒚'), 'Samsung Galaxy');
  assert.equal(foldLookalikes('Ⓢamsung'), 'Samsung');
  assert.equal(foldLookalikes('ofﬁce ﬂagship'), 'office flagship');
  assert.equal(foldLookalikes('Galaxy Ⅱ'), 'Galaxy II');
});

test('invisible characters inside a word are dropped', () => {
  assert.equal(foldLookalikes('Wat​ch'), 'Watch');
  assert.equal(foldLookalikes('Sam­sung'), 'Samsung');
  assert.equal(foldLookalikes('﻿Apple Watch'), 'Apple Watch');
  assert.equal(foldLookalikes('Wa‍tch'), 'Watch');
  // A joiner in an emoji sequence stays.
  assert.equal(foldLookalikes('👨‍👩'), '👨‍👩');
});

const VIETNAMESE = [
  'Điện thoại Samsung Galaxy S25 Ultra 256GB chính hãng',
  'Máy lọc không khí Philips AC0650/10 dành cho phòng 44 m²',
  'Sữa bột Similac Total Protection 0+ 380g',
  'ắ ằ ẳ ẵ ặ ấ ầ ẩ ẫ ậ ế ề ể ễ ệ ố ồ ổ ỗ ộ ớ ờ ở ỡ ợ ứ ừ ử ữ ự ỳ ỷ ỹ ỵ đ Đ ơ ư Ơ Ư',
  'Tai nghe không dây Sony WH-1000XM5 - Bảo hành 12 tháng',
  'Đồng hồ thông minh Apple Watch Series 11 GPS 46mm',
];

test('Vietnamese titles are unchanged, composed or decomposed', () => {
  for (const title of VIETNAMESE) {
    assert.equal(foldLookalikes(title), title, title);
    assert.equal(foldLookalikes(title.normalize('NFD')).normalize('NFC'), title, title);
  }
});

test('names keep m², m³, ™, ½ and ℃ (a blanket NFKC would rewrite them)', () => {
  const name = 'Máy lọc 44 m² 170 m³/giờ Philips™ ½ lít 25℃';
  assert.equal(foldLookalikes(name), name);
});

test('genuine Cyrillic and Greek words stay; only a mixed word folds', () => {
  assert.equal(
    foldLookalikes('Привет \u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac'),
    'Привет \u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac'
  );
  assert.equal(foldLookalikes('Samsung Телефон'), 'Samsung Телефон');
  assert.equal(foldLookalikes('Ѕ25'), 'S25');
});

test('Vietnamese titles key exactly as before', () => {
  for (const title of [
    'Điện thoại Samsung Galaxy S25 Ultra 256GB chính hãng',
    'Đồng hồ thông minh Apple Watch Series 11 GPS 46mm',
  ]) {
    const key = candidateFor(title).model_key;
    assert.equal(candidateFor(title.normalize('NFD')).model_key, key, title);
    assert.notEqual(key, 'apple:iphone:unknown');
  }
  assert.match(
    candidateFor('Điện thoại Samsung Galaxy S25 Ultra 256GB chính hãng').model_key,
    /^samsung:galaxy-s25-ultra:256gb$/
  );
});

test('non-string and empty input fold to an empty string', () => {
  assert.equal(foldLookalikes(''), '');
  assert.equal(foldLookalikes(undefined as unknown as string), '');
  assert.equal(foldLookalikes(null as unknown as string), '');
});

test('a long title folds in linear time', () => {
  const long = `${'Watᴄh GPЅ '.repeat(5_000)}ᴄ`;
  const out = foldLookalikes(long);
  assert.equal(out.startsWith('Watch GPS Watch GPS'), true);
  assert.equal(out.endsWith('c'), true);
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'foldLookalikes on a long title',
    count => {
      const title = `${'Watᴄh GPЅ '.repeat(count)}ᴄ`;
      return () => foldLookalikes(title);
    },
    20_000,
    REDOS_LINEAR_OPTIONS
  );
});

test('bidi marks, tag characters and variation selectors inside a word are dropped', () => {
  const cp = (...codes: number[]) => String.fromCodePoint(...codes);
  for (const hidden of [
    cp(0x200e),
    cp(0x200f),
    cp(0x202a),
    cp(0x202c),
    cp(0x2066),
    cp(0x2069),
    cp(0x061c),
    cp(0x2063),
    cp(0xfe0f),
    cp(0xe0100),
    cp(0xe0063),
  ]) {
    assert.equal(
      foldLookalikes(`Wat${hidden}ch`),
      'Watch',
      `U+${hidden.codePointAt(0)!.toString(16)}`
    );
  }
  // An emoji keeps its variation selector: no letter stands next to it.
  assert.equal(foldLookalikes(`Quà ${cp(0x2764, 0xfe0f)} tặng`), `Quà ${cp(0x2764, 0xfe0f)} tặng`);
});

test('Latin alpha and script g, Armenian oh and Cyrillic U fold inside a mixed word', () => {
  assert.equal(foldLookalikes('W\u0251tch'), 'Watch');
  assert.equal(foldLookalikes('Samsun\u0261'), 'Samsung');
  assert.equal(foldLookalikes('Wat\u0585h'), 'Watoh');
  assert.equal(foldLookalikes('\u04aePhone5'), 'YPhone5');
});
