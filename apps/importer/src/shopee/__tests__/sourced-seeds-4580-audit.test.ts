/**
 * DOS/Rate#4580: sourced seeds for 9 unseeded Core-5 products from the DOS/Rate-Services#1939
 * draft catalog audit. Each seed must parse cleanly under the Zod schemas, cite an https
 * manufacturer source URL for every populated spec group, avoid duplicate model_key/slug
 * collisions across the entire catalog, register in SOURCED_SEED_SETS, avoid template/AppleCare
 * pollution, and normalize cleanly via ProductNormalizer.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate, missingRequiredKeySpecs } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_4580 } from '../flagship-seed-sourced-4580.js';
import { auditedSpecGroups } from '../jobs/backfill-specs.js';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import { bluetoothVersionOnly } from '../spec-bluetooth.js';
import type { ShopeeProduct } from '../types.js';

const SEEDS = SOURCED_SEEDS_4580;

const EXPECTED_KEYS = [
  'apple:iphone-duo:1024gb',
  'apple:iphone-duo:2048gb',
  'xiaomi:18-pro:256gb',
  'apple:ipad-air-m4-11:512gb',
  'xiaomi:redmi-note-17-pro-max:256gb',
  'apple:airpods-max:unknown',
  'samsung:galaxy-tab-s12-ultra:256gb',
  'sony:mdr-zx310ap:unknown',
  'samsung:galaxy-tab-s10-plus:256gb',
] as const;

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
  } as unknown as ShopeeProduct);

const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const groups = (seed: (typeof SEEDS)[number]) =>
  Object.keys(seed.specifications).filter(k => k !== 'category_slug');

test('SOURCED_SEEDS_4580 contains exactly the 9 expected keys with zero duplicates', () => {
  assert.deepEqual(
    SEEDS.map(s => s.model_key).sort(),
    [...EXPECTED_KEYS].sort()
  );
  const allKeys = FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key);
  const allSlugs = FLAGSHIP_DEVICES_TO_SEED.map(s => s.slug);
  assert.equal(new Set(allKeys).size, allKeys.length, 'duplicate model_key across catalog');
  assert.equal(new Set(allSlugs).size, allSlugs.length, 'duplicate slug across catalog');
});

test('all 9 keys are registered in SOURCED_SEED_SETS and pass publish-predicate sourcing checks', () => {
  const registered = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  for (const key of EXPECTED_KEYS) {
    assert.ok(registered.has(key), `${key} missing from SOURCED_SEED_SETS`);
    assert.equal(isSourcedSeedModelKey(key), true, `${key} not recognised by isSourcedSeedModelKey`);
  }
  for (const seed of SEEDS) {
    assert.deepEqual(unsourcedSpecGroups(seed), [], seed.model_key);
    assert.equal(isFullySourcedSeed(seed), true, seed.model_key);
  }
});

test('specs and key_specs satisfy strict Zod schemas and every spec group has an https source', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    assert.ok(splitModelKey(where), `${where}: invalid model_key`);

    const specs = ProductSpecificationsSchema.safeParse(seed.specifications);
    assert.equal(specs.success, true, `${where}: ${specs.error?.message}`);
    assert.deepEqual(strip(specs.data), strip(seed.specifications), `${where}: unknown spec field`);

    const keySpecs = KeySpecsSchema.safeParse(seed.key_specs);
    assert.equal(keySpecs.success, true, `${where}: ${keySpecs.error?.message}`);
    assert.deepEqual(strip(keySpecs.data), strip(seed.key_specs), `${where}: unknown key_spec`);

    const sources = seed.sources ?? {};
    for (const url of Object.values(sources)) {
      assert.match(url, /^https:\/\/\S+$/, `${where}: invalid source URL ${url}`);
    }
    for (const group of groups(seed)) {
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    for (const path of Object.keys(sources)) {
      assert.ok(groups(seed).includes(path.split('.')[0]!), `${where}: stray source key ${path}`);
    }
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: forbidden synthetic field ${field}`);
    }
  }
});

test('no template cert lists, Bluetooth version only, and zero AppleCare references on AirPods Max', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    assert.doesNotMatch(
      seed.specifications.regulatory?.certifications ?? '',
      /\b(?:CE|FCC|NCC|KC|VCCI|SRRC|SDPPI|SIRIM|NBTC|IMDA|NTRA)\b|QCVN/,
      where
    );
    if (seed.specifications.connectivity?.bluetooth !== undefined) {
      assert.equal(
        bluetoothVersionOnly(seed.specifications.connectivity.bluetooth),
        seed.specifications.connectivity.bluetooth,
        `${where}: bluetooth contains profile names`
      );
    }
    for (const path of seed.retract_spec_fields ?? []) {
      const [group, field] = path.split('.') as [string, string];
      if (group === 'key_specs') {
        assert.equal(
          (seed.key_specs as Record<string, unknown>)[field],
          undefined,
          `${where}: retracts ${path} while setting it`
        );
      } else {
        assert.equal(
          (seed.specifications as Record<string, Record<string, unknown> | undefined>)[group]?.[
            field
          ],
          undefined,
          `${where}: retracts ${path} while setting it`
        );
      }
    }
  }

  const airpodsMax = SEEDS.find(s => s.model_key === 'apple:airpods-max:unknown');
  assert.ok(airpodsMax, 'missing apple:airpods-max:unknown');
  assert.doesNotMatch(JSON.stringify(airpodsMax), /apple\s*care/i, 'AppleCare reference leaked');
  assert.ok(airpodsMax.images.length >= 1, 'AirPods Max should carry an official product image');

  // Redmi Note 17 Pro Max 256GB is sold in both 8GB and 12GB on mi.com/vn, so RAM must be omitted.
  const redmi256 = SEEDS.find(s => s.model_key === 'xiaomi:redmi-note-17-pro-max:256gb');
  assert.ok(redmi256, 'missing xiaomi:redmi-note-17-pro-max:256gb');
  assert.equal(redmi256.ram_gb, null);
  assert.equal(redmi256.specifications.hardware?.ram_gb, undefined);
  assert.equal(redmi256.key_specs.ram, undefined);
});

test('audited spec groups exist, category templates remove nothing, and required key specs pass', () => {
  const nonEmpty = (specs: unknown) =>
    Object.fromEntries(
      Object.entries(specs as Record<string, unknown>).filter(
        ([, v]) => !(v && typeof v === 'object' && Object.keys(v).length === 0)
      )
    );
  for (const seed of SEEDS) {
    const where = seed.model_key;
    for (const group of auditedSpecGroups(seed.categorySlug)) {
      assert.ok(seed.specifications[group], `${where}: missing audited group ${group}`);
    }
    const kept = applyCategorySpecTemplate(
      seed.categorySlug,
      { specifications: seed.specifications, key_specs: seed.key_specs },
      { forStorage: true }
    );
    assert.deepEqual(nonEmpty(kept.specifications), nonEmpty(seed.specifications), where);
    assert.deepEqual(kept.key_specs, seed.key_specs, where);
    assert.deepEqual(
      missingRequiredKeySpecs({
        categorySlug: seed.categorySlug,
        brand: seed.brand,
        modelKey: seed.model_key,
        keySpecs: seed.key_specs,
      }),
      [],
      `${where}: missing required key specs`
    );
  }
});

test('retail aliases normalize to each seed model_key and category', () => {
  for (const seed of SEEDS) {
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs at least 2 aliases`);
    for (const title of seed.aliases ?? []) {
      assert.equal(
        normalize(title).model_key,
        seed.model_key,
        `${seed.model_key}: alias "${title}" normalized differently`
      );
      assert.equal(
        detectCategorySlug(title),
        seed.categorySlug,
        `${seed.model_key}: alias "${title}" category mismatch`
      );
    }
  }
});
