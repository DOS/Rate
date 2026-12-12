/**
 * DOS/Rate#3664: the sourced seeds for the 11 laptop RAM-variant keys of DOS/Rate#3608 (MacBook
 * Air M5 13 and 15 inch, MacBook Pro M5, M5 Pro and M6 14 inch with 24GB, 32GB or 48GB, and the
 * M5 Pro 18-core CPU / 20-core GPU option). Each must parse, cite an Apple page for every spec
 * group, key exactly as the normalizer keys the real Production titles, hold no template value
 * (DOS/Rate#1858), be unique across every seed set, be registered in `SOURCED_SEED_SETS` so the
 * publish predicate (DOS/Rate#1996) treats it as fully sourced, differ from the seed it splits
 * from only by what Apple ties to the RAM or chip option, and pass `publish-masters` seed mode
 * once a draft holds the seed's slug, category, images and specifications.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_3514 } from '../flagship-seed-sourced-3514.js';
import { SOURCED_SEEDS_3664_LAPTOP_RAM as SEEDS } from '../flagship-seed-sourced-3664-laptop-ram.js';
import { SOURCED_SEEDS_WAVE1_LAPTOPS } from '../flagship-seed-sourced-wave1-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE2_LAPTOPS } from '../flagship-seed-sourced-wave2-tablets-laptops.js';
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

/** The Production keys #3608 moves listings onto, the seed each splits from, and real titles. */
const WAVE: ReadonlyArray<{ key: string; from: string; titles: string[] }> = [
  {
    key: 'apple:macbook-air-m5-13-24gb-ram:1024gb',
    from: 'apple:macbook-air-m5-13:1024gb',
    titles: ['MacBook Air 13 inch M5 24GB/1TB 35W'],
  },
  {
    key: 'apple:macbook-air-m5-13-32gb-ram:1024gb',
    from: 'apple:macbook-air-m5-13:1024gb',
    titles: ['MacBook Air 13 M5 10CPU/10GPU/32GB/1TB/70W'],
  },
  {
    key: 'apple:macbook-air-m5-13-24gb-ram:512gb',
    from: 'apple:macbook-air-m5-13:512gb',
    titles: ['Macbook Air 13 inch M5 24GB/512GB 70W', 'Macbook Air 13 inch M5 24GB/512GB 35W'],
  },
  {
    key: 'apple:macbook-air-m5-15-24gb-ram:1024gb',
    from: 'apple:macbook-air-m5-15:1024gb',
    titles: [
      'MacBook Air M5 15 inch 2026 10CPU 10GPU 24GB 1TB | Chính hãng Apple Việt Nam',
      'MacBook Air M5 15 inch 24GB/1TB Chính Hãng',
      'MacBook Air 15 M5 10CPU/10GPU/24GB/1TB',
      'MacBook Air 15 inch M5 24GB/1TB 35W',
    ],
  },
  {
    key: 'apple:macbook-air-m5-15-32gb-ram:512gb',
    from: 'apple:macbook-air-m5-15:512gb',
    titles: ['MacBook Air 15 inch M5 32GB/512GB'],
  },
  {
    key: 'apple:macbook-pro-m5-14-24gb-ram:1024gb',
    from: 'apple:macbook-pro-m5-14:1024gb',
    titles: [
      'Macbook Pro 14 inch M5 10CPU 10GPU 24GB 1TB - Chính hãng',
      'Máy tính Apple MacBook Pro M5 14 inch (10CPU/10GPU/24GB/1TB) - Đen (MDE34SA/A)',
      'MacBook Pro 14 inch M5 24GB/1TB',
      'MacBook Pro 14 inch M5 24GB/1TB/10GPU',
    ],
  },
  {
    key: 'apple:macbook-pro-m5-pro-14-18cpu-20gpu:1024gb',
    from: 'apple:macbook-pro-m5-pro-14:1024gb',
    titles: ['MacBook Pro 14 M5 Pro 18CPU/20GPU/24GB/1TB'],
  },
  {
    key: 'apple:macbook-pro-m5-pro-14-18cpu-20gpu-48gb:1024gb',
    from: 'apple:macbook-pro-m5-pro-14:1024gb',
    titles: ['MacBook Pro PROLED XDR 14 inch M5 Pro 18CPU 20GPU 48GB/1TB'],
  },
  {
    key: 'apple:macbook-pro-m5-pro-14-48gb:1024gb',
    from: 'apple:macbook-pro-m5-pro-14:1024gb',
    titles: ['MacBook Pro 14 inch M5 Pro 48GB/1TB'],
  },
  {
    key: 'apple:macbook-pro-m6-14-32gb-ram:1024gb',
    from: 'apple:macbook-pro-m6-14:1024gb',
    titles: [
      'Apple MacBook Pro 14 M6 12 CPU 12 GPU 32GB 1TB 2026',
      'MacBook Pro 14-inch M6 12CPU 12GPU 32GB 1TB',
      'MacBook Pro 14 inch M6 32GB/1TB',
    ],
  },
  {
    key: 'apple:macbook-pro-m6-14-24gb-ram:1024gb',
    from: 'apple:macbook-pro-m6-14:1024gb',
    titles: ['MacBook Pro 14 inch M6 24GB/1TB'],
  },
];
const WAVE_KEYS = WAVE.map(w => w.key);

