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
  // One seed per Samsung case size and connectivity (DOS/Rate#3026).
  'samsung:galaxy-watch8-40mm-lte:32gb',
  'samsung:galaxy-watch8-40mm:32gb',
  'samsung:galaxy-watch8-44mm-lte:32gb',
  'samsung:galaxy-watch8-44mm:32gb',
  'samsung:galaxy-watch9-40mm-lte:32gb',
  'samsung:galaxy-watch9-40mm:32gb',
  'samsung:galaxy-watch9-44mm-lte:32gb',
  'samsung:galaxy-watch9-44mm:32gb',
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

test('the wave holds exactly the fifteen watches and five earbuds, with unique keys and slugs', () => {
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
    // Only the Samsung Galaxy Watch seeds carry a photo (DOS/Rate#3677); the others stay empty.
    if (!seed.model_key.startsWith('samsung:galaxy-watch'))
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
      // Samsung states 32GB storage and 2GB memory, and LTE bands for the LTE variants only.
      assert.equal(seed.storage_gb, 32, where);
      assert.equal(seed.ram_gb, 2, where);
      assert.equal(seed.specifications.hardware?.storage_gb, 32, where);
      if (where.includes('-lte:')) {
        assert.match(cellular.technology ?? '', /4G LTE/, where);
        assert.match(cellular.bands_4g ?? '', /FDD-LTE/, where);
        assert.doesNotMatch(JSON.stringify(cellular), /models only/, where);
      } else {
        assert.deepEqual(cellular, {}, where);
      }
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
      const normalized = normalize(title);
      assert.equal(
        splitModelKey(normalized.model_key)?.itemKey,
        itemKey,
        `${seed.model_key}: "${title}" -> ${normalized.model_key}`
      );
      if (seed.model_key.startsWith('samsung:')) {
        assert.equal(
          normalized.model_key,
          seed.model_key,
          `${seed.model_key}: "${title}" -> ${normalized.model_key}`
        );
      }
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
});

