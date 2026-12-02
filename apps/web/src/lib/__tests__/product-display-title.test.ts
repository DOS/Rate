import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import {
  formatProductDisplayTitle,
  inferTvInchFromModelCode,
  resolveTvScreenSizeInch,
  withFormattedDisplayName,
  buildLocalizedDisplayNames,
  localizedDealProductName,
} from '../product-display-title';
import {
  toHeroProductSuggestions,
  withScoringSpecs,
  withoutSpecSheet,
} from '../hero-products';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import { NBSP } from '../locale-format';

function runTests() {
  // 1. TV inch model-code fallback & false-positive prevention
  assert.equal(inferTvInchFromModelCode('55M77H'), 55);
  assert.equal(inferTvInchFromModelCode('QA65QN70H'), 65);
  assert.equal(inferTvInchFromModelCode('QA65S90H'), 65);
  assert.equal(inferTvInchFromModelCode('2T-C32BD1X'), 32);
  assert.equal(inferTvInchFromModelCode('UA43DU7000'), 43);
  assert.equal(inferTvInchFromModelCode('KD-75X85L'), 75);
  assert.equal(inferTvInchFromModelCode('OLED55C4PSA'), 55);
  assert.equal(inferTvInchFromModelCode('lg-oled-55-c4'), 55);
  assert.equal(inferTvInchFromModelCode('tcl-115x955-max'), 115);
  assert.equal(inferTvInchFromModelCode('hisense-100u7k'), 100);
  // False-positive guards
  assert.equal(inferTvInchFromModelCode('samsung-60hz-monitor'), null);
  assert.equal(inferTvInchFromModelCode('tv-android-11-50w'), null);
  assert.equal(inferTvInchFromModelCode('samsung-2024-qn90d'), null);
  assert.equal(inferTvInchFromModelCode('lg-ut8000'), null);
  assert.equal(inferTvInchFromModelCode('iphone-16-pro-max'), null);
  assert.equal(inferTvInchFromModelCode('S95D'), null);

  // 2. TVs across vi/en/cs + live fixtures (QA65QN70H, 55M77H, QA65S90H, 2T-C32BD1X)
  const qa65qn70h = {
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    slug: 'samsung-qa65qn70h',
    category_slug: 'tvs',
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Neo QLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(qa65qn70h, 'vi'),
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(qa65qn70h, 'en'),
    'Samsung Neo QLED 4K 65" TV QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(qa65qn70h, 'cs'),
    'Televize Samsung Neo QLED 4K 65" QA65QN70H'
  );

  // 55M77H has missing screen_size_inch column and must infer 55 from model code
  const samsung55m77h = {
    name: 'Samsung 55M77H',
    brand: 'Samsung',
    model: '55M77H',
    slug: 'samsung-55m77h',
    screen_size_inch: null,
    metadata: { category_slug: 'tvs' },
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Mini LED',
        resolution: '4K',
      },
    },
  };
  assert.equal(resolveTvScreenSizeInch(samsung55m77h), 55);
  assert.equal(
    formatProductDisplayTitle(samsung55m77h, 'vi'),
    'Tivi Samsung Mini LED 4K 55 inch 55M77H'
  );
  assert.equal(
    formatProductDisplayTitle(samsung55m77h, 'en'),
    'Samsung Mini LED 4K 55" TV 55M77H'
  );
  assert.equal(
    formatProductDisplayTitle(samsung55m77h, 'cs'),
    'Televize Samsung Mini LED 4K 55" 55M77H'
  );

  const qa65s90h = {
    name: 'Samsung QA65S90H',
    brand: 'Samsung',
    model: 'QA65S90H',
    slug: 'samsung-qa65s90h',
    metadata: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'OLED',
        resolution: '4K',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(qa65s90h, 'vi'),
    'Tivi Samsung OLED 4K 65 inch QA65S90H'
  );

  const sharp32 = {
    name: 'Sharp 2T-C32BD1X',
    brand: 'Sharp',
    model: '2T-C32BD1X',
    slug: 'sharp-2t-c32bd1x',
    specifications: { category_slug: 'tvs' },
  };
  assert.equal(
    formatProductDisplayTitle(sharp32, 'vi'),
    'Tivi Sharp 32 inch 2T-C32BD1X'
  );
  assert.equal(
    formatProductDisplayTitle(sharp32, 'en'),
    'Sharp 32" TV 2T-C32BD1X'
  );
  assert.equal(
    formatProductDisplayTitle(sharp32, 'cs'),
    'Televize Sharp 32" 2T-C32BD1X'
  );

  // TV fallback to specifications.display.size_inch when custom_fields omits it
  const tvDisplayFallback = {
    name: 'Sony KD-75X85L',
    brand: 'Sony',
    model: 'KD-75X85L',
    specifications: {
      category_slug: 'tvs',
      display: { size_inch: 75, resolution: '3840 x 2160' },
    },
  };
  assert.equal(resolveTvScreenSizeInch(tvDisplayFallback), 75);
  assert.equal(
    formatProductDisplayTitle(tvDisplayFallback, 'vi'),
    'Tivi Sony 4K 75 inch KD-75X85L'
  );

  // 3. Air conditioners (IOC09S1, 2-way, BTU fallback)
  const lgAc = {
    name: 'LG IOC09S1',
    brand: 'LG',
    model: 'IOC09S1',
    specifications: {
      category_slug: 'air-conditioners',
      custom_fields: {
        inverter: true,
        hp_rating: 1,
        capacity_btu: 9000,
        two_way: false,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(lgAc, 'vi'),
    'Điều hòa LG Inverter 1 HP IOC09S1'
  );
  assert.equal(
    formatProductDisplayTitle(lgAc, 'en'),
    'LG Inverter 1 HP Air Conditioner IOC09S1'
  );
  assert.equal(
    formatProductDisplayTitle(lgAc, 'cs'),
    'Klimatizace LG Inverter 1 HP IOC09S1'
  );

  const daikin2Way = {
    name: 'Daikin FTKZ35VVMV',
    brand: 'Daikin',
    model: 'FTKZ35VVMV',
    specifications: {
      category_slug: 'air-conditioners',
      custom_fields: {
        inverter: true,
        two_way: true,
        hp_rating: 1.5,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(daikin2Way, 'vi'),
    'Điều hòa Daikin Inverter 2 chiều 1.5 HP FTKZ35VVMV'
  );
  assert.equal(
    formatProductDisplayTitle(daikin2Way, 'en'),
    'Daikin Inverter 2-way 1.5 HP Air Conditioner FTKZ35VVMV'
  );
  assert.equal(
    formatProductDisplayTitle(daikin2Way, 'cs'),
    'Klimatizace Daikin Inverter dvoucestná 1,5 HP FTKZ35VVMV'
  );

  const btuOnlyAc = {
    name: 'Casper SC-09FS33',
    brand: 'Casper',
    model: 'SC-09FS33',
    specifications: {
      category_slug: 'air-conditioners',
      custom_fields: {
        capacity_btu: 9000,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(btuOnlyAc, 'vi'),
    'Điều hòa Casper 9.000 BTU SC-09FS33'
  );
  assert.equal(
    formatProductDisplayTitle(btuOnlyAc, 'en'),
    'Casper 9,000 BTU Air Conditioner SC-09FS33'
  );
  assert.equal(
    formatProductDisplayTitle(btuOnlyAc, 'cs'),
    `Klimatizace Casper 9${NBSP}000 BTU SC-09FS33`
  );

  // 4. Refrigerators (RB27N4020S9-SV + door styles + brand-less name)
  const samsungFridge = {
    name: 'RB27N4020S9-SV',
    brand: 'Samsung',
    model: '',
    specifications: {
      category_slug: 'refrigerators',
      custom_fields: {
        inverter: true,
        capacity_liters: 280,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(samsungFridge, 'vi'),
    'Tủ lạnh Samsung Inverter 280 lít RB27N4020S9-SV'
  );
  assert.equal(
    formatProductDisplayTitle(samsungFridge, 'en'),
    'Samsung Inverter 280L Refrigerator RB27N4020S9-SV'
  );
  assert.equal(
    formatProductDisplayTitle(samsungFridge, 'cs'),
    'Lednice Samsung Inverter 280 l RB27N4020S9-SV'
  );

  const sideBySideFridge = {
    name: 'Samsung RS64R5301B4',
    brand: 'Samsung',
    model: 'RS64R5301B4',
    specifications: {
      category_slug: 'refrigerators',
      custom_fields: {
        inverter: true,
        capacity_liters: 580,
        door_style: 'side_by_side',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(sideBySideFridge, 'vi'),
    'Tủ lạnh Samsung Inverter 580 lít Side by Side RS64R5301B4'
  );
  assert.equal(
    formatProductDisplayTitle(sideBySideFridge, 'en'),
    'Samsung Inverter 580L Side-by-Side Refrigerator RS64R5301B4'
  );
  assert.equal(
    formatProductDisplayTitle(sideBySideFridge, 'cs'),
    'Lednice Samsung Inverter 580 l Side-by-Side RS64R5301B4'
  );

  // 5. Washing machines (NA-V90FC1WVT + top_load + washer_dryer)
  const panasonicWasher = {
    name: 'Panasonic NA-V90FC1WVT',
    brand: 'Panasonic',
    model: 'NA-V90FC1WVT',
    specifications: {
      category_slug: 'washing-machines',
      custom_fields: {
        drum_type: 'front_load',
        capacity_kg: 9,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(panasonicWasher, 'vi'),
    'Máy giặt cửa trước Panasonic 9 kg NA-V90FC1WVT'
  );
  assert.equal(
    formatProductDisplayTitle(panasonicWasher, 'en'),
    'Panasonic 9 kg Front-Load Washing Machine NA-V90FC1WVT'
  );
  assert.equal(
    formatProductDisplayTitle(panasonicWasher, 'cs'),
    'Pračka s předním plněním Panasonic 9 kg NA-V90FC1WVT'
  );

  const washerDryer = {
    name: 'LG FV1410D4P',
    brand: 'LG',
    model: 'FV1410D4P',
    specifications: {
      category_slug: 'washing-machines',
      custom_fields: {
        inverter: true,
        capacity_kg: 10.5,
        washer_dryer: true,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(washerDryer, 'vi'),
    'Máy giặt sấy LG Inverter 10.5 kg FV1410D4P'
  );
  assert.equal(
    formatProductDisplayTitle(washerDryer, 'en'),
    'LG Inverter 10.5 kg Washer-Dryer Washing Machine FV1410D4P'
  );
  assert.equal(
    formatProductDisplayTitle(washerDryer, 'cs'),
    'Pračka se sušičkou LG Inverter 10,5 kg FV1410D4P'
  );

  // 6. Air purifiers (APE9325 + coverage_m2 / room_area_m2)
  const elmichPurifier = {
    name: 'Elmich APE9325',
    brand: 'Elmich',
    model: 'APE9325',
    specifications: {
      category_slug: 'air-purifiers',
    },
  };
  assert.equal(
    formatProductDisplayTitle(elmichPurifier, 'vi'),
    'Máy lọc không khí Elmich APE9325'
  );
  assert.equal(
    formatProductDisplayTitle(elmichPurifier, 'en'),
    'Elmich Air Purifier APE9325'
  );
  assert.equal(
    formatProductDisplayTitle(elmichPurifier, 'cs'),
    'Čistička vzduchu Elmich APE9325'
  );

  const xiaomiPurifier = {
    name: 'Xiaomi AC-M15-SC',
    brand: 'Xiaomi',
    model: 'AC-M15-SC',
    specifications: {
      category_slug: 'air-purifiers',
      custom_fields: {
        room_area_m2: 48,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(xiaomiPurifier, 'vi'),
    'Máy lọc không khí Xiaomi 48 m² AC-M15-SC'
  );
  assert.equal(
    formatProductDisplayTitle(xiaomiPurifier, 'en'),
    'Xiaomi 48 m² Air Purifier AC-M15-SC'
  );
  assert.equal(
    formatProductDisplayTitle(xiaomiPurifier, 'cs'),
    'Čistička vzduchu Xiaomi 48 m² AC-M15-SC'
  );

  // 7. Idempotency & promo word suppression (with and without explicit model)
  const allFixtures = [
    qa65qn70h,
    samsung55m77h,
    qa65s90h,
    sharp32,
    lgAc,
    daikin2Way,
    samsungFridge,
    sideBySideFridge,
    panasonicWasher,
    washerDryer,
    elmichPurifier,
    xiaomiPurifier,
  ];
  for (const fixture of allFixtures) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      const second = formatProductDisplayTitle(
        { ...fixture, name: first },
        locale
      );
      assert.equal(
        second,
        first,
        `idempotent with model (${locale}): ${first}`
      );

      const noModelSecond = formatProductDisplayTitle(
        { ...fixture, model: '', name: first },
        locale
      );
      assert.equal(
        noModelSecond,
        first,
        `idempotent without model (${locale}): ${first}`
      );
    }
  }

  const promoNoisy = {
    name: 'Smart Tivi Samsung AI 4K 55 inch UA55DU7000 Chính hãng Giảm sốc',
    brand: 'Samsung',
    model: '',
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'Smart LED',
        resolution: '4K',
        screen_size_inch: 55,
      },
    },
  };
  const cleanPromoTitle = formatProductDisplayTitle(promoNoisy, 'vi');
  assert.equal(cleanPromoTitle, 'Tivi Samsung LED 4K 55 inch UA55DU7000');
  assert.equal(
    /\b(AI|Smart|Chính hãng|Giảm sốc)\b/i.test(cleanPromoTitle),
    false
  );

  // 8. Unsupported categories (smartphones, tablets, smartwatches, earbuds, non-hardware) pass through unchanged
  for (const [catSlug, rawName] of [
    ['smartphones', 'Apple iPhone 16 Pro Max 256GB'],
    ['tablets', 'iPad Air M2 11 inch'],
    ['smartwatches', 'Apple Watch Series 10'],
    ['earbuds', 'Apple AirPods Pro 2'],
    ['restaurants', 'Pho Thin Bo Ho'],
    ['bank-savings', 'Vietcombank 12M Online'],
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      assert.equal(
        formatProductDisplayTitle(
          { name: rawName, category_slug: catSlug },
          locale
        ),
        rawName
      );
    }
    assert.equal(
      buildLocalizedDisplayNames({ name: rawName, category_slug: catSlug }),
      undefined
    );
  }

  // 9. withFormattedDisplayName keeps slug & model_key untouched
  const masterRow = {
    id: 'm-1',
    slug: 'samsung-55m77h',
    model_key: 'samsung:55m77h:standard',
    name: 'Samsung 55M77H',
    brand: 'Samsung',
    model: '55M77H',
    specifications: {
      category_slug: 'tvs',
      custom_fields: { panel_tech: 'Mini LED', resolution: '4K' },
    },
  } as unknown as MasterProduct;
  const formattedRow = withFormattedDisplayName(masterRow, 'vi');
  assert.equal(formattedRow.slug, 'samsung-55m77h');
  assert.equal(formattedRow.model_key, 'samsung:55m77h:standard');
  assert.equal(formattedRow.name, 'Tivi Samsung Mini LED 4K 55 inch 55M77H');

  // 10. Slimming helpers preserve appliance custom_fields & TV display.size_inch
  const slimAppliance = withoutSpecSheet(masterRow);
  assert.deepEqual(
    (slimAppliance.specifications as Record<string, unknown>).custom_fields,
    { panel_tech: 'Mini LED', resolution: '4K' }
  );
  const scoredAppliance = withScoringSpecs(masterRow);
  assert.deepEqual(
    (scoredAppliance.specifications as Record<string, unknown>).custom_fields,
    { panel_tech: 'Mini LED', resolution: '4K' }
  );
  const heroSuggestions = toHeroProductSuggestions([
    {
      ...masterRow,
      images: [],
      thumbnail: null,
      min_price: 12_000_000,
      merchant_count: 3,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      average_rating: 4.7,
      category_id: 'cat-tvs',
      variant_name: null,
      key_specs: {},
      storage_gb: null,
      metadata: { category_slug: 'tvs' },
    },
  ]);
  assert.deepEqual(
    (heroSuggestions[0]?.specifications as Record<string, unknown>)
      ?.custom_fields,
    { panel_tech: 'Mini LED', resolution: '4K' }
  );

  // 11. localizedDealProductName helper
  const dealNames = buildLocalizedDisplayNames(qa65qn70h);
  assert.equal(
    localizedDealProductName(
      { productName: 'Samsung QA65QN70H', displayNames: dealNames },
      'cs'
    ),
    'Televize Samsung Neo QLED 4K 65" QA65QN70H'
  );
  assert.equal(
    localizedDealProductName({ productName: 'Apple iPhone 16 Pro' }, 'en'),
    'Apple iPhone 16 Pro'
  );

  // 12. #2061 extracted canonical field aliases alongside legacy Wave E1 keys
  const ac2061 = {
    name: 'Daikin FTKY25WMVMV',
    brand: 'Daikin',
    model: 'FTKY25WMVMV',
    specifications: {
      category_slug: 'air-conditioners',
      custom_fields: {
        inverter: true,
        cooling_ways: '2_way',
        btu: 9000,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(ac2061, 'vi'),
    'Điều hòa Daikin Inverter 2 chiều 9.000 BTU FTKY25WMVMV'
  );
  assert.equal(
    formatProductDisplayTitle(ac2061, 'en'),
    'Daikin Inverter 2-way 9,000 BTU Air Conditioner FTKY25WMVMV'
  );

  const fridge2061 = {
    name: 'Toshiba GR-RF610WE',
    brand: 'Toshiba',
    model: 'GR-RF610WE',
    specifications: {
      category_slug: 'refrigerators',
      custom_fields: {
        inverter: true,
        capacity_liters: 511,
        fridge_style: 'multidoor',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(fridge2061, 'vi'),
    'Tủ lạnh Toshiba Inverter 511 lít Multi Door GR-RF610WE'
  );

  const miniWasher2061 = {
    name: 'Xiaomi XQB30MJ101',
    brand: 'Xiaomi',
    model: 'XQB30MJ101',
    specifications: {
      category_slug: 'washing-machines',
      custom_fields: {
        drum_type: 'mini',
        capacity_kg: 3,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(miniWasher2061, 'vi'),
    'Máy giặt mini Xiaomi 3 kg XQB30MJ101'
  );
  assert.equal(
    formatProductDisplayTitle(miniWasher2061, 'en'),
    'Xiaomi 3 kg Mini Washing Machine XQB30MJ101'
  );

  const purifier2061 = {
    name: 'Sharp FP-J40E-W',
    brand: 'Sharp',
    model: 'FP-J40E-W',
    specifications: {
      category_slug: 'air-purifiers',
      custom_fields: {
        coverage_m2: 30,
        hepa_grade: 'HEPA H13',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(purifier2061, 'vi'),
    'Máy lọc không khí Sharp 30 m² FP-J40E-W'
  );

  // custom-fields-display.ts alias compatibility
  const acDisplay2061 = buildCustomFieldDisplayRows(
    { btu: 9000, cooling_ways: 2, inverter: true },
    'air-conditioners',
    'vi'
  );
  assert.deepEqual(
    acDisplay2061.map((r) => [r.key, r.value]),
    [
      ['btu', '9.000 BTU'],
      ['inverter', 'Có'],
      ['cooling_ways', '2 chiều (làm lạnh & sưởi)'],
    ]
  );

  const purifierDisplay2061 = buildCustomFieldDisplayRows(
    { coverage_m2: 30, hepa_grade: ['HEPA H13'] },
    'air-purifiers',
    'en'
  );
  assert.deepEqual(
    purifierDisplay2061.map((r) => [r.key, r.value]),
    [
      ['coverage_m2', '30 m²'],
      ['hepa_grade', 'HEPA H13'],
    ]
  );

  // Unseparated integer BTU in name when model is empty (should not duplicate BTU)
  const unseparatedBtuAc = {
    name: 'Casper 9000 BTU SC-09FS33',
    brand: 'Casper',
    model: null,
    specifications: {
      category_slug: 'air-conditioners',
      custom_fields: {
        btu: 9000,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(unseparatedBtuAc, 'vi'),
    'Điều hòa Casper 9.000 BTU SC-09FS33'
  );
  assert.equal(
    formatProductDisplayTitle(unseparatedBtuAc, 'en'),
    'Casper 9,000 BTU Air Conditioner SC-09FS33'
  );
  assert.equal(
    formatProductDisplayTitle(unseparatedBtuAc, 'cs'),
    'Klimatizace Casper 9\u00a0000 BTU SC-09FS33'
  );

  // 13. #2127 Slimmed TV rows retain specifications.display.resolution across all helpers
  const tvWithDisplayRes = {
    id: 'tv-2127-res',
    slug: 'sony-kd-75x85l',
    model_key: 'sony:kd-75x85l:standard',
    name: 'Sony KD-75X85L',
    brand: 'Sony',
    model: 'KD-75X85L',
    images: [],
    thumbnail: null,
    min_price: 25_000_000,
    merchant_count: 3,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    category_id: 'cat-tvs',
    variant_name: null,
    key_specs: {},
    storage_gb: null,
    metadata: { category_slug: 'tvs' },
    specifications: {
      category_slug: 'tvs',
      display: {
        size_inch: 75,
        resolution: '8K',
        refresh_rate_hz: 120,
      },
    },
  } as unknown as MasterProduct &
    Parameters<typeof toHeroProductSuggestions>[0][number];
  for (const [label, slimmed, expectedDisplay] of [
    [
      'withoutSpecSheet',
      withoutSpecSheet(tvWithDisplayRes),
      { size_inch: 75, resolution: '8K' },
    ],
    [
      'withScoringSpecs',
      withScoringSpecs(tvWithDisplayRes),
      { refresh_rate_hz: 120, size_inch: 75, resolution: '8K' },
    ],
    [
      'toHeroProductSuggestions',
      toHeroProductSuggestions([tvWithDisplayRes])[0]!,
      { size_inch: 75, resolution: '8K' },
    ],
  ] as const) {
    assert.deepEqual(
      (slimmed.specifications as Record<string, unknown>).display,
      expectedDisplay,
      `${label} preserves display.resolution and display.size_inch`
    );
    assert.equal(
      formatProductDisplayTitle(slimmed, 'vi'),
      'Tivi Sony 8K 75 inch KD-75X85L'
    );
    assert.equal(
      formatProductDisplayTitle(slimmed, 'en'),
      'Sony 8K 75" TV KD-75X85L'
    );
    assert.equal(
      formatProductDisplayTitle(slimmed, 'cs'),
      'Televize Sony 8K 75" KD-75X85L'
    );
  }

  // 14. #2127 Bare model + descriptive name fallback across all 5 appliance categories
  const tvNameFallbackBare = {
    name: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    screen_size_inch: 65,
    specifications: { category_slug: 'tvs' },
  };
  assert.equal(
    formatProductDisplayTitle(tvNameFallbackBare, 'vi'),
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(tvNameFallbackBare, 'en'),
    'Samsung Neo QLED 4K 65" TV QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(tvNameFallbackBare, 'cs'),
    'Televize Samsung Neo QLED 4K 65" QA65QN70H'
  );

  // Model prefixed with brand ("Samsung QA65QN70H") must not duplicate brand
  assert.equal(
    formatProductDisplayTitle(
      { ...tvNameFallbackBare, model: 'Samsung QA65QN70H' },
      'vi'
    ),
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );

  // Promo noise stripped while descriptors are extracted cleanly (no Smart/AI/Chính hãng)
  const tvPromoFallback = {
    name: 'Smart Tivi Samsung Neo QLED AI 4K 65 inch QA65QN70H Chính hãng Giảm sốc',
    brand: 'Samsung',
    model: 'QA65QN70H',
    specifications: { category_slug: 'tvs' },
  };
  assert.equal(
    formatProductDisplayTitle(tvPromoFallback, 'vi'),
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle({ ...tvPromoFallback, model: '' }, 'vi'),
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );

  // Crystal UHD without explicit 4K must not invent 4K from "UHD" in Crystal UHD
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tivi Samsung Crystal UHD 55 inch UA55DU7700',
        brand: 'Samsung',
        model: 'UA55DU7700',
        specifications: { category_slug: 'tvs' },
      },
      'vi'
    ),
    'Tivi Samsung Crystal UHD 55 inch UA55DU7700'
  );

  // Empty model + shorter custom_fields.panel_tech ("QLED") must not strand "Neo" from "Neo QLED" in name
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
        brand: 'Samsung',
        model: '',
        specifications: {
          category_slug: 'tvs',
          custom_fields: {
            panel_tech: 'QLED',
            resolution: '4K',
            screen_size_inch: 65,
          },
        },
      },
      'vi'
    ),
    'Tivi Samsung QLED 4K 65 inch QA65QN70H'
  );

  const acNameFallback = {
    name: 'Điều hòa Daikin Inverter 2 chiều 9000 BTU FTKB35YVMV',
    brand: 'Daikin',
    model: 'FTKB35YVMV',
    specifications: { category_slug: 'air-conditioners' },
  };
  assert.equal(
    formatProductDisplayTitle(acNameFallback, 'vi'),
    'Điều hòa Daikin Inverter 2 chiều 9.000 BTU FTKB35YVMV'
  );
  assert.equal(
    formatProductDisplayTitle(acNameFallback, 'en'),
    'Daikin Inverter 2-way 9,000 BTU Air Conditioner FTKB35YVMV'
  );
  assert.equal(
    formatProductDisplayTitle(acNameFallback, 'cs'),
    `Klimatizace Daikin Inverter dvoucestná 9${NBSP}000 BTU FTKB35YVMV`
  );

  // Non-inverter / 1-way negations in name and explicit false custom_fields are respected
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Điều hòa Casper Non-Inverter 1 chiều 9000 BTU SC-09FS33',
        brand: 'Casper',
        model: 'SC-09FS33',
        specifications: { category_slug: 'air-conditioners' },
      },
      'vi'
    ),
    'Điều hòa Casper 9.000 BTU SC-09FS33'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        ...acNameFallback,
        specifications: {
          category_slug: 'air-conditioners',
          custom_fields: { inverter: false, two_way: false, btu: 9000 },
        },
      },
      'vi'
    ),
    'Điều hòa Daikin 9.000 BTU FTKB35YVMV'
  );

  const fridgeNameFallback = {
    name: 'Tủ lạnh Samsung Inverter 580 lít Side by Side RS64R5301B4',
    brand: 'Samsung',
    model: 'RS64R5301B4',
    specifications: { category_slug: 'refrigerators' },
  };
  assert.equal(
    formatProductDisplayTitle(fridgeNameFallback, 'vi'),
    'Tủ lạnh Samsung Inverter 580 lít Side by Side RS64R5301B4'
  );
  assert.equal(
    formatProductDisplayTitle(fridgeNameFallback, 'en'),
    'Samsung Inverter 580L Side-by-Side Refrigerator RS64R5301B4'
  );
  assert.equal(
    formatProductDisplayTitle(fridgeNameFallback, 'cs'),
    'Lednice Samsung Inverter 580 l Side-by-Side RS64R5301B4'
  );

  const washerNameFallback = {
    name: 'Máy giặt cửa trước Panasonic Inverter 9 kg NA-V90FC1WVT',
    brand: 'Panasonic',
    model: 'NA-V90FC1WVT',
    specifications: { category_slug: 'washing-machines' },
  };
  assert.equal(
    formatProductDisplayTitle(washerNameFallback, 'vi'),
    'Máy giặt cửa trước Panasonic Inverter 9 kg NA-V90FC1WVT'
  );
  assert.equal(
    formatProductDisplayTitle(washerNameFallback, 'en'),
    'Panasonic Inverter 9 kg Front-Load Washing Machine NA-V90FC1WVT'
  );
  assert.equal(
    formatProductDisplayTitle(washerNameFallback, 'cs'),
    'Pračka s předním plněním Panasonic Inverter 9 kg NA-V90FC1WVT'
  );

  const washerDryerFallback = {
    name: 'Máy giặt sấy LG Inverter 10.5 kg FV1410D4P',
    brand: 'LG',
    model: 'FV1410D4P',
    specifications: { category_slug: 'washing-machines' },
  };
  assert.equal(
    formatProductDisplayTitle(washerDryerFallback, 'vi'),
    'Máy giặt sấy LG Inverter 10.5 kg FV1410D4P'
  );
  assert.equal(
    formatProductDisplayTitle(washerDryerFallback, 'en'),
    'LG Inverter 10.5 kg Washer-Dryer Washing Machine FV1410D4P'
  );
  assert.equal(
    formatProductDisplayTitle(washerDryerFallback, 'cs'),
    'Pračka se sušičkou LG Inverter 10,5 kg FV1410D4P'
  );

  const purifierNameFallback = {
    name: 'Máy lọc không khí Xiaomi 48 m² AC-M15-SC',
    brand: 'Xiaomi',
    model: 'AC-M15-SC',
    specifications: { category_slug: 'air-purifiers' },
  };
  assert.equal(
    formatProductDisplayTitle(purifierNameFallback, 'vi'),
    'Máy lọc không khí Xiaomi 48 m² AC-M15-SC'
  );
  assert.equal(
    formatProductDisplayTitle(purifierNameFallback, 'en'),
    'Xiaomi 48 m² Air Purifier AC-M15-SC'
  );
  assert.equal(
    formatProductDisplayTitle(purifierNameFallback, 'cs'),
    'Čistička vzduchu Xiaomi 48 m² AC-M15-SC'
  );

  // Idempotency across vi/en/cs for fallback fixtures (with model, without model, and without custom_fields)
  for (const fixture of [
    tvNameFallbackBare,
    acNameFallback,
    fridgeNameFallback,
    washerNameFallback,
    washerDryerFallback,
    purifierNameFallback,
  ]) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      assert.equal(
        formatProductDisplayTitle({ ...fixture, name: first }, locale),
        first,
        `fallback idempotent with model (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          { ...fixture, model: '', name: first },
          locale
        ),
        first,
        `fallback idempotent without model (${locale}): ${first}`
      );
    }
  }

  // Also verify idempotency when custom_fields are stripped from original fixtures after formatting
  for (const fixture of allFixtures) {
    const typed = fixture as {
      brand?: string;
      model?: string;
      specifications?: { category_slug?: string };
      metadata?: { category_slug?: string };
    };
    const categorySlug =
      typed.specifications?.category_slug ?? typed.metadata?.category_slug;
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      const strippedSecond = formatProductDisplayTitle(
        {
          name: first,
          brand: typed.brand,
          model: typed.model,
          category_slug: categorySlug,
        },
        locale
      );
      assert.equal(
        strippedSecond,
        first,
        `idempotent without custom_fields (${locale}): ${first}`
      );
    }
  }

  // 15. #2158 Laptops, monitors, and cameras display title normalization across vi/en/cs
  const macbookM4Bare = {
    name: 'Apple MacBook Pro 14 M4',
    brand: 'Apple',
    model: 'MacBook Pro 14 M4',
    category_slug: 'laptops',
  };
  assert.equal(
    formatProductDisplayTitle(macbookM4Bare, 'vi'),
    'Laptop Apple MacBook Pro 14 M4'
  );
  assert.equal(
    formatProductDisplayTitle(macbookM4Bare, 'en'),
    'Apple MacBook Pro 14 M4'
  );
  assert.equal(
    formatProductDisplayTitle(macbookM4Bare, 'cs'),
    'Notebook Apple MacBook Pro 14 M4'
  );
  assert.deepEqual(buildLocalizedDisplayNames(macbookM4Bare), {
    vi: 'Laptop Apple MacBook Pro 14 M4',
    en: 'Apple MacBook Pro 14 M4',
    cs: 'Notebook Apple MacBook Pro 14 M4',
  });

  const macbookM4ProSpecs = {
    name: 'Apple MacBook Pro 14',
    brand: 'Apple',
    model: 'MacBook Pro 14',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'Apple M4 Pro',
        ram_gb: 16,
        storage_gb: 512,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(macbookM4ProSpecs, 'vi'),
    'Laptop Apple MacBook Pro 14 M4 Pro 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(macbookM4ProSpecs, 'en'),
    'Apple MacBook Pro 14 M4 Pro 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(macbookM4ProSpecs, 'cs'),
    'Notebook Apple MacBook Pro 14 M4 Pro 16GB/512GB'
  );

  const lenovoGamingNoisy = {
    name: 'Laptop Gaming Lenovo LOQ 15IAX9 i5 12450HX 8GB/512GB RTX 4060 8GB Chính hãng Trả góp 0%',
    brand: 'Lenovo',
    model: 'LOQ 15IAX9',
    category_slug: 'laptops',
  };
  assert.equal(
    formatProductDisplayTitle(lenovoGamingNoisy, 'vi'),
    'Laptop Lenovo LOQ 15IAX9 i5 12450HX RTX 4060 8GB 8GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(lenovoGamingNoisy, 'en'),
    'Lenovo LOQ 15IAX9 i5 12450HX RTX 4060 8GB 8GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(lenovoGamingNoisy, 'cs'),
    'Notebook Lenovo LOQ 15IAX9 i5 12450HX RTX 4060 8GB 8GB/512GB'
  );

  const asusZenbookNoisy = {
    name: 'Máy tính xách tay ASUS Zenbook 14 OLED UX3405MA 16GB 1TB Giảm sốc',
    brand: 'ASUS',
    model: 'UX3405MA',
    category_slug: 'laptops',
  };
  assert.equal(
    formatProductDisplayTitle(asusZenbookNoisy, 'vi'),
    'Laptop ASUS Zenbook 14 OLED UX3405MA 16GB/1TB'
  );
  assert.equal(
    formatProductDisplayTitle(asusZenbookNoisy, 'en'),
    'ASUS Zenbook 14 OLED UX3405MA 16GB/1TB'
  );
  assert.equal(
    formatProductDisplayTitle(asusZenbookNoisy, 'cs'),
    'Notebook ASUS Zenbook 14 OLED UX3405MA 16GB/1TB'
  );

  const dellDupBrandInch = {
    name: 'Laptop Dell Dell XPS 13 9340 13.4 inch 16GB/512GB Chính hãng',
    brand: 'Dell',
    model: 'XPS 13 9340',
    category_slug: 'laptops',
  };
  assert.equal(
    formatProductDisplayTitle(dellDupBrandInch, 'vi'),
    'Laptop Dell XPS 13 9340 13.4 inch 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(dellDupBrandInch, 'en'),
    'Dell XPS 13 9340 13.4" 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(dellDupBrandInch, 'cs'),
    'Notebook Dell XPS 13 9340 13,4" 16GB/512GB'
  );

  // Monitors across vi/en/cs + deduplication + spec enrichment
  const dellMonitorNoisy = {
    name: 'Màn hình máy tính Dell Dell UltraSharp U2724D 27" 27 inch 2K QHD IPS IPS 120 Hz Chính hãng',
    brand: 'Dell',
    model: 'U2724D',
    category_slug: 'monitors',
  };
  assert.equal(
    formatProductDisplayTitle(dellMonitorNoisy, 'vi'),
    'Màn hình Dell UltraSharp U2724D 27 inch QHD IPS 120Hz'
  );
  assert.equal(
    formatProductDisplayTitle(dellMonitorNoisy, 'en'),
    'Dell UltraSharp U2724D 27" QHD IPS 120Hz'
  );
  assert.equal(
    formatProductDisplayTitle(dellMonitorNoisy, 'cs'),
    'Monitor Dell UltraSharp U2724D 27" QHD IPS 120Hz'
  );

  const lgOledMonitorSpecs = {
    name: 'LG UltraGear 27GR95QE',
    brand: 'LG',
    model: '27GR95QE',
    specifications: {
      category_slug: 'monitors',
      custom_fields: {
        size_inch: 27,
        panel_type: 'OLED',
        resolution: 'QHD',
        refresh_rate_hz: 240,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(lgOledMonitorSpecs, 'vi'),
    'Màn hình LG UltraGear 27GR95QE 27 inch QHD OLED 240Hz'
  );
  assert.equal(
    formatProductDisplayTitle(lgOledMonitorSpecs, 'en'),
    'LG UltraGear 27GR95QE 27" QHD OLED 240Hz'
  );
  assert.equal(
    formatProductDisplayTitle(lgOledMonitorSpecs, 'cs'),
    'Monitor LG UltraGear 27GR95QE 27" QHD OLED 240Hz'
  );

  const samsungSmartMonitor = {
    name: 'Màn hình Samsung Smart Monitor M8 32 inch 4K UHD',
    brand: 'Samsung',
    model: 'M8',
    category_slug: 'monitors',
  };
  assert.equal(
    formatProductDisplayTitle(samsungSmartMonitor, 'vi'),
    'Màn hình Samsung Smart Monitor M8 32 inch 4K'
  );
  assert.equal(
    formatProductDisplayTitle(samsungSmartMonitor, 'en'),
    'Samsung Smart Monitor M8 32" 4K'
  );
  assert.equal(
    formatProductDisplayTitle(samsungSmartMonitor, 'cs'),
    'Monitor Samsung Smart Monitor M8 32" 4K'
  );

  const fractionalMonitor = {
    name: 'Màn hình ASUS ProArt PA248QV 24.1 inch Full HD IPS 75Hz',
    brand: 'ASUS',
    model: 'PA248QV',
    category_slug: 'monitors',
  };
  assert.equal(
    formatProductDisplayTitle(fractionalMonitor, 'vi'),
    'Màn hình ASUS ProArt PA248QV 24.1 inch Full HD IPS 75Hz'
  );
  assert.equal(
    formatProductDisplayTitle(fractionalMonitor, 'en'),
    'ASUS ProArt PA248QV 24.1" Full HD IPS 75Hz'
  );
  assert.equal(
    formatProductDisplayTitle(fractionalMonitor, 'cs'),
    'Monitor ASUS ProArt PA248QV 24,1" Full HD IPS 75Hz'
  );

  // Cameras across vi/en/cs + Body/Kit normalization
  const sonyBodyNoisy = {
    name: 'Máy ảnh không gương lật Sony Alpha A6700 (Body) Chính hãng Giảm sốc',
    brand: 'Sony',
    model: 'A6700',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(sonyBodyNoisy, 'vi'),
    'Máy ảnh Sony Alpha A6700 Body'
  );
  assert.equal(
    formatProductDisplayTitle(sonyBodyNoisy, 'en'),
    'Sony Alpha A6700 Body'
  );
  assert.equal(
    formatProductDisplayTitle(sonyBodyNoisy, 'cs'),
    'Fotoaparát Sony Alpha A6700 Body'
  );

  const canonKitNoisy = {
    name: 'Máy ảnh Canon EOS 90D Kit 18-135mm IS USM Trả góp 0%',
    brand: 'Canon',
    model: 'EOS 90D',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(canonKitNoisy, 'vi'),
    'Máy ảnh Canon EOS 90D Kit 18-135mm IS USM'
  );
  assert.equal(
    formatProductDisplayTitle(canonKitNoisy, 'en'),
    'Canon EOS 90D Kit 18-135mm IS USM'
  );
  assert.equal(
    formatProductDisplayTitle(canonKitNoisy, 'cs'),
    'Fotoaparát Canon EOS 90D Kit 18-135mm IS USM'
  );

  const nikonLeadingBody = {
    name: 'Body Nikon Z6 II',
    brand: 'Nikon',
    model: 'Z6 II',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(nikonLeadingBody, 'vi'),
    'Máy ảnh Nikon Z6 II Body'
  );
  assert.equal(
    formatProductDisplayTitle(nikonLeadingBody, 'en'),
    'Nikon Z6 II Body'
  );
  assert.equal(
    formatProductDisplayTitle(nikonLeadingBody, 'cs'),
    'Fotoaparát Nikon Z6 II Body'
  );

  const nikonPlusLens = {
    name: 'Máy ảnh Nikon Z6 + 24-70mm Chính hãng',
    brand: 'Nikon',
    model: 'Z6',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(nikonPlusLens, 'vi'),
    'Máy ảnh Nikon Z6 Kit 24-70mm'
  );
  assert.equal(
    formatProductDisplayTitle(nikonPlusLens, 'en'),
    'Nikon Z6 Kit 24-70mm'
  );
  assert.equal(
    formatProductDisplayTitle(nikonPlusLens, 'cs'),
    'Fotoaparát Nikon Z6 Kit 24-70mm'
  );

  // Review regressions: GPU VRAM guard in pairMatch, CPU/GPU vendor+hyphen equivalence, and "+ Kit" / "kèm Kit"
  const asusTufVramGuard = {
    name: 'Laptop Gaming ASUS TUF A15 RTX 4060 8GB 512GB',
    brand: 'ASUS',
    model: 'TUF A15',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        ram_gb: 16,
        storage_gb: 512,
        gpu: 'RTX 4060 8GB',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(asusTufVramGuard, 'vi'),
    'Laptop ASUS TUF A15 RTX 4060 8GB 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(asusTufVramGuard, 'en'),
    'ASUS TUF A15 RTX 4060 8GB 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(asusTufVramGuard, 'cs'),
    'Notebook ASUS TUF A15 RTX 4060 8GB 16GB/512GB'
  );

  const lenovoVramBeforePair = {
    name: 'Laptop Lenovo LOQ RTX 4060 8GB 1TB 16GB/1TB',
    brand: 'Lenovo',
    model: 'LOQ',
    category_slug: 'laptops',
  };
  assert.equal(
    formatProductDisplayTitle(lenovoVramBeforePair, 'vi'),
    'Laptop Lenovo LOQ RTX 4060 8GB 1TB 16GB/1TB'
  );

  const lenovoVendorNorm = {
    name: 'Laptop Lenovo LOQ 15IAX9 i5 12450HX 8GB/512GB RTX 4060 8GB',
    brand: 'Lenovo',
    model: 'LOQ 15IAX9',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'Intel Core i5-12450HX',
        gpu: 'NVIDIA GeForce RTX 4060 8GB',
        ram_gb: 8,
        storage_gb: 512,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(lenovoVendorNorm, 'vi'),
    'Laptop Lenovo LOQ 15IAX9 i5 12450HX RTX 4060 8GB 8GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(lenovoVendorNorm, 'en'),
    'Lenovo LOQ 15IAX9 i5 12450HX RTX 4060 8GB 8GB/512GB'
  );

  const asusCoreUltraNorm = {
    name: 'Laptop ASUS Zenbook 14 OLED UX3405MA Core Ultra 7 155H 16GB/1TB',
    brand: 'ASUS',
    model: 'UX3405MA',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'Intel Core Ultra 7 155H',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(asusCoreUltraNorm, 'vi'),
    'Laptop ASUS Zenbook 14 OLED UX3405MA Core Ultra 7 155H 16GB/1TB'
  );
  assert.equal(
    formatProductDisplayTitle(asusCoreUltraNorm, 'en'),
    'ASUS Zenbook 14 OLED UX3405MA Core Ultra 7 155H 16GB/1TB'
  );

  const canonPlusKit = {
    name: 'Máy ảnh Canon EOS R50 + Kit 18-45mm',
    brand: 'Canon',
    model: 'EOS R50',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(canonPlusKit, 'vi'),
    'Máy ảnh Canon EOS R50 Kit 18-45mm'
  );
  assert.equal(
    formatProductDisplayTitle(canonPlusKit, 'en'),
    'Canon EOS R50 Kit 18-45mm'
  );
  assert.equal(
    formatProductDisplayTitle(canonPlusKit, 'cs'),
    'Fotoaparát Canon EOS R50 Kit 18-45mm'
  );

  const sonyKemKit = {
    name: 'Máy ảnh Sony ZV-E10 kèm Kit 16-50mm Chính hãng',
    brand: 'Sony',
    model: 'ZV-E10',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(sonyKemKit, 'vi'),
    'Máy ảnh Sony ZV-E10 Kit 16-50mm'
  );
  assert.equal(
    formatProductDisplayTitle(sonyKemKit, 'en'),
    'Sony ZV-E10 Kit 16-50mm'
  );
  assert.equal(
    formatProductDisplayTitle(sonyKemKit, 'cs'),
    'Fotoaparát Sony ZV-E10 Kit 16-50mm'
  );

  const asusRogGpuNoVram = {
    name: 'Laptop ASUS ROG Strix G16 RTX 4060 16GB/512GB',
    brand: 'ASUS',
    model: 'ROG Strix G16',
    category_slug: 'laptops',
  };
  assert.equal(
    formatProductDisplayTitle(asusRogGpuNoVram, 'vi'),
    'Laptop ASUS ROG Strix G16 RTX 4060 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(asusRogGpuNoVram, 'en'),
    'ASUS ROG Strix G16 RTX 4060 16GB/512GB'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        ...asusRogGpuNoVram,
        name: 'Laptop ASUS ROG Strix G16 RTX 4060 16GB / 512GB',
      },
      'vi'
    ),
    'Laptop ASUS ROG Strix G16 RTX 4060 16GB/512GB'
  );

  const sonyPlusLens = {
    name: 'Máy ảnh Sony A7 IV + Lens 28-70mm',
    brand: 'Sony',
    model: 'A7 IV',
    category_slug: 'cameras',
  };
  const sonyPlusLensPass1Vi = formatProductDisplayTitle(sonyPlusLens, 'vi');
  assert.equal(sonyPlusLensPass1Vi, 'Máy ảnh Sony A7 IV Kit 28-70mm');
  assert.equal(
    formatProductDisplayTitle(
      { ...sonyPlusLens, name: sonyPlusLensPass1Vi },
      'vi'
    ),
    sonyPlusLensPass1Vi
  );
  assert.equal(
    formatProductDisplayTitle(sonyPlusLens, 'en'),
    'Sony A7 IV Kit 28-70mm'
  );
  assert.equal(
    formatProductDisplayTitle(sonyPlusLens, 'cs'),
    'Fotoaparát Sony A7 IV Kit 28-70mm'
  );

  const sonyPlusOngKinh = {
    name: 'Máy ảnh Sony A7 IV + ống kính 28-70mm',
    brand: 'Sony',
    model: 'A7 IV',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(sonyPlusOngKinh, 'vi'),
    'Máy ảnh Sony A7 IV Kit 28-70mm'
  );
  assert.equal(
    formatProductDisplayTitle(sonyPlusOngKinh, 'en'),
    'Sony A7 IV Kit 28-70mm'
  );

  const canonKemOngKinh = {
    name: 'Máy ảnh Canon EOS R6 II kèm ống kính 24-105mm',
    brand: 'Canon',
    model: 'EOS R6 II',
    category_slug: 'cameras',
  };
  assert.equal(
    formatProductDisplayTitle(canonKemOngKinh, 'vi'),
    'Máy ảnh Canon EOS R6 II Kit 24-105mm'
  );

  // Strict idempotency (same locale, no model, stripped specs, and cross-locale)
  const computingImagingFixtures = [
    macbookM4Bare,
    macbookM4ProSpecs,
    lenovoGamingNoisy,
    asusZenbookNoisy,
    dellDupBrandInch,
    dellMonitorNoisy,
    lgOledMonitorSpecs,
    samsungSmartMonitor,
    fractionalMonitor,
    sonyBodyNoisy,
    canonKitNoisy,
    nikonLeadingBody,
    nikonPlusLens,
    asusTufVramGuard,
    lenovoVramBeforePair,
    lenovoVendorNorm,
    asusCoreUltraNorm,
    canonPlusKit,
    sonyKemKit,
    asusRogGpuNoVram,
    sonyPlusLens,
    sonyPlusOngKinh,
    canonKemOngKinh,
  ];
  for (const fixture of computingImagingFixtures) {
    const typed = fixture as {
      brand?: string;
      model?: string;
      category_slug?: string;
      specifications?: { category_slug?: string };
    };
    const catSlug = typed.category_slug ?? typed.specifications?.category_slug;
    const expectedLocalized = buildLocalizedDisplayNames(fixture);
    if (!expectedLocalized) {
      throw new Error(`Expected buildLocalizedDisplayNames for ${catSlug}`);
    }
    const viTitle: string = expectedLocalized.vi;

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      assert.equal(
        formatProductDisplayTitle({ ...fixture, name: first }, locale),
        first,
        `idempotent with model (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          { ...fixture, model: '', name: first },
          locale
        ),
        first,
        `idempotent without model (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          {
            name: first,
            brand: typed.brand,
            model: typed.model,
            category_slug: catSlug,
          },
          locale
        ),
        first,
        `idempotent without specs (${locale}): ${first}`
      );
      // Cross-locale normalization from formatted vi title produces clean en/cs without Vietnamese prefix
      assert.equal(
        formatProductDisplayTitle(
          {
            name: viTitle,
            brand: typed.brand,
            model: typed.model,
            category_slug: catSlug,
          },
          locale
        ),
        expectedLocalized[locale],
        `cross-locale from vi -> ${locale}: ${viTitle}`
      );
    }
  }

  console.warn('✅ product-display-title suite passed');
}

runTests();
