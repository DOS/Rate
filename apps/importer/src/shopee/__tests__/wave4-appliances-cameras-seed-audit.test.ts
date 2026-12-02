/**
 * DOS/Rate#2292: Wave 4 sourced seeds, washing machines, air conditioners and cameras sold on two
 * or more chains (read-only census of `rate.products`, 2026-12-02). The audit fails on a spec
 * group without an https manufacturer source, a duplicate model_key or slug across every seed set,
 * a field the category template hides, a value a page does not state (price, inverter flag on a
 * washer whose page never says it, camera type of the Pocket 4), a seed that is not registered in
 * SOURCED_SEED_SETS, and a retail title that does not key to its seed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { getCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import {
  SOURCED_SEEDS_WAVE4,
  SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS,
  SOURCED_SEEDS_WAVE4_CAMERAS,
  SOURCED_SEEDS_WAVE4_WASHERS,
} from '../flagship-seed-sourced-wave4-appliances-cameras.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { requiredSpecGroups, seedMasterSpecUpdate } from '../jobs/backfill-specs.js';

const WASHER_KEYS = [
  'toshiba:aw-m905bvmk:unknown',
  'toshiba:aw-m1100pvmk:unknown',
  'toshiba:aw-dm1100pvkk:unknown',
];
const AC_KEYS = ['casper:qc-09iu36a:unknown', 'casper:jc-09iu36:unknown'];
const CAMERA_KEYS = [
  'sony:zv-1:unknown',
  'dji:osmo-action-4-standard-combo:unknown',
  'dji:osmo-action-4-adventure-combo:unknown',
  'dji:osmo-pocket-4-standard-combo:unknown',
  'dji:osmo-pocket-4-creator-combo:unknown',
];

const ALL = SOURCED_SEEDS_WAVE4;

const normalizer = new ProductNormalizer();
const normalize = (title: string, categorySlug?: string) =>
  normalizer.normalize({
    ...(categorySlug ? { categorySlug } : {}),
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
    SOURCED_SEEDS_WAVE4_WASHERS.map(s => s.model_key),
    WASHER_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS.map(s => s.model_key),
    AC_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE4_CAMERAS.map(s => s.model_key),
    CAMERA_KEYS
  );
  for (const seed of SOURCED_SEEDS_WAVE4_WASHERS)
    assert.equal(seed.categorySlug, 'washing-machines');
  for (const seed of SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS) {
    assert.equal(seed.categorySlug, 'air-conditioners');
  }
  for (const seed of SOURCED_SEEDS_WAVE4_CAMERAS) assert.equal(seed.categorySlug, 'cameras');
  assert.equal(ALL.length, WASHER_KEYS.length + AC_KEYS.length + CAMERA_KEYS.length);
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
        /^https:\/\/(?:www\.toshiba-lifestyle\.com\/vn\/|casper-electric\.com\/dieu-hoa\/|www\.sony\.com\.vn\/|www\.dji\.com\/global\/osmo-(?:action|pocket)-4\/specs$)/,
        `${where}: source is not the manufacturer's own page`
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
    assert.equal(seed.has_5g, false, where);
  }
});

test('Bluetooth is the version only; no certification list', () => {
  for (const seed of ALL) {
    const bluetooth = seed.specifications.connectivity?.bluetooth;
    if (bluetooth !== undefined) assert.match(bluetooth, /^\d+(?:\.\d+)?$/, seed.model_key);
    assert.deepEqual(seed.specifications.regulatory, {}, `${seed.model_key}: nothing stated`);
  }
});

test('values stated by the manufacturer pages are carried exactly', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  const custom = (key: string) => at(key).specifications.custom_fields ?? {};

  // Washers: Toshiba's tables (2026-12-02).
  const m905 = custom('toshiba:aw-m905bvmk:unknown');
  assert.equal(m905.capacity_kg, 8);
  assert.equal(m905.drum_type, 'top_load');
  assert.equal(m905.spin_rpm, 700);
  assert.equal(m905.cycle_minutes, 52);
  assert.equal(m905.water_liters, 137);
  assert.equal(m905.energy_wh_per_kg, 4.15);
  assert.equal(m905.power_w, 400);
  assert.equal(m905.weight_kg, 32);
  assert.ok(
    at('toshiba:aw-m905bvmk:unknown').specifications.design?.dimensions?.startsWith(
      '515 x 525 x 940'
    )
  );
  const m1100 = custom('toshiba:aw-m1100pvmk:unknown');
  assert.equal(m1100.capacity_kg, 10);
  assert.equal(m1100.water_liters, 164);
  assert.equal(m1100.energy_wh_per_kg, 5.12);
  assert.equal(m1100.weight_kg, 41);
  assert.equal(m1100.power_w, undefined, 'the M1100 page states no wash power');
  const dm1100 = custom('toshiba:aw-dm1100pvkk:unknown');
  assert.equal(dm1100.energy_wh_per_kg, 2.46);
  assert.equal(dm1100.power_w, 450);
  assert.equal(dm1100.weight_kg, 37);
  assert.equal(dm1100.water_liters, undefined, 'the DM1100 page states no water use');
  for (const key of WASHER_KEYS) {
    // The pages never say "inverter": the retailers do, and a seed states what the page states.
    assert.equal(custom(key).inverter, undefined, key);
    assert.equal(at(key).specifications.design?.weight_g, undefined, `${key}: kg, not g`);
  }

  // Air conditioners: Casper's tables.
  const qc = custom('casper:qc-09iu36a:unknown');
  assert.deepEqual(
    [
      qc.btu,
      qc.cspf,
      qc.power_w,
      qc.refrigerant,
      qc.refrigerant_charge,
      qc.max_height_difference_m,
    ],
    [9500, 4.27, 1030, 'R32', '360 g', 10]
  );
  assert.equal(qc.indoor_airflow_m3h, '660/525/335');
  const jc = custom('casper:jc-09iu36:unknown');
  assert.deepEqual(
    [jc.btu, jc.cspf, jc.power_w, jc.refrigerant, jc.max_height_difference_m],
    [9250, 4.05, 1040, 'R32', 5]
  );
  for (const key of AC_KEYS) {
    const c = custom(key);
    assert.equal(c.inverter, true, key);
    assert.equal(c.cooling_ways, 1, key);
    assert.equal(c.hp_rating, 1, key);
    assert.equal(c.room_area_max_m2, 15, key);
    assert.equal(c.energy_stars, 3, key);
  }

  // Cameras: Sony's and DJI's tables.
  const zv1 = at('sony:zv-1:unknown').specifications;
  assert.equal(zv1.design?.weight_g, 294);
  assert.equal(zv1.connectivity?.bluetooth, '4.1');
  assert.equal(zv1.display?.size_inch, 3);
  assert.equal(custom('sony:zv-1:unknown').megapixels, 20.1);
  assert.equal(custom('sony:zv-1:unknown').camera_type, 'vlog');
  assert.equal(custom('sony:zv-1:unknown').sensor_format, '1_inch');
  for (const key of CAMERA_KEYS.slice(1, 3)) {
    const a = at(key).specifications;
    assert.equal(a.battery?.capacity_mah, 1770, key);
    assert.equal(a.design?.weight_g, 145, key);
    assert.equal(a.connectivity?.bluetooth, '5.0', key);
    assert.equal(custom(key).sensor_format, '1_1_3_inch', key);
    assert.equal(custom(key).camera_type, 'action_cam', key);
  }
  for (const key of CAMERA_KEYS.slice(3)) {
    const p = at(key).specifications;
    assert.equal(p.battery?.capacity_mah, 1545, key);
    assert.equal(p.design?.weight_g, 190.5, key);
    assert.equal(p.connectivity?.bluetooth, '5.4', key);
    assert.equal(custom(key).sensor_format, '1_inch', key);
    // DJI's page names no camera type for the Pocket 4: none is filled in.
    assert.equal(custom(key).camera_type, undefined, key);
  }
  // A Combo names a bundle the specs page does not list: the two combos of one camera carry the
  // same specs, never a claim about the box.
  assert.deepEqual(
    strip(at(CAMERA_KEYS[1]!).specifications),
    strip(at(CAMERA_KEYS[2]!).specifications)
  );
  assert.deepEqual(
    strip(at(CAMERA_KEYS[3]!).specifications),
    strip(at(CAMERA_KEYS[4]!).specifications)
  );
});

/** Listing titles the chains use today (`rate.products`, 2026-12-02) for these keys. */
const CENSUS_TITLES: ReadonlyArray<readonly [string, string]> = [
  ['Máy giặt Toshiba 8 kg AW-M905BV(MK)', 'toshiba:aw-m905bvmk:unknown'],
  ['Máy giặt TOSHIBA 8kg AW-M905BV(MK) màu đen', 'toshiba:aw-m905bvmk:unknown'],
  ['Máy giặt Toshiba 10 kg AW-M1100PV(MK)', 'toshiba:aw-m1100pvmk:unknown'],
  ['Toshiba 10 Kg AW-M1100PV(MK)', 'toshiba:aw-m1100pvmk:unknown'],
  ['Máy giặt cửa trên Toshiba Inverter 10 kg AW-DM1100PV(KK)', 'toshiba:aw-dm1100pvkk:unknown'],
  ['Máy lạnh Casper Inverter 1 HP QC-09IU36A', 'casper:qc-09iu36a:unknown'],
  ['Điều hòa 1 chiều CASPER Inverter PrimeAir QC-09IU36A 9.000 BTU', 'casper:qc-09iu36a:unknown'],
  [
    'Máy lạnh Casper Inverter 1 HP QC-09IU36A - HÀNG CHÍNH HÃNG - CHỈ GIAO HCM',
    'casper:qc-09iu36a:unknown',
  ],
  [
    'Điều hòa CASPER JC-09IU36, 9.000 BTU, Inverter, 1 chiều, BabyCare, iClean, iFeel, XX Thái Lan',
    'casper:jc-09iu36:unknown',
  ],
  ['Điều hòa 1 chiều CASPER Inverter 9.250BTU JC-09IU36', 'casper:jc-09iu36:unknown'],
  ['Máy ảnh kỹ thuật số Sony ZV-1', 'sony:zv-1:unknown'],
  ['Máy ảnh Sony kỹ thuật số ZV-1', 'sony:zv-1:unknown'],
  ['Máy Ảnh Sony ZV-1 - Chính Hãng', 'sony:zv-1:unknown'],
  ['Camera hành động DJI Osmo Action 4 Standard Combo', 'dji:osmo-action-4-standard-combo:unknown'],
  [
    'Camera Hành Động DJI Osmo Action 4 Standard Combo 4K Góc Rộng | Chính Hãng | Bảo Hành 12 Tháng',
    'dji:osmo-action-4-standard-combo:unknown',
  ],
  ['DJI Osmo Action 4 Adventure Combo', 'dji:osmo-action-4-adventure-combo:unknown'],
  ['Camera hành động DJI Osmo Pocket 4 Standard Combo', 'dji:osmo-pocket-4-standard-combo:unknown'],
  ['DJI Osmo Pocket 4 Standard Combo', 'dji:osmo-pocket-4-standard-combo:unknown'],
  [
    '[CameraMall] [Hoả Tốc] DJI Osmo Pocket 4 Creator Combo - Camera 4K 240fps Gimbal Chống Rung Quay Vlog BH 12 Tháng',
    'dji:osmo-pocket-4-creator-combo:unknown',
  ],
];

