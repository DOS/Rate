/**
 * DOS/Rate#1994: Wave 1 sourced seeds, part 2. The Apple tablets and laptops the Rate Services
 * census found on 3 or more chains with no master. The audit fails on a spec group without an
 * https source, a duplicate model_key or slug, a template value #1858 retracts (cellular fields
 * on a Wi-Fi tablet, a rear camera on a laptop, certification code lists, Bluetooth profile
 * lists), and a seed that is not registered in SOURCED_SEED_SETS (so the publish predicate
 * would never mark its master publishable).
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
  SOURCED_SEEDS_WAVE1_LAPTOPS,
  SOURCED_SEEDS_WAVE1_TABLETS,
} from '../flagship-seed-sourced-wave1-tablets-laptops.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { seedMasterSpecUpdate } from '../jobs/backfill-specs.js';
import { EntityMatcher } from '../entity-matcher.js';
import { AiSpecEnricher } from '../ai-spec-enricher.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

const TABLET_KEYS = [
  'apple:ipad-a16:128gb',
  'apple:ipad-a16:256gb',
  'apple:ipad-air-m4-11:128gb',
  'apple:ipad-air-m4-11:256gb',
  'apple:ipad-air-m4-13:128gb',
  'apple:ipad-mini-8:128gb',
  'apple:ipad-mini-8:256gb',
  'apple:ipad-mini-8:512gb',
  'apple:ipad-mini-7:128gb',
  'apple:ipad-mini-7:256gb',
  'apple:ipad-pro-m5-13:256gb',
];
const LAPTOP_KEYS = [
  'apple:macbook-air-m5-13:512gb',
  'apple:macbook-air-m5-13:1024gb',
  'apple:macbook-air-m5-15:512gb',
  'apple:macbook-air-m5-15:1024gb',
  'apple:macbook-neo:256gb',
  'apple:macbook-neo:512gb',
  'apple:macbook-pro-m5-14:512gb',
  'apple:macbook-pro-m5-14:1024gb',
  'apple:macbook-pro-m6-14:1024gb',
];

/** Listing titles the Rate Services census (2026-11-28) saw for these keys. */
const CENSUS_TITLES: ReadonlyArray<readonly [string, string]> = [
  ['iPad A16 Wifi 128GB', 'apple:ipad-a16:128gb'],
  ['iPad A16 Wifi 256GB', 'apple:ipad-a16:256gb'],
  ['iPad Air M4 11 inch Wi-Fi 128GB', 'apple:ipad-air-m4-11:128gb'],
  ['iPad Air M4 11 inch 5G 256GB', 'apple:ipad-air-m4-11:256gb'],
  ['iPad Air M4 13 inch 5G 128GB', 'apple:ipad-air-m4-13:128gb'],
  ['iPad Mini 8 5G 128GB', 'apple:ipad-mini-8:128gb'],
  ['iPad Mini 8 5G 256GB Nano', 'apple:ipad-mini-8:256gb'],
  ['iPad Mini 8 5G 512GB Nano', 'apple:ipad-mini-8:512gb'],
  ['iPad Mini 7 8.3" WiFi 128GB', 'apple:ipad-mini-7:128gb'],
  ['iPad mini 7 Wi-Fi 256GB Chính hãng', 'apple:ipad-mini-7:256gb'],
  ['iPad Pro M5 13 inch Wi-Fi (256GB)', 'apple:ipad-pro-m5-13:256gb'],
  ['MacBook Air M5 13 inch 10CPU 8GPU 16GB/512GB', 'apple:macbook-air-m5-13:512gb'],
  ['MacBook Air M5 13 inch 10CPU 10GPU 16GB/1TB', 'apple:macbook-air-m5-13:1024gb'],
  ['MacBook Air M5 15 inch 10CPU 10GPU 16GB/512GB', 'apple:macbook-air-m5-15:512gb'],
  ['MacBook Air M5 15 inch 10CPU 10GPU 16GB/1TB', 'apple:macbook-air-m5-15:1024gb'],
  ['MacBook Neo 2026 8GB/256GB', 'apple:macbook-neo:256gb'],
  ['MacBook Neo 2026 8GB/512GB', 'apple:macbook-neo:512gb'],
  ['MacBook Pro 14 inch M5 10CPU 10GPU (16GB/512GB)', 'apple:macbook-pro-m5-14:512gb'],
  ['MacBook Pro 14 inch M5 10CPU 10GPU (16GB/1TB)', 'apple:macbook-pro-m5-14:1024gb'],
  ['MacBook Pro M6 14 inch 12CPU 12GPU 16GB/1TB', 'apple:macbook-pro-m6-14:1024gb'],
];

