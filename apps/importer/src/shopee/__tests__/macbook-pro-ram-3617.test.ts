/**
 * DOS/Rate#3617: the M1 to M4 Pro and Max lines key apart a RAM that departs from the chip's
 * starting memory, and a MacBook's spaced "24GB 1TB" pair is read as RAM (follow-up of #3608).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { ProductNormalizer } from '../product-normalizer.js';
import {
  conflictingVariantAttributes,
  MACBOOK_PRO_BASE_CONFIGS,
  readLaptopRam,
} from '../variant-attributes.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string): string | null => {
  const r = normalizer.normalize({
    itemId: 'x',
    shopId: 'x',
    title,
    categorySlug: 'laptops',
    priceMin: 1,
    priceMax: 1,
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);
  return r.keyable === false ? null : r.model_key;
};

test('every chip generation has a Pro and a Max line for both sizes', () => {
  for (const gen of ['m1', 'm2', 'm3', 'm4', 'm5']) {
    for (const chip of ['pro', 'max']) {
      for (const size of ['14', '16']) {
        assert.ok(MACBOOK_PRO_BASE_CONFIGS[`${gen} ${chip} ${size}`], `${gen} ${chip} ${size}`);
      }
    }
  }
});

test('the starting RAM keeps the base key, another RAM keys apart, for M1 to M4 Pro and Max', () => {
  const cases: Array<[string, number, number]> = [
    ['MacBook Pro 14 inch M1 Pro', 16, 32],
    ['MacBook Pro 16 inch M1 Max', 32, 64],
    ['MacBook Pro 14 inch M2 Pro', 16, 32],
    ['MacBook Pro 16 inch M2 Max', 32, 96],
    ['MacBook Pro 14 inch M3 Pro', 18, 36],
    ['MacBook Pro 16 inch M3 Max', 36, 48],
    ['MacBook Pro 14 inch M4 Pro', 24, 48],
    ['MacBook Pro 16 inch M4 Max', 36, 128],
  ];
  for (const [name, base, other] of cases) {
    const unstated = keyOf(`${name} 1TB`);
    assert.equal(keyOf(`${name} ${base}GB/1TB`), unstated, `${name} ${base}GB is the base`);
    const apart = keyOf(`${name} ${other}GB/1TB`);
    assert.notEqual(apart, unstated, `${name} ${other}GB keys apart`);
    assert.match(apart ?? '', new RegExp(`${other}gb`), `${name} ${other}GB is in the key`);
  }
});

test('the M4 Max 36GB and 128GB listings no longer share a master', () => {
  assert.notEqual(
    keyOf('MacBook Pro 14 inch M4 Max 36GB/1TB'),
    keyOf('MacBook Pro 14 inch M4 Max 128GB/1TB')
  );
  assert.notEqual(
    keyOf('MacBook Pro 14 inch M4 Pro 24GB/512GB'),
    keyOf('MacBook Pro 14 inch M4 Pro 48GB/512GB')
  );
});

test('the older lines conflict on RAM only, a core count they leave out is never compared', () => {
  assert.deepEqual(
    conflictingVariantAttributes(
      'MacBook Pro 14 inch M4 Max 36GB 1TB',
      'MacBook Pro 14 inch M4 Max 128GB 1TB',
      'laptops'
    ),
    ['ram']
  );
  assert.deepEqual(
    conflictingVariantAttributes(
      'MacBook Pro 14 inch M3 Pro 11CPU 14GPU 18GB 512GB',
      'MacBook Pro 14 inch M3 Pro 12CPU 18GPU 18GB 512GB',
      'laptops'
    ),
    []
  );
});

test('a MacBook reads a spaced RAM and storage pair; another laptop does not', () => {
  assert.equal(readLaptopRam('MacBook Air M5 15 inch 2026 10CPU 10GPU 24GB 1TB | Chính hãng'), 24);
  assert.equal(readLaptopRam('Macbook Pro 14 inch M5 10CPU 10GPU 24GB 1TB - Chính hãng'), 24);
  assert.equal(readLaptopRam('Apple MacBook Pro 14 M6 12 CPU 12 GPU 32GB 1TB 2026'), 32);
  assert.equal(readLaptopRam('MacBook Pro 14-inch M6 12CPU 12GPU 32GB 1TB'), 32);
  assert.equal(readLaptopRam('MacBook Air M3 13 inch 16GB | 512GB'), 16);
  // storage first or a lone size is no RAM
  assert.equal(readLaptopRam('MacBook Air M3 13 inch 512GB 16GB'), null);
  assert.equal(readLaptopRam('MacBook Air M3 13 inch 512GB'), null);
  // another laptop keeps the strict rule: the second size could follow video memory
  assert.equal(readLaptopRam('Laptop Asus TUF F15 RTX 4060 8GB 512GB'), null);
});

test('a MacBook with a spaced pair keys apart from the base like the slash form', () => {
  assert.equal(
    keyOf('MacBook Air M5 15 inch 2026 10CPU 10GPU 24GB 1TB'),
    keyOf('MacBook Air M5 15 inch 24GB/1TB')
  );
  assert.notEqual(keyOf('MacBook Air M5 15 inch 24GB 1TB'), keyOf('MacBook Air M5 15 inch 1TB'));
});

test('a spaced RAM and storage pair keys its storage like the slash form (DOS/Rate#3627)', () => {
  const pairs: Array<[string, string]> = [
    ['MacBook Pro 14 M4 Pro 48GB 512GB', 'MacBook Pro 14 M4 Pro 48GB/512GB'],
    ['MacBook Pro 14 M5 Pro 48GB 1TB', 'MacBook Pro 14 M5 Pro 48GB/1TB'],
    ['MacBook Air M5 15 inch 24GB 1TB', 'MacBook Air M5 15 inch 24GB/1TB'],
    ['MacBook Pro 16 M3 Max 64GB 1TB', 'MacBook Pro 16 M3 Max 64GB/1TB'],
    ['MacBook Pro 14 M6 32GB 1TB | Chính hãng', 'MacBook Pro 14 M6 32GB/1TB'],
  ];
  for (const [spaced, slash] of pairs) {
    assert.equal(keyOf(spaced), keyOf(slash), spaced);
    assert.doesNotMatch(keyOf(spaced) ?? '', /:unknown$/, spaced);
  }
  assert.match(keyOf('MacBook Pro 14 M4 Pro 48GB 512GB') ?? '', /:512gb$/);
  // storage first, or a lone size, is unchanged
  assert.match(keyOf('MacBook Air M3 13 inch 512GB') ?? '', /:512gb$/);
  assert.match(keyOf('MacBook Air M3 13 inch 16GB 512GB') ?? '', /:512gb$/);
  // another laptop keeps its rule
  assert.match(keyOf('Laptop Dell Precision 5680 48GB 512GB') ?? '', /:(unknown|512gb)$/);
});