const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 30_000_000,
    priceMax: 30_000_000,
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
const bases = [...SOURCED_SEEDS_WAVE1_LAPTOPS, ...SOURCED_SEEDS_WAVE2_LAPTOPS];
const baseOf = (key: string) => {
  const from = WAVE.find(w => w.key === key)!.from;
  return bases.find(b => b.model_key === from)!;
};

test('the wave holds exactly the 11 keys, unique across every seed list', () => {
  assert.deepEqual(SEEDS.map(s => s.model_key).sort(), [...WAVE_KEYS].sort());
  assert.equal(SEEDS.length, 11);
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

test('sources are Apple pages', () => {
  for (const seed of SEEDS) {
    for (const url of Object.values(seed.sources ?? {})) {
      assert.match(url, /^https:\/\/(?:www\.apple\.com|support\.apple\.com)\//, seed.model_key);
    }
  }
});

test('each seed has one picture, on an apple.com host, and no price', () => {
  for (const seed of SEEDS) {
    assert.equal(seed.images.length, 1, `${seed.model_key}: one image`);
    assert.match(seed.images[0]!, /^https:\/\/www\.apple\.com\/v\/macbook-(?:air|pro)\//);
  }
});

test('only the M6 seeds use the M6 hero picture', () => {
  for (const seed of SEEDS) {
    const isM6 = seed.model_key.startsWith('apple:macbook-pro-m6-');
    assert.equal(/macbook-pro__cbx23ubsuefm_og/.test(seed.images[0]!), isM6, seed.model_key);
  }
});

test('no template value: no cert code list, Bluetooth is the version only', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const s = seed.specifications;
    assert.doesNotMatch(
      s.regulatory?.certifications ?? '',
      /\b(?:CE|FCC|NCC|KC|VCCI|SRRC|SDPPI|SIRIM|NBTC|IMDA|NTRA)\b|QCVN/,
      where
    );
    if (s.connectivity?.bluetooth !== undefined) {
      assert.match(s.connectivity.bluetooth, /^\d+(?:\.\d+)?$/, where);
    }
    assert.equal(seed.has_5g, false, where);
    assert.equal(seed.battery_mah, null, where);
    assert.ok(s.category_slug === undefined || s.category_slug === seed.categorySlug, where);
  }
});

test('colours match the colours column, so a seed update writes them (#1955)', () => {
  for (const seed of SEEDS) {
    assert.deepEqual(seed.specifications.design?.colors, seed.colors, seed.model_key);
  }
});

test('the RAM is stated once and the same everywhere in the seed', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const ram = seed.ram_gb;
    assert.equal(seed.specifications.hardware?.ram_gb, ram, where);
    assert.equal(seed.key_specs.ram, `${ram}GB`, where);
    assert.match(seed.description, new RegExp(`\\b${ram}GB unified memory`), where);
    assert.doesNotMatch(
      seed.description,
      new RegExp(`\\b(?!${ram}GB)\\d+GB unified memory`),
      `${where}: description names another RAM`
    );
    // The key names the RAM unless it is the base RAM of the chip option (M5 Pro 18-core 24GB).
    const base = baseOf(where);
    if (ram !== base.ram_gb) {
      assert.match(where, new RegExp(`${ram}gb`), `${where}: key does not name ${ram}GB`);
    }
  }
});