const ALL = [...SOURCED_SEEDS_WAVE1_TABLETS, ...SOURCED_SEEDS_WAVE1_LAPTOPS];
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
  } as unknown as ShopeeProduct);
const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

test('the seeds are exactly the planned model keys, in the right categories', () => {
  assert.deepEqual(
    SOURCED_SEEDS_WAVE1_TABLETS.map(s => s.model_key),
    TABLET_KEYS
  );
  assert.deepEqual(
    SOURCED_SEEDS_WAVE1_LAPTOPS.map(s => s.model_key),
    LAPTOP_KEYS
  );
  for (const seed of SOURCED_SEEDS_WAVE1_TABLETS) assert.equal(seed.categorySlug, 'tablets');
  for (const seed of SOURCED_SEEDS_WAVE1_LAPTOPS) assert.equal(seed.categorySlug, 'laptops');
});

test('model_key and slug are unique across the whole seed list', () => {
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
  }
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

test('specs parse, every group and every source is https, nothing synthetic', () => {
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
    for (const url of Object.values(sources)) assert.match(url, /^https:\/\/\S+$/, where);
    for (const group of Object.keys(seed.specifications)) {
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    // Manufacturer pages only: Apple.
    for (const url of Object.values(sources)) {
      assert.match(new URL(url).hostname, /(^|\.)apple\.com$/, `${where}: ${url}`);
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
    assert.equal(seed.specifications.design?.weight_g !== undefined, true, where);
    assert.equal(seed.key_specs.ram, seed.ram_gb === null ? undefined : `${seed.ram_gb}GB`, where);
    assert.equal(seed.battery_mah, null, `${where}: Apple states watt-hours, not mAh`);
    assert.deepEqual(seed.specifications.design?.colors, seed.colors, where);
  }
});

test('no template value #1858 retracts: dual-variant tablets leave has_5g null, laptops have no rear camera', () => {
  const cellularDetails = [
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
  for (const seed of ALL) {
    const where = seed.model_key;
    assert.equal(seed.has_5g, seed.categorySlug === 'tablets' ? null : false, where);
    // Tablet keys cover Wi-Fi and Wi-Fi + Cellular listings: the group is present (the spec
    // audit requires it) but states nothing. A laptop has no cellular model.
    assert.deepEqual(
      seed.specifications.cellular,
      seed.categorySlug === 'tablets' ? {} : { has_5g: false },
      where
    );
    for (const field of cellularDetails) {
      assert.equal(
        (seed.specifications.cellular as Record<string, unknown>)[field],
        undefined,
        `${where}: cellular.${field}`
      );
    }
    assert.deepEqual(seed.specifications.regulatory, { certifications: 'ENERGY STAR certified' });
    const bluetooth = seed.specifications.connectivity?.bluetooth ?? '';
    assert.match(bluetooth, /^\d+(?:\.\d+)?$/, `${where}: Bluetooth is the version only`);
    assert.equal(seed.retract_spec_fields, undefined, where);
  }
  for (const seed of SOURCED_SEEDS_WAVE1_LAPTOPS) {
    const camera = seed.specifications.camera ?? {};
    for (const field of [
      'rear_setup',
      'main_camera',
      'second_camera',
      'third_camera',
      'fourth_camera',
      'flash',
    ]) {
      assert.equal((camera as Record<string, unknown>)[field], undefined, `${seed.model_key}`);
    }
    assert.match(seed.key_specs.camera ?? '', /camera/i, seed.model_key);
    assert.doesNotMatch(seed.key_specs.camera ?? '', /Thunderbolt|HDMI|SDXC|Mic/i, seed.model_key);
  }
});

test('Apple values the pages state per storage are carried per storage', () => {
  const by = new Map(ALL.map(s => [s.model_key, s]));
  const at = (key: string) => by.get(key)!;
  // iPad Air M4 page: 12GB for every storage; the 13-inch is bigger and heavier.
  assert.equal(at('apple:ipad-air-m4-11:128gb').ram_gb, 12);
  assert.equal(at('apple:ipad-air-m4-13:128gb').specifications.design?.weight_g, 616);
  // iPad mini 8: the 512GB chip has a 6-core CPU, the 128GB and 256GB ones 5 cores.
  assert.match(at('apple:ipad-mini-8:512gb').specifications.hardware?.cpu ?? '', /^6-core/);
  assert.match(at('apple:ipad-mini-8:128gb').specifications.hardware?.cpu ?? '', /^5-core/);
  assert.match(at('apple:ipad-mini-8:256gb').specifications.hardware?.cpu ?? '', /^5-core/);
  // Apple publishes no RAM for the A16 iPad or the iPad minis: the seed leaves it out.
  for (const key of TABLET_KEYS.filter(k => /ipad-(?:a16|mini)/.test(k))) {
    assert.equal(at(key).ram_gb, null, key);
    assert.equal(at(key).specifications.hardware?.ram_gb, undefined, key);
  }
  // iPad Pro 256GB records ProRes at 1080p only; the A16 page allows 720p at 60 fps too.
  assert.match(
    at('apple:ipad-pro-m5-13:256gb').specifications.camera?.video_recording ?? '',
    /ProRes 1080p at 30 fps/
  );
  assert.match(
    at('apple:ipad-a16:128gb').specifications.camera?.video_recording ?? '',
    /720p HD at 30 or 60 fps/
  );
  assert.match(
    at('apple:ipad-mini-8:128gb').specifications.camera?.video_recording ?? '',
    /720p HD at 30 fps;/
  );
  // RAM per model: iPad Pro 256GB row 12GB; MacBook Airs and Pros 16GB; Neo 8GB.
  assert.equal(at('apple:ipad-pro-m5-13:256gb').ram_gb, 12);
  for (const key of LAPTOP_KEYS.filter(k => /macbook-(?:air|pro)/.test(k)))
    assert.equal(at(key).ram_gb, 16, key);
  for (const key of LAPTOP_KEYS.filter(k => /neo/.test(k))) assert.equal(at(key).ram_gb, 8, key);
  // The iPad mini 8 page states 18.9 Wh.
  assert.match(at('apple:ipad-mini-8:128gb').specifications.battery?.type ?? '', /18\.9 Wh/);
  // Dates come from a Newsroom or Apple Support page, not the spec page.
  for (const seed of ALL) {
    assert.match(
      seed.sources?.availability ?? '',
      /apple\.com\/newsroom\/|support\.apple\.com\//,
      seed.model_key
    );
  }
  // MacBook Air 13-inch 512GB is the 8-core GPU model; its 1TB sibling has 10 cores.
  assert.match(at('apple:macbook-air-m5-13:512gb').specifications.hardware?.gpu ?? '', /^8-core/);
  assert.match(at('apple:macbook-air-m5-13:1024gb').specifications.hardware?.gpu ?? '', /^10-core/);
  // Only the 512GB MacBook Neo has Touch ID.
  assert.equal(at('apple:macbook-neo:256gb').specifications.design?.biometrics, undefined);
  assert.equal(at('apple:macbook-neo:512gb').specifications.design?.biometrics, 'Touch ID');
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
  const text = JSON.stringify(ALL);
  assert.doesNotMatch(text, /[–—]/);
});

test('DOS/Rate#2027: dual-variant tablets preserve has_5g=null while Wi-Fi-only tablets stay false and 5G phones stay true', async () => {
  // 1. Wi-Fi-only tablet (Xiaomi Pad 7 Pro) stays false; 5G phone stays true; dual-variant
  //    Apple Wave 1 tablet stays null (never false).
  const wifiTablet = normalize('Xiaomi Pad 7 Pro 256GB');
  assert.equal(wifiTablet.has_5g, false);

  const dualTabletSeed = SOURCED_SEEDS_WAVE1_TABLETS.find(
    s => s.model_key === 'apple:ipad-air-m4-11:128gb'
  );
  assert.ok(dualTabletSeed);
  assert.equal(dualTabletSeed.has_5g, null);
  assert.deepEqual(dualTabletSeed.specifications.cellular, {});

  const dualTabletWifiTitle = normalize('iPad Air M4 11 inch Wi-Fi 128GB');
  assert.equal(dualTabletWifiTitle.has_5g, null);
  assert.deepEqual(dualTabletWifiTitle.specifications.cellular, {});

  const dualTablet5gTitle = normalize('iPad Air M4 11 inch 5G 256GB');
  assert.equal(dualTablet5gTitle.has_5g, true);
  assert.equal(dualTablet5gTitle.specifications.cellular?.has_5g, true);

  // Registry dual-variant tablet (apple:ipad-pro-m5) keeps has_5g=null on Wi-Fi/unlabeled
  // titles and resolves true when 5G is stated in the title.
  const ipadProM5Wifi = normalize('iPad Pro M5 13 inch Wi-Fi (256GB)');
  assert.equal(ipadProM5Wifi.has_5g, null);
  assert.deepEqual(ipadProM5Wifi.specifications.cellular, {});

  const ipadProM55g = normalize('iPad Pro M5 13 inch 5G (256GB)');
  assert.equal(ipadProM55g.has_5g, true);
  assert.equal(ipadProM55g.specifications.cellular?.has_5g, true);

  const phone5g = normalize('Apple iPhone 16 128GB');
  assert.equal(phone5g.has_5g, true);
  assert.equal(phone5g.specifications.cellular?.has_5g, true);

  // 2. AiSpecEnricher & EntityMatcher propagate null without coercing to false.
  const offlineEnricher = new AiSpecEnricher({ provider: 'openai', apiKey: '' });
  const enrichedDual = await offlineEnricher.enrichCandidate(dualTabletWifiTitle);
  assert.equal(enrichedDual.has_5g, null);

  const upserts: Array<{ has_5g?: unknown; specifications?: unknown }> = [];
  const mockDb = {
    from(table: string) {
      if (table === 'categories') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: 'cat-tablets' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'items') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: 'item-ipad-air-m4-11',
                  status: 'published',
                  specifications: dualTabletSeed.specifications,
                  key_specs: dualTabletSeed.key_specs,
                  description: dualTabletSeed.description,
                  images: [],
                },
                error: null,
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
          limit: async () => ({ data: [], error: null }),
        }),
        upsert(payload: Record<string, unknown>) {
          upserts.push(payload);
          return {
            select: async () => ({ data: [{ id: `master-${upserts.length}` }], error: null }),
          };
        },
      };
    },
    rpc: async () => ({ data: [], error: null }),
  } as unknown as RateSupabaseClient;

  const matcher = new EntityMatcher(mockDb, offlineEnricher, { itemModel: 'item' });
  await matcher.resolveOrCreateMasterProduct(dualTabletWifiTitle);
  assert.equal(upserts[0]?.has_5g, null);
  assert.equal((upserts[0]?.specifications as ProductSpecifications)?.cellular?.has_5g, undefined);

  await matcher.resolveOrCreateMasterProduct(dualTablet5gTitle);
  assert.equal(upserts[1]?.has_5g, true);
  assert.equal((upserts[1]?.specifications as ProductSpecifications)?.cellular?.has_5g, true);
});
