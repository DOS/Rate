/**
 * DOS/Rate#2432: Wave 5 sourced seeds, 13 televisions and 4 monitors from the 2026-12-03
 * catalog completeness report, each cited to its manufacturer's Vietnam page. The audit fails
 * on a spec group without an https source, a duplicate model_key or slug across every seed set,
 * a field the category template hides, a price, a seed that is not registered in
 * SOURCED_SEED_SETS, a value that would overwrite what Production already holds (the backfill
 * must only fill empty fields), and an invented TV `chip`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { getCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import {
  SOURCED_SEEDS_WAVE5_MONITORS,
  SOURCED_SEEDS_WAVE5_TVS,
  SOURCED_SEEDS_WAVE5_TVS_MONITORS,
} from '../flagship-seed-sourced-wave5-tvs-monitors.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { requiredSpecGroups } from '../jobs/backfill-specs.js';

const TV_KEYS = [
  'samsung:ua55m1eh:unknown',
  'samsung:55m77h:unknown',
  'samsung:ua65m8xha:unknown',
  'samsung:qa65s90h:unknown',
  'samsung:qa77s90h:unknown',
  'samsung:qa43q5fa:unknown',
  'samsung:qa43q5faakxxv:unknown',
  'samsung:qa65qn70h:unknown',
  'samsung:ua65u8500h:unknown',
  'lg:65qned70bsa:unknown',
  'lg:65qned80bsa:unknown',
  'lg:75nu855bpsa:unknown',
  'sony:k-50s25vm2:unknown',
];
const MONITOR_KEYS = [
  'samsung:g3-g32h-ls27hg320eexxv:unknown',
  'samsung:odyssey-g3-g30h-ls24hg300eexxv:unknown',
  'lg:27u631a-batvq:unknown',
  'lenovo:legion-y27qf-30-67a7gac3vn:unknown',
];

/**
 * Keys of the report that are deliberately not seeded: no readable manufacturer Vietnam page on
 * 2026-12-03. They must stay out of the seed lists, so nothing is filled from a retailer.
 */
const NOT_SEEDED_KEYS = [
  'tcl:43s5k:unknown',
  'toshiba:32v35rp:unknown',
  'sharp:2t-c32bd1x:unknown',
  'hkc:mb24v39:unknown',
  'coocaa:32z85:unknown',
  'coocaa:55v75:unknown',
  'coex:55ut7002xg:unknown',
  'sony:k-55s20vm2:unknown',
];

/**
 * `custom_fields` values the Production masters already carry (read-only SELECT on
 * rate.master_products, 2026-12-03). A seed must repeat them exactly, so a backfill that fills
 * only empty fields never meets a conflict.
 */
const PRODUCTION_CUSTOM: Readonly<Record<string, Readonly<Record<string, string | number>>>> = {
  'samsung:55m77h:unknown': { panel_tech: 'Mini LED', resolution: '4K' },
  'samsung:qa43q5fa:unknown': { panel_tech: 'QLED', screen_size_inch: 43 },
  'samsung:qa65qn70h:unknown': { panel_tech: 'Neo QLED', resolution: '4K', screen_size_inch: 65 },
  'samsung:qa65s90h:unknown': { panel_tech: 'OLED', resolution: '4K', screen_size_inch: 65 },
  'samsung:qa77s90h:unknown': { panel_tech: 'OLED', resolution: '4K', screen_size_inch: 77 },
  'samsung:ua55m1eh:unknown': { screen_size_inch: 55 },
  'lg:27u631a-batvq:unknown': {
    panel_type: 'IPS',
    resolution: '2K QHD',
    refresh_rate_hz: 100,
    response_time_ms: 5,
  },
  'samsung:g3-g32h-ls27hg320eexxv:unknown': {
    panel_type: 'IPS',
    resolution: 'Full HD',
    refresh_rate_hz: 144,
    response_time_ms: 1,
  },
  'samsung:odyssey-g3-g30h-ls24hg300eexxv:unknown': { size_inch: 24 },
  'lenovo:legion-y27qf-30-67a7gac3vn:unknown': {
    panel_type: 'IPS',
    size_inch: 27,
    resolution: '2K',
    refresh_rate_hz: 240,
  },
};
/** Screen sizes Production holds for the keys that have nothing else. */
const PRODUCTION_SIZE: Readonly<Record<string, number>> = {
  'sony:k-50s25vm2:unknown': 50,
  'lg:75nu855bpsa:unknown': 75,
  'lg:65qned70bsa:unknown': 65,
  'lg:65qned80bsa:unknown': 65,
  'samsung:ua65m8xha:unknown': 65,
  'samsung:ua65u8500h:unknown': 65,
  'samsung:qa43q5faakxxv:unknown': 43,
};

