/**
 * Refs DOS/Rate-Services#1782:
 * - Part A: 3 Vietnam pilot exact-variant sourced seeds + normalizer splits (lifting pilot from
 *   22/25 to 25/25): Xiaomi Redmi Pad 2 (4G vs WiFi 6GB vs base), Samsung Galaxy Tab S10 FE 5G
 *   vs Wi-Fi, and Apple Watch Series 11 42mm GPS vs Cellular/5G/LTE/eSIM.
 * - Part B: 4 active MacBook Pro M5 Pro / M5 Max PROLED XDR sourced seeds registered in both
 *   FLAGSHIP_DEVICES_TO_SEED and SOURCED_SEED_SETS.
 * - Part C: Asus `90LM...` / `90LA...` monitor factory MPN stripping and post-model-code
 *   bracketed stop boundary (preserving closed single-token parenthesised model codes).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate, missingRequiredKeySpecs } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE8_PILOT_PROLED as SEEDS } from '../flagship-seed-sourced-wave8-pilot-proled.js';
import { auditedSpecGroups, seedMasterSpecUpdate } from '../jobs/backfill-specs.js';
import { publishBlockers } from '../jobs/publish-masters.js';
import { detectFuzzyIdentityConflict } from '../model-code-conflict.js';
import {
  ProductNormalizer,
  detectCategorySlug,
  resolveRedmiPad2Variant,
  resolveSamsungTabS10FeVariant,
} from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  evaluateElectronicsDraftPublish,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { ShopeeProduct } from '../types.js';

const EXPECTED_WAVE8_KEYS: readonly string[] = [
  'xiaomi:redmi-pad-2-wifi-6gb:128gb',
  'samsung:galaxy-tab-s10-fe-5g:128gb',
  'apple:watch-series-11-42mm:64gb',
  'apple:macbook-pro-m5-pro-14-proled:1024gb',
  'apple:macbook-pro-m5-pro-14-proled-18cpu-20gpu-48gb:1024gb',
  'apple:macbook-pro-m5-max-14-proled:2048gb',
  'apple:macbook-pro-m5-max-16-proled:2048gb',
];

const OFFICIAL_MAKER_HOST_RE =
  /^https:\/\/(?:www\.mi\.com|www\.samsung\.com|news\.samsung\.com|support\.apple\.com|www\.apple\.com)\//;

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
  } as unknown as ShopeeProduct);

const key = (title: string, categorySlug?: string) => normalize(title, categorySlug).model_key;
const strip = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const groupsOf = (seed: (typeof SEEDS)[number]) =>
  Object.keys(seed.specifications).filter(k => k !== 'category_slug');

test('Wave 8 holds all 7 expected model_keys, unique across FLAGSHIP_DEVICES_TO_SEED', () => {
  assert.equal(SEEDS.length, 7);
  assert.deepEqual(SEEDS.map(s => s.model_key).sort(), [...EXPECTED_WAVE8_KEYS].sort());
  const allKeys = FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key);
  const allSlugs = FLAGSHIP_DEVICES_TO_SEED.map(s => s.slug);
  assert.equal(new Set(allKeys).size, allKeys.length, 'duplicate model_key in flagship seeds');
  assert.equal(new Set(allSlugs).size, allSlugs.length, 'duplicate slug in flagship seeds');

  const items = flagshipSeedsByItem();
  for (const seed of SEEDS) {
    const itemKey = splitModelKey(seed.model_key)?.itemKey;
    assert.ok(itemKey, seed.model_key);
    assert.ok(
      items.some(item => item.itemKey === itemKey),
      `${seed.model_key}: missing seed Item ${itemKey}`
    );
  }
});

test('every Wave 8 seed is registered in SOURCED_SEED_SETS and recognised as fully sourced', () => {
  const registered = new Set(SOURCED_SEED_SETS.flat().map(s => s.model_key));
  const flagshipSet = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  for (const seed of SEEDS) {
    assert.ok(flagshipSet.has(seed.model_key), `${seed.model_key} missing from flagship seeds`);
    assert.ok(registered.has(seed.model_key), `${seed.model_key} missing from SOURCED_SEED_SETS`);
    assert.deepEqual(unsourcedSpecGroups(seed), [], seed.model_key);
    assert.equal(isFullySourcedSeed(seed), true, seed.model_key);
    assert.equal(isSourcedSeedModelKey(seed.model_key), true, seed.model_key);
  }
});

test('every Wave 8 seed parses schemas, cites official manufacturer https URLs, and passes template/key-spec audits', () => {
  for (const seed of SEEDS) {
    const where = seed.model_key;
    const specs = ProductSpecificationsSchema.safeParse(seed.specifications);
    assert.equal(specs.success, true, `${where}: ${specs.error?.message}`);
    assert.deepEqual(strip(specs.data), strip(seed.specifications), `${where}: unknown spec field`);

    const keySpecs = KeySpecsSchema.safeParse(seed.key_specs);
    assert.equal(keySpecs.success, true, `${where}: ${keySpecs.error?.message}`);
    assert.deepEqual(strip(keySpecs.data), strip(seed.key_specs), `${where}: unknown key spec`);

    const sources = seed.sources ?? {};
    for (const [path, url] of Object.entries(sources)) {
      assert.match(url, /^https:\/\/\S+$/, `${where}: ${path}`);
      assert.match(
        url,
        OFFICIAL_MAKER_HOST_RE,
        `${where}: non-manufacturer URL on ${path}: ${url}`
      );
      assert.ok(
        groupsOf(seed).includes(path.split('.')[0]!),
        `${where}: stray source path ${path}`
      );
    }
    for (const group of groupsOf(seed)) {
      assert.ok(
        Object.keys(sources).some(path => path === group || path.startsWith(`${group}.`)),
        `${where}: spec group "${group}" has no source`
      );
    }
    for (const field of ['listings', 'expert_rating', 'expert_review_summary', 'min_price']) {
      assert.ok(!(field in seed), `${where}: synthetic field ${field}`);
    }

    for (const group of auditedSpecGroups(seed.categorySlug)) {
      assert.ok(seed.specifications[group], `${where}: missing audited group ${group}`);
    }

    const kept = applyCategorySpecTemplate(
      seed.categorySlug,
      { specifications: seed.specifications, key_specs: seed.key_specs },
      { forStorage: true }
    );
    const nonEmpty = (obj: unknown) =>
      Object.fromEntries(
        Object.entries(obj as Record<string, unknown>).filter(
          ([, v]) => !(v && typeof v === 'object' && Object.keys(v).length === 0)
        )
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

    assert.deepEqual(seed.specifications.design?.colors, seed.colors, where);
  }
});

test('publish-masters seed mode and crawled publish predicate accept Wave 8 drafts', () => {
  const categoryId = '11111111-1111-4111-8111-111111111111';
  for (const seed of SEEDS) {
    const normalized = normalize(seed.name);
    assert.equal(
      normalized.slug,
      seed.slug,
      `${seed.model_key}: normalizer slug "${normalized.slug}" must match seed.slug "${seed.slug}"`
    );
    const update = seedMasterSpecUpdate(null, seed);
    const row = {
      id: 'draft-id',
      model_key: seed.model_key,
      slug: normalized.slug,
      status: 'draft',
      category_id: categoryId,
      images: [...seed.images],
      thumbnail: seed.images[0] ?? null,
      specifications: update.specifications as never,
    };
    assert.ok(seed.images.length >= 1, `${seed.model_key}: expected >= 1 official product image`);
    for (const imageUrl of seed.images) {
      assert.match(imageUrl, /^https:\/\/\S+$/, `${seed.model_key}: invalid image URL ${imageUrl}`);
    }
    assert.deepEqual(publishBlockers(row, seed, categoryId), [], seed.model_key);

    const crawledDecision = evaluateElectronicsDraftPublish({
      master: {
        model_key: seed.model_key,
        category_id: categoryId,
        images: [...seed.images],
      },
      publishedCategoryIds: [categoryId],
      listings: [
        {
          platform: 'cellphones',
          origin: 'crawl',
          images: ['https://cdn.example.com/crawled-product.jpg'],
        },
      ],
    });
    assert.equal(
      crawledDecision.publishable,
      true,
      `${seed.model_key}: ${JSON.stringify(crawledDecision.blockers)}`
    );
  }
});

test('every Wave 8 seed name and retail alias normalizes to the seed model_key and categorySlug', () => {
  for (const seed of SEEDS) {
    assert.ok((seed.aliases ?? []).length >= 3, `${seed.model_key}: expected >= 3 retail aliases`);
    for (const title of [seed.name, ...(seed.aliases ?? [])]) {
      const out = normalize(title);
      assert.equal(
        out.model_key,
        seed.model_key,
        `${seed.model_key}: "${title}" normalized to ${out.model_key}`
      );
      assert.equal(
        detectCategorySlug(title),
        seed.categorySlug,
        `${seed.model_key}: "${title}" category was ${detectCategorySlug(title)}`
      );
    }
  }
});

test('Part A: Samsung Galaxy Tab S10 FE 5G keys apart from Wi-Fi while gift SIM and FE+ stay separate', () => {
  for (const title of [
    'Samsung Galaxy Tab S10 FE 5G 8GB/128GB',
    'Máy tính bảng Samsung Galaxy Tab S10 FE 5G 128GB',
    'Samsung Galaxy Tab S10 FE (SM-X526B) 8GB/128GB',
    'Samsung Galaxy Tab S10 FE SM-X526BZAAXXV 128GB',
  ]) {
    assert.equal(key(title), 'samsung:galaxy-tab-s10-fe-5g:128gb', title);
  }
  assert.equal(
    key('Samsung Galaxy Tab S10 FE 5G 12GB/256GB'),
    'samsung:galaxy-tab-s10-fe-5g:256gb'
  );
  // Wi-Fi model (including a gifted 5G SIM or spaced `+ <gift>` bundle) stays on the Wi-Fi master.
  for (const title of [
    'Samsung Galaxy Tab S10 FE Wifi 8GB/128GB',
    'Samsung Galaxy Tab S10 FE Wifi 128GB - Tặng Sim 5G',
    'Samsung Galaxy Tab S10 FE + S Pen 128GB',
    'Máy tính bảng Samsung Galaxy Tab S10 FE 128GB',
  ]) {
    assert.equal(resolveSamsungTabS10FeVariant(title), 'wifi', title);
    assert.equal(key(title), 'samsung:galaxy-tab-s10-fe:128gb', title);
  }
  // Tab S10 FE+ / Plus stays out of resolveSamsungTabS10FeVariant and on its own Plus item key
  // (including leading-5G titles, never miskeyed as Tab S10 FE 5G or triggering false conflicts).
  for (const title of [
    'Samsung Galaxy Tab S10 FE+ 5G 8GB/128GB',
    'Samsung Galaxy Tab S10 FE+ Wifi 128GB',
    'Samsung Galaxy Tab S10 FE Plus 5G 8GB/128GB',
  ]) {
    assert.equal(resolveSamsungTabS10FeVariant(title), null, title);
    assert.equal(splitModelKey(key(title))?.itemKey, 'samsung:galaxy-tab-s10-fe-plus', title);
  }
  const leading5gFePlus = 'Máy tính bảng 5G Samsung Galaxy Tab S10 FE+ 8GB/128GB';
  assert.equal(resolveSamsungTabS10FeVariant(leading5gFePlus), null, leading5gFePlus);
  assert.notEqual(key(leading5gFePlus), 'samsung:galaxy-tab-s10-fe-5g:128gb', leading5gFePlus);
  assert.notEqual(
    splitModelKey(key(leading5gFePlus))?.itemKey,
    'samsung:galaxy-tab-s10-fe-5g',
    leading5gFePlus
  );
  assert.notEqual(
    splitModelKey(key(leading5gFePlus))?.itemKey,
    'samsung:galaxy-tab-s10-fe',
    leading5gFePlus
  );
  // A phone bundled with a gifted Tab S10 FE keeps the phone's own key and category.
  assert.equal(key('Samsung Galaxy S25 5G 256GB + Galaxy Tab S10 FE'), 'samsung:galaxy-s25:256gb');
  assert.equal(
    detectCategorySlug('Samsung Galaxy S25 5G 256GB + Galaxy Tab S10 FE'),
    'smartphones'
  );
});

test('Part A: Xiaomi Redmi Pad 2 splits 4G, WiFi 6GB, and base while excluding Pro/SE/9.7, RAM shorthand, bundles, and gift SIMs', () => {
  for (const title of [
    'Xiaomi Redmi Pad 2 4G 4GB/128GB',
    'Xiaomi Redmi Pad 2 4G - 128GB',
    'Xiaomi Redmi Pad 2 4G 4G/128GB',
    'Máy tính bảng Xiaomi Redmi Pad 2 4G 6GB/128GB',
    'Redmi Pad 2 LTE 4GB 128GB',
  ]) {
    assert.equal(key(title), 'xiaomi:redmi-pad-2-4g:128gb', title);
  }
  for (const title of [
    'Xiaomi Redmi Pad 2 WiFi 6GB 128GB',
    'Máy tính bảng Xiaomi Redmi Pad 2 Wi-Fi 6GB/128GB',
    'Xiaomi Redmi Pad 2 WiFi 6/128GB',
    'Xiaomi Redmi Pad 2 Wi-Fi 6+128GB',
    'Xiaomi Redmi Pad 2 Wi-Fi 6 + 128GB',
    'Xiaomi Redmi Pad 2 Wi-Fi 6GB + 128GB',
    'Xiaomi Redmi Pad 2 WiFi 6GB/128GB - Tặng Sim 4G',
    'Xiaomi Redmi Pad 2 WiFi 6GB/128GB (Ưu đãi Sim 4G)',
    'Xiaomi Redmi Pad 2 WiFi 6GB/128GB [SIM 4G]',
    'Xiaomi Redmi Pad 2 Wi-Fi 6GB/128GB (Sim 4G)',
    '[Sim 4G] Xiaomi Redmi Pad 2 Wi-Fi 6GB/128GB',
  ]) {
    assert.equal(key(title), 'xiaomi:redmi-pad-2-wifi-6gb:128gb', title);
  }
  for (const title of [
    'Xiaomi Redmi Pad 2 WiFi 4GB/128GB',
    'Xiaomi Redmi Pad 2 Wi-Fi 4GB 128GB',
    'Xiaomi Redmi Pad 2 WiFi 4G/128GB',
    'Xiaomi Redmi Pad 2 WiFi 4G+128GB',
    'Xiaomi Redmi Pad 2 Wi-Fi 4G + 128GB',
    'Redmi Pad 2 (4G/128G)',
    'Redmi Pad 2 4G-128GB',
    'Redmi Pad 2 RAM 4G ROM 128GB',
    'Redmi Pad 2 4G RAM ROM 128GB',
    'Máy tính bảng Xiaomi Redmi Pad 2 128GB',
    'Xiaomi Redmi Pad 2 4GB/128GB - Tặng Sim 4G',
    'Xiaomi Redmi Pad 2 4GB/128GB [SIM 4G]',
  ]) {
    assert.equal(key(title), 'xiaomi:redmi-pad-2:128gb', title);
  }
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 Wi-Fi 4G + 128GB'), 'base');
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 Wi-Fi 6 + 128GB'), 'wifi-6gb');
  // Multi-variant titles follow the first RAM pair (matching ProductNormalizer's ram_gb parser).
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 WiFi 4GB/128GB/6GB/128GB'), 'base');
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 WiFi 6GB/128GB/4GB/128GB'), 'wifi-6gb');
  assert.equal(key('Xiaomi Redmi Pad 2 WiFi 4GB/128GB/6GB/128GB'), 'xiaomi:redmi-pad-2:128gb');
  assert.equal(splitModelKey(key('Redmi Pad 2 RAM 4G 128GB'))?.itemKey, 'xiaomi:redmi-pad-2');
  assert.equal(splitModelKey(key('Redmi Pad 2 4G RAM 128GB'))?.itemKey, 'xiaomi:redmi-pad-2');
  assert.equal(key('Xiaomi Redmi Pad 2 8GB/256GB'), 'xiaomi:redmi-pad-2:256gb');

  // Sibling models must not collapse into Redmi Pad 2.
  assert.equal(key('Máy tính bảng Redmi Pad 2 Pro 5G 6GB/128GB'), 'xiaomi:redmi-pad-2-pro:128gb');
  assert.equal(key('Xiaomi Redmi Pad 2 Pro WiFi 6GB/128GB'), 'xiaomi:redmi-pad-2-pro:128gb');
  assert.notEqual(
    splitModelKey(key('Xiaomi Redmi Pad 2 SE 6GB/128GB'))?.itemKey,
    'xiaomi:redmi-pad-2-wifi-6gb'
  );
  for (const compactTitle of [
    'Xiaomi Redmi Pad 2 9.7 inch 6GB/128GB',
    'Xiaomi Redmi Pad 2 9,7 inch 6GB/128GB',
    'Xiaomi Redmi Pad 2 9.7inch 4G 4GB/128GB',
    'Xiaomi Redmi Pad 2 (9.7") 4G 128GB',
    'Xiaomi Redmi Pad 2 4G 9.7 inch 4GB/128GB',
  ]) {
    assert.equal(resolveRedmiPad2Variant(compactTitle), null, compactTitle);
    const itemKey = splitModelKey(key(compactTitle))?.itemKey;
    assert.notEqual(itemKey, 'xiaomi:redmi-pad-2-wifi-6gb', compactTitle);
    assert.notEqual(itemKey, 'xiaomi:redmi-pad-2-4g', compactTitle);
  }

  // Primary products bundled with a gifted Redmi Pad 2 stay on the primary product's key.
  assert.equal(key('Xiaomi Redmi Note 14 4G 128GB + Redmi Pad 2'), 'xiaomi:redmi-note-14:128gb');
  assert.equal(detectCategorySlug('Xiaomi Redmi Note 14 4G 128GB + Redmi Pad 2'), 'smartphones');
  assert.equal(
    splitModelKey(key('Xiaomi Pad 7 8GB 256GB tặng Redmi Pad 2 6GB 128GB'))?.itemKey,
    'xiaomi:pad-7'
  );
});

test('Part A: Tier 2 fuzzy identity conflict blocks cross-variant Tab S10 FE and Redmi Pad 2 merges', () => {
  // Key-backed conflicts (EntityMatcher.fuzzyMatchItem path when only the sibling Item exists).
  assert.notEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Samsung Galaxy Tab S10 FE 5G 128GB',
        model: 'Galaxy Tab S10 FE 5G',
        modelKey: 'samsung:galaxy-tab-s10-fe-5g:128gb',
        categorySlug: 'tablets',
      },
      { name: 'Samsung Galaxy Tab S10 FE', key: 'samsung:galaxy-tab-s10-fe' }
    ),
    null
  );
  assert.notEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Redmi Pad 2 WiFi 6GB 128GB',
        model: 'Redmi Pad 2 WiFi 6GB',
        modelKey: 'xiaomi:redmi-pad-2-wifi-6gb:128gb',
        categorySlug: 'tablets',
      },
      { name: 'Xiaomi Redmi Pad 2', key: 'xiaomi:redmi-pad-2' }
    ),
    null
  );
  assert.notEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Redmi Pad 2 4G 128GB',
        model: 'Redmi Pad 2 4G',
        modelKey: 'xiaomi:redmi-pad-2-4g:128gb',
        categorySlug: 'tablets',
      },
      { name: 'Xiaomi Redmi Pad 2', key: 'xiaomi:redmi-pad-2' }
    ),
    null
  );
  assert.notEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Redmi Pad 2 4G 128GB',
        model: 'Redmi Pad 2 4G',
        modelKey: 'xiaomi:redmi-pad-2-4g:128gb',
        categorySlug: 'tablets',
      },
      { name: 'Xiaomi Redmi Pad 2 WiFi 6GB', key: 'xiaomi:redmi-pad-2-wifi-6gb' }
    ),
    null
  );

  // Name-only conflicts (without pre-resolved keys).
  assert.notEqual(
    detectFuzzyIdentityConflict(
      { title: 'Samsung Galaxy Tab S10 FE 5G 8GB/128GB' },
      { name: 'Samsung Galaxy Tab S10 FE WiFi 128GB' }
    ),
    null
  );
  assert.notEqual(
    detectFuzzyIdentityConflict(
      { title: 'Xiaomi Redmi Pad 2 WiFi 6GB/128GB' },
      { name: 'Xiaomi Redmi Pad 2 WiFi 4G/128GB' }
    ),
    null
  );

  // Same-variant pairs remain compatible (including gifted SIMs and 4G/128GB RAM shorthand).
  assert.equal(
    detectFuzzyIdentityConflict(
      {
        title: 'Samsung Galaxy Tab S10 FE Wifi 128GB - Tặng Sim 5G',
        modelKey: 'samsung:galaxy-tab-s10-fe:128gb',
      },
      { name: 'Samsung Galaxy Tab S10 FE', key: 'samsung:galaxy-tab-s10-fe' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Xiaomi Redmi Pad 2 WiFi 4G/128GB' },
      { name: 'Xiaomi Redmi Pad 2 WiFi 4GB/128GB' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Redmi Pad 2 Wi-Fi 6GB/128GB',
        modelKey: 'xiaomi:redmi-pad-2-wifi-6gb:128gb',
      },
      { name: 'Xiaomi Redmi Pad 2 WiFi 6GB', key: 'xiaomi:redmi-pad-2-wifi-6gb' }
    ),
    null
  );
});

test('Part A: Apple Watch Series 11 42mm GPS vs Cellular/5G/LTE/eSIM', () => {
  for (const title of [
    'Apple Watch Series 11 42mm GPS 64GB',
    'Apple Watch Series 11 GPS 42mm viền nhôm dây cao su',
    'Đồng hồ thông minh Apple Watch Series 11 42mm GPS',
  ]) {
    assert.equal(key(title), 'apple:watch-series-11-42mm:64gb', title);
  }
  for (const title of [
    'Apple Watch Series 11 42mm Cellular',
    'Apple Watch Series 11 42mm 5G',
    'Apple Watch Series 11 42mm LTE',
    'Apple Watch Series 11 42mm eSIM',
    'Apple Watch Series 11 42mm e-SIM',
  ]) {
    assert.equal(key(title), 'apple:watch-series-11-42mm-cellular:64gb', title);
  }
});

test('Part B: live retail MacBook Pro M5 Pro / M5 Max PROLED XDR titles normalize to the 4 seeded keys', () => {
  assert.equal(
    key('Macbook Pro 14 inch PROLED M5 Pro 24GB/1TB'),
    'apple:macbook-pro-m5-pro-14-proled:1024gb'
  );
  assert.equal(
    key('MacBook Pro 14 PROLED XDR M5 Pro 15CPU/16GPU/24GB/1TB/70W'),
    'apple:macbook-pro-m5-pro-14-proled:1024gb'
  );
  assert.equal(
    key('MacBook Pro 14 PROLED XDR M5 Pro 18CPU/20GPU/48GB/1TB'),
    'apple:macbook-pro-m5-pro-14-proled-18cpu-20gpu-48gb:1024gb'
  );
  assert.equal(
    key('MacBook Pro M5 Max PROLED XDR 14 inch 36GB/2TB Chính Hãng'),
    'apple:macbook-pro-m5-max-14-proled:2048gb'
  );
  assert.equal(
    key('MacBook Pro M5 Max PROLED XDR 16 inch 36GB/2TB Chính Hãng'),
    'apple:macbook-pro-m5-max-16-proled:2048gb'
  );
  // Non-PROLED titles keep their non-PROLED keys.
  assert.equal(key('MacBook Pro 14 inch M5 Pro 24GB/1TB'), 'apple:macbook-pro-m5-pro-14:1024gb');
});

test('Part C: Asus 90LM/90LA monitor factory MPNs and post-code brackets stay out of monitor keys', () => {
  const monitor = (title: string) => key(title, 'monitors');
  for (const title of [
    'Màn hình LCD Asus 27" VG27AQM5A (90LMBG0-B01921) (2560x1440/Fast IPS/300Hz 0.3ms)',
    'Màn hình Asus TUF Gaming VG27AQM5A 90LMBG0-B01921 27 inch',
    'Màn hình Asus VG27AQM5A (Chân xoay/300Hz)',
    'Màn hình Asus VG27AQM5A [Chính hãng]',
  ]) {
    assert.equal(monitor(title), 'asus:vg27aqm5a:unknown', title);
  }
  assert.equal(
    monitor('Màn hình ASUS ProArt Display PA329CRV (90LA08Q0-B01370) (31.5 inch/4K/IPS)'),
    'asus:proart-pa329crv:unknown'
  );
  // MPN-only Asus listings (no separate monitor model code) retain their distinct MPN keys.
  assert.equal(
    monitor('Màn hình Asus TUF Gaming 90LMBG0-B01921 27 inch'),
    'asus:90lmbg0-b01921:unknown'
  );
  assert.equal(
    monitor('Màn hình Asus TUF Gaming 90LM08Q0-B01370 27 inch'),
    'asus:90lm08q0-b01370:unknown'
  );
  assert.equal(
    monitor('Màn hình Asus TUF Gaming 90LMBG0-B01921 27inch'),
    'asus:90lmbg0-b01921:unknown'
  );
  assert.equal(
    monitor('Màn hình Asus TUF Gaming 90LMBG0-B01921 HDMI DCI-P3'),
    'asus:90lmbg0-b01921:unknown'
  );
  // Closed single-token parenthesised model codes and model years stay preserved (even with trailing comma).
  assert.equal(monitor('Xiaomi A27Qi 2026 (ELA6568EU)'), 'xiaomi:a27qi-2026-ela6568eu:unknown');
  assert.equal(monitor('Xiaomi A27Qi (2026) (ELA6568EU)'), 'xiaomi:a27qi-2026-ela6568eu:unknown');
  assert.equal(monitor('Xiaomi A27Qi 2026 (ELA6568EU),'), 'xiaomi:a27qi-2026-ela6568eu:unknown');
  assert.equal(
    monitor('Màn hình Dell UltraSharp 24 (U2424H) - (23.8"/FHD/IPS/120Hz)'),
    'dell:ultrasharp-24-u2424h:unknown'
  );
});

test('CodeQL #163: resolveRedmiPad2Variant stays linear-time on repeated whitespace and keeps spaced RAM+ROM pairs', () => {
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 WiFi 4G + 128GB'), 'base');
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 WiFi 4 GB + 128 GB'), 'base');
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 WiFi 6 + 128GB'), 'wifi-6gb');
  assert.equal(resolveRedmiPad2Variant('Xiaomi Redmi Pad 2 WiFi 6GB + 128GB'), 'wifi-6gb');
  const adversarial = `Xiaomi Redmi Pad 2 4${'\t'.repeat(5000)}!`;
  const startedAt = performance.now();
  assert.equal(resolveRedmiPad2Variant(adversarial), 'base');
  assert.ok(performance.now() - startedAt < 500, 'expected linear-time regex evaluation');
});
