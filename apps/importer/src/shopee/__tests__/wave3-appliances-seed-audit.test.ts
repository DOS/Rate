/**
 * DOS/Rate#2190: Wave 3 sourced seeds, televisions, refrigerators and air purifiers sold on
 * two or more chains (read-only census of `rate.products`, 2026-12-02). The audit fails on a
 * spec group without an https source, a duplicate model_key or slug across every seed set, a
 * field the category template hides, a value a page does not state (price, panel technology
 * on the LG TV, certification codes), a seed that is not registered in SOURCED_SEED_SETS (so
 * the publish predicate would never mark its master publishable), and a retail title that
 * does not key to its seed. Samsung's Vietnam region code (`AKXXV`) must not split a TV.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KeySpecsSchema,
  ProductSpecificationsSchema,
  splitModelKey,
  type ProductSpecifications,
} from '@repo/shared-data';
import { getCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import {
  SOURCED_SEEDS_WAVE3_AIR_PURIFIERS,
  SOURCED_SEEDS_WAVE3_APPLIANCES,
  SOURCED_SEEDS_WAVE3_MONITORS,
  SOURCED_SEEDS_WAVE3_REFRIGERATORS,
  SOURCED_SEEDS_WAVE3_TVS,
} from '../flagship-seed-sourced-wave3-appliances.js';
import {
  ProductNormalizer,
  addSamsungTvCodePrefix,
  detectCategorySlug,
  stripPhilipsPurifierVersionSuffix,
  stripSamsungTvRegionSuffix,
} from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { seedMasterSpecUpdate, requiredSpecGroups } from '../jobs/backfill-specs.js';

const TV_KEYS = [
  'lg:43ua7350psb:unknown',
  'sony:k-55s25vm2:unknown',
  'samsung:ua55m77h:unknown',
  'samsung:ua65m77h:unknown',
];
const FRIDGE_KEYS = [
  'lg:f50bg:unknown',
  'lg:f40bg:unknown',
  'toshiba:gr-rs696wi-pmv60-ag:unknown',
  'samsung:rt31cb56248asv:unknown',
];
// DOS/Rate#2383: the two models the Rate-Services Wave 3 backfill dry-run rejected.
const MONITOR_KEYS = ['samsung:ls27d700eaexxv:unknown'];
const PURIFIER_KEYS = [
  'philips:ac0650:unknown',
  'philips:ac2220:unknown',
  'philips:ac3420:unknown',
];

/** Listing titles the chains use today (`rate.products`, 2026-12-02) for these keys. */
const CENSUS_TITLES: ReadonlyArray<readonly [string, string]> = [
  ['Màn hình Samsung 27 inch LS27D700EAEXXV', 'samsung:ls27d700eaexxv:unknown'],
  ['Tủ lạnh Samsung Inverter 305 lít RT31CB56248ASV', 'samsung:rt31cb56248asv:unknown'],
  ['Smart Tivi 43 Inch LG UHD AI 4K 43UA7350PSB', 'lg:43ua7350psb:unknown'],
  [
    'Tivi thông minh LG AI 4K 43 Inch 43UA7350PSB/ 50 Inch 50UA7350PSB/ 55 Inch 55UA7350PSB/ 65 Inch 65UA7350PSB - ',
    'lg:43ua7350psb:unknown',
  ],
  ['Sony Google TV BRAVIA 2 II K-55S25VM2', 'sony:k-55s25vm2:unknown'],
  ['Google Tivi Sony BRAVIA 2 II LED Nền 4K 55 inch K-55S25VM2', 'sony:k-55s25vm2:unknown'],
  ['Smart AI Tivi Samsung Mini LED 4K 55 Inch UA55M77H', 'samsung:ua55m77h:unknown'],
  ['Smart Tivi MiniLED Samsung Vision AI 4K 55 inch UA55M77HAKXXV', 'samsung:ua55m77h:unknown'],
  ['Smart AI Tivi Samsung Mini LED 4K 65 Inch UA65M77H', 'samsung:ua65m77h:unknown'],
  ['Smart Tivi MiniLED Samsung Vision AI 4K 65 inch UA65M77HAKXXV', 'samsung:ua65m77h:unknown'],
  ['Tủ lạnh LG Inverter 502 lít F50BG', 'lg:f50bg:unknown'],
  ['Tủ lạnh LG F50BG, 4 cửa, 502 lít, mặt kính đen', 'lg:f50bg:unknown'],
  [
    'F50BG - Tủ lạnh LG Inverter 502 lít Multi Door F50BG - HÀNG CHÍNH HÃNG - GIAO HCM',
    'lg:f50bg:unknown',
  ],
  ['Tủ lạnh LG Inverter 400 lít F40BG', 'lg:f40bg:unknown'],
  ['Tủ lạnh LG F40BG, 4 cửa, 400 lít, mặt kính đen', 'lg:f40bg:unknown'],
  [
    'Tủ lạnh Toshiba Inverter 555 lít Side By Side GR-RS696WI-PMV(60)-AG',
    'toshiba:gr-rs696wi-pmv60-ag:unknown',
  ],
  ['Máy lọc không khí Philips AC0650/10 12W', 'philips:ac0650:unknown'],
  ['Lọc không khí Philips AC0650/10', 'philips:ac0650:unknown'],
  ['Máy lọc không khí Philips AC0650/10 12W màu Trắng - Hàng chính hãng', 'philips:ac0650:unknown'],
  ['Máy lọc không khí Philips AC2220/10', 'philips:ac2220:unknown'],
  ['Lọc không khí PHILIPS DTSD 109m2, AC2220', 'philips:ac2220:unknown'],
  ['Máy lọc không khí PHILIPS DTSD 109m2 AC2220', 'philips:ac2220:unknown'],
  ['Máy lọc không khí tạo ẩm Philips AC3420/10 43W', 'philips:ac3420:unknown'],
  ['Máy lọc không khí Philips AC3420/10 Hàng chính hãng', 'philips:ac3420:unknown'],
];

