import assert from 'node:assert/strict';

import { modelTokens, rankModelCandidates } from '../model-match';

// Catalogue search candidates ranked against a listing title (DOS/Rate#1379):
// the model the title names first, never one that only contains it.

const m = (slug: string, name: string, storage_gb = 128) => ({
  slug,
  name,
  brand: name.split(' ')[0],
  model: name.replace(/^\S+\s/, '').replace(/\s\d+(GB|TB)$/, ''),
  storage_gb,
});

const IPHONE_16 = m('apple-iphone-16-128gb', 'Apple iPhone 16 128GB');
const IPHONE_16_256 = m('apple-iphone-16-256gb', 'Apple iPhone 16 256GB', 256);
const IPHONE_16E = m('apple-iphone-16e-128gb', 'Apple iPhone 16e 128GB');
const IPHONE_16_PLUS = m(
  'apple-iphone-16-plus-256gb',
  'Apple iPhone 16 Plus 256GB',
  256
);
const IPHONE_16_PRO_MAX = m(
  'apple-iphone-16-pro-max-256gb',
  'Apple iPhone 16 Pro Max 256GB',
  256
);
const S24 = m('samsung-galaxy-s24-256gb', 'Samsung Galaxy S24 256GB', 256);
const S24_ULTRA = m(
  'samsung-galaxy-s24-ultra-256gb',
  'Samsung Galaxy S24 Ultra 256GB',
  256
);

const best = (q: string, list: (typeof IPHONE_16)[], gb?: number) =>
  rankModelCandidates(q, list, gb)[0]!.slug;

// The search answers in no useful order: the 16e first, as on rate.vn.
const searched = [IPHONE_16E, IPHONE_16_PLUS, IPHONE_16, IPHONE_16_PRO_MAX];

assert.equal(best('Apple iPhone 16 128GB', searched), IPHONE_16.slug);
assert.equal(best('iphone 16', searched), IPHONE_16.slug);
assert.equal(
  best('Điện thoại Apple iPhone 16 128GB Chính hãng VN/A', searched),
  IPHONE_16.slug
);
// The other direction (DOS/Rate#594): a 16e title is never the 16.
assert.equal(best('Apple iPhone 16e 128GB', searched), IPHONE_16E.slug);
assert.equal(
  best('iPhone 16E 128GB | Chính hãng VN/A', [IPHONE_16, IPHONE_16E]),
  IPHONE_16E.slug
);
assert.equal(best('iPhone 16 Plus 256GB', searched), IPHONE_16_PLUS.slug);
assert.equal(
  best('Apple iPhone 16 Pro Max 256GB', searched),
  IPHONE_16_PRO_MAX.slug
);
assert.equal(
  best('Samsung Galaxy S24 Ultra', [S24, S24_ULTRA]),
  S24_ULTRA.slug
);
assert.equal(best('Samsung Galaxy S24 256GB', [S24_ULTRA, S24]), S24.slug);
// "e-SIM" is not the 16e.
assert.equal(best('iPhone 16 128GB e-SIM', searched), IPHONE_16.slug);
// "+" is Plus.
const S24_PLUS = m(
  'samsung-galaxy-s24-plus-256gb',
  'Samsung Galaxy S24+ 256GB',
  256
);
assert.equal(best('Samsung Galaxy S24 256GB', [S24_PLUS, S24]), S24.slug);
assert.equal(best('Galaxy S24+', [S24, S24_PLUS]), S24_PLUS.slug);
assert.equal(best('Galaxy S24 Plus', [S24, S24_PLUS]), S24_PLUS.slug);
// Letters glued to the model number make another model.
const X14 = m('xiaomi-14-256gb', 'Xiaomi 14 256GB', 256);
const X14T = m('xiaomi-14t-256gb', 'Xiaomi 14T 256GB', 256);
const X14T_PRO = m('xiaomi-14t-pro-512gb', 'Xiaomi 14T Pro 512GB', 512);
assert.equal(best('Xiaomi 14 5G', [X14T, X14T_PRO, X14]), X14.slug);
assert.equal(best('Xiaomi 14T 256GB', [X14, X14T_PRO, X14T]), X14T.slug);
assert.equal(best('Xiaomi 14T Pro 1TB', [X14T, X14, X14T_PRO]), X14T_PRO.slug);
const R13 = m('xiaomi-redmi-13-128gb', 'Xiaomi Redmi 13 128GB');
const R13C = m('xiaomi-redmi-13c-128gb', 'Xiaomi Redmi 13C 128GB');
assert.equal(best('Xiaomi Redmi 13', [R13C, R13]), R13.slug);
assert.equal(best('Redmi 13C', [R13, R13C]), R13C.slug);
// A repeated suffix counts twice: the M4 Pro chip is not the M4.
const MBP_M4 = m(
  'apple-macbook-pro-m4-512gb',
  'Apple MacBook Pro M4 512GB',
  512
);
const MBP_M4_PRO = m(
  'apple-macbook-pro-m4-pro-512gb',
  'Apple MacBook Pro M4 Pro 512GB',
  512
);
assert.equal(best('MacBook Pro M4', [MBP_M4_PRO, MBP_M4]), MBP_M4.slug);
assert.equal(best('MacBook Pro M4 Pro', [MBP_M4, MBP_M4_PRO]), MBP_M4_PRO.slug);
// A region label in the name is not a model letter.
const IPHONE_16_VNA = m(
  'apple-iphone-16-128gb-vn',
  'Apple iPhone 16 VN/A 128GB'
);
assert.equal(
  best('iPhone 16', [IPHONE_16E, IPHONE_16_VNA]),
  IPHONE_16_VNA.slug
);

