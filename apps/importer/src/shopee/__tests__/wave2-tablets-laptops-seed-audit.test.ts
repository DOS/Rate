/**
 * DOS/Rate#2045: Wave 2 sourced seeds, tablets and laptops sold on 2 or more chains (Rate
 * Services census 2026-11-29). The audit fails on a spec group without an https source, a
 * duplicate model_key or slug across every seed set, a template value #1858 retracts, a
 * `has_5g: false` on a tablet key that has a Cellular variant (#2027), and a seed that is not
 * registered in SOURCED_SEED_SETS (so the publish predicate would never mark its master
 * publishable).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KeySpecsSchema,
  ProductSpecificationsSchema,
  splitModelKey,
  type ProductSpecifications,
} from '@repo/shared-data';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import {
  SOURCED_SEEDS_WAVE2_LAPTOPS,
  SOURCED_SEEDS_WAVE2_TABLETS,
} from '../flagship-seed-sourced-wave2-tablets-laptops.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { seedMasterSpecUpdate } from '../jobs/backfill-specs.js';

const TABLET_KEYS = [
  'apple:ipad-a16:512gb',
  'apple:ipad-air-m4-13:256gb',
  'apple:ipad-air-m4-13:512gb',
  'apple:ipad-air-m4-11:1024gb',
  'apple:ipad-pro-m5-11:512gb',
  'apple:ipad-pro-m5-11:1024gb',
  'apple:ipad-pro-m5-11:2048gb',
  'apple:ipad-pro-m5-13:512gb',
  'samsung:galaxy-tab-a11:64gb',
  'samsung:galaxy-tab-s10-fe:128gb',
  'samsung:galaxy-tab-a11-plus:128gb',
  'samsung:galaxy-tab-a11-plus:256gb',
  'samsung:galaxy-tab-s10-lite:128gb',
  'samsung:galaxy-tab-s11:128gb',
  'xiaomi:redmi-pad-2-pro:128gb',
  'samsung:galaxy-tab-s12-plus:256gb',
];
const LAPTOP_KEYS = [
  'apple:macbook-pro-m5-pro-16:1024gb',
  'apple:macbook-pro-m5-pro-14:1024gb',
  'apple:macbook-pro-m5-max-16:2048gb',
  'apple:macbook-pro-m5-max-14:2048gb',
];

/** Listing titles the Rate Services census (2026-11-29) saw for these keys. */
const CENSUS_TITLES: ReadonlyArray<readonly [string, string]> = [
  ['iPad A16 Wifi 512GB', 'apple:ipad-a16:512gb'],
  ['iPad Air M4 13 inch Wi-Fi 256GB', 'apple:ipad-air-m4-13:256gb'],
  ['iPad Air M4 13 inch Wi-Fi 512GB', 'apple:ipad-air-m4-13:512gb'],
  ['iPad Air M4 11 inch Wi-Fi 1TB', 'apple:ipad-air-m4-11:1024gb'],
  ['iPad Pro M5 11 inch Wi-Fi (512GB)', 'apple:ipad-pro-m5-11:512gb'],
  ['iPad Pro M5 11 inch Wifi 1TB', 'apple:ipad-pro-m5-11:1024gb'],
  ['iPad Pro M5 11 inch Nano WiFi 2TB', 'apple:ipad-pro-m5-11:2048gb'],
  ['iPad Pro M5 13 inch Wi-Fi (512GB)', 'apple:ipad-pro-m5-13:512gb'],
  ['Samsung Galaxy Tab A11 LTE 4GB/64GB', 'samsung:galaxy-tab-a11:64gb'],
  ['Samsung Galaxy Tab S10 FE Wifi 8GB/128GB', 'samsung:galaxy-tab-s10-fe:128gb'],
  ['Samsung Galaxy Tab A11 Plus 5G - 6GB/128GB', 'samsung:galaxy-tab-a11-plus:128gb'],
  ['Samsung Galaxy Tab A11 Plus Wi-Fi 8GB/256GB', 'samsung:galaxy-tab-a11-plus:256gb'],
  ['Samsung Galaxy Tab S10 Lite Wifi 6GB/128GB', 'samsung:galaxy-tab-s10-lite:128gb'],
  ['Samsung Galaxy Tab S11 5G 12GB/128GB', 'samsung:galaxy-tab-s11:128gb'],
  ['Máy tính bảng Redmi Pad 2 Pro 5G 6GB/128GB', 'xiaomi:redmi-pad-2-pro:128gb'],
  ['Samsung Galaxy Tab S12 Plus 5G 12GB/256GB', 'samsung:galaxy-tab-s12-plus:256gb'],
  [
    'MacBook Pro PROLED XDR 16 inch M5 Pro 18CPU 20GPU 24GB/1TB',
    'apple:macbook-pro-m5-pro-16:1024gb',
  ],
  [
    'MacBook Pro PROLED XDR 14 inch M5 Pro 15CPU 16GPU 24GB/1TB',
    'apple:macbook-pro-m5-pro-14:1024gb',
  ],
  [
    'MacBook Pro PROLED XDR 16 inch M5 Max 18CPU 32GPU 36GB/2TB',
    'apple:macbook-pro-m5-max-16:2048gb',
  ],
  [
    'MacBook Pro PROLED XDR 14 inch M5 Max 18CPU 32GPU 36GB/2TB',
    'apple:macbook-pro-m5-max-14:2048gb',
  ],
];

