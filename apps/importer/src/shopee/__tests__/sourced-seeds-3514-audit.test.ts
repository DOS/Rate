/**
 * DOS/Rate#3514: the sourced seeds for the sized masters the #3492 drafts were missing (iPad Air
 * M4 13 1TB, OPPO A7 Pro 128GB, Galaxy Tab S10 FE 256GB, Galaxy Tab A11 Wi-Fi 64GB). Each must
 * parse, carry a manufacturer source URL for every spec group, key exactly as the normalizer
 * keys the real Production titles, hold no template value (DOS/Rate#1858), be unique across
 * every seed set, and be registered in `SOURCED_SEED_SETS` so the publish predicate
 * (DOS/Rate#1996) treats it as fully sourced.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_3514 } from '../flagship-seed-sourced-3514.js';
import {
  auditedSpecGroups,
  parseBackfillSpecsArgs,
  seedMasterSpecUpdate,
} from '../jobs/backfill-specs.js';
import { parsePublishMastersArgs, publishBlockers } from '../jobs/publish-masters.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  evaluateElectronicsDraftPublish,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { ShopeeProduct } from '../types.js';

const SEEDS = SOURCED_SEEDS_3514;

/** The Production draft keys these seeds land on, and a real title of each (from the #3492 plan). */
const WAVE: ReadonlyArray<{ key: string; titles: string[] }> = [
  {
    key: 'apple:ipad-air-m4-13:1024gb',
    titles: [
      'iPad Air M4 13 inch Wi-Fi 1TB Chính Hãng',
      'iPad Air M4 13 inch WiFi 1TB',
      'iPad Air M4 13 inch WIFI 1TB',
    ],
  },
  {
    key: 'oppo:a7-pro:128gb',
    titles: ['Điện thoại OPPO A7 Pro 5G 8GB/128GB'],
  },
  {
    key: 'samsung:galaxy-tab-s10-fe:256gb',
    titles: ['Samsung Galaxy Tab S10 FE Wifi 12GB 256GB'],
  },
  {
    // The 10 Wi-Fi titles on the Production draft (distinct titles of the 10 listings).
    key: 'samsung:galaxy-tab-a11-wi-fi:64gb',
    titles: [
      'Samsung Galaxy Tab A11 Wifi 4GB 64GB',
      'Samsung Galaxy Tab A11 (Wifi) 4GB 64GB - 1 Đổi 1 12 Tháng',
      'Máy tính bảng Samsung Galaxy Tab A11 WiFi 4GB/64GB',
      'Máy tính bảng Galaxy Tab A11 Wifi (4-64GB), Màn hình nhỏ gọn 8.7", Tần số quét 90Hz, Tính năng giải toán tự động',
      'Samsung Galaxy Tab A11 Wifi (4GB+64G) X133N Bạc',
      'Máy tính bảng Samsung Galaxy Tab A11 Wifi 64GB Bạc',
      'Máy tính bảng Samsung Galaxy Tab A11 Wifi (4GB/64GB) (Bạc) (SM-X133NZSAXEV)',
    ],
  },
];
const WAVE_KEYS = WAVE.map(w => w.key);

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

test('the wave holds exactly its key, unique across every seed list', () => {
  assert.deepEqual(SEEDS.map(s => s.model_key).sort(), [...WAVE_KEYS].sort());
  const keys = FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key);
  const slugs = FLAGSHIP_DEVICES_TO_SEED.map(s => s.slug);
  assert.equal(new Set(keys).size, keys.length, 'a model_key is in the seed list twice');
  assert.equal(new Set(slugs).size, slugs.length, 'a slug is in the seed list twice');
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
    for (const path of Object.keys(sources)) {
      assert.ok(groups(seed).includes(path.split('.')[0]!), `${where}: stray source ${path}`);
    }
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }
  }
});