const ALL = SOURCED_SEEDS_WAVE5_TVS_MONITORS;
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

test('there are exactly the planned model keys, in two categories', () => {
  assert.deepEqual(
    SOURCED_SEEDS_WAVE5_TVS.map(s => s.model_key),
    TV_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE5_MONITORS.map(s => s.model_key),
    MONITOR_KEYS
  );
  for (const seed of SOURCED_SEEDS_WAVE5_TVS) assert.equal(seed.categorySlug, 'tvs');
  for (const seed of SOURCED_SEEDS_WAVE5_MONITORS) assert.equal(seed.categorySlug, 'monitors');
  assert.equal(ALL.length, TV_KEYS.length + MONITOR_KEYS.length);
  // 20 TV keys and 5 monitor keys in the report: 13 + 4 seeded, 8 skipped with a reason.
  assert.equal(ALL.length + NOT_SEEDED_KEYS.length, 25);
});

test('the keys with no readable manufacturer page are not seeded', () => {
  const seeded = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  for (const key of NOT_SEEDED_KEYS) assert.ok(!seeded.has(key), `${key} must stay unseeded`);
});

test('model_key and slug are unique across every seed set, and nothing is seeded twice', () => {
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
  const sourced = SOURCED_SEED_SETS.flat().map(seed => seed.model_key);
  assert.equal(new Set(sourced).size, sourced.length, 'duplicate model_key in SOURCED_SEED_SETS');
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
        /^https:\/\/(?:www\.(?:samsung|lg|lenovo)\.com\/vn\/|www\.sony\.com\.vn\/)/,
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
    assert.equal(seed.has_5g, false, where);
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
  }
});

test('the backfill is fill-only: a seed repeats the wording Production already holds', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  for (const [key, fields] of Object.entries(PRODUCTION_CUSTOM)) {
    const seed = by.get(key);
    assert.ok(seed, `${key} is seeded`);
    const custom = (seed.specifications.custom_fields ?? {}) as Record<string, unknown>;
    for (const [field, value] of Object.entries(fields)) {
      assert.equal(custom[field], value, `${key}: custom_fields.${field} must stay "${value}"`);
    }
  }
  for (const [key, inch] of Object.entries(PRODUCTION_SIZE)) {
    const seed = by.get(key);
    assert.ok(seed, `${key} is seeded`);
    assert.equal(seed.screen_size_inch, inch, key);
    assert.equal(seed.specifications.display?.size_inch, inch, key);
  }
  for (const seed of ALL) {
    const where = seed.model_key;
    assert.equal(seed.specifications.display?.size_inch, seed.screen_size_inch, where);
    assert.equal(seed.key_specs.screen, `${seed.screen_size_inch}"`, where);
  }
});

test('a TV chip is only a processor name the manufacturer page prints, never invented', () => {
  // The Samsung Q5F pages print only "Hyper Real" (a picture-engine name, not a SoC): no chip.
  const printed: Readonly<Record<string, string | undefined>> = {
    'samsung:ua55m1eh:unknown': 'Mini LED Processor 4K',
    'samsung:55m77h:unknown': 'Mini LED Processor 4K',
    'samsung:ua65m8xha:unknown': 'NQ4 AI Gen2 Processor',
    'samsung:qa65s90h:unknown': 'NQ4 AI Gen3 Processor',
    'samsung:qa77s90h:unknown': 'NQ4 AI Gen3 Processor',
    'samsung:qa43q5fa:unknown': undefined,
    'samsung:qa43q5faakxxv:unknown': undefined,
    'samsung:qa65qn70h:unknown': 'NQ4 AI Processor',
    'samsung:ua65u8500h:unknown': 'Crystal Processor 4K',
    'lg:65qned70bsa:unknown': 'Alpha 7 AI Processor 4K Gen9',
    'lg:65qned80bsa:unknown': 'Alpha 7 AI Processor 4K Gen9',
    'lg:75nu855bpsa:unknown': 'Alpha 7 AI Processor 4K Gen9',
    'sony:k-50s25vm2:unknown': '4K Processor X1',
  };
  for (const seed of SOURCED_SEEDS_WAVE5_TVS) {
    assert.ok(seed.model_key in printed, seed.model_key);
    assert.equal(seed.key_specs.chip, printed[seed.model_key], seed.model_key);
    assert.equal(seed.specifications.hardware?.chipset, seed.key_specs.chip, seed.model_key);
  }
  for (const seed of SOURCED_SEEDS_WAVE5_MONITORS) {
    assert.equal(seed.key_specs.chip, undefined, `${seed.model_key}: a monitor has no chip`);
  }
});

