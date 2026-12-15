/**
 * DOS/Rate#3498: `huawei:watch-5:standard` (1.79x) mixed 42 and 46 mm and composite, steel and
 * titanium cases, and `apple:macbook-pro-m5-pro-14:1024gb` (1.52x) mixed 15 and 18 CPU cores,
 * 16 and 20 GPU cores and 24 and 48 GB of RAM. The titles are the live listing titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer } from '../product-normalizer.js';
import {
  conflictingVariantAttributes,
  readHuaweiWatchVariant,
  MACBOOK_PRO_BASE_CONFIGS,
  macbookProDeviations,
  macbookProLine,
  readMacbookProConfig,
} from '../variant-attributes.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string, categorySlug: string): string =>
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

const watch = (title: string) => keyOf(title, 'smartwatches');
const laptop = (title: string) => keyOf(title, 'laptops');

test('Huawei Watch 5: the 46 mm seed is the base; 42 mm and a steel or titanium case key apart', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['HUAWEI Watch 5 46mm dây Composite Chính Hãng', 'huawei:watch-5:unknown'],
    ['Huawei Watch 5 46mm viền thép dây cao su', 'huawei:watch-5-steel:unknown'],
    ['Huawei Watch 5 46mm viền Titanium dây composite', 'huawei:watch-5-titanium:unknown'],
    ['Huawei Watch 5 42mm Dây Composite (Khung thép 904L)', 'huawei:watch-5-42mm-steel:unknown'],
  ];
  for (const [title, key] of cases) assert.equal(watch(title), key, title);
});

test('Huawei Watch 5: a title with no size or case word keeps the base key; other lines are untouched', () => {
  assert.equal(watch('Huawei Watch 5 Chính Hãng'), 'huawei:watch-5:unknown');
  // Both sizes: no size. A steel strap is not a steel case.
  assert.equal(watch('Huawei Watch 5 42/46mm dây thép'), 'huawei:watch-5:unknown');
  assert.equal(watch('Huawei Watch 5 Chính Hãng dây thép'), 'huawei:watch-5:unknown');
  assert.equal(watch('Huawei Watch GT 7 Pro 46mm Silicone'), watch('Huawei Watch GT 7 Pro 46mm'));
  assert.doesNotMatch(watch('Huawei Watch GT 7 Pro 46mm'), /46mm-|steel|titanium/);
});

test('Huawei Watch 5: readers and matcher', () => {
  assert.deepEqual([...readHuaweiWatchVariant('Huawei Watch 5 42/46mm').sizes].sort(), [42, 46]);
  assert.equal(readHuaweiWatchVariant('Huawei Watch 5 dây thép').material, null);
  // A steel strap or a bare 904L is not a steel case.
  assert.equal(readHuaweiWatchVariant('Huawei Watch 5 46mm dây thép 904L').material, null);
  assert.equal(readHuaweiWatchVariant('Huawei Watch 5 46mm bảo hành 904L').material, null);
  assert.equal(readHuaweiWatchVariant('Huawei Watch 5 42mm khung thép 904L').material, 'steel');
  assert.equal(readHuaweiWatchVariant('Huawei Watch 5 vỏ thép viền titan').material, null);
  const conflicts = (a: string, b: string) => conflictingVariantAttributes(a, b, 'smartwatches');
  assert.deepEqual(conflicts('Huawei Watch 5 46mm', 'Huawei Watch 5 42mm'), ['size']);
  assert.deepEqual(
    conflicts('Huawei Watch 5 46mm viền thép', 'Huawei Watch 5 46mm viền Titanium'),
    ['material']
  );
  // An unsized title may be either size, and a title with no case word any case.
  assert.deepEqual(conflicts('Huawei Watch 5 Chính hãng', 'Huawei Watch 5 46mm viền thép'), []);
  assert.deepEqual(conflicts('Huawei Watch 5 46mm', 'Huawei Watch 5 46mm'), []);
});

test('MacBook Pro M5 Pro 14: only a non-base configuration keys apart', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    // Base 15CPU/16GPU/24GB, stated or not, is the base master.
    [
      'MacBook Pro M5 Pro 14 inch 2026 15CPU 16GPU 24GB 1TB Sạc 96W | Chính hãng Apple Việt Nam',
      'apple:macbook-pro-m5-pro-14:1024gb',
    ],
    ['MacBook Pro 14 inch M5 Pro 2026 24GB/1TB Chính Hãng', 'apple:macbook-pro-m5-pro-14:1024gb'],
    ['Macbook Pro 14 inch PROLED M5 Pro 24GB/1TB', 'apple:macbook-pro-m5-pro-14-proled:1024gb'],
    ['MacBook Pro 14 M5 Pro 1TB', 'apple:macbook-pro-m5-pro-14:1024gb'],
    // The 18CPU/20GPU upgrade, and RAM above the base with or without cores.
    [
      'MacBook Pro 14 M5 Pro 18CPU/20GPU/24GB/1TB',
      'apple:macbook-pro-m5-pro-14-18cpu-20gpu:1024gb',
    ],
    ['MacBook Pro 14 inch M5 Pro 48GB/1TB', 'apple:macbook-pro-m5-pro-14-48gb:1024gb'],
    [
      'MacBook Pro 14 inch M5 Pro 18CPU 20GPU 48GB/1TB',
      'apple:macbook-pro-m5-pro-14-18cpu-20gpu-48gb:1024gb',
    ],
    [
      'MacBook Pro PROLED XDR 14 inch M5 Pro 18CPU 20GPU 48GB/1TB',
      'apple:macbook-pro-m5-pro-14-proled-18cpu-20gpu-48gb:1024gb',
    ],
  ];
  for (const [title, key] of cases) assert.equal(laptop(title), key, title);
});

test('DOS/Rate#4115 MacBook Pro PROLED / PROLED XDR titles key apart from standard Liquid Retina XDR', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['MacBook Pro 16 inch M5 Max 2026 36GB/2TB Chính Hãng', 'apple:macbook-pro-m5-max-16:2048gb'],
    ['Macbook Pro 16 inch PROLED M5 Max 36GB/2TB', 'apple:macbook-pro-m5-max-16-proled:2048gb'],
    [
      'MacBook Pro PROLED XDR 16 inch M5 Max 18CPU 32GPU 36GB/2TB',
      'apple:macbook-pro-m5-max-16-proled:2048gb',
    ],
    ['MacBook Pro 14 inch M5 Pro 2026 24GB/1TB Chính Hãng', 'apple:macbook-pro-m5-pro-14:1024gb'],
    ['Macbook Pro 14 inch PROLED M5 Pro 24GB/1TB', 'apple:macbook-pro-m5-pro-14-proled:1024gb'],
    [
      'MacBook Pro PROLED XDR 14 inch M5 Pro 15CPU 16GPU 24GB/1TB',
      'apple:macbook-pro-m5-pro-14-proled:1024gb',
    ],
    [
      'MacBook Pro PROLED XDR 16 inch M5 Pro 18CPU 20GPU 24GB/1TB',
      'apple:macbook-pro-m5-pro-16-proled:1024gb',
    ],
  ];
  for (const [title, key] of cases) assert.equal(laptop(title), key, title);
});

test('MacBook Pro: each line in the base table keeps its base and keys the upgrade apart', () => {
  const lines: ReadonlyArray<readonly [string, string, string, string]> = [
    // [line name, base title, upgrade title, upgrade key part]
    [
      'M5 Pro 14',
      'MacBook Pro 14 M5 Pro 15CPU/16GPU/24GB/1TB',
      'MacBook Pro 14 M5 Pro 48GB/1TB',
      '48gb',
    ],
    [
      'M5 Pro 16',
      'MacBook Pro 16 M5 Pro 18CPU/20GPU/24GB/1TB',
      'MacBook Pro 16 M5 Pro 48GB/1TB',
      '48gb',
    ],
    [
      'M5 Max 14',
      'MacBook Pro 14 M5 Max 18CPU/32GPU/36GB/2TB',
      'MacBook Pro 14 M5 Max 18CPU/40GPU/48GB/2TB',
      '40gpu-48gb',
    ],
    [
      'M5 Max 16',
      'MacBook Pro 16 M5 Max 36GB/2TB',
      'MacBook Pro 16 M5 Max 18CPU 40GPU 128GB 2TB',
      '40gpu-128gb',
    ],
  ];
  for (const [line, base, upgrade, part] of lines) {
    assert.deepEqual(macbookProDeviations(base), {}, `${line} base`);
    assert.doesNotMatch(laptop(base), /cpu|gpu|-\d+gb:/, `${line} base key`);
    const key = laptop(upgrade);
    assert.ok(key.includes(`-${part}:`), `${line} upgrade key ${key}`);
    assert.deepEqual(conflictingVariantAttributes(base, upgrade, 'laptops').length > 0, true, line);
  }
  // M1 to M4 joined in DOS/Rate#3617 with their starting RAM only (see macbook-pro-ram-3617).
  const lineNames = ['m1', 'm2', 'm3', 'm4', 'm5'].flatMap(gen =>
    ['max', 'pro'].flatMap(chip => ['14', '16'].map(size => `${gen} ${chip} ${size}`))
  );
  assert.deepEqual(Object.keys(MACBOOK_PRO_BASE_CONFIGS).sort(), lineNames.sort());
  // M5 keeps its cores in the table.
  for (const line of ['m5 pro 14', 'm5 pro 16', 'm5 max 14', 'm5 max 16']) {
    assert.notEqual(MACBOOK_PRO_BASE_CONFIGS[line]?.cpu, null, line);
  }
});

test('MacBook Pro: a chip not in the table, the base M5 and the Air get no qualifier', () => {
  assert.equal(macbookProLine('MacBook Pro 14 inch M6 Pro 48GB'), 'm6 pro 14');
  assert.deepEqual(macbookProDeviations('MacBook Pro 14 inch M6 Pro 48GB/1TB'), {});
  assert.doesNotMatch(laptop('MacBook Pro 14 inch M6 Pro 48GB/1TB'), /-48gb|cpu|gpu/);
  // The base M5 and the Air take no Pro/Max qualifier (cores, a bare RAM); a RAM that departs
  // from their base keys through the laptop RAM rule (#3608, a spaced pair since #3617).
  assert.doesNotMatch(laptop('MacBook Pro 14 inch M5 32GB 1TB'), /cpu|gpu|-32gb:/);
  assert.doesNotMatch(laptop('MacBook Air 13 inch M4 24GB 512GB'), /cpu|gpu|-24gb:/);
  assert.doesNotMatch(laptop('MacBook Pro 14 inch M5 16GB 1TB'), /cpu|gpu|-16gb/);
  assert.deepEqual(
    conflictingVariantAttributes('MacBook Pro 14 M6 Pro 48GB', 'MacBook Pro 14 M6 Pro', 'laptops'),
    []
  );
});

test('MacBook Pro: reader and matcher', () => {
  assert.deepEqual(readMacbookProConfig('M5 Pro 18-core CPU 20 core GPU 48 GB'), {
    cpu: 18,
    gpu: 20,
    ram: 48,
  });
  // Two RAM sizes (a "24GB or 48GB" list) state none; a storage size is not RAM.
  assert.equal(readMacbookProConfig('M5 Pro 24GB/48GB 1TB 512GB').ram, null);
  assert.equal(readMacbookProConfig('M5 Pro 1TB 512GB').ram, null);
  // The size is the 14 or 16 that is not a core count or RAM.
  assert.equal(macbookProLine('MacBook Pro M5 Pro 14 inch 15CPU 16GPU 16GB'), 'm5 pro 14');
  assert.equal(macbookProLine('Macbook Pro 16 inch M5 Max 36GB/2TB'), 'm5 max 16');
  const conflicts = (a: string, b: string) => conflictingVariantAttributes(a, b, 'laptops');
  assert.deepEqual(
    conflicts('MacBook Pro 14 M5 Pro 15CPU 16GPU 24GB', 'MacBook Pro 14 M5 Pro 18CPU 20GPU 48GB'),
    ['cpu', 'gpu', 'ram']
  );
  // RAM decides on its own: 48GB against no RAM conflicts, base against omitted does not.
  assert.deepEqual(conflicts('MacBook Pro 14 M5 Pro 48GB', 'MacBook Pro 14 M5 Pro'), ['ram']);
  assert.deepEqual(
    conflicts('MacBook Pro 14 M5 Pro 24GB 1TB', 'MacBook Pro 14 M5 Pro 15CPU 16GPU 24GB'),
    []
  );
  // Another category is never compared.
  assert.deepEqual(
    conflictingVariantAttributes(
      'MacBook Pro M5 Pro 14 24GB',
      'MacBook Pro M5 Pro 14 48GB',
      'tablets'
    ),
    []
  );
});
