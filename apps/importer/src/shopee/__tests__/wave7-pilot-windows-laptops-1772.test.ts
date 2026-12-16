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
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import { EntityMatcher } from '../entity-matcher.js';
import { FLAGSHIP_DEVICES_TO_SEED, flagshipSeedsByItem } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE7_PILOT_LAPTOPS as SEEDS } from '../flagship-seed-sourced-wave7-pilot-laptops.js';
import { auditedSpecGroups, seedMasterSpecUpdate } from '../jobs/backfill-specs.js';
import { publishBlockers } from '../jobs/publish-masters.js';
import { detectFuzzyIdentityConflict } from '../model-code-conflict.js';
import {
  ProductNormalizer,
  detectCategorySlug,
  hasOwnProduct5gToken,
  isAccessoryTitle,
  isAirpods4AncTitle,
  type NormalizedProductCandidate,
} from '../product-normalizer.js';
import {
  SOURCED_SEED_SETS,
  evaluateElectronicsDraftPublish,
  isFullySourcedSeed,
  isSourcedSeedModelKey,
  unsourcedSpecGroups,
} from '../publish-predicate.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';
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
  /^https:\/\/(?:www\.apple\.com|support\.apple\.com|www\.garmin\.com|www8\.garmin\.com|www\.mi\.com|www\.asus\.com|store\.acer\.com|psref\.lenovo\.com|www\.hp\.com|www\.dell\.com|(?:www|vn)\.msi\.com)\//;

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

test('Review Item 1: non-laptop Prestige, Modern, Yoga, Aspire/LOQ and laptop accessories never hijack laptops or brands', () => {
  // Prestige cosmetics, baby formula, air purifiers and hotels must NOT hijack laptops or MSI.
  const nonLaptopPrestigeCases: ReadonlyArray<readonly [string, string]> = [
    ['Serum Dior Prestige 30ml', 'cosmetics'],
    ['Kem dưỡng Dior Prestige La Crème 50ml', 'cosmetics'],
    ['Sữa bột Friso Gold Prestige số 1 700g', 'mother-baby'],
    ['Máy lọc không khí Philips Prestige AC3033', 'air-purifiers'],
    ['Khách sạn Prestige Hotel Hà Nội', 'hotels'],
  ];
  for (const [title, expectedCategory] of nonLaptopPrestigeCases) {
    assert.equal(detectCategorySlug(title), expectedCategory, title);
    assert.notEqual(normalize(title).brand, 'MSI', title);
  }

  // Modern homestays, hotels, refrigerators and Bluetooth speakers must NOT hijack laptops or MSI.
  const nonLaptopModernCases: ReadonlyArray<readonly [string, string]> = [
    ['Homestay Modern 2 phòng ngủ Quận 1', 'homestays'],
    ['Khách sạn Modern 3 sao Đà Nẵng', 'hotels'],
    ['Tủ lạnh Hitachi Modern 4 cánh Inverter', 'refrigerators'],
  ];
  for (const [title, expectedCategory] of nonLaptopModernCases) {
    assert.equal(detectCategorySlug(title), expectedCategory, title);
    assert.notEqual(normalize(title).brand, 'MSI', title);
  }
  for (const speakerTitle of ['Loa Bluetooth Modern 5', 'Homestay Modern 15 phòng ngủ Quận 1']) {
    assert.notEqual(detectCategorySlug(speakerTitle), 'laptops', speakerTitle);
    assert.notEqual(normalize(speakerTitle).brand, 'MSI', speakerTitle);
  }
  // Legitimate MSI Prestige and Modern laptops still detect as laptops + MSI.
  for (const msiTitle of [
    'MSI Prestige 14 Titan Gray/16GB/512GB',
    'Laptop Prestige 16 AI Studio B1VGG 32GB/1TB',
    'Modern 15 B12MO-628VN 16GB/512GB',
  ]) {
    assert.equal(detectCategorySlug(msiTitle), 'laptops', msiTitle);
    assert.equal(normalize(msiTitle).brand, 'MSI', msiTitle);
  }

  // Yoga tablets must classify as tablets (Lenovo), and yoga mats/hammocks/retreats/books must NOT classify as laptops.
  for (const yogaTablet of [
    'Máy tính bảng Lenovo Yoga Smart Tab 4GB/64GB',
    'Tablet Lenovo Yoga Tab3 10.1 2GB/16GB',
    'Máy tính bảng Lenovo Yoga Pad Pro 13 8GB/256GB',
    'Lenovo Yoga Tab 11 4GB/128GB',
  ]) {
    assert.equal(detectCategorySlug(yogaTablet), 'tablets', yogaTablet);
    assert.equal(normalize(yogaTablet).brand, 'Lenovo', yogaTablet);
  }
  for (const nonLaptopYoga of [
    'Thảm yoga 2 lớp TPE',
    'Thảm tập yoga Pro',
    'Võng yoga bay',
    'Đai tập yoga co giãn',
    'Ghế tập yoga đa năng',
    'Sách yoga cho người mới bắt đầu',
    'Homestay Đà Lạt Retreat & Yoga',
    'Lớp học Yoga cơ bản tại nhà',
  ]) {
    assert.notEqual(detectCategorySlug(nonLaptopYoga), 'laptops', nonLaptopYoga);
    assert.notEqual(normalize(nonLaptopYoga).brand, 'Lenovo', nonLaptopYoga);
  }
  // Legitimate Lenovo Yoga laptops (including brandless Yoga Slim / Pro / Book / 2-in-1 and "chính sách" copy) stay laptops + Lenovo.
  for (const yogaLaptop of [
    'Lenovo ThinkPad X1 Yoga Gen 8 16GB/512GB',
    'Yoga Slim 7 14IMH9 Ultra 7 155H 32GB/1TB',
    'Yoga Pro 7 14IMH9 32GB/1TB',
    'Yoga Book 9i 13IRU8 16GB/512GB',
    'Yoga 7 2-in-1 14AHP9 16GB/512GB',
    'Laptop Lenovo Yoga Slim 7 14IMH9 - Chính sách bảo hành 24 tháng',
  ]) {
    assert.equal(detectCategorySlug(yogaLaptop), 'laptops', yogaLaptop);
    assert.equal(normalize(yogaLaptop).brand, 'Lenovo', yogaLaptop);
  }

  // Aspire and LOQ monitors, desktops/towers/AIOs, vape pods and English centers stay out of laptops.
  assert.equal(detectCategorySlug('LOQ 27G10E 27 inch 180Hz'), 'monitors');
  assert.equal(normalize('LOQ 27G10E 27 inch 180Hz').brand, 'Lenovo');
  assert.equal(detectCategorySlug('Acer Aspire S240HL 24 inch FHD Monitor'), 'monitors');
  assert.equal(detectCategorySlug('Trung tâm tiếng Anh Aspire English'), 'english-centers');
  assert.notEqual(normalize('Trung tâm tiếng Anh Aspire English').brand, 'Acer');

  for (const nonLaptopAspireOrLoq of [
    'PC Acer Aspire XC-1780 i5-13400 8GB/512GB',
    'Máy tính để bàn Acer Aspire TC-1785',
    'Acer Aspire C24-1800 All-in-One 23.8 inch',
    'PC Gaming Lenovo LOQ Tower 17IRR9 i5-14400F',
    'Aspire Gotek X Pod Kit chính hãng',
    'Pod Kit Aspire Favostix 30W',
  ]) {
    assert.notEqual(detectCategorySlug(nonLaptopAspireOrLoq), 'laptops', nonLaptopAspireOrLoq);
  }
  assert.notEqual(normalize('Aspire Gotek X Pod Kit chính hãng').brand, 'Acer');

  // Laptop accessories opening with Pin, Battery, Phụ kiện, Túi, Balo, Đế tản nhiệt, Adapter nguồn stay unkeyable accessories.
  for (const accessoryTitle of [
    'Pin Honor MagicBook X16 chính hãng',
    'Battery Acer Aspire 7 A715',
    'Phụ kiện Lenovo LOQ 15',
    'Túi Honor MagicBook 14',
    'Balo Lenovo Legion 15.6 inch',
    'Đế tản nhiệt Laptop Gaming Acer Nitro V 15',
    'Adapter nguồn Laptop Dell Inspiron 3530 65W',
  ]) {
    assert.equal(isAccessoryTitle(accessoryTitle, 'laptops'), true, accessoryTitle);
    const out = normalize(accessoryTitle);
    assert.equal(out.keyable, false, accessoryTitle);
  }
});

