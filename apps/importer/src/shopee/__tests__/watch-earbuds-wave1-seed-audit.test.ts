/**
 * DOS/Rate#1995: the Wave 1 sourced smartwatch and earbud seeds. They must parse, carry a
 * source URL for every spec group, key exactly as the normalizer keys real titles, hold no
 * template value (DOS/Rate#1858: no CE/FCC/QCVN list, no Bluetooth profile list, no cellular
 * field on a device without cellular), and be registered in `SOURCED_SEED_SETS` so the
 * publish predicate (DOS/Rate#1996) treats them as fully sourced.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WATCH_EARBUDS_WAVE1 as SEEDS } from '../flagship-seed-sourced-watch-earbuds-wave1.js';
import { auditedSpecGroups } from '../jobs/backfill-specs.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { ShopeeProduct } from '../types.js';

const WATCH_KEYS = [
  'apple:watch-se-3-40mm:64gb',
  'apple:watch-se-3-44mm:64gb',
  'apple:watch-series-12-42mm-cellular-titanium:64gb',
  'apple:watch-series-12-42mm-cellular:64gb',
  'apple:watch-series-12-42mm:64gb',
  'apple:watch-series-12-46mm:64gb',
  'apple:watch-ultra-4:64gb',
];
const EARBUD_KEYS = [
  'apple:airpods-5:standard',
  'samsung:galaxy-buds4-pro:standard',
  'samsung:galaxy-buds4:standard',
];

const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 9_000_000,
    priceMax: 9_000_000,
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
  } as unknown as ShopeeProduct);

const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const groups = (seed: (typeof SEEDS)[number]) =>
  Object.keys(seed.specifications).filter(k => k !== 'category_slug');

test('the wave holds exactly the seven watches and three earbuds, with unique keys and slugs', () => {
  assert.deepEqual(SEEDS.map(s => s.model_key).sort(), [...WATCH_KEYS, ...EARBUD_KEYS].sort());
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
  for (const seed of SEEDS) {
    assert.ok(splitModelKey(seed.model_key), seed.model_key);
    assert.ok(FLAGSHIP_DEVICES_TO_SEED.includes(seed), `${seed.model_key} is not in the seed list`);
  }
});

test('every seed is registered, fully sourced, and recognised by the publish predicate', () => {
  const registered = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const seed of SEEDS) {
    assert.ok(registered.has(seed.model_key), `${seed.model_key} is not registered`);
    assert.deepEqual(unsourcedSpecGroups(seed), [], seed.model_key);
    assert.equal(isFullySourcedSeed(seed), true, seed.model_key);
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
  }
});

test('specs and key specs parse with no field outside the schema, and every group is cited', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const specs = ProductSpecificationsSchema.safeParse(seed.specifications);
    assert.equal(specs.success, true, `${where}: ${specs.error?.message}`);
    assert.deepEqual(strip(specs.data), strip(seed.specifications), `${where}: unknown field`);
    const keySpecs = KeySpecsSchema.safeParse(seed.key_specs);
    assert.equal(keySpecs.success, true, `${where}: ${keySpecs.error?.message}`);
    assert.deepEqual(strip(keySpecs.data), strip(seed.key_specs), `${where}: unknown key spec`);

    const sources = seed.sources ?? {};
    for (const url of Object.values(sources)) assert.match(url, /^https:\/\/\S+$/, where);
    for (const group of groups(seed)) {
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    // A field path in `sources` names a group the seed fills.
    for (const path of Object.keys(sources)) {
      assert.ok(groups(seed).includes(path.split('.')[0]!), `${where}: stray source ${path}`);
    }
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }
    assert.deepEqual(seed.images, [], where);
  }
});

test('no template value: no cert code list, no Bluetooth profiles, no placeholder fields', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const s = seed.specifications;
    assert.doesNotMatch(
      s.regulatory?.certifications ?? '',
      /\b(?:CE|FCC|NCC|KC|VCCI|SRRC|SDPPI|SIRIM|NBTC|IMDA|NTRA)\b|QCVN/,
      where
    );
    assert.equal(s.regulatory?.fcc_approval, undefined, where);
    assert.equal(s.regulatory?.sar_head, undefined, where);
    // Bluetooth is the version only.
    assert.match(s.connectivity?.bluetooth ?? '', /^\d+(?:\.\d+)?$/, where);
    // Apple publishes no RAM or battery capacity; Samsung neither for its buds.
    assert.equal(seed.ram_gb, null, where);
    assert.equal(seed.battery_mah, null, where);
    assert.equal(s.hardware?.ram_gb, undefined, where);
    assert.equal(s.battery?.capacity_mah, undefined, where);
    // No camera group and no 5G flag.
    assert.equal(s.camera, undefined, where);
    assert.equal(seed.has_5g, false, where);
    assert.equal(s.cellular?.has_5g, undefined, where);
    assert.equal(seed.screen_size_inch, null, where);
    for (const value of Object.values(s.connectivity ?? {})) {
      if (typeof value === 'string') assert.doesNotMatch(value, /^\s*(?:none|no|n\/a)\s*$/i, where);
    }
  }
});

test('earbuds have no display, camera or cellular group; watches name cellular as optional', () => {
  for (const seed of SEEDS.filter(s => s.categorySlug === 'earbuds')) {
    for (const group of ['display', 'camera', 'cellular'] as const) {
      assert.equal(seed.specifications[group], undefined, `${seed.model_key}: ${group}`);
    }
    assert.equal(seed.storage_gb, null, seed.model_key);
    // A stale has_5g an earlier write left is retracted; the seed itself never sets it.
    assert.ok(seed.retract_spec_fields?.includes('cellular.has_5g'), seed.model_key);
  }
  for (const seed of SEEDS.filter(s => s.categorySlug === 'smartwatches')) {
    const cellular = seed.specifications.cellular ?? {};
    assert.ok(cellular.bands_4g, seed.model_key);
    assert.match(cellular.technology ?? '', /RedCap for LTE/, seed.model_key);
    // 5G is on the English pages only; the Vietnam pages (sold units) state LTE.
    assert.doesNotMatch(JSON.stringify(cellular), /\b5G\b|\bn\d{1,2}\b/, seed.model_key);
    // A cellular master (#3087) holds only cellular watches, so it states the radio plainly.
    const cellularMaster = /-cellular(?:-titanium)?:/.test(seed.model_key);
    if (!seed.model_key.includes('ultra') && !cellularMaster) {
      assert.match(cellular.technology ?? '', /GPS \+ Cellular models only/, seed.model_key);
    }
    if (cellularMaster) {
      assert.doesNotMatch(cellular.technology ?? '', /models only/, seed.model_key);
    }
    assert.equal(seed.storage_gb, 64, seed.model_key);
    assert.equal(seed.specifications.hardware?.storage_gb, 64, seed.model_key);
  }
});

test('retracted paths are never set by the seed, and the Item carries them (#1858)', () => {
  for (const seed of SEEDS) {
    assert.ok((seed.retract_spec_fields ?? []).length > 0, seed.model_key);
    for (const path of seed.retract_spec_fields ?? []) {
      const [group, field] = path.split('.') as [string, string];
      const record = (seed.specifications as Record<string, Record<string, unknown> | undefined>)[
        group
      ];
      const source = group === 'key_specs' ? (seed.key_specs as Record<string, unknown>) : record;
      assert.equal(
        group === 'key_specs' ? source?.[field] : record?.[field],
        undefined,
        `${seed.model_key} retracts ${path} but still sets it`
      );
    }
    const item = flagshipSeedsByItem().find(i => seed.model_key.startsWith(`${i.itemKey}:`))!;
    assert.deepEqual(item.retract_spec_fields, seed.retract_spec_fields, seed.model_key);
  }
});

test('colours match the colours column, so a seed update writes them (#1955)', () => {
  for (const seed of SEEDS) {
    assert.ok(seed.colors.length > 0, seed.model_key);
    assert.deepEqual(seed.specifications.design?.colors, seed.colors, seed.model_key);
  }
});

test('the spec audit finds every group its category requires, and the template removes nothing', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const slug = seed.specifications.category_slug;
    assert.equal(slug, seed.categorySlug, where);
    for (const group of auditedSpecGroups(slug)) {
      assert.ok(seed.specifications[group], `${where}: missing audited group ${group}`);
    }
    const kept = applyCategorySpecTemplate(
      seed.categorySlug,
      { specifications: seed.specifications, key_specs: seed.key_specs },
      { forStorage: true }
    );
    const nonEmpty = (specs: unknown) =>
      Object.fromEntries(
        Object.entries(specs as Record<string, unknown>).filter(
          ([, v]) => !(v && typeof v === 'object' && Object.keys(v).length === 0)
        )
      );
    assert.deepEqual(nonEmpty(kept.specifications), nonEmpty(seed.specifications), where);
    assert.deepEqual(kept.key_specs, seed.key_specs, where);
  }
});

test('names and retail aliases key to the seed item, in its category', () => {
  for (const seed of SEEDS) {
    const itemKey = splitModelKey(seed.model_key)!.itemKey;
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      const key = normalize(title).model_key;
      assert.equal(splitModelKey(key)?.itemKey, itemKey, `${seed.model_key}: "${title}" -> ${key}`);
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
  // A watch name keys to its own sized, 64GB master.
  for (const seed of SEEDS.filter(s => s.categorySlug === 'smartwatches')) {
    assert.equal(normalize(seed.name).model_key, seed.model_key, seed.name);
  }
});

test('wave 1 earbud seed itemKeys match both spaced and unspaced title forms (#2030)', () => {
  const spacedAndUnspacedPairs: ReadonlyArray<readonly [string, string]> = [
    ['Apple AirPods 5', 'apple:airpods-5'],
    ['Apple AirPods5', 'apple:airpods-5'],
    ['Tai nghe Bluetooth True Wireless Apple AirPods 5', 'apple:airpods-5'],
    ['Tai nghe Bluetooth True Wireless Apple AirPods5', 'apple:airpods-5'],
    ['Samsung Galaxy Buds 4', 'samsung:galaxy-buds4'],
    ['Samsung Galaxy Buds4', 'samsung:galaxy-buds4'],
    ['Tai nghe Bluetooth True Wireless Samsung Galaxy Buds 4', 'samsung:galaxy-buds4'],
    ['Tai nghe Bluetooth True Wireless Samsung Galaxy Buds4', 'samsung:galaxy-buds4'],
    ['Samsung Galaxy Buds 4 Pro', 'samsung:galaxy-buds4-pro'],
    ['Samsung Galaxy Buds4 Pro', 'samsung:galaxy-buds4-pro'],
    ['Samsung Galaxy Buds 4Pro', 'samsung:galaxy-buds4-pro'],
    ['Samsung Galaxy Buds4Pro', 'samsung:galaxy-buds4-pro'],
    ['Tai nghe Bluetooth True Wireless Samsung Galaxy Buds 4 Pro', 'samsung:galaxy-buds4-pro'],
    ['Tai nghe Bluetooth True Wireless Samsung Galaxy Buds4 Pro', 'samsung:galaxy-buds4-pro'],
  ];
  for (const [title, expectedItemKey] of spacedAndUnspacedPairs) {
    const res = normalize(title);
    assert.equal(res.category_slug, 'earbuds', `${title}: category_slug`);
    assert.equal(
      splitModelKey(res.model_key)?.itemKey,
      expectedItemKey,
      `${title}: ${res.model_key}`
    );
  }
});

test('near misses never land on a wave key', () => {
  const keys = new Set(SEEDS.map(s => splitModelKey(s.model_key)!.itemKey));
  for (const title of [
    'Apple Watch Series 11 GPS 42mm',
    'Apple Watch Series 12 GPS 40mm',
    'Apple Watch SE 2 40mm',
    'Apple Watch Ultra 3 49mm',
    'Apple AirPods 4',
    'Apple AirPods Pro 3',
    'Samsung Galaxy Buds3 Pro',
  ]) {
    const key = normalize(title).model_key;
    assert.ok(!keys.has(splitModelKey(key)?.itemKey ?? ''), `${title} -> ${key}`);
  }
});

test('the cellular Apple Watch masters of #2535 are distinct from the GPS ones (#3087)', () => {
  const gps = SEEDS.find(s => s.model_key === 'apple:watch-series-12-42mm:64gb')!;
  const aluminium = SEEDS.find(s => s.model_key === 'apple:watch-series-12-42mm-cellular:64gb')!;
  const titanium = SEEDS.find(
    s => s.model_key === 'apple:watch-series-12-42mm-cellular-titanium:64gb'
  )!;
  assert.equal(aluminium.specifications.design?.weight_g, 31.5);
  assert.equal(titanium.specifications.design?.weight_g, 36.5);
  assert.notEqual(aluminium.slug, gps.slug);
  assert.notEqual(titanium.slug, aluminium.slug);
  // The live titles of the 2026-12-06 crawl land on these Items, not on the GPS one.
  for (const [title, itemKey] of [
    [
      'Apple Watch Series 12 5G 42mm Viền nhôm Vàng Nhạt dây cao su Be Cát - S/M',
      'apple:watch-series-12-42mm-cellular',
    ],
    [
      'Apple Watch Series 12 Viền Titan Cellular 42mm Dây quấn Milan Titan',
      'apple:watch-series-12-42mm-cellular-titanium',
    ],
    [
      'Apple Watch Series 12 42mm (5G) Viền Titan vàng Dây Thép MJGL4SA/A',
      'apple:watch-series-12-42mm-cellular-titanium',
    ],
    // Titanium only comes with cellular: a titanium case beside "GPS + Cellular" is that watch
    // (DOS/Rate#3490).
    [
      'Apple Watch Series 12 GPS + Cellular 42mm Viền Titan',
      'apple:watch-series-12-42mm-cellular-titanium',
    ],
  ] as const) {
    assert.equal(splitModelKey(normalize(title).model_key)?.itemKey, itemKey, title);
  }
  // A GPS title, or one offering both radios, stays on the GPS Item.
  for (const title of [
    'Apple Watch Series 12 GPS 42mm viền nhôm',
    'Apple Watch Series 12 GPS + Cellular 42mm viền nhôm',
    'Apple Watch Series 12 GPS + Cellular 42mm dây Milan Titan',
  ]) {
    assert.equal(
      splitModelKey(normalize(title).model_key)?.itemKey,
      'apple:watch-series-12-42mm',
      title
    );
  }
});