const ALL = [...SOURCED_SEEDS_WAVE2_TABLETS, ...SOURCED_SEEDS_WAVE2_LAPTOPS];
const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 20_000_000,
    priceMax: 20_000_000,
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
const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

test('there are at most 20 seeds and they are exactly the planned model keys', () => {
  assert.ok(ALL.length <= 20, `${ALL.length} seeds`);
  assert.deepEqual(
    SOURCED_SEEDS_WAVE2_TABLETS.map(s => s.model_key),
    TABLET_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE2_LAPTOPS.map(s => s.model_key),
    LAPTOP_KEYS
  );
  for (const seed of SOURCED_SEEDS_WAVE2_TABLETS) assert.equal(seed.categorySlug, 'tablets');
  for (const seed of SOURCED_SEEDS_WAVE2_LAPTOPS) assert.equal(seed.categorySlug, 'laptops');
});

test('model_key and slug are unique across every seed set, and nothing is seeded twice', () => {
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
  const sourced = SOURCED_SEED_SETS.flat().map(seed => seed.model_key);
  assert.equal(
    new Set(sourced).size,
    sourced.length,
    'duplicate model_key across SOURCED_SEED_SETS'
  );
  const keys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  for (const seed of ALL) assert.ok(keys.has(seed.model_key), `${seed.model_key} not in the list`);
});

test('every seed is registered in SOURCED_SEED_SETS and fully sourced', () => {
  const registered = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const seed of ALL) {
    assert.ok(registered.has(seed.model_key), `${seed.model_key} is not registered`);
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
    assert.equal(isFullySourcedSeed(seed), true, seed.model_key);
    assert.deepEqual(unsourcedSpecGroups(seed), [], seed.model_key);
  }
});