test('Review Item 2: SKU-less Dell Inspiron 3530 preserves Core i5 vs Core i7 distinction while SKU-backed titles converge', () => {
  const i5 = normalize('Laptop Dell Inspiron 3530 Core i5 16GB/512GB');
  const i7 = normalize('Laptop Dell Inspiron 3530 Core i7 16GB/512GB');
  assert.notEqual(i5.model_key, i7.model_key);
  assert.equal(i5.model_key, 'dell:inspiron-3530-core-i5-16gb-ram:512gb');
  assert.equal(i7.model_key, 'dell:inspiron-3530-core-i7-16gb-ram:512gb');

  for (const skuTitle of [
    'Laptop Dell Inspiron 3530 N5I5407W1 8GB/512GB',
    'Laptop Dell Inspiron 3530 Intel Core i5-1334U/8GB/512GB (N5I5407W1)',
    'Laptop Dell Inspiron 15 3530 Intel Core i5-1334U/8GB/512GB (N5I5407W1)',
  ]) {
    assert.equal(normalize(skuTitle).model_key, 'dell:inspiron-15-3530-n5i5407w1:512gb', skuTitle);
  }
});

interface FakeMasterHit {
  master_id: string;
  name: string;
  model_key?: string;
  similarity: number;
}

interface FakeItemHit {
  item_id: string;
  item_key: string;
  name: string;
  brand?: string;
  similarity: number;
}

