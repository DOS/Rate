/**
 * DOS/Rate#3608: a laptop keys apart by the RAM its title states. The same model with another
 * RAM is another SKU at 1.3 to 1.6 times the price (the five MacBook Pro listings of #3490).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { ProductNormalizer } from '../product-normalizer.js';
import {
  conflictingVariantAttributes,
  namesLaptopSkuCode,
  readLaptopRam,
  withLaptopRamSuffix,
} from '../variant-attributes.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string, categorySlug = 'laptops'): string | null => {
  const r = normalizer.normalize({
    itemId: 'x',
    shopId: 'x',
    title,
    categorySlug,
    priceMin: 1,
    priceMax: 1,
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);
  return r.keyable === false ? null : r.model_key;
};

test('readLaptopRam reads a RAM word, a DDR word or a RAM/storage pair, never a bare size', () => {
  assert.equal(readLaptopRam('Lenovo IdeaPad Slim 3 i5 8GB/512GB'), 8);
  assert.equal(readLaptopRam('Asus Vivobook 14 RAM 16GB SSD 512GB'), 16);
  assert.equal(readLaptopRam('HP 15s Ryzen 5 8GB RAM 256GB SSD'), 8);
  assert.equal(readLaptopRam('Acer Aspire 5 DDR5 16GB 512GB'), 16);
  assert.equal(readLaptopRam('MacBook Pro 14 M5 Pro 48GB/1TB'), 48);
  // a bare size is storage, not RAM
  assert.equal(readLaptopRam('Dell Inspiron 15 3520 128GB'), null);
  assert.equal(readLaptopRam('Dell Inspiron 15 3520 512GB SSD'), null);
  // more than one RAM in a name: none
  assert.equal(readLaptopRam('Laptop 8GB RAM hoặc 16GB RAM'), null);
  // a pair whose second number is no storage
  assert.equal(readLaptopRam('RTX 4060 8GB/16GB'), null);
});

test('the same laptop with another RAM keys apart; no RAM keeps the base key', () => {
  const r8 = keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 8GB/512GB');
  const r16 = keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 16GB/512GB');
  const none = keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 512GB');
  assert.equal(r8, 'lenovo:ideapad-slim-3-15iah8-8gb-ram:512gb');
  assert.equal(r16, 'lenovo:ideapad-slim-3-15iah8-16gb-ram:512gb');
  assert.equal(none, 'lenovo:ideapad-slim-3-15iah8:512gb');
  assert.equal(
    keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 8GB/512GB'),
    r8,
    'the same title keys the same'
  );
});

test('a MacBook Air keys by RAM; a Pro or Max chip keeps its base-deviation rule', () => {
  assert.equal(
    keyOf('MacBook Air M4 13 inch 24GB/512GB'),
    'apple:macbook-air-m4-13-24gb-ram:512gb'
  );
  assert.equal(
    keyOf('MacBook Pro 14 inch M5 Pro 48GB/1TB'),
    'apple:macbook-pro-m5-pro-14-48gb:1024gb'
  );
  // the base RAM of the line stays on the base key (#3498)
  assert.equal(keyOf('MacBook Pro 14 inch M5 Pro 24GB/1TB'), 'apple:macbook-pro-m5-pro-14:1024gb');
});

test('only laptops take the RAM: a phone keys as before', () => {
  assert.equal(
    keyOf('Samsung Galaxy A55 8GB RAM 256GB', 'smartphones'),
    'samsung:galaxy-a55:256gb'
  );
});

test('two laptop names conflict on RAM only when both state one and they differ', () => {
  const a = 'Laptop Lenovo IdeaPad Slim 3 15IAH8 8GB/512GB';
  const b = 'Laptop Lenovo IdeaPad Slim 3 15IAH8 16GB/512GB';
  const bare = 'Laptop Lenovo IdeaPad Slim 3 15IAH8 512GB';
  assert.deepEqual(conflictingVariantAttributes(a, b, 'laptops'), ['ram']);
  assert.deepEqual(conflictingVariantAttributes(a, a, 'laptops'), []);
  assert.deepEqual(conflictingVariantAttributes(a, bare, 'laptops'), []);
  assert.deepEqual(conflictingVariantAttributes(a, b, 'tablets'), []);
});

test('the RAM a line ships with stays on the base key, so a title that states it or not is one master', () => {
  // a base-chip MacBook: Air M4 ships with 16GB, the Neo with 8GB
  assert.equal(keyOf('MacBook Air M4 13 inch 16GB/256GB'), keyOf('MacBook Air M4 13 inch 256GB'));
  assert.equal(keyOf('MacBook Neo 2026 8GB/256GB'), 'apple:macbook-neo:256gb');
  // a seeded line's own RAM (the registry entry of the Zenbook S 14 has 32GB)
  assert.equal(
    keyOf('Laptop ASUS Zenbook S 14 OLED UX5406 32GB RAM 1TB SSD'),
    'asus:zenbook-s-14:1024gb'
  );
  // a model that names one factory configuration by its SKU code
  assert.equal(
    keyOf('Laptop Asus Vivobook 14 X1407AA-LY360W (Ultra 5-325/ 16GB/ 512GB/ Windows 11 Home)'),
    'asus:vivobook-14-x1407aa-ly360w:512gb'
  );
});

test('the M3 Air keeps both RAMs it shipped with on the base key; a long model keeps its RAM suffix', () => {
  assert.equal(keyOf('MacBook Air M3 13 inch 8GB/256GB'), keyOf('MacBook Air M3 13 inch 256GB'));
  assert.equal(keyOf('MacBook Air M3 13 inch 16GB/256GB'), keyOf('MacBook Air M3 13 inch 256GB'));
  assert.equal(
    keyOf('MacBook Air M3 13 inch 24GB/512GB'),
    'apple:macbook-air-m3-13-24gb-ram:512gb'
  );
  const long = `Laptop Lenovo ThinkPad ${'Mobile Workstation Edition '.repeat(5)}P16 RAM`;
  const a = keyOf(`${long} 16GB/512GB`);
  const b = keyOf(`${long} 32GB/512GB`);
  assert.ok(a && b && a !== b, `${a} vs ${b}`);
});

test('a spaced plus pair and a capacity before DDR read as RAM; RAM alone never makes a model', () => {
  assert.equal(readLaptopRam('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 8GB + 512GB'), 8);
  assert.equal(readLaptopRam('Laptop Lenovo IdeaPad Slim 3 15IAH8 16GB DDR5 512GB SSD'), 16);
  assert.equal(readLaptopRam('Laptop Gaming RTX 4060 8GB GDDR6 512GB SSD'), null);
  assert.notEqual(
    keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 8GB + 512GB'),
    keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 i5 16GB + 512GB')
  );
  const modelless = keyOf('Laptop Lenovo 8GB/512GB');
  assert.ok(!modelless || !/8gb-ram/.test(modelless), `${modelless}`);
});

test('the RAM suffix keeps the whole model when it fits and never passes 120 characters', () => {
  const model = `ThinkPad ${'Mobile Workstation Edition '.repeat(3)}Alpha1234567890`
    .slice(0, 108)
    .trim();
  assert.ok(model.length > 100 && model.length <= 109, `${model.length}`);
  // the old cut at 100 characters changed the model text; now only the suffix is added
  assert.equal(withLaptopRamSuffix(model, 16), `${model} 16GB RAM`);
  // two long models that differ only after character 100 stay apart
  const a = `${'x'.repeat(104)}AAAA`;
  const b = `${'x'.repeat(104)}BBBB`;
  assert.equal(a.length, 108);
  assert.notEqual(withLaptopRamSuffix(a, 16), withLaptopRamSuffix(b, 16));
  // a 120-character model gives up room to the suffix and still ends with it
  const full = withLaptopRamSuffix('y'.repeat(120), 128);
  assert.equal(full.length, 120);
  assert.ok(full.endsWith(' 128GB RAM'));
});

test('a name with two RAM sizes keys no RAM; an unhyphenated factory SKU needs none (RS edge cases)', () => {
  // "32GB/16GB/512GB": the 32GB is read with the RAM word, the 16GB/512GB is a pair: two RAMs
  assert.equal(readLaptopRam('Lenovo ThinkPad T14 RAM DDR4 32GB/16GB/512GB SSD'), null);
  assert.equal(readLaptopRam('Lenovo ThinkPad T14 RAM 32GB/16GB/512GB SSD'), null);
  assert.equal(readLaptopRam('Lenovo ThinkPad T14 32GB/16GB/512GB'), null);
  assert.equal(
    keyOf('Lenovo ThinkPad T14 RAM DDR4 32GB/16GB/512GB SSD'),
    'lenovo:thinkpad-t14:512gb'
  );
  // the same chain on a MacBook, spaced
  assert.equal(readLaptopRam('MacBook Pro 8GB 16GB 512GB'), null);
  assert.equal(readLaptopRam('MacBook Air M2 8GB 16GB 256GB 512GB'), null);
  // a single pair, and a pair after a RAM word, are unchanged
  assert.equal(readLaptopRam('Lenovo ThinkPad T14 16GB/512GB'), 16);
  assert.equal(readLaptopRam('Lenovo ThinkPad T14 RAM 16GB/512GB'), 16);
  // an unhyphenated Lenovo SKU fixes the configuration; a family code does not
  assert.equal(namesLaptopSkuCode('loq 15irh11e 83y9003xvn'), true);
  assert.equal(namesLaptopSkuCode('thinkpad x1 carbon gen 12 21kc008pvn'), true);
  assert.equal(namesLaptopSkuCode('loq 15irh11e'), false);
  assert.equal(namesLaptopSkuCode('ideapad slim 3 15iah8'), false);
  assert.equal(
    keyOf('Laptop Lenovo LOQ 15IRH11E 83Y9003XVN 16GB/512GB'),
    keyOf('Laptop Lenovo LOQ 15IRH11E 83Y9003XVN 512GB')
  );
  assert.doesNotMatch(keyOf('Laptop Lenovo LOQ 15IRH11E 83Y9003XVN 16GB/512GB') ?? '', /gb-ram/);
  // the family code with a RAM still keys by it
  assert.match(keyOf('Lenovo LOQ 15IRH11E 16GB/512GB') ?? '', /16gb-ram/);
});