const ALL = SOURCED_SEEDS_WAVE3_APPLIANCES;
const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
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
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);
const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

test('there are exactly the planned model keys, in three categories', () => {
  assert.deepEqual(
    SOURCED_SEEDS_WAVE3_TVS.map(s => s.model_key),
    TV_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE3_REFRIGERATORS.map(s => s.model_key),
    FRIDGE_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE3_AIR_PURIFIERS.map(s => s.model_key),
    PURIFIER_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE3_MONITORS.map(s => s.model_key),
    MONITOR_KEYS
  );
  for (const seed of SOURCED_SEEDS_WAVE3_MONITORS) assert.equal(seed.categorySlug, 'monitors');
  for (const seed of SOURCED_SEEDS_WAVE3_TVS) assert.equal(seed.categorySlug, 'tvs');
  for (const seed of SOURCED_SEEDS_WAVE3_REFRIGERATORS) {
    assert.equal(seed.categorySlug, 'refrigerators');
  }
  for (const seed of SOURCED_SEEDS_WAVE3_AIR_PURIFIERS) {
    assert.equal(seed.categorySlug, 'air-purifiers');
  }
  assert.equal(
    ALL.length,
    TV_KEYS.length + FRIDGE_KEYS.length + PURIFIER_KEYS.length + MONITOR_KEYS.length
  );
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

test('specs parse, every group has a manufacturer https source, nothing synthetic', () => {
  for (const seed of ALL) {
    const where = seed.model_key;
    const specs = ProductSpecificationsSchema.safeParse(seed.specifications);
    assert.equal(specs.success, true, `${where}: ${specs.error?.message}`);
    assert.deepEqual(strip(specs.data), strip(seed.specifications), `${where}: unknown spec field`);
    const keySpecs = KeySpecsSchema.safeParse(seed.key_specs);
    assert.equal(keySpecs.success, true, `${where}: ${keySpecs.error?.message}`);
    assert.deepEqual(strip(keySpecs.data), strip(seed.key_specs), `${where}: unknown key spec`);
    assert.equal(seed.specifications.category_slug, seed.categorySlug, where);

    const sources = seed.sources ?? {};
    assert.ok(Object.keys(sources).length > 0, where);
    for (const url of Object.values(sources)) {
      assert.match(url, /^https:\/\/\S+$/, where);
      assert.doesNotMatch(url, /[\s"'<>]/, where);
      assert.match(
        url,
        /^https:\/\/(?:www\.(?:lg|samsung|toshiba-lifestyle)\.com|www\.(?:philips|sony)\.com\.vn)\//,
        `${where}: source is not the manufacturer's Vietnam page`
      );
    }
    for (const group of Object.keys(seed.specifications)) {
      if (group === 'category_slug') continue;
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }
    assert.deepEqual(seed.images, [], `${where}: no licensed picture`);
    assert.equal(seed.ram_gb, null, where);
    assert.equal(seed.storage_gb, null, where);
    assert.equal(seed.battery_mah, null, where);
    assert.equal(seed.specifications.availability?.prices_msrp, undefined, `${where}: price`);
  }
});

test('the master carries the model key the live masters use (sizeless: unknown)', () => {
  for (const seed of ALL) {
    const parts = splitModelKey(seed.model_key);
    assert.ok(parts, seed.model_key);
    assert.equal(parts.variantKey, 'unknown', seed.model_key);
    assert.equal(seed.variant_name, 'Standard', seed.model_key);
    assert.equal(seed.slug, `${parts.itemKey.replace(':', '-')}`, seed.model_key);
    assert.deepEqual(seed.specifications.design?.colors ?? [], seed.colors, seed.model_key);
  }
});

test('only fields the category template shows are filled, and the required groups exist', () => {
  for (const seed of ALL) {
    const where = seed.model_key;
    const template = getCategorySpecTemplate(seed.categorySlug);
    for (const [group, value] of Object.entries(seed.specifications)) {
      if (group === 'category_slug' || group === 'custom_fields') continue;
      assert.ok(
        template.groups.includes(group as (typeof template.groups)[number]),
        `${where}: group "${group}" is not in the ${seed.categorySlug} template`
      );
      const hidden = template.hiddenFields[group as keyof typeof template.hiddenFields] ?? [];
      for (const field of Object.keys(value as Record<string, unknown>)) {
        assert.ok(
          !hidden.includes(field),
          `${where}: ${group}.${field} is hidden for the category`
        );
      }
    }
    for (const group of requiredSpecGroups(seed.categorySlug)) {
      assert.ok(seed.specifications[group], `${where}: required group "${group}" is missing`);
    }
    assert.equal(seed.specifications.camera, undefined, `${where}: camera`);
    assert.equal(seed.specifications.cellular, undefined, `${where}: cellular`);
    assert.equal(seed.specifications.battery, undefined, `${where}: battery`);
    assert.equal(seed.has_5g, false, where);
  }
});

test('values stated by the manufacturer pages are carried exactly', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  const custom = (key: string) => at(key).specifications.custom_fields ?? {};

  const lgTv = at('lg:43ua7350psb:unknown');
  assert.equal(lgTv.specifications.display?.refresh_rate_hz, 60);
  assert.equal(lgTv.specifications.design?.weight_g, 6100);
  assert.equal(lgTv.specifications.connectivity?.bluetooth, '5.1');
  assert.equal(lgTv.specifications.hardware?.os, 'webOS 25');
  // The LG page says "4K UHD" and names no panel technology: none is filled in.
  assert.equal(custom('lg:43ua7350psb:unknown').panel_tech, undefined);

  for (const [key, inch, kg, power] of [
    ['samsung:ua55m77h:unknown', 55, 10000, '1224.6 x 707.8 x 76.6'],
    ['samsung:ua65m77h:unknown', 65, 14200, '1444.1 x 831.2 x 76.8'],
  ] as const) {
    const tv = at(key);
    assert.equal(tv.screen_size_inch, inch, key);
    assert.equal(tv.specifications.display?.size_inch, inch, key);
    assert.equal(tv.specifications.display?.refresh_rate_hz, 50, key);
    assert.equal(tv.specifications.design?.weight_g, kg, key);
    assert.ok(tv.specifications.design?.dimensions?.startsWith(power), key);
    assert.equal(tv.specifications.connectivity?.bluetooth, '5.3', key);
    assert.equal(custom(key).panel_tech, 'Mini LED', key);
    assert.equal(custom(key).screen_size_inch, inch, key);
    assert.equal(tv.key_specs.screen, `${inch}"`, key);
  }

  // Refrigerators: the freezer and fresh-food compartments add up to the usable capacity.
  for (const key of FRIDGE_KEYS) {
    const f = custom(key);
    assert.equal(
      (f.freezer_liters as number) + (f.fresh_food_liters as number),
      f.capacity_liters,
      key
    );
    assert.equal(f.inverter, true, key);
    assert.equal(f.refrigerant, 'R600a', key);
    assert.equal(at(key).specifications.design?.weight_g, undefined, `${key}: kg, not g`);
  }
  assert.equal(custom('lg:f50bg:unknown').capacity_liters, 502);
  assert.equal(custom('lg:f50bg:unknown').total_capacity_liters, 550);
  assert.equal(custom('lg:f40bg:unknown').capacity_liters, 400);
  assert.equal(custom('lg:f40bg:unknown').total_capacity_liters, 434);
  assert.equal(custom('toshiba:gr-rs696wi-pmv60-ag:unknown').capacity_liters, 555);
  assert.equal(custom('toshiba:gr-rs696wi-pmv60-ag:unknown').fridge_style, 'side_by_side');
  assert.equal(custom('lg:f50bg:unknown').fridge_style, 'multi_door');

  // Sony K-55S25VM2 (the 55 inch column of the BRAVIA 2 II table, 2026-12-02).
  const sony = at('sony:k-55s25vm2:unknown').specifications;
  assert.equal(sony.display?.size_inch, 55);
  assert.equal(sony.display?.refresh_rate_hz, 50);
  assert.equal(sony.design?.weight_g, 13200);
  assert.equal(sony.connectivity?.bluetooth, '5.3');
  assert.equal(sony.hardware?.chipset, '4K Processor X1');
  assert.equal(custom('sony:k-55s25vm2:unknown').hdmi_ports, 4);
  assert.equal(custom('sony:k-55s25vm2:unknown').screen_size_inch, 55);

  // Air purifiers: CADR, room size and noise range as the Philips tables state them.
  const expected: ReadonlyArray<readonly [string, number, number, number, number, number]> = [
    ['philips:ac0650:unknown', 170, 44, 12, 19, 49],
    ['philips:ac2220:unknown', 420, 109, 28, 13, 45],
    ['philips:ac3420:unknown', 300, 78, 43, 16.5, 51],
  ];
  for (const [key, cadr, room, watts, low, high] of expected) {
    const p = custom(key);
    assert.equal(p.cadr_m3h, cadr, key);
    assert.equal(p.coverage_m2, room, key);
    assert.equal(p.max_power_w, watts, key);
    assert.equal(p.noise_db_min, low, key);
    assert.equal(p.noise_db_max, high, key);
  }
  assert.equal(at('philips:ac0650:unknown').specifications.design?.weight_g, 2200);
  assert.equal(at('philips:ac2220:unknown').specifications.design?.weight_g, 4100);
  assert.equal(at('philips:ac3420:unknown').specifications.design?.weight_g, 6500);
});

test('no certification code list, no Bluetooth profile list', () => {
  for (const seed of ALL) {
    const where = seed.model_key;
    const bluetooth = seed.specifications.connectivity?.bluetooth;
    if (bluetooth !== undefined) {
      assert.match(bluetooth, /^\d+(?:\.\d+)?$/, `${where}: Bluetooth is the version only`);
    }
    assert.deepEqual(seed.specifications.regulatory, {}, `${where}: nothing stated`);
  }
});

test('the normalizer keys every alias and census title to its seed', () => {
  for (const seed of ALL) {
    for (const title of seed.aliases ?? []) {
      assert.equal(normalize(title).model_key, seed.model_key, `${seed.model_key}: "${title}"`);
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
  for (const [title, key] of CENSUS_TITLES) {
    const got = normalize(title);
    assert.equal(got.model_key, key, `census title "${title}"`);
  }
  const covered = new Set(CENSUS_TITLES.map(([, key]) => key));
  for (const key of [...TV_KEYS, ...FRIDGE_KEYS, ...PURIFIER_KEYS, ...MONITOR_KEYS])
    assert.ok(covered.has(key), key);
});

test('the Samsung LS27D700EAEXXV monitor and RT31CB56248ASV fridge resolve through the seed lookup (DOS/Rate#2383)', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  const custom = (key: string) => at(key).specifications.custom_fields ?? {};
  for (const key of ['samsung:ls27d700eaexxv:unknown', 'samsung:rt31cb56248asv:unknown']) {
    assert.ok(isSourcedSeedModelKey(key), `${key} is a sourced seed key`);
    assert.ok(
      FLAGSHIP_DEVICES_TO_SEED.some(seed => seed.model_key === key),
      `${key} is seeded`
    );
    assert.deepEqual(unsourcedSpecGroups(at(key)), [], `${key}: every group cites a page`);
  }
  const monitor = at('samsung:ls27d700eaexxv:unknown');
  assert.equal(monitor.categorySlug, 'monitors');
  assert.equal(monitor.screen_size_inch, 27);
  assert.equal(monitor.specifications.display?.resolution, '3840 x 2160 (4K UHD)');
  assert.equal(monitor.specifications.display?.refresh_rate_hz, 60);
  assert.deepEqual(custom('samsung:ls27d700eaexxv:unknown'), {
    size_inch: 27,
    panel_type: 'IPS',
    resolution: '4K UHD',
    refresh_rate_hz: 60,
    response_time_ms: 5,
  });
  const fridge = custom('samsung:rt31cb56248asv:unknown');
  assert.equal(fridge.capacity_liters, 305);
  assert.equal(fridge.freezer_liters, 68);
  assert.equal(fridge.fresh_food_liters, 237);
  assert.equal(fridge.fridge_style, 'top_freezer');
  assert.equal(fridge.weight_kg, 57);
  for (const seed of ALL.filter(
    s => MONITOR_KEYS.includes(s.model_key) || s.model_key === 'samsung:rt31cb56248asv:unknown'
  )) {
    assert.match(
      Object.values(seed.sources ?? {})[0] ?? '',
      /^https:\/\/www\.samsung\.com\/vn\//,
      seed.model_key
    );
  }
});

test('Samsung Vietnam region code does not split a TV (UA55M77H and UA55M77HAKXXV are one key)', () => {
  assert.equal(stripSamsungTvRegionSuffix('UA55M77HAKXXV'), 'UA55M77H');
  assert.equal(stripSamsungTvRegionSuffix('ua65m77hakxxv'), 'ua65m77h');
  assert.equal(stripSamsungTvRegionSuffix('QA43Q5FAAKXXV'), 'QA43Q5FA');
  // The other spellings of the region code (DOS/Rate#2277).
  assert.equal(stripSamsungTvRegionSuffix('UA55DU7700KXXV'), 'UA55DU7700');
  assert.equal(stripSamsungTvRegionSuffix('UA55DU7700UXXV'), 'UA55DU7700');
  assert.equal(stripSamsungTvRegionSuffix('UA55DU7700AUXXV'), 'UA55DU7700');
  assert.equal(stripSamsungTvRegionSuffix('UA55DU7700-XXV'), 'UA55DU7700');
  assert.equal(stripSamsungTvRegionSuffix('ua55du7700/xxv'), 'ua55du7700');
  assert.equal(stripSamsungTvRegionSuffix('UA55DU7700'), 'UA55DU7700');
  assert.equal(stripSamsungTvRegionSuffix('UA55M77H'), 'UA55M77H');
  // Never empties a short token.
  assert.equal(stripSamsungTvRegionSuffix('AKXXV'), 'AKXXV');
  assert.equal(stripSamsungTvRegionSuffix('X1AKXXV'), 'X1AKXXV');

  const bare = normalize('Smart AI Tivi Samsung Mini LED 4K 55 Inch UA55M77H');
  const regional = normalize('Smart Tivi MiniLED Samsung Vision AI 4K 55 inch UA55M77HAKXXV');
  assert.equal(bare.model_key, regional.model_key);
  assert.equal(bare.item_key, regional.item_key);
  assert.equal(regional.slug, 'samsung-ua55m77h');
  assert.equal(regional.category_slug, 'tvs');
  assert.equal(regional.screen_size_inch, 55);
  // Only Samsung TVs are touched: another brand's code that ends the same way keeps it.
  assert.equal(
    normalize('Tủ lạnh LG Inverter 400 lít F40BGAKXXV').model_key,
    'lg:f40bgakxxv:unknown'
  );
});

test('the region-code fold is for TVs only: Samsung monitors keep their key, even one ending KXXV', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['Màn hình Samsung 27 inch LS27D700EAEXXV', 'samsung:ls27d700eaexxv:unknown', 'monitors'],
    ['Màn hình Samsung 24 inch LS24HG320KXXV', 'samsung:ls24hg320kxxv:unknown', 'monitors'],
    [
      'Màn hình Samsung Odyssey G4 G40H 25 inch LS25HG400EEXXV',
      // The size before the code is skipped since #3688: the code stays in the key, as on the
      // live master samsung:odyssey-g4-g40h-ls25hg400eexxv.
      'samsung:odyssey-g4-g40h-ls25hg400eexxv:unknown',
      'monitors',
    ],
    [
      'Tủ lạnh Samsung Inverter 305 lít RT31CB56248ASV',
      'samsung:rt31cb56248asv:unknown',
      'refrigerators',
    ],
  ];
  for (const [title, key, category] of cases) {
    const got = normalize(title);
    assert.equal(got.model_key, key, title);
    assert.equal(got.category_slug, category, title);
  }
});

test('Items group the variants by model; each seed makes a draft spec update', () => {
  const items = flagshipSeedsByItem(ALL);
  assert.equal(items.length, ALL.length, 'one Item per model: appliances are sizeless');
  for (const item of items) {
    assert.equal(item.variants.length, 1, item.itemKey);
    assert.equal(item.categorySlug, item.variants[0]!.categorySlug, item.itemKey);
  }
  for (const seed of ALL) {
    const update = seedMasterSpecUpdate(null, seed);
    const specs = update.specifications as ProductSpecifications;
    assert.equal(specs.category_slug, seed.categorySlug, seed.model_key);
    assert.deepEqual(specs.custom_fields, seed.specifications.custom_fields, seed.model_key);
  }
});

test('the merge keeps what the crawl wrote (price text, spread audit) and adds the sourced specs', () => {
  const seed = ALL.find(s => s.model_key === 'lg:f50bg:unknown')!;
  const existing = {
    specifications: {
      category_slug: 'refrigerators',
      availability: { status: 'Available', prices_msrp: '15.990.000₫' },
    },
    key_specs: { price_spread_audit: { verdict: 'moderate_platform_spread' } },
  };
  const update = seedMasterSpecUpdate(existing, seed);
  const specs = update.specifications as ProductSpecifications;
  assert.equal(specs.availability?.prices_msrp, '15.990.000₫');
  assert.equal(specs.custom_fields?.capacity_liters, 502);
  assert.deepEqual(update.key_specs, existing.key_specs);
});

test('no em or en dash in any seed text', () => {
  assert.doesNotMatch(JSON.stringify(ALL), /[–—]/);
});

test('every spelling of the Samsung region code keys one TV (DOS/Rate#2277)', () => {
  const key = 'samsung:ua55du7700:unknown';
  for (const code of [
    'UA55DU7700',
    'UA55DU7700KXXV',
    'UA55DU7700AKXXV',
    'UA55DU7700UXXV',
    'UA55DU7700AUXXV',
    'UA55DU7700/XXV',
  ]) {
    const got = normalize(`Smart Tivi Samsung Crystal UHD 4K 55 inch ${code}`);
    assert.equal(got.model_key, key, code);
    assert.equal(got.category_slug, 'tvs', code);
    assert.equal(got.screen_size_inch, 55, code);
  }
});

test('a Samsung TV code without the UA or QA prefix keys with it (DOS/Rate#2277)', () => {
  assert.equal(addSamsungTvCodePrefix('55M77H'), 'UA55M77H');
  assert.equal(addSamsungTvCodePrefix('55u8500h'), 'ua55u8500h');
  assert.equal(addSamsungTvCodePrefix('65DU7700'), 'UA65DU7700');
  assert.equal(addSamsungTvCodePrefix('43T5202'), 'UA43T5202');
  assert.equal(addSamsungTvCodePrefix('65QN90D'), 'QA65QN90D');
  assert.equal(addSamsungTvCodePrefix('77S90H'), 'QA77S90H');
  assert.equal(addSamsungTvCodePrefix('55LS03D'), 'QA55LS03D');
  assert.equal(addSamsungTvCodePrefix('65Q70D'), 'QA65Q70D');
  // Already prefixed, or not a Samsung size-first code: unchanged.
  for (const code of ['UA55M77H', 'QA65QN70H', 'LS27D700EAEXXV', 'RT31CB56248ASV', '55X85L']) {
    assert.equal(addSamsungTvCodePrefix(code), code);
  }

  const key = (title: string) => normalize(title).model_key;
  assert.equal(key('Smart Tivi Samsung Mini LED 4K 55 inch 55M77H'), 'samsung:ua55m77h:unknown');
  assert.equal(key('Smart Tivi Samsung 4K 55 inch UA55M77H'), 'samsung:ua55m77h:unknown');
  assert.equal(key('Smart Tivi Samsung Crystal UHD 55U8500H'), 'samsung:ua55u8500h:unknown');
  assert.equal(key('Smart Tivi Samsung Crystal UHD UA55U8500H'), 'samsung:ua55u8500h:unknown');
  // Another brand's size-first code is never given Samsung's prefix.
  assert.equal(key('Smart Tivi Sony 55 inch 55X85L'), 'sony:55x85l:unknown');
  assert.equal(key('Smart Tivi TCL 55 inch 55P755'), 'tcl:55p755:unknown');
});

test('a Samsung title that names only the TV model code is a TV, not the phone default', () => {
  for (const title of [
    'Samsung AI Crystal 4K 55U8500H',
    'Samsung UA55DU7700',
    'Samsung QA65QN90D 65 inch',
    'Samsung 55M77H Mini LED',
  ]) {
    assert.equal(detectCategorySlug(title), 'tvs', title);
  }
  // Nothing else Samsung sells reads as a TV.
  for (const [title, category] of [
    ['Samsung Galaxy S25 Ultra 12GB 256GB', 'smartphones'],
    ['Samsung Galaxy A55 5G 8GB 128GB 5000mAh', 'smartphones'],
    ['Samsung Galaxy Tab S9 FE 128GB', 'tablets'],
    ['Màn hình Samsung 27 inch LS27D700EAEXXV', 'monitors'],
    ['Tủ lạnh Samsung Inverter 305 lít RT31CB56248ASV', 'refrigerators'],
    ['Samsung Galaxy Watch7 44mm', 'smartwatches'],
  ] as const) {
    assert.equal(detectCategorySlug(title), category, title);
  }
  // Other brands are untouched even with a size-first code.
  assert.notEqual(detectCategorySlug('Sony 55X85L'), 'tvs');
});

test('Philips AC2220 and AC2220/10 are one purifier; the version suffix is not part of the key (DOS/Rate#2277)', () => {
  assert.equal(stripPhilipsPurifierVersionSuffix('AC2220-10'), 'AC2220');
  assert.equal(stripPhilipsPurifierVersionSuffix('ac0650-10'), 'ac0650');
  assert.equal(stripPhilipsPurifierVersionSuffix('AC2220'), 'AC2220');
  assert.equal(stripPhilipsPurifierVersionSuffix('AC2220-10-X'), 'AC2220-10-X');
  assert.equal(stripPhilipsPurifierVersionSuffix('HP4900-10'), 'HP4900-10');
  for (const [title, key] of [
    ['Máy lọc không khí Philips AC2220/10', 'philips:ac2220:unknown'],
    ['Máy lọc không khí Philips AC2220', 'philips:ac2220:unknown'],
    ['Máy lọc không khí Philips Series 2000 AC2220/10 lọc 333m3/h', 'philips:ac2220:unknown'],
    ['Máy lọc không khí Philips AC0650/10', 'philips:ac0650:unknown'],
    ['Máy lọc không khí Philips AC0650/20', 'philips:ac0650:unknown'],
    ['Máy lọc không khí Philips AC3420/10', 'philips:ac3420:unknown'],
  ] as const) {
    assert.equal(normalize(title).model_key, key, title);
  }
  // Only Philips air purifiers: another Philips line keeps the suffix in its code, and
  // another brand's purifier code is untouched.
  assert.equal(
    normalize('Tivi Philips 4K 55 inch 55PUS8008/12').model_key,
    'philips:55pus8008-12:unknown'
  );
  assert.equal(
    normalize('Máy lọc không khí Sharp FP-J40E/10').model_key,
    'sharp:fp-j40e-10:unknown'
  );
});
