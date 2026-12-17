/**
 * DOS/Rate#2646: the Wave 6c and Wave 6d sourced seeds that replace the last two unsourced
 * hand-written draft seeds from DOS/Rate#2608 (`samsung:galaxy-a55:256gb` and
 * `xiaomi:17-pro-max:512gb`). Each must parse, carry a manufacturer source URL for every spec
 * group, key exactly as the normalizer keys real titles, hold no template value (DOS/Rate#1858),
 * be unique across every seed set, and be registered in `SOURCED_SEED_SETS` so the publish
 * predicate (DOS/Rate#1996) treats it as fully sourced.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate, missingRequiredKeySpecs } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE6C_SAMSUNG } from '../flagship-seed-sourced-wave6c-samsung.js';
import { SOURCED_SEEDS_WAVE6D_XIAOMI } from '../flagship-seed-sourced-wave6d-xiaomi.js';
import { auditedSpecGroups, seedMasterSpecUpdate } from '../jobs/backfill-specs.js';
import { publishBlockers } from '../jobs/publish-masters.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  evaluateElectronicsDraftPublish,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { ShopeeProduct } from '../types.js';

const SEEDS = [...SOURCED_SEEDS_WAVE6C_SAMSUNG, ...SOURCED_SEEDS_WAVE6D_XIAOMI];

/** The two hand-written draft seeds DOS/Rate#2646 replaces. */
const WAVE_KEYS = ['samsung:galaxy-a55:256gb', 'xiaomi:17-pro-max:512gb'];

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
    samsung: /^https:\/\/www\.samsung\.com\/(?:vn|us|global|levant|uk)\//,
    xiaomi: /^https:\/\/www\.mi\.com\/(?:vn|global|prod|shop\/buy)\//,
    oppo: /^https:\/\/www\.oppo\.com\/(?:vn|en|global)\//,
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
    assert.ok(seed.colors.length > 0, seed.model_key);
    assert.deepEqual(seed.specifications.design?.colors, seed.colors, seed.model_key);
  }
});