test('sources are the manufacturer pages of the seed brand', () => {
  const hosts: Record<string, RegExp> = {
    apple: /^https:\/\/(?:www\.apple\.com|support\.apple\.com)\//,
    oppo: /^https:\/\/(?:www\.oppo\.com\/vn\/|www\.gsmarena\.com\/)/,
    samsung:
      /^https:\/\/(?:www\.samsung\.com\/vn\/|news\.samsung\.com\/|www\.notebookcheck\.net\/|samsungmobilepress\.com\/|www\.samsungmobilepress\.com\/)/,
  };
  for (const seed of SEEDS) {
    const brand = seed.model_key.split(':')[0]!;
    for (const url of Object.values(seed.sources ?? {})) {
      assert.match(url, hosts[brand]!, `${seed.model_key}: ${url}`);
    }
  }
});

test('no template value: no cert code list, no FCC or SAR a page does not state', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const s = seed.specifications;
    assert.doesNotMatch(
      s.regulatory?.certifications ?? '',
      /\b(?:CE|FCC|NCC|KC|VCCI|SRRC|SDPPI|SIRIM|NBTC|IMDA|NTRA)\b|QCVN/,
      where
    );
    // Bluetooth is the version only (DOS/Rate#1955).
    if (s.connectivity?.bluetooth !== undefined) {
      assert.match(s.connectivity.bluetooth, /^\d+(?:\.\d+)?$/, where);
    }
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
    // The tablet and phone helpers leave `category_slug` out; the seeder adds it on write.
    assert.ok(s.category_slug === undefined || s.category_slug === seed.categorySlug, where);
  }
});

test('retracted paths are never set by the seed, and the Item carries them (#1858)', () => {
  for (const seed of SEEDS) {
    for (const path of seed.retract_spec_fields ?? []) {
      const [group, field] = path.split('.') as [string, string];
      const record = (seed.specifications as Record<string, Record<string, unknown> | undefined>)[
        group
      ];
      const value =
        group === 'key_specs'
          ? (seed.key_specs as Record<string, unknown>)[field]
          : record?.[field];
      assert.equal(value, undefined, `${seed.model_key} retracts ${path} but still sets it`);
    }
    const item = flagshipSeedsByItem().find(i => seed.model_key.startsWith(`${i.itemKey}:`))!;
    assert.deepEqual(
      item.retract_spec_fields,
      seed.retract_spec_fields ?? [],
      `${seed.model_key}: the Item carries the retractions`
    );
  }
});

test('colours match the colours column, so a seed update writes them (#1955)', () => {
  for (const seed of SEEDS) {
    if (seed.colors.length === 0) {
      assert.equal(seed.specifications.design?.colors, undefined, seed.model_key);
      continue;
    }
    assert.deepEqual(seed.specifications.design?.colors, seed.colors, seed.model_key);
  }
});

test('no seed carries a price; unpublished seeds carry one official manufacturer picture (#3514, #3664)', () => {
  const expectedImageHosts: Record<string, RegExp> = {
    'oppo:a7-pro:128gb': /^https:\/\/www\.oppo\.com\/content\/dam\/oppo_com\//,
    'samsung:galaxy-tab-s10-fe:256gb': /^https:\/\/images\.samsung\.com\/is\/image\/samsung\//,
    'samsung:galaxy-tab-a11-wi-fi:64gb': /^https:\/\/images\.samsung\.com\/is\/image\/samsung\//,
  };
  for (const seed of SEEDS) {
    const pattern = expectedImageHosts[seed.model_key];
    if (pattern) {
      assert.equal(seed.images.length, 1, seed.model_key);
      assert.match(seed.images[0]!, pattern, seed.model_key);
    } else {
      assert.equal(seed.model_key, 'apple:ipad-air-m4-13:1024gb', seed.model_key);
      assert.deepEqual(seed.images, [], seed.model_key);
    }
    assert.ok(!('min_price' in seed), seed.model_key);
  }
});