function buildFuzzyOnlyFakeDb(
  masterHits: FakeMasterHit[],
  itemHits: FakeItemHit[],
  variantsByItemId: Record<string, Array<{ id: string; variant_key: string }>> = {}
) {
  const builder = (table: string, op: string) => {
    const b: Record<string, unknown> = {};
    let byMasterId = false;
    let itemId = '';
    for (const method of ['neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is', 'select']) {
      b[method] = () => b;
    }
    b.eq = (column: string, value: string) => {
      if (table === 'master_products' && column === 'id') byMasterId = true;
      if (table === 'master_products' && column === 'item_id') itemId = value;
      return b;
    };
    const answer = () => {
      if (table === 'products' && op === 'select') {
        return { data: null, count: 0, error: null };
      }
      if (table === 'master_products' && op === 'select' && byMasterId) {
        return { data: { item_id: 'seeded-item-new' }, error: null };
      }
      if (table === 'master_products' && op === 'select' && itemId) {
        return {
          data: (variantsByItemId[itemId] ?? []).map(v => ({
            ...v,
            variant_name: null,
            sort_order: null,
            status: 'published',
          })),
          error: null,
        };
      }
      return op === 'upsert'
        ? { data: [{ id: 'seeded-master-new' }], error: null }
        : { data: null, error: null };
    };
    b.maybeSingle = () => Promise.resolve(answer());
    b.single = () => Promise.resolve(answer());
    b.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(answer()).then(resolve, reject);
    return b;
  };
  return {
    from(table: string) {
      return {
        select: () => builder(table, 'select'),
        upsert: () => builder(table, 'upsert'),
        insert: () => builder(table, 'insert'),
        update: () => builder(table, 'update'),
      };
    },
    rpc(fn: string) {
      const data = fn === 'match_master_product' ? masterHits : fn === 'match_item' ? itemHits : [];
      return Promise.resolve({ data, error: null });
    },
  } as unknown as RateSupabaseClient;
}

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