test('wave 2 watch, earbud, and Honor Pad normalizer edge cases (#2048)', () => {
  const cases: ReadonlyArray<
    readonly [string, 'smartwatches' | 'earbuds' | 'tablets', string, string]
  > = [
    ['Huawei Watch 5', 'smartwatches', 'huawei:watch-5', 'huawei:watch-5:unknown'],
    ['Huawei Watch 6', 'smartwatches', 'huawei:watch-6', 'huawei:watch-6:unknown'],
    ['Huawei Watch 6 Pro', 'smartwatches', 'huawei:watch-6-pro', 'huawei:watch-6-pro:unknown'],
    [
      'Huawei Watch Fit 5 dây Fluoro',
      'smartwatches',
      'huawei:watch-fit-5',
      'huawei:watch-fit-5:unknown',
    ],
    [
      'Huawei Watch Fit 5 Xanh dây Fluoro',
      'smartwatches',
      'huawei:watch-fit-5',
      'huawei:watch-fit-5:unknown',
    ],
    [
      'Huawei Watch Fit 5 Nhôm dây Fluoro',
      'smartwatches',
      'huawei:watch-fit-5',
      'huawei:watch-fit-5:unknown',
    ],
    [
      'Huawei Watch Fit 5 42.9mm',
      'smartwatches',
      'huawei:watch-fit-5',
      'huawei:watch-fit-5:unknown',
    ],
    [
      'Huawei Watch Fit 5 42,9 mm',
      'smartwatches',
      'huawei:watch-fit-5',
      'huawei:watch-fit-5:unknown',
    ],
    [
      'Samsung Galaxy Watch9 Bluetooth',
      'smartwatches',
      'samsung:galaxy-watch9',
      'samsung:galaxy-watch9:32gb',
    ],
    [
      'Samsung Galaxy Watch 9 Bluetooth',
      'smartwatches',
      'samsung:galaxy-watch9',
      'samsung:galaxy-watch9:32gb',
    ],
    [
      'Samsung Galaxy Watch8 Bluetooth',
      'smartwatches',
      'samsung:galaxy-watch8',
      'samsung:galaxy-watch8:32gb',
    ],
    [
      'Samsung Galaxy Watch8 Bluetooth 44mm',
      'smartwatches',
      'samsung:galaxy-watch8-44mm',
      'samsung:galaxy-watch8-44mm:32gb',
    ],
    [
      'Samsung Galaxy Watch9 LTE 40mm',
      'smartwatches',
      'samsung:galaxy-watch9-40mm-lte',
      'samsung:galaxy-watch9-40mm-lte:32gb',
    ],
    ['OPPO Enco Buds2', 'earbuds', 'oppo:enco-buds-2', 'oppo:enco-buds-2:unknown'],
    ['Tai nghe OPPO Enco Buds2', 'earbuds', 'oppo:enco-buds-2', 'oppo:enco-buds-2:unknown'],
    ['Honor Pad 9 256GB', 'tablets', 'honor:pad-9', 'honor:pad-9:256gb'],
    ['Honor Pad X9 128GB', 'tablets', 'honor:pad-x9', 'honor:pad-x9:128gb'],
    ['Honor Pad X8a 4GB/128GB', 'tablets', 'honor:pad-x8a', 'honor:pad-x8a:128gb'],
    ['Honor Magic Pad 2 256GB', 'tablets', 'honor:magicpad-2', 'honor:magicpad-2:256gb'],
  ];
  for (const [title, expectedCategory, expectedItemKey, expectedModelKey] of cases) {
    const res = normalize(title);
    assert.equal(res.category_slug, expectedCategory, `${title}: category_slug`);
    assert.equal(res.item_key, expectedItemKey, `${title}: item_key`);
    assert.equal(res.model_key, expectedModelKey, `${title}: model_key`);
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

test('Samsung Galaxy Watch seeds are per variant: the old one-Item keys are gone (#3026)', () => {
  const keys = new Set(SEEDS.map(s => s.model_key));
  assert.equal(keys.has('samsung:galaxy-watch8:32gb'), false);
  assert.equal(keys.has('samsung:galaxy-watch9:32gb'), false);
  for (const gen of [8, 9]) {
    for (const size of [40, 44]) {
      for (const suffix of ['', '-lte']) {
        assert.ok(
          keys.has(`samsung:galaxy-watch${gen}-${size}mm${suffix}:32gb`),
          `${gen} ${size}${suffix}`
        );
      }
    }
  }
  // Each seed states its own size's battery, never both sizes in one text.
  const battery = (key: string) => SEEDS.find(s => s.model_key === key)!.key_specs.battery;
  assert.equal(battery('samsung:galaxy-watch8-40mm:32gb'), '325 mAh');
  assert.equal(battery('samsung:galaxy-watch8-44mm-lte:32gb'), '435 mAh');
  assert.equal(battery('samsung:galaxy-watch9-40mm-lte:32gb'), '390 mAh');
  assert.equal(battery('samsung:galaxy-watch9-44mm:32gb'), '445 mAh');
  for (const seed of SEEDS.filter(s => s.model_key.startsWith('samsung:'))) {
    assert.doesNotMatch(seed.description, /hai cỡ/, seed.model_key);
  }
  // A Bluetooth seed clears the LTE values the old combined seed left on the master; an LTE seed
  // sets them (and so cannot retract them).
  for (const seed of SEEDS.filter(s => s.model_key.startsWith('samsung:'))) {
    const lte = seed.model_key.includes('-lte:');
    assert.equal(
      (seed.retract_spec_fields ?? []).includes('cellular.technology'),
      !lte,
      seed.model_key
    );
  }
  // The security-update date is stated by the Bluetooth pages only, so an LTE seed (whose
  // availability cites the LTE page) does not carry it.
  for (const seed of SEEDS.filter(s => s.model_key.startsWith('samsung:galaxy-watch9'))) {
    const hasDate = /2031-07-31/.test(seed.specifications.availability?.status ?? '');
    assert.equal(hasDate, !seed.model_key.includes('-lte:'), seed.model_key);
  }
});

test('each Samsung Galaxy Watch seed has one samsung.com/vn gallery photo of its own case size (#3677)', () => {
  const watches = SEEDS.filter(seed => seed.model_key.startsWith('samsung:galaxy-watch'));
  assert.equal(watches.length, 8);
  const byKey = new Map<string, string>();
  for (const seed of watches) {
    const where = seed.model_key;
    assert.equal(seed.images.length, 1, where);
    const url = seed.images[0]!;
    assert.match(
      url,
      /^https:\/\/images\.samsung\.com\/is\/image\/samsung\/p6pim\/vn\/f2[0-9]{3}\/gallery\/vn-galaxy-watch[89]-l3[0-9]{2}-sm-l3[0-9]{2}[a-z]+-thumb-[0-9]+$/,
      where
    );
    // The photo names the generation of its seed.
    assert.ok(url.includes(`galaxy-watch${where.includes('watch9') ? 9 : 8}-`), where);
    byKey.set(where, url);
  }
  // 40 mm and 44 mm are different photos; an LTE seed shows the same case as its Bluetooth one.
  for (const gen of [8, 9]) {
    const k = (size: number, lte: boolean) =>
      byKey.get(`samsung:galaxy-watch${gen}-${size}mm${lte ? '-lte' : ''}:32gb`)!;
    assert.notEqual(k(40, false), k(44, false), `watch${gen}: 40 mm and 44 mm share a photo`);
    assert.equal(k(44, true), k(44, false), `watch${gen}: 44 mm LTE takes the 44 mm photo`);
    // The 40 mm model number in the URL matches the page the seed cites for its size.
    assert.ok(k(40, false).includes(gen === 9 ? '-l340-' : '-l320-'));
    assert.ok(k(44, false).includes(gen === 9 ? '-l350-' : '-l330-'));
    assert.ok(k(40, true).includes(gen === 9 ? '-l345-' : '-l325-'));
  }
});