test('the normalizer keys every alias and census title to its seed and category', () => {
  for (const seed of ALL) {
    for (const title of seed.aliases ?? []) {
      assert.equal(normalize(title).model_key, seed.model_key, `${seed.model_key}: "${title}"`);
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
  // A listing reaches the normalizer with its category from the crawl, so a title that names no
  // category ("Toshiba 10 Kg AW-M1100PV(MK)", from mediamart) is keyed under that hint.
  const categoryOf = new Map(ALL.map(s => [s.model_key, s.categorySlug]));
  for (const [title, key] of CENSUS_TITLES) {
    assert.equal(normalize(title, categoryOf.get(key)).model_key, key, `census title "${title}"`);
  }
  const covered = new Set(CENSUS_TITLES.map(([, key]) => key));
  for (const key of [...WASHER_KEYS, ...AC_KEYS, ...CAMERA_KEYS]) assert.ok(covered.has(key), key);
});

test('Items group the variants by model; each seed makes a draft spec update', () => {
  const items = flagshipSeedsByItem(ALL);
  assert.equal(items.length, ALL.length, 'one Item per model: these are sizeless');
  for (const item of items) {
    assert.equal(item.variants.length, 1, item.itemKey);
    assert.equal(item.categorySlug, item.variants[0]!.categorySlug, item.itemKey);
  }
  for (const seed of ALL) {
    const update = seedMasterSpecUpdate(null, seed);
    const specs = update.specifications as typeof seed.specifications;
    assert.equal(specs.category_slug, seed.categorySlug, seed.model_key);
    assert.deepEqual(specs.custom_fields, seed.specifications.custom_fields, seed.model_key);
  }
});

test('the merge keeps what the crawl wrote (price text, spread audit) and adds the sourced specs', () => {
  const seed = ALL.find(s => s.model_key === 'toshiba:aw-m905bvmk:unknown')!;
  const existing = {
    specifications: {
      category_slug: 'washing-machines',
      availability: { status: 'Available', prices_msrp: '4.790.000₫' },
    },
    key_specs: { price_spread_audit: { verdict: 'moderate_platform_spread' } },
  };
  const update = seedMasterSpecUpdate(existing, seed);
  const specs = update.specifications as typeof seed.specifications;
  assert.equal(specs.availability?.prices_msrp, '4.790.000₫');
  assert.equal(specs.custom_fields?.capacity_kg, 8);
  assert.deepEqual(update.key_specs, existing.key_specs);
});

test('no em or en dash in any seed text', () => {
  assert.doesNotMatch(JSON.stringify(ALL), /[–—]/);
});