test('Review Item 3: EntityMatcher fuzzy matching rejects AirPods 4 vs ANC and dual 4G vs 5G Xiaomi cross-variant merges when only one sibling exists', async () => {
  // Direct detectFuzzyIdentityConflict checks (both key-backed and name-only).
  assert.ok(
    detectFuzzyIdentityConflict(
      { title: 'Apple AirPods 4 ANC', model: 'AirPods 4 ANC', modelKey: 'apple:airpods-4-anc:unknown' },
      { name: 'Apple AirPods 4', key: 'apple:airpods-4' }
    ) !== null
  );
  assert.ok(
    detectFuzzyIdentityConflict(
      { title: 'Apple AirPods 4 ANC' },
      { name: 'Apple AirPods 4' }
    ) !== null
  );
  assert.ok(
    detectFuzzyIdentityConflict(
      { title: 'Xiaomi Redmi Note 14 5G', model: 'Redmi Note 14 5G', modelKey: 'xiaomi:redmi-note-14-5g:256gb' },
      { name: 'Xiaomi Redmi Note 14', key: 'xiaomi:redmi-note-14' }
    ) !== null
  );
  assert.ok(
    detectFuzzyIdentityConflict(
      { title: 'Xiaomi Redmi Note 14 5G' },
      { name: 'Xiaomi Redmi Note 14' }
    ) !== null
  );
  // Same variant never conflicts, and 5G-only phones outside DUAL_4G_5G_PHONE_ITEM_KEYS still fuzzy-match.
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Apple AirPods 4 ANC', modelKey: 'apple:airpods-4-anc:unknown' },
      { name: 'Apple AirPods 4 ANC', key: 'apple:airpods-4-anc' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Samsung Galaxy S24 5G', modelKey: 'samsung:galaxy-s24:256gb' },
      { name: 'Samsung Galaxy S24', key: 'samsung:galaxy-s24' }
    ),
    null
  );

  const siblingScenarios: ReadonlyArray<{
    label: string;
    candidateTitle: string;
    onlyMasterInDb: FakeMasterHit;
    onlyItemInDb: FakeItemHit;
  }> = [
    {
      label: 'AirPods 4 ANC when only base AirPods 4 exists',
      candidateTitle: 'Tai nghe Apple AirPods 4 ANC MXP93VN/A',
      onlyMasterInDb: {
        master_id: 'm-airpods4-base',
        name: 'Apple AirPods 4',
        model_key: 'apple:airpods-4:unknown',
        similarity: 0.92,
      },
      onlyItemInDb: {
        item_id: 'i-airpods4-base',
        item_key: 'apple:airpods-4',
        name: 'Apple AirPods 4',
        brand: 'Apple',
        similarity: 0.833,
      },
    },
    {
      label: 'base AirPods 4 when only AirPods 4 ANC exists',
      candidateTitle: 'Tai nghe Apple AirPods 4 MXP63VN/A',
      onlyMasterInDb: {
        master_id: 'm-airpods4-anc',
        name: 'Apple AirPods 4 ANC',
        model_key: 'apple:airpods-4-anc:unknown',
        similarity: 0.92,
      },
      onlyItemInDb: {
        item_id: 'i-airpods4-anc',
        item_key: 'apple:airpods-4-anc',
        name: 'Apple AirPods 4 ANC',
        brand: 'Apple',
        similarity: 0.833,
      },
    },
    {
      label: 'Redmi Note 14 5G when only base Redmi Note 14 (4G) exists',
      candidateTitle: 'Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB',
      onlyMasterInDb: {
        master_id: 'm-rn14-4g',
        name: 'Xiaomi Redmi Note 14 256GB',
        model_key: 'xiaomi:redmi-note-14:256gb',
        similarity: 0.94,
      },
      onlyItemInDb: {
        item_id: 'i-rn14-4g',
        item_key: 'xiaomi:redmi-note-14',
        name: 'Xiaomi Redmi Note 14',
        brand: 'Xiaomi',
        similarity: 0.87,
      },
    },
    {
      label: 'base Redmi Note 14 (4G) when only Redmi Note 14 5G exists',
      candidateTitle: 'Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
      onlyMasterInDb: {
        master_id: 'm-rn14-5g',
        name: 'Xiaomi Redmi Note 14 5G 256GB',
        model_key: 'xiaomi:redmi-note-14-5g:256gb',
        similarity: 0.94,
      },
      onlyItemInDb: {
        item_id: 'i-rn14-5g',
        item_key: 'xiaomi:redmi-note-14-5g',
        name: 'Xiaomi Redmi Note 14 5G',
        brand: 'Xiaomi',
        similarity: 0.87,
      },
    },
    {
      label: 'Redmi Note 15 Pro 5G when only base Redmi Note 15 Pro (4G) exists',
      candidateTitle: 'Điện thoại Xiaomi Redmi Note 15 Pro 5G 12GB/256GB',
      onlyMasterInDb: {
        master_id: 'm-rn15pro-4g',
        name: 'Xiaomi Redmi Note 15 Pro 256GB',
        model_key: 'xiaomi:redmi-note-15-pro:256gb',
        similarity: 0.95,
      },
      onlyItemInDb: {
        item_id: 'i-rn15pro-4g',
        item_key: 'xiaomi:redmi-note-15-pro',
        name: 'Xiaomi Redmi Note 15 Pro',
        brand: 'Xiaomi',
        similarity: 0.89,
      },
    },
    {
      label: 'Redmi Note 14 Pro 5G when only base Redmi Note 14 Pro (4G) exists',
      candidateTitle: 'Điện thoại Xiaomi Redmi Note 14 Pro 5G 8GB/256GB',
      onlyMasterInDb: {
        master_id: 'm-rn14pro-4g',
        name: 'Xiaomi Redmi Note 14 Pro 256GB',
        model_key: 'xiaomi:redmi-note-14-pro:256gb',
        similarity: 0.95,
      },
      onlyItemInDb: {
        item_id: 'i-rn14pro-4g',
        item_key: 'xiaomi:redmi-note-14-pro',
        name: 'Xiaomi Redmi Note 14 Pro',
        brand: 'Xiaomi',
        similarity: 0.89,
      },
    },
  ];

  for (const scenario of siblingScenarios) {
    const candidate = normalize(scenario.candidateTitle) as NormalizedProductCandidate;
    const existingVariantKey = splitModelKey(scenario.onlyMasterInDb.model_key ?? '')?.variantKey ?? 'unknown';
    const matcher = new EntityMatcher(
      buildFuzzyOnlyFakeDb(
        [scenario.onlyMasterInDb],
        [scenario.onlyItemInDb],
        {
          [scenario.onlyItemInDb.item_id]: [
            { id: scenario.onlyMasterInDb.master_id, variant_key: existingVariantKey },
          ],
        }
      ),
      passthroughEnricher
    );
    const masterResult = await matcher.resolveOrCreateMasterProduct(
      candidate,
      undefined,
      scenario.candidateTitle
    );
    assert.equal(masterResult.isNew, true, `${scenario.label} (Master Tier 2)`);
    assert.equal(masterResult.masterId, 'seeded-master-new', `${scenario.label} (Master Tier 2)`);

    const itemResult = await matcher.resolveItemAndVariant(
      candidate,
      undefined,
      scenario.candidateTitle
    );
    assert.equal(itemResult.isNew, true, `${scenario.label} (Item Tier 2)`);
    assert.equal(itemResult.itemId, 'seeded-item-new', `${scenario.label} (Item Tier 2)`);
  }

  // Name-only Pro+ 5G vs Pro+ (without explicit 5G token) must NOT trigger a false 4G/5G conflict.
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Xiaomi Redmi Note 14 Pro+ 5G 256GB' },
      { name: 'Xiaomi Redmi Note 14 Pro+ 256GB' }
    ),
    null
  );
});

