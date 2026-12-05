import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localizeColorName, localizeColorNames } from '../color-names';

const here = dirname(fileURLToPath(import.meta.url));

function main() {
  // The colors DOS/Rate#2634 lists, in the en locale: the base color is
  // English, the marketing suffix stays.
  const cases: Array<[string, string]> = [
    ['Tím Cobalt', 'Purple Cobalt'],
    ['Xanh Da Trời', 'Sky Blue'],
    ['Đen', 'Black'],
    ['Trắng', 'White'],
    ['Xanh Lưu Ly', 'Ultramarine'],
    ['Xanh Mòng Két', 'Teal'],
    ['Hồng', 'Pink'],
    ['Hồng Rosé', 'Pink Rosé'],
    ['Đen Graphite', 'Black Graphite'],
    ['Trắng Cream', 'White Cream'],
    ['Xanh Mint', 'Mint Green'],
    ['Xanh Mây Trời', 'Cloud Blue'],
    ['Tím Phong Lan', 'Orchid Purple'],
    ['Xám', 'Gray'],
    ['Vàng', 'Yellow'],
    ['Đỏ', 'Red'],
    ['Cam', 'Orange'],
    ['Bạc', 'Silver'],
    ['  Đen   Graphite  ', 'Black Graphite'],
    ['đen', 'Black'],
    // Compounds are read whole, never word by word.
    ['Vàng Hồng', 'Rose Gold'],
    ['Hồng Vàng', 'Rose Gold'],
    ['vàng hồng', 'Rose Gold'],
    ['Tím Than', 'Dark Purple'],
    ['Vàng Hồng Titan', 'Rose Gold Titanium'],
    ['Titan', 'Titanium'],
    ['Xanh Dương', 'Blue'],
    ['Xanh Navy', 'Navy Blue'],
    ['Xanh Lá', 'Green'],
    ['Hồng Rosé Gold', 'Pink Rosé Gold'],
  ];
  for (const [vi, en] of cases) {
    assert.equal(localizeColorName(vi, 'en'), en, `${vi} in en`);
  }
  // NFD input (decomposed accents) matches too.
  assert.equal(localizeColorName('Đen'.normalize('NFD'), 'en'), 'Black');

  // Vietnamese keeps the stored text.
  for (const [vi] of cases) {
    assert.equal(localizeColorName(vi, 'vi'), vi.trim(), `${vi} in vi`);
  }

  // Czech (DOS/Rate#2799): whole phrases, the adjective first, the marketing
  // suffix kept, and a name the map half covers keeps the stored text.
  const csCases: Array<[string, string]> = [
    ['Titan Sa Mạc', 'Pouštní titan'],
    ['Titan Tự Nhiên', 'Přírodní titan'],
    ['Titan Trắng', 'Bílý titan'],
    ['Titan Đen', 'Černý titan'],
    ['Đen Titan', 'Černý titan'],
    ['Vàng Titan', 'Zlatý titan'],
    ['Vàng Hồng Titan', 'Růžově zlatý titan'],
    ['Tím Shadow', 'Fialová Shadow'],
    ['Xanh Shadow', 'Modrá Shadow'],
    ['Đen Graphite', 'Černá Graphite'],
    ['Trắng Cream', 'Bílá Cream'],
    ['Trời Đêm', 'Noční obloha'],
    ['Trắng Ánh Sao', 'Hvězdná bílá'],
    ['Đen', 'Černá'],
    ['Xanh Mây Trời', 'Světle modrá'],
    ['Tím Phong Lan', 'Orchidejová fialová'],
    ['Vàng Hồng', 'Růžové zlato'],
  ];
  for (const [vi, cs] of csCases) {
    assert.equal(localizeColorName(vi, 'cs'), cs, `${vi} in cs`);
  }
  assert.equal(localizeColorName('Tím Mộng Mơ', 'cs'), 'Tím Mộng Mơ');
  assert.equal(localizeColorName('Xanh Rêu', 'cs'), 'Xanh Rêu');
  assert.equal(localizeColorName('Natural Titanium', 'cs'), 'Natural Titanium');

  // Unknown colors, English colors and a name the map only half covers keep the
  // stored text.
  assert.equal(localizeColorName('Titan Sa Mạc', 'en'), 'Titan Sa Mạc');
  assert.equal(localizeColorName('Xanh Rêu', 'en'), 'Xanh Rêu');
  assert.equal(localizeColorName('Xanh', 'en'), 'Xanh');
  // A token left untranslated, with or without diacritics, keeps the original.
  assert.equal(localizeColorName('Tím Mộng Mơ', 'en'), 'Tím Mộng Mơ');
  assert.equal(localizeColorName('Tím Nhat', 'en'), 'Tím Nhat');
  assert.equal(localizeColorName('Đen Nham', 'en'), 'Đen Nham');
  assert.equal(localizeColorName('Hồng Dam', 'en'), 'Hồng Dam');
  assert.equal(localizeColorName('Than', 'en'), 'Than');
  assert.equal(localizeColorName('Xanh Than', 'en'), 'Xanh Than');
  assert.notEqual(localizeColorName('Vàng Hồng', 'en'), 'Yellow Pink');
  assert.notEqual(localizeColorName('Hồng Vàng', 'en'), 'Pink Yellow');
  assert.equal(localizeColorName('Natural Titanium', 'en'), 'Natural Titanium');
  assert.equal(localizeColorName('Camera Black', 'en'), 'Camera Black');
  assert.equal(localizeColorName('', 'en'), '');
  assert.equal(localizeColorName(null, 'en'), '');

  assert.deepEqual(
    localizeColorNames(['Hồng Rosé', ' ', 'Đen Graphite', null], 'en'),
    ['Pink Rosé', 'Black Graphite']
  );
  assert.deepEqual(localizeColorNames(undefined, 'en'), []);

  // The item page chips and the versus colors row both go through the map.
  const page = readFileSync(
    join(here, '../../app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.match(page, /localizeColorNames\(product\.colors, locale\)/);
  const compare = readFileSync(
    join(here, '../../components/compare/CompareWorkspace.tsx'),
    'utf8'
  );
  assert.match(compare, /localizeColorNames\(/);

  console.log('✅ Color names suite passed (DOS/Rate#2634)');
}

main();
