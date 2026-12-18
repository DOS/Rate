import test from 'node:test';
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';
import assert from 'node:assert/strict';
import { ProductSpecificationsSchema, KeySpecsSchema } from '@repo/shared-data';
import {
  ProductNormalizer,
  extractTvScreenSizeFromModelCode,
  extractWaveE1CustomFields,
} from '../product-normalizer.js';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import type { ShopeeProduct } from '../types.js';

function baseProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'e1-2061-item-1',
    shopId: 'e1-2061-shop-1',
    url: 'https://shopee.vn/product/1/1',
    title: 'Smart Tivi Samsung 4K 55 inch UA55DU7000',
    priceMin: 11_990_000,
    priceMax: 12_990_000,
    currency: 'VND',
    historicalSold: 12,
    ratingStar: 4.9,
    ratingCount: 5,
    images: ['https://rate.vn/img/tv.png'],
    models: [],
    attributes: [],
    shop: {
      shopId: 'e1-2061-shop-1',
      name: 'Dien May Test',
      isMall: true,
    },
    reviews: [],
    ...overrides,
  };
}

test('extracts real Vietnamese retail appliance titles across all 5 Wave E1 categories while keeping keys unchanged', () => {
  const normalizer = new ProductNormalizer();

  const miniLedTv = normalizer.normalize(
    baseProduct({ title: 'Samsung Mini LED 4K AI Smart TV 55M77H' })
  );
  assert.equal(miniLedTv.category_slug, 'tvs');
  // A size-first Samsung code gets the UA prefix of its line, so `55M77H` is the `UA55M77H`
  // master (DOS/Rate#2277).
  assert.equal(miniLedTv.item_key, 'samsung:ua55m77h');
  assert.equal(miniLedTv.model_key, 'samsung:ua55m77h:unknown');
  assert.equal(miniLedTv.slug, 'samsung-ua55m77h');
  assert.equal(miniLedTv.item_name, 'Samsung UA55M77H');
  assert.equal(miniLedTv.name, 'Samsung UA55M77H');
  assert.equal(miniLedTv.screen_size_inch, 55);
  assert.deepEqual(miniLedTv.key_specs, { screen: '55"' });
  assert.deepEqual(miniLedTv.specifications.display, { size_inch: 55 });
  assert.deepEqual(miniLedTv.specifications.custom_fields, {
    panel_tech: 'Mini LED',
    resolution: '4K',
    screen_size_inch: 55,
  });

  const neoQledTv = normalizer.normalize(
    baseProduct({ title: 'Smart Tivi Neo QLED Samsung AI 4K 65 inch QA65QN70H' })
  );
  assert.equal(neoQledTv.category_slug, 'tvs');
  assert.equal(neoQledTv.item_key, 'samsung:qa65qn70h');
  assert.equal(neoQledTv.model_key, 'samsung:qa65qn70h:unknown');
  assert.equal(neoQledTv.name, 'Samsung QA65QN70H');
  assert.equal(neoQledTv.screen_size_inch, 65);
  assert.deepEqual(neoQledTv.key_specs, { screen: '65"' });
  assert.deepEqual(neoQledTv.specifications.display, { size_inch: 65 });
  assert.deepEqual(neoQledTv.specifications.custom_fields, {
    panel_tech: 'Neo QLED',
    resolution: '4K',
    screen_size_inch: 65,
  });

  const sharpTv = normalizer.normalize(
    baseProduct({ categorySlug: 'tvs', title: 'Sharp 2T-C32BD1X' })
  );
  assert.equal(sharpTv.item_key, 'sharp:2t-c32bd1x');
  assert.equal(sharpTv.model_key, 'sharp:2t-c32bd1x:unknown');
  assert.equal(sharpTv.name, 'Sharp 2T-C32BD1X');
  assert.equal(sharpTv.screen_size_inch, 32);
  assert.deepEqual(sharpTv.key_specs, { screen: '32"' });
  assert.deepEqual(sharpTv.specifications.display, { size_inch: 32 });
  assert.deepEqual(sharpTv.specifications.custom_fields, { screen_size_inch: 32 });

  const sonyTv = normalizer.normalize(
    baseProduct({ categorySlug: 'tvs', title: 'Sony KD-75X85L' })
  );
  assert.equal(sonyTv.item_key, 'sony:kd-75x85l');
  assert.equal(sonyTv.model_key, 'sony:kd-75x85l:unknown');
  assert.equal(sonyTv.name, 'Sony KD-75X85L');
  assert.equal(sonyTv.screen_size_inch, 75);
  assert.deepEqual(sonyTv.key_specs, { screen: '75"' });
  assert.deepEqual(sonyTv.specifications.display, { size_inch: 75 });
  assert.deepEqual(sonyTv.specifications.custom_fields, { screen_size_inch: 75 });

  const samsung43Tv = normalizer.normalize(
    baseProduct({ categorySlug: 'tvs', title: 'Samsung UA43DU7000' })
  );
  assert.equal(samsung43Tv.item_key, 'samsung:ua43du7000');
  assert.equal(samsung43Tv.model_key, 'samsung:ua43du7000:unknown');
  assert.equal(samsung43Tv.name, 'Samsung UA43DU7000');
  assert.equal(samsung43Tv.screen_size_inch, 43);
  assert.deepEqual(samsung43Tv.key_specs, { screen: '43"' });
  assert.deepEqual(samsung43Tv.specifications.display, { size_inch: 43 });
  assert.deepEqual(samsung43Tv.specifications.custom_fields, { screen_size_inch: 43 });

  const lgAc = normalizer.normalize(baseProduct({ title: 'Máy lạnh LG Inverter 1 HP IOC09S1' }));
  assert.equal(lgAc.category_slug, 'air-conditioners');
  assert.equal(lgAc.item_key, 'lg:ioc09s1');
  assert.equal(lgAc.model_key, 'lg:ioc09s1:unknown');
  assert.equal(lgAc.name, 'LG IOC09S1');
  assert.deepEqual(lgAc.specifications.custom_fields, {
    inverter: true,
    hp_rating: 1,
  });

  const samsungFridge = normalizer.normalize(
    baseProduct({
      categorySlug: 'refrigerators',
      title: 'Samsung Inverter 280 lít RB27N4020S9/SV',
    })
  );
  assert.equal(samsungFridge.category_slug, 'refrigerators');
  assert.equal(samsungFridge.item_key, 'samsung:rb27n4020s9-sv');
  assert.equal(samsungFridge.model_key, 'samsung:rb27n4020s9-sv:unknown');
  assert.equal(samsungFridge.name, 'Samsung RB27N4020S9-SV');
  assert.deepEqual(samsungFridge.specifications.custom_fields, {
    inverter: true,
    capacity_liters: 280,
  });

  const panasonicWasher = normalizer.normalize(
    baseProduct({ title: 'Máy Giặt Cửa Trước Panasonic 9 Kg NA-V90FC1WVT' })
  );
  assert.equal(panasonicWasher.category_slug, 'washing-machines');
  assert.equal(panasonicWasher.item_key, 'panasonic:na-v90fc1wvt');
  assert.equal(panasonicWasher.model_key, 'panasonic:na-v90fc1wvt:unknown');
  assert.equal(panasonicWasher.name, 'Panasonic NA-V90FC1WVT');
  assert.deepEqual(panasonicWasher.specifications.custom_fields, {
    drum_type: 'front_load',
    capacity_kg: 9,
  });

  const sharpPurifier = normalizer.normalize(
    baseProduct({ title: 'Máy lọc không khí Sharp FX-S120V-H 72W' })
  );
  assert.equal(sharpPurifier.category_slug, 'air-purifiers');
  assert.equal(sharpPurifier.item_key, 'sharp:fx-s120v-h');
  assert.equal(sharpPurifier.model_key, 'sharp:fx-s120v-h:unknown');
  assert.equal(sharpPurifier.name, 'Sharp FX-S120V-H');
  assert.equal(sharpPurifier.specifications.custom_fields, undefined);

  for (const candidate of [
    miniLedTv,
    neoQledTv,
    sharpTv,
    sonyTv,
    samsung43Tv,
    lgAc,
    samsungFridge,
    panasonicWasher,
    sharpPurifier,
  ]) {
    assert.equal(
      ProductSpecificationsSchema.safeParse(candidate.specifications).success,
      true,
      `specifications schema failed for ${candidate.model_key}`
    );
    assert.equal(
      KeySpecsSchema.safeParse(candidate.key_specs).success,
      true,
      `key_specs schema failed for ${candidate.model_key}`
    );
  }
});