test('values stated by the manufacturer pages are carried exactly', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  const custom = (key: string) => at(key).specifications.custom_fields ?? {};

  // Panel technology is named only where the page names it.
  assert.equal(custom('lg:75nu855bpsa:unknown').panel_tech, undefined);
  assert.equal(custom('samsung:ua65u8500h:unknown').panel_tech, undefined);
  assert.equal(custom('lg:65qned70bsa:unknown').panel_tech, 'QNED');
  assert.equal(custom('lg:65qned80bsa:unknown').panel_tech, 'QNED Mini LED');

  // The 43 inch Q5F is Full HD, not 4K.
  assert.equal(custom('samsung:qa43q5fa:unknown').resolution, 'Full HD');
  assert.equal(at('samsung:qa43q5fa:unknown').specifications.display?.resolution, '1920 x 1080');
  assert.equal(at('samsung:qa43q5fa:unknown').specifications.connectivity?.bluetooth, '5.2');
  // Both Q5F keys cite the one page.
  assert.deepEqual(
    at('samsung:qa43q5fa:unknown').sources,
    at('samsung:qa43q5faakxxv:unknown').sources
  );

  for (const [key, kg] of [
    ['samsung:ua55m1eh:unknown', 10000],
    ['samsung:55m77h:unknown', 10000],
    ['samsung:ua65m8xha:unknown', 14000],
    ['samsung:qa65s90h:unknown', 21200],
    ['samsung:qa65qn70h:unknown', 20800],
    ['lg:65qned70bsa:unknown', 13900],
    ['lg:65qned80bsa:unknown', 16500],
    ['lg:75nu855bpsa:unknown', 22100],
    ['sony:k-50s25vm2:unknown', 9800],
  ] as const) {
    assert.equal(at(key).specifications.design?.weight_g, kg, key);
  }
  // 34.8 kg exceeds the 25 kg `design.weight_g` limit, so it sits in custom_fields.
  assert.equal(at('samsung:qa77s90h:unknown').specifications.design?.weight_g, undefined);
  assert.equal(custom('samsung:qa77s90h:unknown').weight_kg, 34.8);
  // The U8500H page states no weight.
  assert.equal(at('samsung:ua65u8500h:unknown').specifications.design?.weight_g, undefined);

  assert.equal(at('samsung:qa65s90h:unknown').specifications.connectivity?.wlan, 'Wi-Fi 6');
  assert.equal(at('lg:65qned80bsa:unknown').specifications.hardware?.os, 'webOS 26');
  assert.equal(at('sony:k-50s25vm2:unknown').specifications.hardware?.os, 'Google TV');
  assert.equal(custom('sony:k-50s25vm2:unknown').hdmi_ports, 4);

  const monitorCases: ReadonlyArray<readonly [string, string, number, number]> = [
    ['samsung:g3-g32h-ls27hg320eexxv:unknown', 'Full HD', 144, 1],
    ['samsung:odyssey-g3-g30h-ls24hg300eexxv:unknown', 'Full HD', 200, 1],
    ['lg:27u631a-batvq:unknown', '2K QHD', 100, 5],
    ['lenovo:legion-y27qf-30-67a7gac3vn:unknown', '2K', 240, 0.5],
  ];
  for (const [key, resolution, hz, ms] of monitorCases) {
    const fields = custom(key);
    assert.equal(fields.panel_type, 'IPS', key);
    assert.equal(fields.resolution, resolution, key);
    assert.equal(fields.refresh_rate_hz, hz, key);
    assert.equal(fields.response_time_ms, ms, key);
    assert.equal(at(key).specifications.display?.refresh_rate_hz, hz, key);
  }
  assert.equal(
    at('lg:27u631a-batvq:unknown').specifications.display?.resolution,
    '2560 x 1440 (QHD)'
  );
});

test('no certification code list, no Bluetooth profile list', () => {
  for (const seed of ALL) {
    const bluetooth = seed.specifications.connectivity?.bluetooth;
    if (bluetooth !== undefined) {
      assert.match(
        bluetooth,
        /^\d+(?:\.\d+)?$/,
        `${seed.model_key}: Bluetooth is the version only`
      );
    }
    assert.deepEqual(seed.specifications.regulatory, {}, `${seed.model_key}: nothing stated`);
  }
});

test('an alias keys to its seed through the normalizer, or the seed has no alias', () => {
  for (const seed of ALL) {
    for (const title of seed.aliases ?? []) {
      assert.equal(normalize(title).model_key, seed.model_key, `${seed.model_key}: "${title}"`);
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
  }
});
