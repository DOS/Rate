import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { formatPercent, formatPlainPercent, NBSP } from '../locale-format';
import { localizeVariantLabel } from '../variant-label-locale';

// DOS/Rate#2343 real-estate unit labels, #2344 home stat plural and cs label,
// #2345 Vietnamese decimal comma in percentages.

// #2345: vi gets a decimal comma, en keeps the dot, cs keeps comma and NBSP.
assert.equal(formatPercent(92.4, 'vi'), '92,4%');
assert.equal(formatPercent(1.5, 'vi', { digits: 1 }), '1,5%');
assert.equal(formatPercent(100, 'vi'), '100%');
assert.equal(formatPercent(13.1, 'vi', { spaced: true }), '13,1 %');
assert.equal(formatPercent(-13.1, 'vi'), '-13,1%');
assert.equal(formatPercent(92.4, 'en'), '92.4%');
assert.equal(formatPercent(92.4, 'cs'), `92,4${NBSP}%`);
assert.equal(formatPlainPercent(92.4, 'vi'), '92,4');
assert.equal(formatPlainPercent('5.0', 'vi'), '5,0');
assert.equal(formatPlainPercent(40, 'vi'), '40');
assert.equal(formatPlainPercent('n/a', 'vi'), 'n/a');
assert.equal(formatPlainPercent(null, 'vi'), '');
assert.equal(formatPlainPercent(92.4, 'en'), '92.4');
assert.equal(formatPlainPercent(92.4, 'cs'), '92,4');

// #2343: known unit types follow the page language, anything else is kept.
assert.equal(
  localizeVariantLabel('Căn hộ 2 phòng ngủ', 'vi'),
  'Căn hộ 2 phòng ngủ'
);
assert.equal(
  localizeVariantLabel('Căn hộ 2 phòng ngủ', 'en'),
  '2-bedroom apartment'
);
assert.equal(
  localizeVariantLabel('Căn hộ 1 phòng ngủ', 'en'),
  '1-bedroom apartment'
);
assert.equal(
  localizeVariantLabel('Căn hộ 3 phòng ngủ', 'cs'),
  'Byt s 3 ložnicemi'
);
assert.equal(
  localizeVariantLabel('Căn hộ 1 phòng ngủ', 'cs'),
  'Byt s 1 ložnicí'
);
assert.equal(localizeVariantLabel('Căn hộ Studio', 'en'), 'Studio apartment');
assert.equal(localizeVariantLabel('Căn hộ Studio', 'cs'), 'Garsoniéra');
assert.equal(
  localizeVariantLabel('Shophouse thương mại', 'en'),
  'Commercial shophouse'
);
assert.equal(
  localizeVariantLabel('Shophouse thương mại', 'cs'),
  'Komerční shophouse'
);
assert.equal(
  localizeVariantLabel('Biệt thự & Nhà phố', 'en'),
  'Villas & townhouses'
);
assert.equal(
  localizeVariantLabel('Biệt thự & Nhà phố', 'cs'),
  'Vily a řadové domy'
);
assert.equal(localizeVariantLabel('256GB', 'en'), '256GB');
assert.equal(localizeVariantLabel('Penthouse', 'cs'), 'Penthouse');
assert.equal(localizeVariantLabel('Căn hộ 2 phòng ngủ'), 'Căn hộ 2 phòng ngủ');

// #2344: the merchant card stat is an ICU message, so 1 is singular in en.
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');
const home = JSON.parse(read('../../../locales/en.json')).homePage;
assert.match(
  home.productsShortUnit,
  /plural,\s*one \{# item\} other \{# items\}/
);
assert.equal(
  JSON.parse(read('../../../locales/cs.json')).homePage.ratingsAndProductsLabel,
  'Hodnocení a produkty'
);
for (const loc of ['vi', 'cs']) {
  assert.match(
    JSON.parse(read(`../../../locales/${loc}.json`)).homePage.productsShortUnit,
    /^\{count\} /
  );
}
const page = read('../../app/[locale]/page.tsx');
assert.match(page, /tHome\('productsShortUnit', \{ count: productCount \}\)/);
assert.equal(
  /\{productCount\} \{tHome\('productsShortUnit'\)\}/.test(page),
  false
);

console.log('✅ i18n-copy-format passed');