test('Review Item 4 & 7b: multi-RAM Xiaomi seeds retract stale RAM fields on existing masters and keep shared Redmi Note 14 Item storage-neutral', () => {
  const multiRamKeys = [
    'xiaomi:redmi-note-14:128gb',
    'xiaomi:redmi-note-15-pro-5g:256gb',
    'xiaomi:redmi-note-15-pro:256gb',
  ] as const;

  for (const key of multiRamKeys) {
    const seed = SEEDS.find(s => s.model_key === key);
    assert.ok(seed, `missing seed ${key}`);
    assert.deepEqual(seed.retract_spec_fields, ['hardware.ram_gb', 'key_specs.ram'], key);

    const existingStaleMaster = {
      ram_gb: 6,
      specifications: {
        category_slug: 'smartphones',
        hardware: {
          chipset: 'Legacy Chipset',
          ram_gb: 6,
          storage_gb: 128,
        },
      },
      key_specs: {
        ram: '6GB',
        storage: '128GB',
      },
    };
    const update = seedMasterSpecUpdate(existingStaleMaster, seed);
    assert.equal(update.ram_gb, null, `${key}: flat ram_gb must be cleared to null`);
    const updatedSpecs = update.specifications as { hardware?: { ram_gb?: unknown } };
    const updatedKeySpecs = update.key_specs as { ram?: unknown };
    assert.equal(updatedSpecs.hardware?.ram_gb, undefined, `${key}: hardware.ram_gb must be retracted`);
    assert.equal(updatedKeySpecs.ram, undefined, `${key}: key_specs.ram must be retracted`);
  }

  // Single-RAM 8GB/256GB Redmi Note 14 sibling preserves its 8GB RAM, while shared Item stays storage-neutral.
  const rn14256 = SEEDS.find(s => s.model_key === 'xiaomi:redmi-note-14:256gb');
  assert.ok(rn14256);
  assert.equal(rn14256.ram_gb, 8);
  assert.equal(rn14256.specifications.hardware?.ram_gb, 8);
  assert.equal(rn14256.key_specs.ram, '8GB LPDDR4X');

  const sharedRn14Item = flagshipSeedsByItem().find(item => item.itemKey === 'xiaomi:redmi-note-14');
  assert.ok(sharedRn14Item, 'missing shared Item xiaomi:redmi-note-14');
  assert.doesNotMatch(sharedRn14Item.description, /bản\s+128GB/i);
  assert.match(sharedRn14Item.specifications.availability?.status ?? '', /256GB/);
  assert.match(sharedRn14Item.specifications.hardware?.gpu ?? '', /256GB/);
  assert.equal(sharedRn14Item.specifications.hardware?.ram_gb, undefined);
  assert.equal(sharedRn14Item.specifications.hardware?.storage_gb, undefined);
});

test('Review Item 5: Windows laptop CPU vendor stop words, Ryzen/Core token rejection, separator ordering, spaced + memory pairs, and symmetric Acer SKUs', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    // 5a: CPU vendor stop words (Intel, AMD, Core5, Ryzen5, Ultra7)
    [
      'Laptop Gaming Lenovo LOQ 15IRH11E Intel Core 5 205H/8GB/512GB (83Y9003VVN)',
      'lenovo:loq-15irh11e-83y9003vvn:512gb',
    ],
    [
      'Laptop Lenovo LOQ 15ARP9 AMD Ryzen 5 7235HS/12GB/512GB (83JC007HVN)',
      'lenovo:loq-15arp9-83jc007hvn:512gb',
    ],
    [
      'Laptop Lenovo LOQ 15ARP9 Ryzen5-7235HS/12GB/512GB (83JC007HVN)',
      'lenovo:loq-15arp9-83jc007hvn:512gb',
    ],
    [
      'Laptop Lenovo LOQ 15IRH11E Corei5-13450HX/8GB/512GB (83Y9003VVN)',
      'lenovo:loq-15irh11e-83y9003vvn:512gb',
    ],
    [
      'Laptop Dell Inspiron 15 3530 Intel Core i5-1334U/8GB/512GB (N5I5407W1)',
      'dell:inspiron-15-3530-n5i5407w1:512gb',
    ],
    // 5b: Standalone " - " separator before SKU when preceded by OLED or "Vivobook S 14"
    [
      'Laptop ASUS Zenbook 14 OLED - UX3405CA-PZ188WS 32GB/1TB',
      'asus:zenbook-14-ux3405ca-pz188ws:1024gb',
    ],
    [
      'Laptop ASUS Vivobook S 14 - S3407VA-LY147W 16GB/512GB',
      'asus:vivobook-s14-s3407va-ly147w:512gb',
    ],
    [
      'Laptop ASUS Vivobook S 14 OLED - S3407VA-LY147W 16GB/512GB',
      'asus:vivobook-s14-s3407va-ly147w:512gb',
    ],
    // 5c: Spaced " + " RAM + storage pairs before parenthesized or trailing factory SKUs
    [
      'Laptop Dell Inspiron 15 3530 8GB + 512GB (N5I5407W1)',
      'dell:inspiron-15-3530-n5i5407w1:512gb',
    ],
    [
      'Laptop Gaming Lenovo LOQ 15IRH11E 8GB + 512GB (83Y9003VVN)',
      'lenovo:loq-15irh11e-83y9003vvn:512gb',
    ],
    [
      'Laptop ASUS Vivobook S14 16GB + 512GB S3407VA-LY147W',
      'asus:vivobook-s14-s3407va-ly147w:512gb',
    ],
    // 5d: Symmetric Acer 3-segment SKU separators
    [
      'Laptop Acer Aspire 7 A715-59G - 53RH 16GB/512GB',
      'acer:aspire-7-a715-59g-53rh:512gb',
    ],
    [
      'Acer Aspire 7 A715-59G 53RH 16GB/512GB',
      'acer:aspire-7-a715-59g-53rh:512gb',
    ],
    [
      'Acer Aspire 7 A715 - 59G - 53RH 16GB/512GB',
      'acer:aspire-7-a715-59g-53rh:512gb',
    ],
    [
      'Laptop MSI Modern 15 B12MO - 628VN 16GB/512GB',
      'msi:modern-15-b12mo-628vn:512gb',
    ],
    [
      'Xiaomi Redmi Note 14 5 G 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
  ];

  for (const [title, expectedKey] of cases) {
    assert.equal(normalize(title).model_key, expectedKey, title);
  }

  for (const cpuToken of [
    'Ryzen5-7235HS',
    'Core5-205H',
    'Corei5-13450HX',
    'Ultra7-258V',
    'i5-13450HX',
    'R5-7235HS',
  ]) {
    assert.equal(namesLaptopSkuCode(cpuToken), false, cpuToken);
  }
});