test('real Production titles key to exactly the seed key', () => {
  for (const { key, titles } of WAVE) {
    const seed = SEEDS.find(s => s.model_key === key)!;
    assert.ok(seed, key);
    for (const title of titles) {
      const n = normalize(title);
      assert.equal(n.model_key, key, `"${title}" -> ${n.model_key}`);
    }
    assert.equal(normalize(seed.name).model_key, key, seed.name);
  }
});

test('the spec audit finds every group its category requires, and the template removes nothing', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const slug = seed.categorySlug;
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
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
});

test('Tab A11 Wi-Fi keys apart from the LTE model; the Plus and other tablets are untouched', () => {
  const key = (title: string) => normalize(title).model_key;
  // The LTE master keeps its published key.
  for (const lte of [
    'Samsung Galaxy Tab A11 4G 4GB 64GB',
    'Samsung Galaxy Tab A11 4GB 64GB',
    'Máy Tính Bảng Samsung Galaxy Tab A11 LTE - X135G (4G/64GB/Xám)',
    'Samsung Galaxy Tab A11 4G (4GB+64G) X135G Xám',
  ]) {
    assert.equal(key(lte), 'samsung:galaxy-tab-a11:64gb', lte);
  }
  for (const wifi of [
    'Samsung Galaxy Tab A11 Wifi 4GB 64GB',
    'Samsung Galaxy Tab A11 (Wifi) 4GB 64GB - 1 Đổi 1 12 Tháng',
    'Máy tính bảng Samsung Galaxy Tab A11 Wifi (4GB/64GB) (Bạc) (SM-X133NZSAXEV)',
    'Máy tính bảng Galaxy Tab A11 Wifi (4-64GB), Màn hình nhỏ gọn 8.7", Tần số quét 90Hz',
  ]) {
    assert.equal(key(wifi), 'samsung:galaxy-tab-a11-wi-fi:64gb', wifi);
  }
  // The Plus is another model, with its own seeds.
  assert.equal(
    splitModelKey(key('Samsung Galaxy Tab A11 Plus Wifi 6GB 128GB'))?.itemKey,
    'samsung:galaxy-tab-a11-plus'
  );
  assert.equal(
    splitModelKey(key('Samsung Galaxy Tab A11+ Wifi 6GB 128GB'))?.itemKey,
    'samsung:galaxy-tab-a11-plus'
  );
  // Tab S10 FE 5G keys apart from Wi-Fi since DOS/Rate-Services#1782; other dual-variant
  // tablets (such as Tab S11) still keep one key for Wi-Fi and cellular (DOS/Rate#2027).
  assert.equal(key('Samsung Galaxy Tab S10 FE Wifi 8GB 128GB'), 'samsung:galaxy-tab-s10-fe:128gb');
  assert.equal(key('Samsung Galaxy Tab S10 FE 5G 8GB 128GB'), 'samsung:galaxy-tab-s10-fe-5g:128gb');
  assert.equal(
    key('Samsung Galaxy Tab S11 Wifi 12GB 128GB'),
    key('Samsung Galaxy Tab S11 5G 12GB 128GB')
  );
});

test('Tab A11 titles that name a SIM, cellular or 5G stay out of the Wi-Fi master', () => {
  for (const title of [
    'Samsung Galaxy Tab A11 Wifi + LTE 4GB 64GB',
    'Samsung Galaxy Tab A11 Wifi 4G 64GB',
    'Samsung Galaxy Tab A11 Cellular Wifi 64GB',
    'Samsung Galaxy Tab A11 SIM Wifi 64GB',
    'Samsung Galaxy Tab A11 5G Wifi 64GB',
  ]) {
    assert.notEqual(normalize(title).model_key, 'samsung:galaxy-tab-a11-wi-fi:64gb', title);
  }
});

