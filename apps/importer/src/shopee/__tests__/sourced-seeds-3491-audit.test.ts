/**
 * DOS/Rate#3491: the sourced seeds for the drafts that had crawled listings and no sourced
 * seed (AirPods Pro 2, three Apple Watches, Honor 400 x2 and Magic V5, Sony WF-1000XM5 and
 * XM6; the first and the Sony ones replace hand-written seeds). Each must
 * parse, carry a manufacturer source URL for every spec group, key exactly as the normalizer
 * keys real titles, hold no template value (DOS/Rate#1858), be unique across every seed set,
 * and be registered in `SOURCED_SEED_SETS` so the publish predicate (DOS/Rate#1996) treats
 * it as fully sourced.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_3491_APPLE } from '../flagship-seed-sourced-3491-apple.js';
import { SOURCED_SEEDS_3491_HONOR } from '../flagship-seed-sourced-3491-honor.js';
import { SOURCED_SEEDS_3491_SONY } from '../flagship-seed-sourced-3491-sony.js';
import { auditedSpecGroups } from '../jobs/backfill-specs.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { ShopeeProduct } from '../types.js';

const SEEDS = [
  ...SOURCED_SEEDS_3491_APPLE,
  ...SOURCED_SEEDS_3491_HONOR,
  ...SOURCED_SEEDS_3491_SONY,
];

/** The Production draft keys these seeds land on (the AirPods and Sony keys are the M0 ones). */
const WAVE_KEYS = [
  'apple:airpods-pro-2:unknown',
  'apple:watch-se-3-40mm-cellular:unknown',
  'apple:watch-series-10-46mm-cellular-titanium:64gb',
  'apple:watch-ultra-3:64gb',
  'honor:400:256gb',
  'honor:400:512gb',
  'honor:magic-v5:512gb',
  'sony:wf-1000xm5:unknown',
  'sony:wf-1000xm6:unknown',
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
    honor: /^https:\/\/www\.honor\.com\/(?:vn|global)\//,
    sony: /^https:\/\/(?:helpguide\.sony\.net|www\.sony\.com\.vn)\//,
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
    assert.equal(seed.categorySlug, s.category_slug, where);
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

test('each seed has one image, on the brand own host', () => {
  for (const seed of SEEDS) {
    for (const src of seed.images) {
      assert.match(
        src,
        /^https:\/\/(?:[\w-]+\.)*(?:apple\.com|honor\.com|sony\.com\.vn|sony\.net|scene7\.com|sony\.com)\//,
        seed.model_key
      );
    }
    assert.equal(seed.images.length, 1, `${seed.model_key}: one image`);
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
      assert.equal(detectCategorySlug(title), seed.categorySlug, `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
});
