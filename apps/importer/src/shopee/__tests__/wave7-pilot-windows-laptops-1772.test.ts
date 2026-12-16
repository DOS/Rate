/**
 * Refs DOS/Rate-Services#1772:
 * - Part A: 4 ProductNormalizer bug fixes (Windows laptop category/brand detection with
 *   monitor/tablet/yoga non-laptop guards, "Laptop Gaming <Brand>" prefix + Windows laptop
 *   factory SKU retention, Apple AirPods 4 vs AirPods 4 ANC split, and DUAL_4G_5G_PHONE_ITEM_KEYS
 *   split for Xiaomi Redmi Note 14 / 14 Pro / 15 Pro).
 * - Part B: 25 Wave 7 sourced seeds (all 8 missing Vietnam pilot benchmark SKUs, 4 closely
 *   priced sibling variants, and 13 widely stocked Vietnam Windows laptops across ASUS, Acer,
 *   Lenovo, HP, Dell and MSI), registered in both FLAGSHIP_DEVICES_TO_SEED and SOURCED_SEED_SETS.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KeySpecsSchema, ProductSpecificationsSchema, splitModelKey } from '@repo/shared-data';
import { applyCategorySpecTemplate, missingRequiredKeySpecs } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE7_PILOT_LAPTOPS as SEEDS } from '../flagship-seed-sourced-wave7-pilot-laptops.js';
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
import { namesLaptopSkuCode } from '../variant-attributes.js';

const EXPECTED_WAVE7_KEYS: readonly string[] = [
  'apple:airpods-4:unknown',
  'apple:airpods-4-anc:unknown',
  'garmin:forerunner-165:unknown',
  'garmin:forerunner-165-music:4gb',
  'xiaomi:redmi-note-14:128gb',
  'xiaomi:redmi-note-14:256gb',
  'xiaomi:redmi-note-14-5g:256gb',
  'xiaomi:redmi-note-15-pro-5g:256gb',
  'xiaomi:redmi-note-15-pro:256gb',
  'asus:vivobook-s14-s3407va-ly147w:512gb',
  'acer:aspire-7-a715-59g-53rh:512gb',
  'lenovo:loq-15irh11e-83y9003vvn:512gb',
  'asus:vivobook-15-x1504va-nj070w:512gb',
  'asus:zenbook-14-ux3405ca-pz188ws:1024gb',
  'asus:tuf-gaming-a15-fa507nur-lp101w:512gb',
  'asus:tuf-gaming-f16-fx607vu-rl045w:512gb',
  'acer:aspire-lite-16-al16-51p-55n7:512gb',
  'acer:nitro-v-15-anv15-51-76b9:512gb',
  'lenovo:ideapad-slim-3-15iah8-83er000evn:512gb',
  'lenovo:thinkbook-14-g6-irl-21kg00bqvn:512gb',
  'lenovo:loq-15arp9-83jc007hvn:512gb',
  'hp:omnibook-7-14-fr0033tu:512gb',
  'hp:victus-15-fa2731tx:512gb',
  'dell:inspiron-15-3530-n5i5407w1:512gb',
  'msi:modern-15-b12mo-628vn:512gb',
];

const OFFICIAL_MAKER_HOST_RE =
  /^https:\/\/(?:www\.apple\.com|support\.apple\.com|www\.garmin\.com|www8\.garmin\.com|www\.mi\.com|www\.asus\.com|store\.acer\.com|psref\.lenovo\.com|www\.hp\.com|www\.dell\.com|www\.msi\.com)\//;

const normalizer = new ProductNormalizer();
const normalize = (title: string) =>
  normalizer.normalize({
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 18_000_000,
    priceMax: 18_000_000,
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
const groupsOf = (seed: (typeof SEEDS)[number]) =>
  Object.keys(seed.specifications).filter(k => k !== 'category_slug');

test('Wave 7 holds all 25 expected model_keys, unique across FLAGSHIP_DEVICES_TO_SEED', () => {
  assert.equal(SEEDS.length, 25);
  assert.deepEqual(
    SEEDS.map(s => s.model_key).sort(),
    [...EXPECTED_WAVE7_KEYS].sort()
  );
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

test('every Wave 7 seed is registered in SOURCED_SEED_SETS and recognised as fully sourced', () => {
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

test('every Wave 7 seed parses schemas, cites official manufacturer https URLs, and passes template/key-spec audits', () => {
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
      assert.match(url, OFFICIAL_MAKER_HOST_RE, `${where}: non-manufacturer URL on ${path}: ${url}`);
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

    if (seed.colors.length > 0) {
      assert.deepEqual(seed.specifications.design?.colors, seed.colors, where);
    } else {
      assert.equal(seed.specifications.design?.colors, undefined, where);
    }
  }
});

test('publish-masters seed mode and crawled publish predicate accept Wave 7 drafts', () => {
  const categoryId = '11111111-1111-4111-8111-111111111111';
  for (const seed of SEEDS) {
    const update = seedMasterSpecUpdate(null, seed);
    const row = {
      id: 'draft-id',
      model_key: seed.model_key,
      slug: seed.slug,
      status: 'draft',
      category_id: categoryId,
      images: [...seed.images],
      thumbnail: seed.images[0] ?? null,
      specifications: update.specifications as never,
    };
    if (seed.images.length > 0) {
      assert.deepEqual(publishBlockers(row, seed, categoryId), [], seed.model_key);
    } else {
      assert.deepEqual(
        publishBlockers(row, seed, categoryId),
        ['the seed has no images'],
        seed.model_key
      );
    }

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

test('every Wave 7 seed name and retail alias normalizes to the seed model_key and categorySlug', () => {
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

test('Fix 1: Windows laptop model families detect as laptops with right brand, while monitors/tablets/yoga gear stay out', () => {
  const laptopCases: ReadonlyArray<readonly [string, string]> = [
    ['Acer Aspire 7 A715-59G-53RH i5-12450H/16GB/512GB', 'Acer'],
    ['Acer TravelMate P2 TMP214-55-58F2 i5-1335U/16GB/512GB', 'Acer'],
    ['Lenovo LOQ 15IRH11E 83Y9003VVN i5-13450HX/16GB/512GB', 'Lenovo'],
    ['Lenovo ThinkBook 14 G6 IRL 21KG00BQVN i5-13420H/16GB/512GB', 'Lenovo'],
    ['Lenovo Yoga Slim 7 14IMH9 Ultra 7 155H/32GB/512GB', 'Lenovo'],
    ['ASUS ExpertBook B1 B1402CVA-NK0176W i5-1335U/16GB/512GB', 'Asus'],
    ['HP ProBook 450 G10 9H1N6PT i5-1335U/16GB/512GB', 'HP'],
    ['HP EliteBook 640 G10 873G1PA i5-1335U/16GB/512GB', 'HP'],
    ['HP OmniBook 7 14-fr0033TU Ultra 5 225U/16GB/512GB', 'HP'],
    ['Dell Vostro 3530 V5I5267W1 i5-1335U/16GB/512GB', 'Dell'],
    ['MSI Katana 15 B13VEK-252VN i7-13620H/16GB/512GB', 'MSI'],
    ['MSI Cyborg 15 A12VE-412VN i5-12450H/16GB/512GB', 'MSI'],
    ['MSI Modern 15 B12MO-628VN i5-1235U/16GB/512GB', 'MSI'],
    ['MSI Prestige 14 AI Evo C1MG-081VN Ultra 7/16GB/512GB', 'MSI'],
    ['Huawei MateBook D16 2024 i5-12450H/16GB/512GB', 'Huawei'],
    ['Honor MagicBook X16 2024 i5-12450H/16GB/512GB', 'Honor'],
  ];
  for (const [title, expectedBrand] of laptopCases) {
    assert.equal(detectCategorySlug(title), 'laptops', title);
    const out = normalize(title);
    assert.equal(out.brand, expectedBrand, title);
  }

  // Non-laptop guards: LOQ and Modern monitors, Yoga tablets, and yoga fitness gear/gyms.
  assert.equal(
    detectCategorySlug('Màn hình Gaming Lenovo LOQ 24-10 23.8 inch FHD IPS 240Hz'),
    'monitors'
  );
  assert.equal(detectCategorySlug('Lenovo LOQ 27G10E 27 inch Gaming Monitor'), 'monitors');
  assert.equal(
    detectCategorySlug('Màn hình MSI Modern MD272QXP 27 inch WQHD IPS 100Hz'),
    'monitors'
  );
  assert.equal(detectCategorySlug('Máy tính bảng Lenovo Yoga Tab Plus 12.7 inch'), 'tablets');
  assert.notEqual(detectCategorySlug('Thảm tập yoga TPE 2 lớp 6mm chống trượt'), 'laptops');
  assert.notEqual(detectCategorySlug('California Fitness & Yoga Center'), 'laptops');
});

test('Fix 2: Laptop Gaming/AI prefixes, Aspire Gaming word order, Vivobook S14 OLED SKU, and Lenovo/HP/Dell SKUs normalize consistently', () => {
  for (const title of [
    'Acer Gaming Aspire 7 A715-59G-53RH',
    'Acer Aspire 7 Gaming A715-59G-53RH',
    'Acer Aspire 7 A715-59G-53RH',
    'Laptop Gaming Acer Aspire 7 A715-59G-53RH i5-12450H/16GB/512GB/RTX3050/15.6"FHD 144Hz',
    'Máy tính xách tay Gaming Acer Aspire 7 A715-59G-53RH (NH.DV0SV.001)',
  ]) {
    assert.equal(normalize(title).model_key, 'acer:aspire-7-a715-59g-53rh:512gb', title);
  }

  for (const title of [
    'Acer Nitro V 15 ANV15-51-76B9',
    'Laptop Gaming Acer Nitro V 15 ProPanel ANV15-51-76B9 i7-13620H/16GB/512GB/RTX4050',
    'Laptop Acer Gaming Nitro V ProPanel ANV15-51-76B9',
  ]) {
    assert.equal(normalize(title).model_key, 'acer:nitro-v-15-anv15-51-76b9:512gb', title);
  }

  // Genuine "TUF Gaming" line name is preserved.
  assert.equal(
    normalize('Laptop ASUS TUF Gaming A15 FA507NUR-LP101W R7-7435HS/16GB/512GB/RTX4050').model_key,
    'asus:tuf-gaming-a15-fa507nur-lp101w:512gb'
  );

  // ASUS Vivobook S14 with factory SKU keeps the SKU even when "S 14 OLED" sits before it,
  // while the existing SKU-less/unhyphenated S5406SA master keeps asus:vivobook-s-14:512gb.
  for (const title of [
    'ASUS Vivobook S14 S3407VA-LY147W',
    'Laptop ASUS Vivobook S 14 OLED S3407VA-LY147W Core 5 210H/16GB/512GB/Win11',
    'Máy tính xách tay Asus Vivobook S14 S3407VA - LY147W (16GB/512GB SSD)',
  ]) {
    assert.equal(normalize(title).model_key, 'asus:vivobook-s14-s3407va-ly147w:512gb', title);
  }
  assert.equal(
    normalize('ASUS Vivobook S 14 OLED S5406SA 512GB').model_key,
    'asus:vivobook-s-14:512gb'
  );

  // Lenovo MTM codes normalize identically whether hyphenated, spaced or parenthesized at the end.
  for (const title of [
    'Lenovo LOQ 15IRH11E 83Y9003VVN',
    'Lenovo LOQ 15IRH11E-83Y9003VVN',
    'Laptop Gaming Lenovo LOQ 15IRH11E i5-13450HX/16GB/512GB/RTX3050 (83Y9003VVN)',
    'Laptop Lenovo LOQ 15IRH11E - 83Y9003VVN Chính hãng',
  ]) {
    assert.equal(normalize(title).model_key, 'lenovo:loq-15irh11e-83y9003vvn:512gb', title);
  }

  // HP OmniBook AI & Victus Gaming Laptop and Dell Inspiron 3530 VN SKU forms.
  for (const title of [
    'HP OmniBook 7 14-fr0033TU',
    'Laptop AI HP OmniBook 7 14-fr0033TU Ultra 5 225U/16GB/512GB (C1MN2PA)',
    'HP OmniBook 7 Laptop AI 14 - fr0033TU C1MN2PA',
  ]) {
    assert.equal(normalize(title).model_key, 'hp:omnibook-7-14-fr0033tu:512gb', title);
  }
  for (const title of [
    'HP Victus 15-fa2731TX',
    'HP Victus Gaming Laptop 15-fa2731TX (B85LNPA)',
    'Laptop Gaming HP Victus 15 - fa2731TX i5-13420H/16GB/512GB/RTX3050',
  ]) {
    assert.equal(normalize(title).model_key, 'hp:victus-15-fa2731tx:512gb', title);
  }
  for (const title of [
    'Dell Inspiron 15 3530 N5I5407W1',
    'Laptop Dell Inspiron 3530 N5I5407W1 i5-1334U/16GB/512GB',
    'Laptop Dell Inspiron 15 3530 i5-1334U/16GB/512GB/15.6"FHD (N5I5407W1)',
  ]) {
    assert.equal(normalize(title).model_key, 'dell:inspiron-15-3530-n5i5407w1:512gb', title);
  }

  // namesLaptopSkuCode recognises factory configuration SKUs and rejects bare chassis codes.
  for (const skuModel of [
    'Aspire 7 A715-59G-53RH',
    'OmniBook 7 14-fr0033TU',
    'Inspiron 15 3530 N5I5407W1',
    'LOQ 15IRH11E 83Y9003VVN',
  ]) {
    assert.equal(namesLaptopSkuCode(skuModel), true, skuModel);
  }
  for (const bareChassis of ['LOQ 15IRH11E', 'IdeaPad Slim 3 15IAH8']) {
    assert.equal(namesLaptopSkuCode(bareChassis), false, bareChassis);
  }
});

test('Fix 3: Apple AirPods 4 and AirPods 4 ANC split cleanly without colliding on negated titles', () => {
  for (const title of [
    'Apple AirPods 4',
    'Tai nghe Bluetooth Apple AirPods 4',
    'Apple AirPods 4 MXP63VN/A',
    'Tai nghe Apple AirPods 4 USB-C không chống ồn',
    'Tai nghe không chống ồn Apple AirPods 4 Chính hãng VN/A',
    'Apple AirPods 4 (No ANC) USB-C',
    'Apple AirPods 4 Non-ANC',
    'Tai nghe Apple AirPods 4 tặng bao case chống ồn',
  ]) {
    const out = normalize(title);
    assert.equal(out.model_key, 'apple:airpods-4:unknown', title);
  }

  for (const title of [
    'Apple AirPods 4 ANC',
    'Apple AirPods 4 with Active Noise Cancellation',
    'Tai nghe Bluetooth Apple AirPods 4 chống ồn chủ động',
    'Tai nghe chống ồn Apple AirPods 4 Chính hãng VN/A',
    'Tai nghe ANC Apple AirPods 4 USB-C',
    'Apple AirPods 4 MXP93VN/A',
    'Tai nghe Apple MXP93SA/A Chính hãng',
  ]) {
    const out = normalize(title);
    assert.equal(out.model_key, 'apple:airpods-4-anc:unknown', title);
  }

  // Existing AirPods generations remain untouched.
  assert.equal(normalize('Apple AirPods Pro 2 USB-C MTJV3VN/A').model_key, 'apple:airpods-pro-2:unknown');
  assert.equal(normalize('Tai nghe Apple AirPods 3 MPNY3VN/A').model_key, 'apple:airpods-3:unknown');
});

test('Fix 4: Xiaomi Redmi Note 14, 14 Pro and 15 Pro keep 4G and 5G variants apart', () => {
  const cases: ReadonlyArray<readonly [string, string, boolean | null]> = [
    ['Điện thoại Xiaomi Redmi Note 14 6GB/128GB', 'xiaomi:redmi-note-14:128gb', null],
    ['Xiaomi Redmi Note 14 4G 8GB/128GB Chính hãng', 'xiaomi:redmi-note-14:128gb', null],
    ['[Tặng SIM 5G] Điện thoại Xiaomi Redmi Note 14 6GB/128GB', 'xiaomi:redmi-note-14:128gb', null],
    ['Điện thoại Xiaomi Redmi Note 14 8GB/256GB', 'xiaomi:redmi-note-14:256gb', null],
    ['Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB', 'xiaomi:redmi-note-14-5g:256gb', true],
    ['Điện thoại Xiaomi Redmi Note 14 Pro 8GB/256GB', 'xiaomi:redmi-note-14-pro:256gb', null],
    ['Điện thoại Xiaomi Redmi Note 14 Pro 5G 8GB/256GB', 'xiaomi:redmi-note-14-pro-5g:256gb', true],
    ['Điện thoại Xiaomi Redmi Note 15 Pro 8GB/256GB', 'xiaomi:redmi-note-15-pro:256gb', null],
    ['Xiaomi Redmi Note 15 Pro 4G 12GB/256GB', 'xiaomi:redmi-note-15-pro:256gb', null],
    ['Điện thoại Xiaomi Redmi Note 15 Pro 5G 12GB/256GB', 'xiaomi:redmi-note-15-pro-5g:256gb', true],
    ['Xiaomi Redmi Note 15 Pro 12GB 5G 256GB Chính hãng', 'xiaomi:redmi-note-15-pro-5g:256gb', true],
  ];
  for (const [title, expectedKey, expected5g] of cases) {
    const out = normalize(title);
    assert.equal(out.model_key, expectedKey, title);
    assert.equal(out.has_5g, expected5g, title);
  }
});