test('Review Item 6: AirPods 4 MXP63/MXP93 part-number precedence, call-noise isolation, and longer Vietnamese ANC negations', () => {
  for (const baseTitle of [
    'Tai nghe Apple AirPods 4 MXP63VN/A hỗ trợ chống ồn đàm thoại',
    'Tai nghe Apple AirPods 4 hỗ trợ chống ồn đàm thoại',
    'Tai nghe Apple AirPods 4 chống ồn cuộc gọi chính hãng',
    'Apple AirPods 4 MXP63ZP/A (không có tính năng chống ồn)',
    'Tai nghe Apple AirPods 4 không có tính năng chống ồn',
    'Tai nghe Apple AirPods 4 không có chế độ chống ồn',
    'Tai nghe Apple AirPods 4 không có chống ồn',
    'Tai nghe Apple AirPods 4 không ANC Chính hãng',
    'Tai nghe Apple AirPods 4 khong co chong on',
    'Tai nghe Apple AirPods 4 khong anc',
  ]) {
    assert.equal(normalize(baseTitle).model_key, 'apple:airpods-4:unknown', baseTitle);
  }

  for (const ancTitle of [
    'Tai nghe Apple AirPods 4 MXP93VN',
    'Tai nghe Apple AirPods 4 MXP93ZP',
    'Apple AirPods 4 MXP93VN/A (khác bản không chống ồn)',
    'Tai nghe Apple AirPods 4 chống ồn chủ động và chống ồn đàm thoại',
  ]) {
    assert.equal(normalize(ancTitle).model_key, 'apple:airpods-4-anc:unknown', ancTitle);
  }
});

test('Follow-up Fix 1: AirPods 4 ANC Apple Vietnam synonyms and comparison clause exclusions', () => {
  for (const ancTitle of [
    'Tai nghe Apple AirPods 4 Chủ động khử tiếng ồn',
    'AirPods 4 với Chủ động khử tiếng ồn Chính hãng',
    'Tai nghe Apple AirPods 4 Khử tiếng ồn chủ động',
    'Tai nghe Apple AirPods 4 Chủ động khử ồn',
    'Tai nghe Apple AirPods 4 Khử ồn chủ động',
    'Tai nghe Apple AirPods 4 chu dong khu tieng on',
    'Tai nghe Apple AirPods 4 khu tieng on chu dong',
    'Tai nghe Apple AirPods 4 Chủ động khử tiếng ồn và khử tiếng ồn đàm thoại',
    'Tai nghe Apple AirPods 4 Chủ động khử tiếng ồn và chống tiếng ồn đàm thoại',
    'Apple AirPods 4 ANC (khác với bản thường)',
    'Apple AirPods 4 ANC (khác bản thường)',
    'Apple AirPods 4 ANC (khác bản không chống ồn)',
    'Tai nghe Apple AirPods 4 Chủ động khử tiếng ồn (khác với bản thường)',
    'Tai nghe Apple AirPods 4 không có tính năng chủ động khử tiếng ồn MXP93VN/A',
  ]) {
    assert.equal(isAirpods4AncTitle(ancTitle), true, `isAirpods4AncTitle(${ancTitle})`);
    assert.equal(normalize(ancTitle).model_key, 'apple:airpods-4-anc:unknown', ancTitle);
  }

  for (const baseTitle of [
    'Tai nghe Apple AirPods 4 Chủ động khử tiếng ồn MXP63VN/A',
    'Tai nghe Apple AirPods 4 không có tính năng chủ động khử tiếng ồn',
    'Tai nghe Apple AirPods 4 không chủ động khử tiếng ồn',
    'Tai nghe Apple AirPods 4 không khử tiếng ồn chủ động',
    'Tai nghe Apple AirPods 4 khong co tinh nang chu dong khu tieng on',
    'Tai nghe Apple AirPods 4 không chống ồn',
    'Tai nghe Apple AirPods 4 hỗ trợ khử tiếng ồn đàm thoại',
    'Tai nghe Apple AirPods 4 chống ồn đàm thoại',
    'Apple AirPods 4 chống tiếng ồn đàm thoại',
    'Apple AirPods 4 chong tieng on dam thoai',
    'Apple AirPods 4 chống tiếng ồn khi gọi điện',
    'Apple AirPods 4 lọc tiếng ồn mic',
    'Apple AirPods 4 (khác với bản chống ồn)',
    'Apple AirPods 4 (khác bản chống ồn)',
    'Apple AirPods 4 (khác với bản ANC)',
    'Apple AirPods 4 (khác bản ANC)',
    'Apple AirPods 4 (khác với bản chủ động khử tiếng ồn)',
    'Apple AirPods 4 - khác với bản chống ồn',
    'Tặng bao case chống ồn - Tai nghe Apple AirPods 4',
  ]) {
    assert.equal(isAirpods4AncTitle(baseTitle), false, `isAirpods4AncTitle(${baseTitle})`);
    assert.equal(normalize(baseTitle).model_key, 'apple:airpods-4:unknown', baseTitle);
  }
});