test('the seed deltas the manufacturer pages state are pinned', () => {
  const by = (key: string) => SEEDS.find(s => s.model_key === key)!;
  const a11 = by('samsung:galaxy-tab-a11-wi-fi:64gb');
  assert.equal(a11.specifications.design?.weight_g, 335);
  assert.doesNotMatch(a11.specifications.connectivity?.sensors ?? '', /proximity/i);
  const s10 = by('samsung:galaxy-tab-s10-fe:256gb');
  assert.equal(s10.ram_gb, 12);
  assert.equal(s10.storage_gb, 256);
  assert.ok(!(s10.aliases ?? []).some(a => /5G/i.test(a)));
  const oppo = by('oppo:a7-pro:128gb');
  assert.equal(oppo.ram_gb, 8);
  assert.equal(oppo.storage_gb, 128);
});

const UNPUBLISHED_KEYS = [
  'oppo:a7-pro:128gb',
  'samsung:galaxy-tab-s10-fe:256gb',
  'samsung:galaxy-tab-a11-wi-fi:64gb',
] as const;

test('each unpublished seed passes publish-masters seed mode once drafted with its image and specs', () => {
  for (const key of UNPUBLISHED_KEYS) {
    const seed = SEEDS.find(s => s.model_key === key)!;
    assert.ok(seed, key);
    const categoryId = `cat-${seed.categorySlug}`;
    const update = seedMasterSpecUpdate(null, seed);
    const row = {
      id: `draft-${seed.slug}`,
      model_key: seed.model_key,
      slug: seed.slug,
      status: 'draft',
      category_id: categoryId,
      images: [...seed.images],
      thumbnail: seed.images[0],
      specifications: update.specifications as never,
    };
    assert.deepEqual(publishBlockers(row, seed, categoryId), [], seed.model_key);
    assert.ok(
      publishBlockers({ ...row, images: [], thumbnail: null }, seed, categoryId).length > 0,
      `${seed.model_key}: a draft with no picture must be refused`
    );
  }
});

test('the #3514 backfill-specs and publish-masters commands parse for the planned keys', () => {
  const backfill = parseBackfillSpecsArgs([
    '--only',
    WAVE_KEYS.join(','),
    '--insert-missing',
    '--apply',
    '--expect',
    '4',
    '--expect-inserts',
    '3',
  ]);
  assert.deepEqual([...backfill.only!].sort(), [...WAVE_KEYS].sort());
  assert.equal(backfill.insertMissing, true);
  assert.equal(backfill.expect, 4);
  assert.equal(backfill.expectInserts, 3);

  const publish = parsePublishMastersArgs([
    '--only',
    UNPUBLISHED_KEYS.join(','),
    '--apply',
    '--expect',
    '3',
  ]);
  assert.equal('crawled' in publish && publish.crawled === true, false);
  assert.deepEqual(
    [...(publish as { only: readonly string[] }).only].sort(),
    [...UNPUBLISHED_KEYS].sort()
  );
  assert.equal((publish as { expect?: number }).expect, 3);
});

test('the publish predicate lets each #3514 seed publish once it has a crawled listing', () => {
  for (const seed of SEEDS) {
    const image =
      seed.images[0] ?? 'https://www.apple.com/v/ipad-air/specs/images/meta/ipad-air_og.png';
    const decision = evaluateElectronicsDraftPublish({
      master: { model_key: seed.model_key, category_id: 'cat', images: [image] },
      publishedCategoryIds: ['cat'],
      listings: [{ platform: 'cellphones', origin: 'crawl' }],
    });
    assert.equal(
      decision.publishable,
      true,
      `${seed.model_key}: ${JSON.stringify(decision.blockers)}`
    );
  }
});

test('flagshipSeedsByItem keeps empty Item images for existing multi-size Items (#3514)', () => {
  const byKey = new Map(flagshipSeedsByItem().map(item => [item.itemKey, item]));
  assert.deepEqual(byKey.get('oppo:a7-pro')?.images, []);
  assert.deepEqual(byKey.get('samsung:galaxy-tab-s10-fe')?.images, []);
  assert.equal(byKey.get('samsung:galaxy-tab-a11-wi-fi')?.images.length, 1);
});