test('TV extraction enforces panel_tech priority, resolution mapping, explicit-first sizing, and negative guards', () => {
  const normalizer = new ProductNormalizer();

  // Panel tech priority & resolution mappings
  const panelCases: Array<[string, string | undefined, string | undefined]> = [
    ['Smart Tivi Neo QLED Samsung 8K 75 inch QA75QN900D', 'Neo QLED', '8K'],
    ['Smart Tivi QLED Samsung 4K 55 inch QA55Q60D', 'QLED', '4K'],
    ['Smart Tivi QD-OLED Samsung 4K 65 inch QA65S95D', 'QD-OLED', '4K'],
    ['Smart Tivi LG OLED evo 4K 55 inch OLED55C4PSA', 'OLED', '4K'],
    ['Google Tivi TCL QD-Mini LED 4K 65 inch 65C855', 'Mini LED', '4K'],
    ['Smart Tivi LG QNED 4K 55 inch 55QNED80SRA', 'QNED', '4K'],
    ['Smart Tivi LG NanoCell 4K 55 inch 55NANO76SQA', 'NanoCell', '4K'],
    ['Smart Tivi Samsung Crystal UHD 50 inch UA50DU8000', 'Crystal UHD', '4K'],
    ['Google Tivi Casper LED FHD 43 inch 43FGK610', 'LED', 'Full HD'],
    ['Smart Tivi Sharp HD 32 inch 2T-C32BD1X', undefined, 'HD'],
    ['Smart Tivi Sony 1080p HDR10 40 inch KDL-40W660E', undefined, 'Full HD'],
    ['Smart Tivi Coocaa 720p 32 inch 32S3U', undefined, 'HD'],
    ['Smart Tivi LG 55OLED', 'OLED', undefined],
  ];

  for (const [title, expectedPanel, expectedRes] of panelCases) {
    const res = normalizer.normalize(baseProduct({ categorySlug: 'tvs', title }));
    assert.equal(res.specifications.custom_fields?.panel_tech, expectedPanel, title);
    assert.equal(res.specifications.custom_fields?.resolution, expectedRes, title);
  }

  // Explicit inch text wins over model code; gift inch is ignored
  const explicitWins = normalizer.normalize(
    baseProduct({
      categorySlug: 'tvs',
      title: 'Smart Tivi Samsung 55" KD-75X85L',
    })
  );
  assert.equal(explicitWins.screen_size_inch, 55);
  assert.equal(explicitWins.specifications.custom_fields?.screen_size_inch, 55);

  const giftIgnored = normalizer.normalize(
    baseProduct({
      categorySlug: 'tvs',
      title: 'Smart Tivi Samsung 55M77H tặng giá treo 32 inch',
    })
  );
  assert.equal(giftIgnored.screen_size_inch, 55);

  // Additional real TV model codes across brands and standard sizes
  const modelCodeCases: Array<[string, number | null]> = [
    ['Smart Tivi LG OLED55C4PSA', 55],
    ['Smart Tivi Panasonic TH-50LX650V', 50],
    ['Smart Tivi Aqua AQT43K800UG', 43],
    ['Google Tivi Xiaomi L32M8-P2SEA', 32],
    ['Smart Tivi TCL 98C755', 98],
    ['Smart Tivi TCL 115X955', 115],
    ['Smart Tivi LG 48C3PSA', 48],
    ['Smart Tivi Sony XR-83A90J', 83],
    ['Smart Tivi TCL 100C755', 100],
    // Negative guards: series tier numbers, invalid sizes, electrical/room units
    ['Smart Tivi Sharp 2T-C99BD1X', null],
    ['Smart Tivi Sony Bravia X85L', null],
    ['Smart Tivi Samsung QN70H', null],
    ['Smart Tivi Samsung S85D', null],
    ['Smart Tivi LG 4K 50Hz 60Hz 100W', null],
    ['Smart Tivi Samsung cho phòng 32m2', null],
  ];

  // Ensure adversarial long TV model tokens run in linear O(n) time without ReDoS.
  assert.equal(extractTvScreenSizeFromModelCode(`K-55A${'1'.repeat(10_000)}!`), null);
  assert.equal(extractTvScreenSizeFromModelCode(`K-55A${'('.repeat(10_000)}!`), null);
  assertLinearTime(
    'TV model code matcher',
    count => {
      const digits = `K-55A${'1'.repeat(count)}!`;
      const parens = `K-55A${'('.repeat(count)}!`;
      return () => {
        extractTvScreenSizeFromModelCode(digits);
        extractTvScreenSizeFromModelCode(parens);
      };
    },
    50_000,
    REDOS_LINEAR_OPTIONS
  );

  for (const [title, expectedSize] of modelCodeCases) {
    assert.equal(extractTvScreenSizeFromModelCode(title), expectedSize, title);
    const normalized = normalizer.normalize(baseProduct({ categorySlug: 'tvs', title }));
    assert.equal(normalized.screen_size_inch, expectedSize, title);
    if (expectedSize === null) {
      assert.equal(normalized.specifications.custom_fields?.screen_size_inch, undefined, title);
      assert.equal(normalized.key_specs.screen, undefined, title);
      assert.equal(normalized.specifications.display?.size_inch, undefined, title);
    } else {
      assert.equal(normalized.specifications.custom_fields?.screen_size_inch, expectedSize, title);
      assert.equal(normalized.key_specs.screen, `${expectedSize}"`, title);
      assert.equal(normalized.specifications.display?.size_inch, expectedSize, title);
    }
  }
});