test('a seed differs from the seed it splits from only by RAM and the chip option', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const base = baseOf(where);
    assert.equal(seed.storage_gb, base.storage_gb, where);
    assert.equal(seed.variant_name, base.variant_name, where);
    assert.equal(seed.screen_size_inch, base.screen_size_inch, where);
    assert.deepEqual(seed.sources, base.sources, `${where}: sources`);
    for (const group of Object.keys(base.specifications) as (keyof typeof base.specifications)[]) {
      if (group === 'hardware' || group === 'battery') continue;
      assert.deepEqual(
        seed.specifications[group],
        base.specifications[group],
        `${where}: ${group}`
      );
    }
    // Hardware: RAM, and (M5 Pro 18-core, 13 inch 512GB Air, M6) CPU or GPU text only.
    const hw = seed.specifications.hardware as Record<string, unknown>;
    const baseHw = base.specifications.hardware as Record<string, unknown>;
    // CPU and GPU text change only where Apple ties them to the option (512GB Air GPU options,
    // M5 Pro 18-core, M6 bandwidth); every other seed keeps its base's text.
    const CHANGES_CPU_GPU = new Set([
      'apple:macbook-air-m5-13-24gb-ram:512gb',
      'apple:macbook-pro-m5-pro-14-18cpu-20gpu:1024gb',
      'apple:macbook-pro-m5-pro-14-18cpu-20gpu-48gb:1024gb',
      'apple:macbook-pro-m6-14-32gb-ram:1024gb',
      'apple:macbook-pro-m6-14-24gb-ram:1024gb',
    ]);
    if (!CHANGES_CPU_GPU.has(where)) {
      assert.equal(hw.cpu, baseHw.cpu, `${where}: hardware.cpu`);
      assert.equal(hw.gpu, baseHw.gpu, `${where}: hardware.gpu`);
      assert.equal(seed.key_specs.chip, base.key_specs.chip, `${where}: key_specs.chip`);
    }
    for (const field of ['chipset', 'os', 'storage_gb']) {
      assert.equal(hw[field], baseHw[field], `${where}: hardware.${field}`);
    }
    // Battery: only the adapter wattage may change (M5 Pro 18-core: 96W).
    const batt = seed.specifications.battery as Record<string, string>;
    const baseBatt = base.specifications.battery as Record<string, string>;
    assert.equal(batt.type, baseBatt.type, where);
    assert.equal(
      batt.charging?.replace(/\d+W USB-C Power Adapter/, 'X'),
      baseBatt.charging?.replace(/\d+W USB-C Power Adapter/, 'X'),
      where
    );
  }
});

test('the M5 Pro 18-core options state 18 cores, 20 GPU cores and the 96W adapter', () => {
  for (const key of [
    'apple:macbook-pro-m5-pro-14-18cpu-20gpu:1024gb',
    'apple:macbook-pro-m5-pro-14-18cpu-20gpu-48gb:1024gb',
  ]) {
    const seed = SEEDS.find(s => s.model_key === key)!;
    assert.match(seed.specifications.hardware!.cpu!, /^18-core CPU/);
    assert.match(seed.specifications.hardware!.gpu!, /^20-core GPU/);
    assert.match(seed.specifications.battery!.charging!, /^96W USB-C Power Adapter/);
    assert.match(seed.key_specs.chip!, /18-core CPU \/ 20-core GPU/);
    assert.match(seed.description, /18-core CPU, 20-core GPU/);
  }
  const fifteen = SEEDS.find(s => s.model_key === 'apple:macbook-pro-m5-pro-14-48gb:1024gb')!;
  assert.match(fifteen.specifications.hardware!.cpu!, /^15-core CPU/);
  assert.match(fifteen.specifications.hardware!.gpu!, /^16-core GPU/);
  assert.match(fifteen.specifications.battery!.charging!, /^70W USB-C Power Adapter/);
});