// The storage size breaks a tie between sizes of one model.
assert.equal(
  best('iPhone 16', [IPHONE_16, IPHONE_16_256], 256),
  IPHONE_16_256.slug
);
// Equal candidates keep the search order.
assert.equal(best('iPhone 16', [IPHONE_16_256, IPHONE_16]), IPHONE_16_256.slug);
assert.deepEqual(rankModelCandidates('anything', []), []);

assert.deepEqual(modelTokens('Apple iPhone 16e 128GB'), [
  'apple',
  'iphone',
  '16',
  '~e',
]);
assert.deepEqual(modelTokens('Galaxy S24+ 1TB 5G'), ['galaxy', 's24', 'plus']);
assert.deepEqual(modelTokens('Điện thoại'), ['dien', 'thoai']);

// Dual 4G/5G phones: a 5G query ranks the 5G model first, and a 4G/non-5G query
// ranks the 4G model first when both exist in the catalog (DOS/Rate#2029).
const A17_4G = m('samsung-galaxy-a17-128gb', 'Samsung Galaxy A17 128GB');
const A17_5G = m('samsung-galaxy-a17-5g-128gb', 'Samsung Galaxy A17 5G 128GB');
assert.equal(
  best('Samsung Galaxy A17 5G 128GB', [A17_4G, A17_5G], 128),
  A17_5G.slug
);
assert.equal(
  best('Samsung Galaxy A17 4G 128GB', [A17_5G, A17_4G], 128),
  A17_4G.slug
);
assert.equal(
  best('Samsung Galaxy A17 128GB', [A17_5G, A17_4G], 128),
  A17_4G.slug
);
assert.equal(
  best('Samsung Galaxy A17 128GB tặng sim 5G', [A17_5G, A17_4G], 128),
  A17_4G.slug
);
assert.equal(
  best('Samsung Galaxy A17 128GB tang sim 5G', [A17_5G, A17_4G], 128),
  A17_4G.slug
);
assert.equal(
  best('Samsung Galaxy A17 4G 128GB (Sim 5G)', [A17_5G, A17_4G], 128),
  A17_4G.slug
);
assert.equal(
  best('Samsung Galaxy A17 128GB [Ưu đãi SIM 5G]', [A17_5G, A17_4G], 128),
  A17_4G.slug
);

// Do not jump to an unrelated 5G model when the matched base model has no 4G/5G split.
const S25_NO_5G_LABEL = m(
  'samsung-galaxy-s25-256gb',
  'Samsung Galaxy S25 256GB',
  256
);
const A55_5G_LABEL = m(
  'samsung-galaxy-a55-256gb',
  'Samsung Galaxy A55 5G 256GB',
  256
);
assert.equal(
  best('Samsung Galaxy S25 5G 256GB', [S25_NO_5G_LABEL, A55_5G_LABEL], 256),
  S25_NO_5G_LABEL.slug
);

console.warn('  ✅ lookup ranks the model a title names first (#1379)');
