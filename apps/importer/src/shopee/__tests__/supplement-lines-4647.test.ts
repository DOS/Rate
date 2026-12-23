/**
 * DOS/Rate#4647: one supplement sold by several sellers under different sales copy keys to one
 * master. Titles and keys are the live Production rows (read-only, 2026-12-23).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer, supplementLineModel } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string, brand: string, categorySlug = 'supplements'): string =>
  normalizer.normalize({ platform: 'tiki', title, brand, categorySlug } as unknown as ShopeeProduct)
    .model_key;

const BLACKMORES_MEN_50 =
  'blackmores:vitamin-tong-hop-ho-tro-suc-khoe-nam-gioi-multivitamin-50-vien:unknown';
const KUDOS_ACTIVE_LIFE_30 =
  'kudos:vien-uong-active-life-bo-sung-vitamin-va-khoang-cho-30-vien:unknown';

test('Blackmores Multivitamin for Men: every seller wording joins the published master', () => {
  for (const title of [
    'Vitamin Tổng Hợp Hỗ Trợ Sức Khỏe Nam Giới Blackmores Multivitamin For Men Lọ 50 Viên',
    'Vitamin tổng hợp dành cho nam Blackmores multivitamin for men 50 viên',
    "Viên uống Blackmores Men's Multivitamin For Men hỗ trợ sức khỏe nam giới (50 viên) - Hàng chính hãng",
    'Blackmores Multi-Vitamin for Men (Hộp 50 viên)',
  ]) {
    assert.equal(keyOf(title, 'Blackmores'), BLACKMORES_MEN_50, title);
  }
});

test('Kudos Active Life: both seller wordings join the published master', () => {
  for (const title of [
    'Viên Uống KUDOS Active Life Bổ Sung Vitamin và Khoáng Cho Cơ Thể 30 viên',
    'TPBVSK Viên uống KUDOS ACTIVE LIFE bổ sung vitamin tổng hợp và nhân sâm (30 viên/hộp)',
  ]) {
    assert.equal(keyOf(title, 'Kudos'), KUDOS_ACTIVE_LIFE_30, title);
  }
});

test('another pack of a known line keeps its own key', () => {
  const key = keyOf('Viên uống Blackmores Multivitamin For Men (Chai 90 viên)', 'Blackmores');
  assert.equal(
    key,
    'blackmores:vitamin-tong-hop-ho-tro-suc-khoe-nam-gioi-multivitamin-90-vien:unknown'
  );
});

test('a sister line, a bundle, a gift or an unclear pack is not taken', () => {
  for (const [brand, title] of [
    ['Blackmores', 'Blackmores Multivitamin For Women 50 viên'],
    ['Blackmores', 'Blackmores Multivitamin For Men Performance 50 viên'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50+ (50 viên)'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50 Plus lọ 50 viên'],
    ['Blackmores', 'Combo 2 lọ Blackmores Multivitamin For Men 50 viên'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50 viên x2'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50 viên x 2 hộp'],
    ['Blackmores', '3 hộp Blackmores Multivitamin For Men 50 viên'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50 viên + Fish Oil 1000'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50 viên tặng 10 viên'],
    ['Blackmores', 'Blackmores Multivitamin For Men 50 viên / 90 viên'],
    ['Blackmores', 'Vitamin tổng hợp Blackmores Multivitamin For Men'],
    ['Kudos', 'Viên sủi KUDOS Active Life 20 viên'],
    ['Kudos', 'Viên Uống KUDOS Stress Relief Hỗ Trợ Giảm Căng Thẳng 30 viên'],
  ] as const) {
    assert.equal(supplementLineModel('supplements', brand, title), null, title);
  }
});

test('the rule needs the brand and the supplements category', () => {
  const title = 'Multivitamin For Men 50 viên';
  assert.equal(supplementLineModel('supplements', 'Swisse', title), null);
  assert.equal(supplementLineModel('cosmetics', 'Blackmores', title), null);
  assert.equal(supplementLineModel('mother-baby', 'Blackmores', title), null);
});

test('different products that look alike across sellers keep their live keys', () => {
  for (const [title, brand, category, key] of [
    [
      'Viên Uống KUDOS Stress Relief Hỗ Trợ Giảm Căng Thẳng 30 viên',
      'Kudos',
      'supplements',
      'kudos:vien-uong-stress-relief-ho-tro-giam-cang-thang-30:unknown',
    ],
    [
      'Viên Uống Vitamin Tổng Hợp DHC Multi Vitamin (60 ngày) Nhật Bản',
      'DHC',
      'supplements',
      'dhc:vien-uong-vitamin-tong-hop-multi-vitamin-nhat-ban:unknown',
    ],
    [
      'Sữa Nan Optipro Plus số 1 6HMO (cho bé 0-6 tháng) 800g',
      'Nestlé NAN',
      'mother-baby',
      'nestle-nan:sua-optipro-plus-so-1-6hmo-800g:unknown',
    ],
  ] as const) {
    assert.equal(keyOf(title, brand, category), key, title);
  }
});