test('specs parse, every group has an https source, nothing synthetic', () => {
  for (const seed of ALL) {
    const where = seed.model_key;
    const specs = ProductSpecificationsSchema.safeParse(seed.specifications);
    assert.equal(specs.success, true, `${where}: ${specs.error?.message}`);
    assert.deepEqual(strip(specs.data), strip(seed.specifications), `${where}: unknown spec field`);
    const keySpecs = KeySpecsSchema.safeParse(seed.key_specs);
    assert.equal(keySpecs.success, true, `${where}: ${keySpecs.error?.message}`);
    assert.deepEqual(strip(keySpecs.data), strip(seed.key_specs), `${where}: unknown key spec`);

    const sources = seed.sources ?? {};
    assert.ok(Object.keys(sources).length > 0, where);
    for (const url of Object.values(sources)) {
      assert.match(url, /^https:\/\/\S+$/, where);
      assert.doesNotMatch(url, /[\s"'<>]/, where);
    }
    for (const group of Object.keys(seed.specifications)) {
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }
    assert.deepEqual(seed.images, [], `${where}: no licensed picture`);
  }
});

test('storage, RAM and screen agree between columns, specs, key specs and the key', () => {
  for (const seed of ALL) {
    const where = seed.model_key;
    assert.ok(seed.model_key.endsWith(`:${seed.storage_gb}gb`), where);
    assert.equal(seed.specifications.hardware?.storage_gb, seed.storage_gb, where);
    assert.equal(seed.specifications.hardware?.ram_gb ?? null, seed.ram_gb, where);
    assert.equal(seed.specifications.display?.size_inch, seed.screen_size_inch, where);
    assert.equal(seed.key_specs.ram, seed.ram_gb === null ? undefined : `${seed.ram_gb}GB`, where);
    assert.deepEqual(seed.specifications.design?.colors, seed.colors, where);
  }
});

test('no template value #1858 retracts; tablets leave has_5g null, laptops have no rear camera (#2027)', () => {
  const cellularDetails = [
    'has_5g',
    'bands_5g',
    'bands_4g',
    'bands_3g',
    'bands_2g',
    'technology',
    'data_speed',
    'sim_type',
    'volte',
    'vowifi',
  ];
  for (const seed of SOURCED_SEEDS_WAVE2_TABLETS) {
    const where = seed.model_key;
    // A tablet key covers Wi-Fi and Cellular listings: unknown at master level, never false.
    assert.equal(seed.has_5g, null, where);
    assert.deepEqual(seed.specifications.cellular, {}, where);
    for (const field of cellularDetails) {
      assert.equal(
        (seed.specifications.cellular as Record<string, unknown>)[field],
        undefined,
        `${where}: cellular.${field}`
      );
    }
    assert.equal(seed.retract_spec_fields, undefined, where);
  }
  for (const seed of SOURCED_SEEDS_WAVE2_LAPTOPS) {
    const where = seed.model_key;
    assert.equal(seed.has_5g, false, where);
    assert.deepEqual(seed.specifications.cellular, { has_5g: false }, where);
    const camera = seed.specifications.camera ?? {};
    for (const field of [
      'rear_setup',
      'main_camera',
      'second_camera',
      'third_camera',
      'fourth_camera',
      'flash',
    ]) {
      assert.equal((camera as Record<string, unknown>)[field], undefined, where);
    }
  }
  for (const seed of ALL) {
    const where = seed.model_key;
    const bluetooth = seed.specifications.connectivity?.bluetooth;
    if (bluetooth !== undefined) {
      assert.match(bluetooth, /^\d+(?:\.\d+)?$/, `${where}: Bluetooth is the version only`);
    }
    const certifications = seed.specifications.regulatory?.certifications;
    if (certifications !== undefined) {
      assert.doesNotMatch(certifications, /CE|FCC|RoHS|REACH|NCC|BIS/, `${where}: code list`);
    }
  }
});

test('no 5G claim on a seed whose key has no 5G model (4G and 5G keep separate keys)', () => {
  const text = (seed: (typeof ALL)[number]) => JSON.stringify(seed);
  const lte = ALL.find(s => s.model_key === 'samsung:galaxy-tab-a11:64gb');
  if (lte) assert.doesNotMatch(text(lte), /\b5G\b/, 'the Galaxy Tab A11 has no 5G model');
});

test('Apple values the pages state per configuration are carried per configuration', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  // iPad Pro M5: 12GB and a 9-core CPU at 256GB/512GB, 16GB and a 10-core CPU at 1TB/2TB.
  assert.equal(at('apple:ipad-pro-m5-11:512gb').ram_gb, 12);
  assert.match(at('apple:ipad-pro-m5-11:512gb').specifications.hardware?.cpu ?? '', /^9-core/);
  assert.equal(at('apple:ipad-pro-m5-11:1024gb').ram_gb, 16);
  assert.match(at('apple:ipad-pro-m5-11:1024gb').specifications.hardware?.cpu ?? '', /^10-core/);
  assert.equal(at('apple:ipad-pro-m5-11:2048gb').ram_gb, 16);
  assert.equal(at('apple:ipad-pro-m5-11:512gb').specifications.design?.weight_g, 444);
  assert.equal(at('apple:ipad-pro-m5-13:512gb').specifications.design?.weight_g, 579);
  assert.match(
    at('apple:ipad-pro-m5-11:512gb').specifications.camera?.video_recording ?? '',
    /ProRes up to 4K at 30 fps/
  );
  // Apple publishes no RAM for the A16 iPad; the iPad Air M4 page says 12GB for every storage.
  assert.equal(at('apple:ipad-a16:512gb').ram_gb, null);
  assert.equal(at('apple:ipad-air-m4-13:256gb').ram_gb, 12);
  assert.equal(at('apple:ipad-air-m4-13:512gb').ram_gb, 12);
  assert.equal(at('apple:ipad-air-m4-11:1024gb').ram_gb, 12);
  // MacBook Pro: M5 Pro starts at 1TB (24GB), M5 Max at 2TB (18-core CPU, 32-core GPU, 36GB).
  assert.equal(at('apple:macbook-pro-m5-pro-14:1024gb').ram_gb, 24);
  assert.match(
    at('apple:macbook-pro-m5-pro-14:1024gb').specifications.hardware?.cpu ?? '',
    /^15-core/
  );
  assert.match(
    at('apple:macbook-pro-m5-pro-14:1024gb').specifications.hardware?.gpu ?? '',
    /^16-core/
  );
  assert.match(
    at('apple:macbook-pro-m5-pro-16:1024gb').specifications.hardware?.cpu ?? '',
    /^18-core/
  );
  assert.match(
    at('apple:macbook-pro-m5-pro-16:1024gb').specifications.hardware?.gpu ?? '',
    /^20-core/
  );
  for (const key of ['apple:macbook-pro-m5-max-14:2048gb', 'apple:macbook-pro-m5-max-16:2048gb']) {
    assert.equal(at(key).ram_gb, 36, key);
    assert.match(at(key).specifications.hardware?.cpu ?? '', /^18-core/, key);
    assert.match(at(key).specifications.hardware?.gpu ?? '', /^32-core/, key);
  }
  assert.equal(at('apple:macbook-pro-m5-pro-16:1024gb').specifications.design?.weight_g, 2140);
  assert.equal(at('apple:macbook-pro-m5-max-16:2048gb').specifications.design?.weight_g, 2150);
  assert.equal(at('apple:macbook-pro-m5-pro-14:1024gb').specifications.design?.weight_g, 1600);
  assert.equal(at('apple:macbook-pro-m5-max-14:2048gb').specifications.design?.weight_g, 1620);
  assert.match(
    at('apple:macbook-pro-m5-pro-16:1024gb').specifications.battery?.type ?? '',
    /100 Wh/
  );
  // Dates come from an Apple Newsroom or Apple Support page, not the spec page.
  for (const seed of ALL.filter(s => s.brand === 'Apple')) {
    assert.match(
      seed.sources?.availability ?? '',
      /apple\.com\/newsroom\/|support\.apple\.com\//,
      seed.model_key
    );
  }
});

test('the normalizer keys every name, alias and census title to its seed', () => {
  for (const seed of ALL) {
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      assert.equal(normalize(title).model_key, seed.model_key, `${seed.model_key}: "${title}"`);
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
  for (const [title, key] of CENSUS_TITLES) {
    assert.equal(normalize(title).model_key, key, `census title "${title}"`);
  }
  const covered = new Set(CENSUS_TITLES.map(([, key]) => key));
  for (const key of [...TABLET_KEYS, ...LAPTOP_KEYS]) assert.ok(covered.has(key), key);
});

test('Items group the variants by model; each seed makes a draft spec update', () => {
  const items = flagshipSeedsByItem(ALL);
  const byItem = new Map<string, number[]>();
  for (const seed of ALL) {
    const parts = splitModelKey(seed.model_key);
    assert.ok(parts, seed.model_key);
    byItem.set(parts.itemKey, [...(byItem.get(parts.itemKey) ?? []), seed.storage_gb ?? 0]);
  }
  assert.equal(items.length, byItem.size);
  for (const item of items) {
    assert.deepEqual(
      item.variants.map(v => v.storage_gb),
      byItem.get(item.itemKey),
      item.itemKey
    );
  }
  for (const seed of ALL) {
    const update = seedMasterSpecUpdate(null, seed);
    const specs = update.specifications as ProductSpecifications;
    assert.ok(specs.cellular, `${seed.model_key}: cellular group present`);
  }
});

test('no em or en dash in any seed text', () => {
  assert.doesNotMatch(JSON.stringify(ALL), /[–—]/);
});
