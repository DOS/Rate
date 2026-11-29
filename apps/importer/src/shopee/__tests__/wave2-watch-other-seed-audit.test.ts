/**
 * DOS/Rate#2046: the Wave 2 sourced smartwatch and earbud seeds. They must parse, carry a
 * source URL for every spec group, key exactly as the normalizer keys real titles, hold no
 * template value (DOS/Rate#1858: no CE/FCC/QCVN list, no Bluetooth profile list, no cellular
 * field a page does not state), be unique across every seed set, and be registered in
 * `SOURCED_SEED_SETS` so the publish predicate (DOS/Rate#1996) treats them as fully sourced.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE2_WATCH_OTHER as SEEDS } from '../flagship-seed-sourced-wave2-watch-other.js';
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
  'huawei:watch-6-pro:standard',
  'huawei:watch-6:standard',
  'huawei:watch-5:standard',
  'huawei:watch-fit-5-pro:standard',
  'huawei:watch-fit-5:standard',
  'huawei:watch-gt-7-pro:standard',
  'huawei:watch-gt-7:standard',
  'samsung:galaxy-watch8:32gb',
  'samsung:galaxy-watch9:32gb',
];
const EARBUD_KEYS = [
  'jbl:live-beam-4:standard',
  'oppo:enco-buds-2:standard',
  'xiaomi:redmi-buds-8-active:standard',
  'xiaomi:redmi-buds-8-lite:standard',
  'xiaomi:redmi-buds-8-pro:standard',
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

test('the wave holds exactly the nine watches and five earbuds, with unique keys and slugs', () => {
  assert.deepEqual(SEEDS.map(s => s.model_key).sort(), [...WATCH_KEYS, ...EARBUD_KEYS].sort());
  assert.ok(SEEDS.length <= 20, 'a wave holds at most 20 models (DOS/Rate#2046)');
  for (const field of ['model_key', 'slug'] as const) {
    const values = FLAGSHIP_DEVICES_TO_SEED.map(seed => seed[field]);
    assert.equal(new Set(values).size, values.length, `duplicate ${field}`);
    const sourced = SOURCED_SEED_SETS.flat().map(seed => seed[field]);
    assert.equal(new Set(sourced).size, sourced.length, `duplicate sourced ${field}`);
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

test('a seed group with no source fails the predicate', () => {
  const first = SEEDS[0]!;
  const withoutDesign = { ...first.sources };
  delete withoutDesign.design;
  const stripped = { ...first, sources: withoutDesign };
  assert.deepEqual(unsourcedSpecGroups(stripped), ['design']);
  assert.equal(isFullySourcedSeed(stripped), false);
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

test('sources are the manufacturer pages of the seed brand', () => {
  const hosts: Record<string, RegExp> = {
    huawei: /^https:\/\/consumer\.huawei\.com\/vn\//,
    samsung: /^https:\/\/www\.samsung\.com\/(?:vn|us)\//,
    jbl: /^https:\/\/vn\.jbl\.com\//,
    xiaomi: /^https:\/\/www\.mi\.com\/vn\//,
    oppo: /^https:\/\/www\.oppo\.com\/vn\//,
  };
  for (const seed of SEEDS) {
    const brand = seed.model_key.split(':')[0]!;
    for (const url of Object.values(seed.sources ?? {})) {
      assert.match(url, hosts[brand]!, `${seed.model_key}: ${url}`);
    }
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
    // Bluetooth is the version only (DOS/Rate#1955).
    assert.match(s.connectivity?.bluetooth ?? '', /^\d+(?:\.\d+)?$/, where);
    for (const value of Object.values(s.connectivity ?? {})) {
      if (typeof value === 'string') {
        assert.doesNotMatch(value, /^\s*(?:none|no|n\/a)\s*$/i, where);
        assert.doesNotMatch(
          value,
          /\b(?:A2DP|AVRCP|HFP|HSP)\b/,
          `${where}: Bluetooth profile list`
        );
      }
    }
    // No camera group, no 5G flag or 5G text.
    assert.equal(s.camera, undefined, where);
    assert.equal(seed.has_5g, false, where);
    assert.equal(s.cellular?.has_5g, undefined, where);
    assert.doesNotMatch(JSON.stringify(s.cellular ?? {}), /\b5G\b|\bn\d{1,2}\b/, where);
    assert.equal(seed.screen_size_inch, null, where);
    assert.equal(seed.battery_mah, null, where);
    assert.equal(seed.categorySlug, s.category_slug, where);
  }
});

test('earbuds have no display, camera or cellular group; watches state cellular only if a page does', () => {
  for (const seed of SEEDS.filter(s => s.categorySlug === 'earbuds')) {
    for (const group of ['display', 'camera', 'cellular'] as const) {
      assert.equal(seed.specifications[group], undefined, `${seed.model_key}: ${group}`);
    }
    assert.equal(seed.storage_gb, null, seed.model_key);
    assert.equal(seed.ram_gb, null, seed.model_key);
    assert.ok(seed.model_key.endsWith(':standard'), seed.model_key);
    assert.ok(seed.retract_spec_fields?.includes('cellular.has_5g'), seed.model_key);
  }
  for (const seed of SEEDS.filter(s => s.categorySlug === 'smartwatches')) {
    const where = seed.model_key;
    const cellular = seed.specifications.cellular ?? {};
    if (seed.model_key.startsWith('huawei:')) {
      // The Huawei Vietnam pages state no cellular model: an empty group, no storage, no RAM.
      assert.deepEqual(cellular, {}, where);
      assert.equal(seed.storage_gb, null, where);
      assert.equal(seed.ram_gb, null, where);
      assert.equal(seed.specifications.hardware?.storage_gb, undefined, where);
      assert.equal(seed.specifications.hardware?.ram_gb, undefined, where);
      assert.ok(where.endsWith(':standard'), where);
      assert.equal(seed.specifications.connectivity?.nfc, true, where);
    } else {
      // Samsung states 32GB storage and 2GB memory, and LTE bands for the LTE SKUs only.
      assert.equal(seed.storage_gb, 32, where);
      assert.equal(seed.ram_gb, 2, where);
      assert.equal(seed.specifications.hardware?.storage_gb, 32, where);
      assert.match(cellular.technology ?? '', /LTE models only/, where);
      assert.match(cellular.bands_4g ?? '', /LTE models only/, where);
    }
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
    }
    // The retail aliases name the category the way a chain title does ("Đồng hồ thông minh
    // ...", "Tai nghe ..."). A bare "Huawei Watch 5" names none and detects as a phone, a
    // normalizer gap the PR lists as a follow-up, so only the aliases are held to it.
    for (const title of seed.aliases ?? []) {
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
});

test('earbud item keys match the spaced and prefixed title forms of the census (#2030)', () => {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['Tai nghe Bluetooth True Wireless JBL Live Beam 4', 'jbl:live-beam-4'],
    ['Tai nghe JBL Live Beam 4', 'jbl:live-beam-4'],
    ['Tai nghe TWS Xiaomi Redmi Buds 8 Lite', 'xiaomi:redmi-buds-8-lite'],
    ['Tai nghe Redmi Buds 8 Active', 'xiaomi:redmi-buds-8-active'],
    ['Tai nghe Redmi Buds 8 Pro', 'xiaomi:redmi-buds-8-pro'],
    ['Tai nghe không dây OPPO Enco Buds 2 - chính hãng', 'oppo:enco-buds-2'],
  ];
  for (const [title, expectedItemKey] of pairs) {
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
    'Huawei Watch GT 6 46mm',
    'Huawei Watch GT 5 Pro 46mm',
    'Huawei Watch 4 Pro',
    'Huawei Watch Fit 4',
    'Samsung Galaxy Watch7 44mm',
    'Samsung Galaxy Watch Ultra',
    'JBL Live Beam 3',
    'JBL Live Buds 4',
    'Xiaomi Redmi Buds 7 Lite',
    'OPPO Enco Buds3',
  ]) {
    const key = normalize(title).model_key;
    assert.ok(!keys.has(splitModelKey(key)?.itemKey ?? ''), `${title} -> ${key}`);
  }
});