test('extracts air-conditioners, refrigerators, washing-machines, and air-purifiers structured specs', () => {
  // Air conditioners
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-conditioners',
      'Điều hòa Panasonic 2 chiều Inverter 1.5 HP 12.000 BTU XZ12ZKH-8'
    ),
    {
      inverter: true,
      cooling_ways: 2,
      hp_rating: 1.5,
      btu: 12000,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-conditioners',
      'Máy lạnh Casper 1 chiều Non-Inverter 9000 BTU SC-09FS36'
    ),
    {
      inverter: false,
      cooling_ways: 1,
      btu: 9000,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-conditioners',
      'Máy lạnh Daikin Inverter 2.5 HP 24000 BTU/h FTKY60WVMV'
    ),
    {
      inverter: true,
      hp_rating: 2.5,
      btu: 24000,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-conditioners',
      'Máy lạnh Casper 1 chiều không biến tần 9000 BTU SC-09FS36'
    ),
    {
      inverter: false,
      cooling_ways: 1,
      btu: 9000,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-conditioners',
      'Dieu hoa Funiki khong bien tan 12000 BTU HSC12TMU'
    ),
    {
      inverter: false,
      btu: 12000,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('air-conditioners', 'Máy lạnh Toshiba biến tần 1 HP RAS-H10Z1KCVG'),
    {
      inverter: true,
      hp_rating: 1,
    }
  );

  // Refrigerators
  assert.deepEqual(
    extractWaveE1CustomFields(
      'refrigerators',
      'Tủ lạnh LG Inverter 519 lít Side By Side GR-B256JDS'
    ),
    {
      inverter: true,
      capacity_liters: 519,
      fridge_style: 'side_by_side',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'refrigerators',
      'Tủ lạnh Hitachi Inverter 569 lít French Door R-WB640PGV1'
    ),
    {
      inverter: true,
      capacity_liters: 569,
      fridge_style: 'french_door',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'refrigerators',
      'Tủ lạnh Toshiba Inverter 471 lít Multi Door GR-RF610WE-PGV'
    ),
    {
      inverter: true,
      capacity_liters: 471,
      fridge_style: 'multi_door',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'refrigerators',
      'Tủ lạnh Samsung Inverter 305 lít Ngăn đá dưới RB30N4010BU'
    ),
    {
      inverter: true,
      capacity_liters: 305,
      fridge_style: 'bottom_freezer',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('refrigerators', 'Tủ lạnh Aqua Không Inverter 90 lít Mini AQR-D99FA'),
    {
      inverter: false,
      capacity_liters: 90,
      fridge_style: 'mini',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'refrigerators',
      'Tủ lạnh Sharp Inverter 181L Ngăn đá trên SJ-X198V-DG'
    ),
    {
      inverter: true,
      capacity_liters: 181,
      fridge_style: 'top_freezer',
    }
  );

  // Washing machines
  assert.deepEqual(
    extractWaveE1CustomFields(
      'washing-machines',
      'Máy giặt sấy LG AI DD Inverter 10/6 kg FV1410D4W1'
    ),
    {
      inverter: true,
      drum_type: 'washer_dryer',
      capacity_kg: 10,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('washing-machines', 'Máy giặt cửa trên Toshiba 8,5 kg AW-M905BV'),
    {
      drum_type: 'top_load',
      capacity_kg: 8.5,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('washing-machines', 'Máy giặt Bosch cửa ngang 9 kg WGA142X0VN'),
    {
      drum_type: 'front_load',
      capacity_kg: 9,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('washing-machines', 'May giat Bosch cua ngang 9 kg WGA142X0VN'),
    {
      drum_type: 'front_load',
      capacity_kg: 9,
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('washing-machines', 'Máy giặt mini Xiaomi 3 kg XQB30MJ101'),
    {
      drum_type: 'mini',
      capacity_kg: 3,
    }
  );

  // Air purifiers
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-purifiers',
      'Máy lọc không khí Levoit Core 300S 41m2 CADR 240 m3/h HEPA H13'
    ),
    {
      coverage_m2: 41,
      cadr_m3h: 240,
      hepa_grade: 'H13',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields(
      'air-purifiers',
      'Máy lọc không khí Xiaomi Smart Air Purifier 4 28-48 m² 400m³/giờ True HEPA'
    ),
    {
      coverage_m2: 48,
      cadr_m3h: 400,
      hepa_grade: 'True HEPA',
    }
  );
  assert.deepEqual(
    extractWaveE1CustomFields('air-purifiers', 'Máy lọc không khí Kärcher AF 100 H13 AF100-G2'),
    {
      hepa_grade: 'H13',
    }
  );
  assert.equal(
    extractWaveE1CustomFields('air-purifiers', 'Máy lọc không khí CADR 200 CFM'),
    undefined
  );
  assert.deepEqual(extractWaveE1CustomFields('air-purifiers', 'Máy lọc không khí CADR 320'), {
    cadr_m3h: 320,
  });
  assert.deepEqual(
    extractWaveE1CustomFields('air-purifiers', 'Máy lọc không khí CADR 320 HEPA H13'),
    {
      cadr_m3h: 320,
      hepa_grade: 'H13',
    }
  );
  assert.deepEqual(extractWaveE1CustomFields('air-purifiers', 'Máy lọc không khí CADR 400 m3/h'), {
    cadr_m3h: 400,
  });
});

test('preserves caller-supplied metadata.custom_fields non-destructively and leaves FLAGSHIP_DEVICES_TO_SEED + #2054 untouched', () => {
  const normalizer = new ProductNormalizer();

  // Caller-supplied custom_fields override overlapping extracted keys and preserve new ones;
  // invalid/empty caller values do not clobber valid extracted fields.
  const merged = normalizer.normalize(
    baseProduct({
      title: 'Smart Tivi Neo QLED Samsung AI 4K 65 inch QA65QN70H',
      metadata: {
        custom_fields: {
          panel_tech: 'QD-OLED',
          resolution: '   ',
          refresh_rate_hz: 120,
        },
      },
    })
  );
  assert.deepEqual(merged.specifications.custom_fields, {
    panel_tech: 'QD-OLED',
    resolution: '4K',
    screen_size_inch: 65,
    refresh_rate_hz: 120,
  });
  assert.equal(merged.screen_size_inch, 65);
  assert.deepEqual(merged.key_specs, { screen: '65"' });
  assert.deepEqual(merged.specifications.display, { size_inch: 65 });

  // Caller metadata.custom_fields at MAX_CUSTOM_FIELDS (64) keeps all 64 caller entries
  // without being displaced by extracted Wave E1 fields.
  const fullCallerFields: Record<string, string> = {};
  for (let i = 1; i <= 64; i += 1) {
    fullCallerFields[`caller_key_${i}`] = `val_${i}`;
  }
  const fullCallerCandidate = normalizer.normalize(
    baseProduct({
      title: 'Smart Tivi Neo QLED Samsung AI 4K 65 inch QA65QN70H',
      metadata: {
        custom_fields: fullCallerFields,
      },
    })
  );
  assert.deepEqual(fullCallerCandidate.specifications.custom_fields, fullCallerFields);

  // Non-E1 flagship seeds & #2054 Samsung Galaxy Buds3 / separator cases remain untouched
  assert.ok(FLAGSHIP_DEVICES_TO_SEED.length >= 36);
  const buds3 = normalizer.normalize(
    baseProduct({
      categorySlug: 'earbuds',
      title: 'Tai nghe Bluetooth Samsung Galaxy Buds3 Pro SM-R630NZAACXX',
    })
  );
  assert.equal(buds3.model_key, 'samsung:galaxy-buds3-pro:unknown');
  assert.equal(buds3.specifications.custom_fields, undefined);

  const appleTv = normalizer.normalize(
    baseProduct({
      title: 'Apple TV 4K 64GB - Smart TV Box with Siri Remote',
    })
  );
  assert.notEqual(appleTv.category_slug, 'tvs');
  assert.equal(appleTv.model_key, 'apple:tv-4k:64gb');
  assert.equal(appleTv.specifications.custom_fields, undefined);
});
