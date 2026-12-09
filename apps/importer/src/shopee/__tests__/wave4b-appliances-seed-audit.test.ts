/**
 * DOS/Rate#2435: Wave 4b sourced seeds for the top-gap refrigerator, washing machine, air
 * conditioner and air purifier keys of Docs/Reports/catalog-completeness-gaps-2026-12-03.md. The
 * audit fails on a spec group without an https manufacturer source, a duplicate model_key or slug
 * across every seed set, a field the category template hides, a value a page does not state
 * (price, certification list, a made-up inverter flag), a seed that is not registered in
 * SOURCED_SEED_SETS, and a retail title that does not key to its seed. It sits apart from the
 * other waves' audits so the two seed lists never conflict.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { getCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import {
  SOURCED_SEEDS_WAVE4B,
  SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS,
  SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS,
  SOURCED_SEEDS_WAVE4B_REFRIGERATORS,
  SOURCED_SEEDS_WAVE4B_WASHERS,
} from '../flagship-seed-sourced-wave4b-appliances.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { requiredSpecGroups, seedMasterSpecUpdate } from '../jobs/backfill-specs.js';

const FRIDGE_KEYS = [
  'samsung:rb27n4020s9-sv:unknown',
  'samsung:rt20har8dbu-sv:unknown',
  'samsung:rs57dg400em9sv:unknown',
  'samsung:rs70f65q3tsv:unknown',
  'samsung:rt42cg6584b1sv:unknown',
  'sharp:sj-x215v-sl:unknown',
  'toshiba:gr-rt236we-pmv:unknown',
  'panasonic:nr-xz520cwkv:unknown',
  'aqua:aqr-m570xa:unknown',
  'aqua:aqr-t160fa:unknown',
  'aqua:aqr-t225fa:unknown',
  'aqua:aqr-d100fa:unknown',
  'aqua:aqr-m535xa:unknown',
];
const WASHER_KEYS = [
  'lg:fv1409s4m1:unknown',
  'lg:t2519sx5g:unknown',
  'doux:dx-1335:unknown',
  'toshiba:aw-dk1000fv-kk:unknown',
  'toshiba:tw-bl115a2v:unknown',
  'toshiba:tw-t21bu140uwv:unknown',
  'electrolux:ewf1025dqwb:unknown',
  'electrolux:ewf9025dqwb:unknown',
  'electrolux:eww1343r7wc:unknown',
  'panasonic:na-f90s10brv:unknown',
  'panasonic:na-fd125v4bv:unknown',
  'panasonic:na-fj90x1dv:unknown',
  'aqua:aqd-a852jbk:unknown',
  'aqua:awm72-316k:unknown',
];
const AC_KEYS = [
  'samsung:ar40h09d0atnsv:unknown',
  'lg:idc09m2:unknown',
  'lg:ifc09m1:unknown',
  'lg:ioc09s1:unknown',
  'sharp:ah-xp10dsw:unknown',
  'sunhouse:shr-aw12ic650:unknown',
  'lenson:lf-09cx1:unknown',
  'toshiba:ras-h13z1kcvg-v:unknown',
  'casper:sc-09fb36a:unknown',
  'panasonic:cu-cs-pu12akh-8:unknown',
  'panasonic:cs-pu9ckh-8d:unknown',
];
const PURIFIER_KEYS = [
  'lg:as60ghwg0:unknown',
  'lg:as60ghwg0abae:unknown',
  'sharp:fp-j30e-a:unknown',
  'sharp:fx-s120v-h:unknown',
  'sharp:fp-j40e-w:unknown',
  'sharp:fp-j60e-w:unknown',
  'sharp:fp-j30e-b:unknown',
  'sharp:fp-s40v-t:unknown',
  'sharp:dw-e16fa-w:unknown',
  'sharp:dw-d20a-w:unknown',
  'sharp:fp-j80ev-h:unknown',
  'sharp:ki-n40v-h:unknown',
  'elmich:ape9323:unknown',
  'elmich:ape9324:unknown',
  'elmich:ape9325:unknown',
  'lg:as55ggsy0abae-be:unknown',
  'samsung:ax34r3020ww-sv:unknown',
  'xiaomi:bhr5274gl:unknown',
  'cuckoo:cac-af1110fw-whckv:unknown',
];

const ALL = SOURCED_SEEDS_WAVE4B;

/** The manufacturers' own Vietnam sites; a retailer or marketplace page never qualifies. */
const MANUFACTURER_URL =
  /^https:\/\/(?:www\.samsung\.com\/vn\/|www\.lg\.com\/vn\/|www\.mi\.com\/vn\/|cdn\.tgdd\.vn\/Products\/PDF\/3\/307344\/HDSD\/|vn\.sharp\/|sunhouse\.com\.vn\/|shop\.nagakawa\.com\.vn\/|elmich\.vn\/|doux\.com\.vn\/|lenson\.vn\/|www\.toshiba-lifestyle\.com\/vn\/|(?:www\.)?casper-electric\.com\/|www\.electrolux\.vn\/|www\.philips\.com\.vn\/|www\.panasonic\.com\/vn\/|aquavietnam\.com\.vn\/)\S+$/;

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