test('Follow-up Fix 2: Glued AirPods 4 and AirPods 4 ANC spellings without regressing other AirPods lines', () => {
  for (const gluedBase of [
    'Apple AirPods4',
    'Apple AirPod4',
    'Tai nghe Apple AirPods4 Chính hãng',
    'Apple AirPods4 (khác với bản ANC)',
    'Apple AirPods 4 Non-ANC',
  ]) {
    const normalized = normalize(gluedBase);
    assert.equal(detectCategorySlug(gluedBase), 'earbuds', `category(${gluedBase})`);
    assert.equal(normalized.category_slug, 'earbuds', `normalized.category_slug(${gluedBase})`);
    assert.equal(normalized.model_key, 'apple:airpods-4:unknown', gluedBase);
  }

  for (const gluedAnc of [
    'Apple Airpods4ANC',
    'Apple AirPods 4ANC',
    'Apple AirPod4ANC',
    'Apple AirPod 4ANC',
    'Apple Airpods4-ANC',
    'Apple Airpods4ANC (khác với bản thường)',
  ]) {
    const normalized = normalize(gluedAnc);
    assert.equal(detectCategorySlug(gluedAnc), 'earbuds', `category(${gluedAnc})`);
    assert.equal(normalized.category_slug, 'earbuds', `normalized.category_slug(${gluedAnc})`);
    assert.equal(isAirpods4AncTitle(gluedAnc), true, `isAirpods4AncTitle(${gluedAnc})`);
    assert.equal(normalized.model_key, 'apple:airpods-4-anc:unknown', gluedAnc);
  }

  const regressions: ReadonlyArray<readonly [string, string]> = [
    ['Apple AirPods Pro 2', 'apple:airpods-pro-2:unknown'],
    ['Apple AirPods Pro', 'apple:airpods-pro:unknown'],
    ['Apple AirPods Max', 'apple:airpods-max:unknown'],
    ['Apple AirPods 2', 'apple:airpods-2:unknown'],
    ['Apple AirPods 3', 'apple:airpods-3:unknown'],
  ];
  for (const [title, expectedKey] of regressions) {
    assert.equal(normalize(title).model_key, expectedKey, title);
  }

  assert.equal(isAccessoryTitle('Ốp silicon cho Airpods4ANC', 'earbuds'), true);
  assert.equal(isAccessoryTitle('Ốp silicon + Airpod4ANC', 'earbuds'), false);
  assert.notEqual(
    detectFuzzyIdentityConflict(
      { title: 'Apple Airpods4ANC' },
      { name: 'Apple AirPods 4', key: 'apple:airpods-4:unknown' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Apple Airpods4ANC' },
      { name: 'Apple AirPods 4 ANC', key: 'apple:airpods-4-anc:unknown' }
    ),
    null
  );
});

test('Follow-up Fix 3: Preserve (5G, 2 SIM) / (2 SIM, 5G) device specs while stripping SIM 5G promo gifts', () => {
  const fiveGSpecCases: ReadonlyArray<readonly [string, string]> = [
    [
      'Điện thoại Xiaomi Redmi Note 14 (5G, 2 SIM) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (2 SIM, 5G) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (5G / 2 SIM) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (Dual SIM, 5G) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (2 SIM 5G) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (5G, Nano SIM & eSIM) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (eSIM, 5G) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (SIM vật lý, 5G) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (SIM vật lý + eSIM, 5G) 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 15 Pro (5G, 2 SIM) 8GB/256GB',
      'xiaomi:redmi-note-15-pro-5g:256gb',
    ],
    [
      '[Tặng SIM 5G] Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Tặng Sim 5G - Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Kèm SIM 5G - Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Ưu đãi Sim 5G - Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
    [
      'Điện thoại Xiaomi Redmi Note 14 (5G, 2 SIM) 8GB/256GB [Tặng SIM 5G]',
      'xiaomi:redmi-note-14-5g:256gb',
    ],
  ];

  for (const [title, expectedKey] of fiveGSpecCases) {
    assert.equal(hasOwnProduct5gToken(title), true, `hasOwnProduct5gToken(${title})`);
    const normalized = normalize(title);
    assert.equal(normalized.model_key, expectedKey, title);
    assert.equal(normalized.has_5g, true, `has_5g(${title})`);
  }

  for (const fourGPromoTitle of [
    '[Tặng SIM 5G] Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
    '(Tặng SIM 5G) Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [Tặng SIM 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB (Tặng SIM 5G)',
    'Tặng Sim 5G - Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
    'Kèm SIM 5G - Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
    'Ưu đãi Sim 5G - Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
    'Tặng Sim 5G 120GB/tháng - Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB (SIM 5G Data)',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [Sim 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [SIM Viettel 120GB 5G]',
    'Điện thoại Xiaomi Redmi Note 14 256GB [SIM Viettel 120GB 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB (SIM VinaPhone 6GB/ngày 5G)',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [SIM Mobifone Free Data 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [SIM Local 100GB/tháng 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB (SIM Wintel Unlimited 5G)',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [SIM Reddi 1.5GB/ngày 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [SIM FPT 180GB 5G]',
    'Điện thoại Xiaomi Redmi Note 14 8GB/256GB [SIM Miễn phí 120GB 5G]',
    'Điện thoại Xiaomi Redmi Note 14 (2 SIM) 8GB/256GB',
    'Điện thoại Xiaomi Redmi Note 14 (4G, 2 SIM) 8GB/256GB',
  ]) {
    assert.equal(
      hasOwnProduct5gToken(fourGPromoTitle),
      false,
      `hasOwnProduct5gToken(${fourGPromoTitle})`
    );
    const normalized = normalize(fourGPromoTitle);
    assert.equal(normalized.model_key, 'xiaomi:redmi-note-14:256gb', fourGPromoTitle);
    assert.equal(normalized.has_5g, null, `has_5g(${fourGPromoTitle})`);
  }

  assert.notEqual(
    detectFuzzyIdentityConflict(
      { title: 'Điện thoại Xiaomi Redmi Note 14 (5G, 2 SIM) 8GB/256GB' },
      { name: 'Xiaomi Redmi Note 14', key: 'xiaomi:redmi-note-14:256gb' }
    ),
    null
  );

  for (const [accessoryTitle, category] of [
    ['Tặng SIM 5G - Ốp lưng Samsung Galaxy A17 256GB', 'smartphones'],
    ['[Hot] Tặng SIM 5G - Ốp lưng Samsung Galaxy A17 256GB', 'smartphones'],
    ['Kèm SIM Data 5G - Kính cường lực iPhone 16 Pro Max', 'smartphones'],
    ['Tặng SIM 5G - Ốp silicon cho AirPods 4', 'earbuds'],
  ] as const) {
    assert.equal(
      isAccessoryTitle(accessoryTitle, category),
      true,
      `isAccessoryTitle(${accessoryTitle})`
    );
    const normalizedAccessory = normalize(accessoryTitle);
    assert.equal(normalizedAccessory.keyable, false, `keyable(${accessoryTitle})`);
  }

  for (const [phoneTitle, expectedItemKey, expectedModelKey] of [
    [
      'Tặng SIM 5G - Điện thoại Samsung Galaxy A17 256GB',
      'samsung:galaxy-a17',
      'samsung:galaxy-a17:unknown',
    ],
    [
      'Tặng SIM 5G - Điện thoại Samsung Galaxy A17 128GB',
      'samsung:galaxy-a17',
      'samsung:galaxy-a17:128gb',
    ],
    [
      '[Hot] Tặng SIM 5G - Điện thoại Samsung Galaxy A17 128GB',
      'samsung:galaxy-a17',
      'samsung:galaxy-a17:128gb',
    ],
    [
      'Tặng SIM 5G - Sạc nhanh + iPhone 16 Pro Max 256GB',
      'apple:iphone-16-pro-max',
      'apple:iphone-16-pro-max:256gb',
    ],
  ] as const) {
    assert.equal(
      isAccessoryTitle(phoneTitle, 'smartphones'),
      false,
      `isAccessoryTitle(${phoneTitle})`
    );
    const normalizedPhone = normalize(phoneTitle);
    assert.equal(normalizedPhone.keyable, true, `keyable(${phoneTitle})`);
    assert.equal(normalizedPhone.item_key, expectedItemKey, `item_key(${phoneTitle})`);
    assert.equal(normalizedPhone.model_key, expectedModelKey, `model_key(${phoneTitle})`);
  }
  assert.equal(
    isAccessoryTitle('Tặng SIM 5G - Ốp lưng + Samsung Galaxy A17 128GB', 'smartphones'),
    false
  );
});