test('images are verified official manufacturer https URLs (one image per seed)', () => {
  for (const seed of SEEDS) {
    assert.equal(seed.images.length, 1, `${seed.model_key}: one image`);
    for (const src of seed.images) {
      assert.match(
        src,
        /^https:\/\/(?:images\.samsung\.com|cdn\.cnbj\d+\.fds\.api\.mi-img\.com)\/\S+$/,
        seed.model_key
      );
    }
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

test('names and retail aliases key exactly to the seed model_key, in its category', () => {
  for (const seed of SEEDS) {
    const itemKey = splitModelKey(seed.model_key)!.itemKey;
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      const normalized = normalize(title);
      assert.equal(
        normalized.model_key,
        seed.model_key,
        `${seed.model_key}: "${title}" -> ${normalized.model_key}`
      );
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

test('both #2646 seeds satisfy required key specs, publish predicate, and publishBlockers', () => {
  const categoryId = 'cat-smartphones';
  for (const seed of SEEDS) {
    assert.deepEqual(
      missingRequiredKeySpecs({
        categorySlug: seed.categorySlug,
        brand: seed.brand,
        modelKey: seed.model_key,
        keySpecs: seed.key_specs,
      }),
      [],
      `${seed.model_key}: missingRequiredKeySpecs`
    );

    const decision = evaluateElectronicsDraftPublish({
      master: {
        model_key: seed.model_key,
        category_id: categoryId,
        images: seed.images,
        thumbnail: seed.images[0],
      },
      publishedCategoryIds: [categoryId],
      listings: [{ platform: 'cellphones', currency: 'VND', origin: 'crawl' }],
    });
    assert.equal(decision.publishable, true, `${seed.model_key}: ${decision.reason}`);
    assert.deepEqual(decision.blockers, [], seed.model_key);

    const blockers = publishBlockers(
      {
        id: 'draft-id',
        model_key: seed.model_key,
        slug: seed.slug,
        status: 'draft',
        category_id: categoryId,
        images: seed.images,
        thumbnail: seed.images[0] ?? null,
        specifications: seed.specifications,
      },
      seed,
      categoryId
    );
    assert.deepEqual(blockers, [], `${seed.model_key}: ${blockers.join('; ')}`);
  }
});

test('xiaomi:17-pro-max:512gb retracts every unsourced hand-seed field and syncs with normalizer', () => {
  const seed = SOURCED_SEEDS_WAVE6D_XIAOMI[0]!;
  assert.equal(seed.model_key, 'xiaomi:17-pro-max:512gb');
  assert.equal(seed.variant_name, '512GB');
  assert.equal(seed.ram_gb, null);
  assert.equal(seed.key_specs.ram, undefined);
  assert.equal(seed.specifications.hardware?.ram_gb, undefined);

  const oldHandStored = {
    specifications: {
      display: { ppi: 416 },
      hardware: { ram_gb: 16, storage_expansion: 'No (UFS 4.1)' },
      availability: { announced: '2025, September 25', prices_msrp: '26.990.000 ₫ (16GB/512GB)' },
      regulatory: { sar_head: '0.99 W/kg', sar_body: '1.08 W/kg', fcc_approval: '2AFZZ' },
      cellular: { volte: true, vowifi: true },
      design: { build: 'Glass front/back', keys: 'Volume, Power' },
    },
    key_specs: { ram: '16GB LPDDR5X' },
  };
  const update = seedMasterSpecUpdate(oldHandStored, seed) as {
    variant_name?: string;
    ram_gb?: number | null;
    battery_mah?: number | null;
    colors?: string[];
    specifications: Record<string, Record<string, unknown> | undefined>;
    key_specs: Record<string, unknown>;
  };
  assert.equal(update.variant_name, '512GB');
  assert.equal(update.ram_gb, null);
  assert.equal(update.battery_mah, 7500);
  assert.deepEqual(update.colors, ['Đen', 'Trắng', 'Tím Khói Lạnh', 'Xanh Rừng']);
  assert.equal(update.key_specs.ram, undefined);
  assert.equal(update.specifications.display?.ppi, undefined);
  assert.equal(update.specifications.hardware?.ram_gb, undefined);
  assert.equal(update.specifications.hardware?.storage_expansion, undefined);
  assert.equal(update.specifications.availability?.announced, undefined);
  assert.equal(update.specifications.availability?.prices_msrp, undefined);
  assert.equal(update.specifications.regulatory?.sar_head, undefined);
  assert.equal(update.specifications.regulatory?.sar_body, undefined);
  assert.equal(update.specifications.regulatory?.fcc_approval, undefined);
  assert.equal(update.specifications.cellular?.volte, undefined);
  assert.equal(update.specifications.cellular?.vowifi, undefined);
  assert.equal(update.specifications.connectivity?.bluetooth, '5.4');

  const bare512 = normalize('Xiaomi 17 Pro Max 512GB');
  assert.equal(bare512.model_key, 'xiaomi:17-pro-max:512gb');
  assert.equal(bare512.is_benchmark_enriched, true);
  assert.equal(bare512.ram_gb, null);
  assert.equal(bare512.screen_size_inch, 6.9);
  assert.equal(bare512.battery_mah, 7500);
  assert.equal(bare512.specifications.connectivity?.bluetooth, '5.4');
  assert.equal(bare512.specifications.availability?.announced, undefined);

  assert.equal(normalize('Xiaomi 17 Pro Max 5G 12GB/512GB').ram_gb, 12);
  assert.equal(normalize('Xiaomi 17 Pro Max 16GB/512GB').ram_gb, 16);
  const oneTb = normalize('Xiaomi 17 Pro Max 1TB');
  assert.equal(oneTb.model_key, 'xiaomi:17-pro-max:1024gb');
  assert.equal(oneTb.ram_gb, 16);
  assert.equal(normalize('Xiaomi 17 Pro Max 256GB').model_key, 'xiaomi:17-pro-max:unknown');
});