test('M6 states the 170GB/s of the 24GB and 32GB options; the 512GB Air states both GPUs', () => {
  for (const key of [
    'apple:macbook-pro-m6-14-32gb-ram:1024gb',
    'apple:macbook-pro-m6-14-24gb-ram:1024gb',
  ]) {
    const seed = SEEDS.find(s => s.model_key === key)!;
    assert.match(seed.specifications.hardware!.gpu!, /170GB\/s/);
  }
  const air = SEEDS.find(s => s.model_key === 'apple:macbook-air-m5-13-24gb-ram:512gb')!;
  assert.match(air.specifications.hardware!.gpu!, /8-core GPU, configurable to 10-core GPU/);
  assert.match(air.key_specs.chip!, /8-core or 10-core GPU/);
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
    for (const group of auditedSpecGroups(seed.categorySlug)) {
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

test('names and retail aliases key to the seed item, in the laptops category', () => {
  for (const seed of SEEDS) {
    const itemKey = splitModelKey(seed.model_key)!.itemKey;
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      const normalized = normalize(title);
      assert.equal(
        splitModelKey(normalized.model_key)?.itemKey,
        itemKey,
        `${seed.model_key}: "${title}" -> ${normalized.model_key}`
      );
      assert.equal(detectCategorySlug(title), 'laptops', `${seed.model_key}: "${title}"`);
    }
    assert.ok((seed.aliases ?? []).length >= 2, `${seed.model_key}: needs retail aliases`);
  }
});

test('the base keys and their listings stay on the seeds they have (no key is taken from them)', () => {
  const baseKeys = new Set(WAVE.map(w => w.from));
  for (const key of baseKeys) {
    assert.ok(
      bases.some(b => b.model_key === key),
      `${key} is still a sourced seed`
    );
  }
  assert.equal(
    normalize('MacBook Air 13 inch M5 16GB/1TB').model_key,
    'apple:macbook-air-m5-13:1024gb'
  );
  assert.equal(
    normalize('MacBook Pro 14 inch M6 16GB/1TB').model_key,
    'apple:macbook-pro-m6-14:1024gb'
  );
  assert.equal(
    normalize('MacBook Pro 14 M5 Pro 15CPU/16GPU/24GB/1TB').model_key,
    'apple:macbook-pro-m5-pro-14:1024gb'
  );
});

test('a draft holding the seed slug, category, picture and specs passes publish-masters seed mode', () => {
  const categoryId = 'cat-laptops';
  for (const seed of [
    ...SEEDS,
    SOURCED_SEEDS_3514.find(s => s.model_key === 'samsung:galaxy-tab-a11-wi-fi:64gb')!,
  ]) {
    const update = seedMasterSpecUpdate(null, seed);
    const row = {
      id: 'draft-id',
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

test('each new key gets its own Item, named after its RAM or chip option (#3608)', () => {
  const items = flagshipSeedsByItem();
  for (const seed of SEEDS) {
    const itemKey = splitModelKey(seed.model_key)!.itemKey;
    const item = items.find(i => i.itemKey === itemKey);
    assert.ok(item, `${seed.model_key}: no seed Item ${itemKey}`);
    assert.equal(item.categorySlug, 'laptops', itemKey);
    assert.ok(
      item.variants.every(v => splitModelKey(v.model_key)!.itemKey === itemKey),
      itemKey
    );
    assert.ok(
      item.variants.some(v => v.model_key === seed.model_key),
      itemKey
    );
    // The RAM is per variant, never on the Item (design doc 4.1).
    assert.equal(item.specifications.hardware?.ram_gb, undefined, itemKey);
  }
  // The 13 inch Air 24GB Item holds both its 1TB and 512GB variants.
  const air13 = items.find(i => i.itemKey === 'apple:macbook-air-m5-13-24gb-ram')!;
  assert.deepEqual(
    air13.variants.map(v => v.storage_gb).sort((a, b) => Number(a) - Number(b)),
    [512, 1024]
  );
});

test('the #3608 backfill-specs and publish-masters commands parse for the 12 keys', () => {
  const keys = [...WAVE_KEYS, 'samsung:galaxy-tab-a11-wi-fi:64gb'];
  assert.equal(keys.length, 12);
  const seedKeys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  for (const key of keys) assert.ok(seedKeys.has(key), `${key} is not in FLAGSHIP_DEVICES_TO_SEED`);

  const backfill = parseBackfillSpecsArgs([
    '--only',
    keys.join(','),
    '--insert-missing',
    '--apply',
    '--expect',
    '12',
    '--expect-inserts',
    '12',
  ]);
  assert.deepEqual([...backfill.only!].sort(), [...keys].sort());
  assert.equal(backfill.insertMissing, true);
  assert.equal(backfill.expect, 12);
  assert.equal(backfill.expectInserts, 12);

  const publish = parsePublishMastersArgs(['--only', keys.join(','), '--apply', '--expect', '12']);
  assert.equal('crawled' in publish && publish.crawled === true, false);
  assert.deepEqual([...(publish as { only: readonly string[] }).only].sort(), [...keys].sort());
  assert.equal((publish as { expect?: number }).expect, 12);
});

test('the publish predicate lets each draft publish once it has a crawled listing', () => {
  const keys = [...WAVE_KEYS, 'samsung:galaxy-tab-a11-wi-fi:64gb'];
  for (const key of keys) {
    const decision = evaluateElectronicsDraftPublish({
      master: { model_key: key, category_id: 'cat', images: ['https://www.apple.com/x.png'] },
      publishedCategoryIds: ['cat'],
      listings: [{ platform: 'fptshop', origin: 'crawl' }],
    });
    assert.equal(decision.publishable, true, `${key}: ${JSON.stringify(decision.blockers)}`);
  }
});