test('there are exactly the planned model keys, one list per category', () => {
  assert.deepEqual(
    SOURCED_SEEDS_WAVE4B_REFRIGERATORS.map(s => s.model_key),
    FRIDGE_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE4B_WASHERS.map(s => s.model_key),
    WASHER_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS.map(s => s.model_key),
    AC_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS.map(s => s.model_key),
    PURIFIER_KEYS
  );
  for (const seed of SOURCED_SEEDS_WAVE4B_REFRIGERATORS) {
    assert.equal(seed.categorySlug, 'refrigerators', seed.model_key);
  }
  for (const seed of SOURCED_SEEDS_WAVE4B_WASHERS) {
    assert.equal(seed.categorySlug, 'washing-machines', seed.model_key);
  }
  for (const seed of SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS) {
    assert.equal(seed.categorySlug, 'air-conditioners', seed.model_key);
  }
  for (const seed of SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS) {
    assert.equal(seed.categorySlug, 'air-purifiers', seed.model_key);
  }
  assert.equal(
    ALL.length,
    FRIDGE_KEYS.length + WASHER_KEYS.length + AC_KEYS.length + PURIFIER_KEYS.length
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
    assert.equal(seed.specifications.category_slug, seed.categorySlug, where);

    const sources = seed.sources ?? {};
    assert.ok(Object.keys(sources).length > 0, where);
    for (const url of Object.values(sources)) {
      assert.match(url, MANUFACTURER_URL, `${where}: source is not the manufacturer's own page`);
      assert.doesNotMatch(url, /[\s"'<>]/, where);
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

test('no certification list, no Bluetooth claim, no invented fields', () => {
  for (const seed of ALL) {
    assert.deepEqual(seed.specifications.regulatory, {}, `${seed.model_key}: nothing stated`);
    assert.equal(seed.specifications.connectivity?.bluetooth, undefined, seed.model_key);
    const custom = seed.specifications.custom_fields ?? {};
    for (const [field, value] of Object.entries(custom)) {
      assert.ok(
        typeof value !== 'number' || Number.isFinite(value),
        `${seed.model_key}: ${field} is not finite`
      );
    }
  }
});

test('values stated by the manufacturer pages are carried exactly', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  const custom = (key: string) => at(key).specifications.custom_fields ?? {};
  const dims = (key: string) => at(key).specifications.design?.dimensions;

  // Refrigerators: Samsung's "Thong so ky thuat" tables and Sharp's table (2026-12-03).
  const rb27 = custom('samsung:rb27n4020s9-sv:unknown');
  assert.deepEqual(
    [rb27.capacity_liters, rb27.freezer_liters, rb27.fresh_food_liters, rb27.weight_kg],
    [285, 97, 188, 53.5]
  );
  assert.equal(rb27.refrigerant, 'R600a');
  assert.equal(rb27.energy_label, '5 sao');
  assert.equal(rb27.inverter, undefined, 'the RB27 page names no compressor type');
  assert.equal(
    dims('samsung:rb27n4020s9-sv:unknown'),
    '595 x 1580 x 663 mm (width x height x depth)'
  );
  const rs70 = custom('samsung:rs70f65q3tsv:unknown');
  assert.deepEqual([rs70.capacity_liters, rs70.inverter, rs70.wifi], [655, true, true]);
  assert.equal(custom('samsung:rt20har8dbu-sv:unknown').capacity_liters, 216);
  assert.equal(custom('samsung:rt20har8dbu-sv:unknown').freezer_liters, undefined);
  const sj = custom('sharp:sj-x215v-sl:unknown');
  assert.deepEqual(
    [sj.capacity_liters, sj.total_capacity_liters, sj.freezer_liters, sj.fresh_food_liters],
    [197, 215, 52, 145]
  );
  assert.equal(sj.inverter, true);

  // Washing machines: LG's "Tat ca thong so" tables.
  const fv = custom('lg:fv1409s4m1:unknown');
  assert.deepEqual(
    [fv.capacity_kg, fv.drum_type, fv.spin_rpm, fv.weight_kg],
    [9, 'front_load', 1400, 70]
  );
  const t25 = custom('lg:t2519sx5g:unknown');
  assert.deepEqual([t25.capacity_kg, t25.drum_type, t25.weight_kg], [19, 'top_load', 47]);
  assert.equal(t25.spin_rpm, undefined, 'the top-load page lists no spin speed');

  // Air conditioners: LG, Samsung, Sharp, Sunhouse and Lenson tables.
  const idc = custom('lg:idc09m2:unknown');
  assert.deepEqual(
    [idc.cooling_capacity_w, idc.power_w, idc.energy_stars, idc.refrigerant, idc.inverter],
    [2726, 810, 5, 'R32', true]
  );
  assert.equal(idc.btu, undefined, 'LG states watts, not BTU');
  const samsungAc = custom('samsung:ar40h09d0atnsv:unknown');
  assert.deepEqual(
    [samsungAc.btu, samsungAc.power_w, samsungAc.energy_stars, samsungAc.cspf],
    [9000, 1015, 3, 4]
  );
  assert.equal(samsungAc.inverter, undefined, 'the page does not say inverter');
  const sharpAc = custom('sharp:ah-xp10dsw:unknown');
  assert.deepEqual([sharpAc.btu, sharpAc.power_w, sharpAc.origin], [9000, 740, 'Indonesia']);
  const sun = custom('sunhouse:shr-aw12ic650:unknown');
  assert.deepEqual([sun.btu, sun.power_w, sun.refrigerant], [12000, 1250, 'R32']);
  const lenson = custom('lenson:lf-09cx1:unknown');
  assert.deepEqual(
    [lenson.inverter, lenson.btu, lenson.power_w, lenson.cspf],
    [false, 9200, 850, 3.35]
  );

  // Air purifiers: LG, Sharp and Elmich tables.
  const as60 = custom('lg:as60ghwg0:unknown');
  assert.deepEqual(
    [as60.cadr_m3h, as60.coverage_m2, as60.hepa_grade, as60.noise_db_min, as60.noise_db_max],
    [468, 60, 'H13', 25, 53]
  );
  assert.equal(at('lg:as60ghwg0:unknown').specifications.design?.weight_g, 6750);
  assert.deepEqual(
    strip(at('lg:as60ghwg0abae:unknown').specifications),
    strip(at('lg:as60ghwg0:unknown').specifications),
    'the .ABAE key is the same LG page'
  );
  const j30 = custom('sharp:fp-j30e-a:unknown');
  assert.deepEqual([j30.coverage_m2, j30.coverage_m2_jema, j30.airflow_m3h], [50, 23, 180]);
  assert.equal(j30.cadr_m3h, undefined, 'Sharp states airflow, not CADR');
  assert.equal(dims('sharp:ki-n40v-h:unknown'), '384 x 619 x 230 mm (width x height x depth)');
  assert.equal(at('elmich:ape9323:unknown').specifications.design?.weight_g, 1743);

  // DOS/Rate#3461: LG VN spec table, Samsung VN business page, Xiaomi VN specs page (2026-12-09).
  const as55 = custom('lg:as55ggsy0abae-be:unknown');
  assert.deepEqual(
    [as55.cadr_m3h, as55.coverage_m2, as55.hepa_grade, as55.noise_db_min, as55.noise_db_max],
    [411, 52.8, 'H13', 21, 52]
  );
  assert.equal(at('lg:as55ggsy0abae-be:unknown').specifications.design?.weight_g, 9300);
  const ax34 = custom('samsung:ax34r3020ww-sv:unknown');
  assert.deepEqual([ax34.coverage_m2, ax34.max_power_w, ax34.hepa_grade], [34, 30, 'HEPA']);
  assert.equal(ax34.cadr_m3h, undefined, 'the Vietnam page states no CADR');
  assert.equal(ax34.noise_db_max, undefined, 'one unlabelled sound figure is not carried');
  const bhr = custom('xiaomi:bhr5274gl:unknown');
  assert.deepEqual([bhr.cadr_m3h, bhr.coverage_m2, bhr.noise_db_max], [360, 43, 61]);
  assert.equal(at('xiaomi:bhr5274gl:unknown').specifications.design?.weight_g, 4800);
  const cuckoo = custom('cuckoo:cac-af1110fw-whckv:unknown');
  assert.deepEqual(
    [cuckoo.cadr_m3h, cuckoo.max_power_w, cuckoo.hepa_grade],
    [266.4, 30, 'True HEPA']
  );
  assert.equal(cuckoo.coverage_m2, undefined, 'the manual states no room area');
  assert.equal(at('cuckoo:cac-af1110fw-whckv:unknown').specifications.design?.weight_g, 3150);

  // Toshiba, Casper, Electrolux, Panasonic and Aqua tables.
  const toshFridge = custom('toshiba:gr-rt236we-pmv:unknown');
  assert.deepEqual([toshFridge.capacity_liters, toshFridge.fridge_style], [182, 'top_freezer']);
  assert.equal(
    dims('toshiba:gr-rt236we-pmv:unknown'),
    '545 x 615 x 1270 mm (width x depth x height)'
  );
  const ras = custom('toshiba:ras-h13z1kcvg-v:unknown');
  assert.deepEqual([ras.btu, ras.cspf, ras.refrigerant, ras.inverter], [12000, 4.68, 'R32', true]);
  assert.equal(ras.energy_stars, undefined, 'the page states 4 and 5 stars: neither is carried');
  assert.equal(ras.power_w, undefined, 'the page states 1,180 W and 3.520 W: neither is carried');
  const dk = custom('toshiba:aw-dk1000fv-kk:unknown');
  assert.deepEqual([dk.capacity_kg, dk.drum_type, dk.weight_kg], [9, 'top_load', 40]);
  const bl = custom('toshiba:tw-bl115a2v:unknown');
  assert.deepEqual(
    [bl.capacity_kg, bl.drum_type, bl.spin_rpm, bl.max_power_w],
    [10.5, 'front_load', 1200, 1950]
  );
  assert.equal(custom('toshiba:tw-t21bu140uwv:unknown').origin, 'Trung Quốc');
  const sc = custom('casper:sc-09fb36a:unknown');
  assert.deepEqual(
    [sc.inverter, sc.btu, sc.power_w, sc.cspf, sc.refrigerant_charge],
    [false, 8900, 833, 3.29, '390g']
  );
  const ewf = custom('electrolux:ewf1025dqwb:unknown');
  assert.deepEqual(
    [ewf.capacity_kg, ewf.inverter, ewf.spin_rpm, ewf.weight_kg],
    [10, true, 1200, 71]
  );
  const eww = custom('electrolux:eww1343r7wc:unknown');
  assert.deepEqual([eww.capacity_kg, eww.dryer_capacity_kg, eww.spin_rpm], [13, 9, 1400]);
  assert.equal(eww.drum_type, undefined, 'the washer-dryer page does not say front or top load');
  const nr = custom('panasonic:nr-xz520cwkv:unknown');
  assert.deepEqual(
    [nr.capacity_liters, nr.freezer_liters, nr.fresh_food_liters, nr.inverter],
    [445, 158, 287, true]
  );
  const pac = custom('panasonic:cu-cs-pu12akh-8:unknown');
  assert.deepEqual(
    [pac.btu, pac.cspf, pac.energy_stars, pac.refrigerant_charge],
    [12000, 5.39, 5, '450 g']
  );
  assert.equal(pac.inverter, undefined, 'the page does not say inverter');
  const naf = custom('panasonic:na-f90s10brv:unknown');
  assert.deepEqual([naf.capacity_kg, naf.inverter], [9, undefined]);
  assert.equal(custom('panasonic:na-fd125v4bv:unknown').capacity_kg, 12.5);
  const aqr = custom('aqua:aqr-t160fa:unknown');
  assert.deepEqual(
    [aqr.capacity_liters, aqr.total_capacity_liters, aqr.freezer_liters],
    [130, 143, 36]
  );
  const aqd = custom('aqua:aqd-a852jbk:unknown');
  assert.deepEqual([aqd.dryer_capacity_kg, aqd.spin_rpm, aqd.capacity_kg], [8.5, 1400, undefined]);
  assert.equal(custom('aqua:awm72-316k:unknown').capacity_kg, 7.2);
});

/** Titles the chains use for these keys today; each alias must reach its seed's key. */
test('the normalizer keys every alias to its seed and category', () => {
  for (const seed of ALL) {
    for (const title of seed.aliases ?? []) {
      assert.equal(normalize(title).model_key, seed.model_key, `${seed.model_key}: "${title}"`);
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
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

test('the merge keeps what the crawl wrote (price text, spread audit, other fields)', () => {
  const seed = ALL.find(s => s.categorySlug === 'refrigerators')!;
  const existing = {
    specifications: {
      category_slug: 'refrigerators',
      availability: { status: 'Available', prices_msrp: '4.790.000₫' },
      custom_fields: { crawl_only_field: 'kept' },
    },
    key_specs: { price_spread_audit: { verdict: 'moderate_platform_spread' } },
  };
  const update = seedMasterSpecUpdate(existing, seed);
  const specs = update.specifications as typeof seed.specifications;
  assert.equal(specs.availability?.prices_msrp, '4.790.000₫');
  assert.equal(specs.custom_fields?.crawl_only_field, 'kept');
  assert.equal(
    specs.custom_fields?.capacity_liters,
    seed.specifications.custom_fields?.capacity_liters
  );
  assert.deepEqual(update.key_specs, existing.key_specs);
});

test('no em or en dash in any seed text', () => {
  assert.doesNotMatch(JSON.stringify(ALL), /[–—]/);
});
