import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import {
  formatProductDisplayTitle,
  inferTvInchFromModelCode,
  inferTvPanelTechFromModelCode,
  resolveDisplayTitleCategorySlug,
  resolveTvScreenSizeInch,
  withFormattedDisplayName,
  buildLocalizedDisplayNames,
  localizedDealProductName,
  type ProductDisplayTitleInput,
} from '../product-display-title';
import {
  toHeroProductSuggestions,
  withScoringSpecs,
  withoutSpecSheet,
} from '../hero-products';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import { NBSP } from '../locale-format';
import { assertLinearTime } from './timing';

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

  // 8. Unsupported categories (smartphones, places) pass through unchanged
  for (const [catSlug, rawName] of [
    ['smartphones', 'Apple iPhone 16 Pro Max 256GB'],
    ['restaurants', 'Pho Thin Bo Ho'],
    ['hotels', 'JW Marriott Hanoi'],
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

  // Bare consumable & service names without custom_fields remain unchanged while producing localized map
  for (const [catSlug, rawName] of [
    ['supplements', 'Blackmores Fish Oil 1000mg'],
    ['cosmetics', 'La Roche-Posay Anthelios UVMune 400'],
    ['mother-baby', 'Aptamil Profutura 800g'],
    ['bank-savings', 'Vietcombank 12M Online'],
    ['internet-telecom', 'VNPT Home Net 3 250Mbps'],
    ['credit-cards', 'Vietcombank Visa Signature'],
    ['vps-hosting', 'Cloud VPS NVMe 2 vCPU 4GB RAM'],
  ] as const) {
    assert.deepEqual(
      buildLocalizedDisplayNames({ name: rawName, category_slug: catSlug }),
      { vi: rawName, en: rawName, cs: rawName }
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

  // 16. #2183 Tablets, smartwatches, and earbuds display title normalization across vi/en/cs
  const ipadAirNoisy = {
    name: 'Máy tính bảng Apple iPad Air M2 11 inch Wi-Fi 128GB Chính hãng VN/A Trả góp 0%',
    brand: 'Apple',
    model: 'iPad Air M2',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(ipadAirNoisy, 'vi'),
    'Máy tính bảng Apple iPad Air M2 11 inch Wi-Fi 128GB'
  );
  assert.equal(
    formatProductDisplayTitle(ipadAirNoisy, 'en'),
    'Apple iPad Air M2 11" Wi-Fi 128GB'
  );
  assert.equal(
    formatProductDisplayTitle(ipadAirNoisy, 'cs'),
    'Tablet Apple iPad Air M2 11" Wi-Fi 128GB'
  );
  assert.deepEqual(buildLocalizedDisplayNames(ipadAirNoisy), {
    vi: 'Máy tính bảng Apple iPad Air M2 11 inch Wi-Fi 128GB',
    en: 'Apple iPad Air M2 11" Wi-Fi 128GB',
    cs: 'Tablet Apple iPad Air M2 11" Wi-Fi 128GB',
  });

  // Does not strip "iPad" or double "Máy tính bảng" when brand is absent
  const ipadNoBrand = {
    name: 'Máy tính bảng iPad Air M2 11 inch',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(ipadNoBrand, 'vi'),
    'Máy tính bảng iPad Air M2 11 inch'
  );
  assert.equal(formatProductDisplayTitle(ipadNoBrand, 'en'), 'iPad Air M2 11"');
  assert.equal(
    formatProductDisplayTitle(ipadNoBrand, 'cs'),
    'Tablet iPad Air M2 11"'
  );

  const galaxyTabUltra = {
    name: 'Tablet Samsung Galaxy Tab S10 Ultra 14.6 inch 5G 256GB Nguyên seal',
    brand: 'Samsung',
    model: 'Galaxy Tab S10 Ultra',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(galaxyTabUltra, 'vi'),
    'Máy tính bảng Samsung Galaxy Tab S10 Ultra 14.6 inch 5G 256GB'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyTabUltra, 'en'),
    'Samsung Galaxy Tab S10 Ultra 14.6" 5G 256GB'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyTabUltra, 'cs'),
    'Tablet Samsung Galaxy Tab S10 Ultra 14,6" 5G 256GB'
  );

  // 4G tablet must not misparse 4G as 4GB RAM
  const galaxyTabA94G = {
    name: 'Máy tính bảng Samsung Galaxy Tab A9 8.7 inch 4G 64GB Chính hãng',
    brand: 'Samsung',
    model: 'Galaxy Tab A9',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(galaxyTabA94G, 'vi'),
    'Máy tính bảng Samsung Galaxy Tab A9 8.7 inch 4G 64GB'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyTabA94G, 'en'),
    'Samsung Galaxy Tab A9 8.7" 4G 64GB'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyTabA94G, 'cs'),
    'Tablet Samsung Galaxy Tab A9 8,7" 4G 64GB'
  );

  const xiaomiPadPair = {
    name: 'Máy tính bảng Xiaomi Pad 7 11.2 inch 8GB/256GB Full box',
    brand: 'Xiaomi',
    model: 'Pad 7',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(xiaomiPadPair, 'vi'),
    'Máy tính bảng Xiaomi Pad 7 11.2 inch 8GB/256GB'
  );
  assert.equal(
    formatProductDisplayTitle(xiaomiPadPair, 'en'),
    'Xiaomi Pad 7 11.2" 8GB/256GB'
  );
  assert.equal(
    formatProductDisplayTitle(xiaomiPadPair, 'cs'),
    'Tablet Xiaomi Pad 7 11,2" 8GB/256GB'
  );

  // Tablet spec fallback (specifications.display + hardware + cellular + top-level columns)
  const ipadProSpecs = {
    name: 'Apple Apple iPad Pro M4',
    brand: 'Apple',
    model: 'iPad Pro M4',
    ram_gb: 16,
    storage_gb: 1024,
    has_5g: true,
    specifications: {
      category_slug: 'tablets',
      display: { size_inch: 13 },
    },
  };
  assert.equal(
    formatProductDisplayTitle(ipadProSpecs, 'vi'),
    'Máy tính bảng Apple iPad Pro M4 13 inch 5G 16GB/1TB'
  );
  assert.equal(
    formatProductDisplayTitle(ipadProSpecs, 'en'),
    'Apple iPad Pro M4 13" 5G 16GB/1TB'
  );
  assert.equal(
    formatProductDisplayTitle(ipadProSpecs, 'cs'),
    'Tablet Apple iPad Pro M4 13" 5G 16GB/1TB'
  );

  // Explicit Wi-Fi in name overrides master has_5g flag
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Apple iPad Pro M4 11 inch Wi-Fi 256GB',
        brand: 'Apple',
        model: 'iPad Pro M4',
        has_5g: true,
        category_slug: 'tablets',
      },
      'en'
    ),
    'Apple iPad Pro M4 11" Wi-Fi 256GB'
  );

  // Cellular & LTE tablet variants
  const ipadCellular = {
    name: 'Apple iPad Mini 7 8.3 inch Wi-Fi + Cellular 128GB',
    brand: 'Apple',
    model: 'iPad Mini 7',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(ipadCellular, 'en'),
    'Apple iPad Mini 7 8.3" Cellular 128GB'
  );

  const tabFeLte = {
    name: 'Samsung Galaxy Tab S9 FE 10.9 inch LTE 128GB',
    brand: 'Samsung',
    model: 'Galaxy Tab S9 FE',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(tabFeLte, 'vi'),
    'Máy tính bảng Samsung Galaxy Tab S9 FE 10.9 inch LTE 128GB'
  );

  // Smartwatches across vi/en/cs
  const appleWatch10 = {
    name: 'Đồng hồ thông minh Apple Watch Series 10 46mm GPS Chính hãng VN/A',
    brand: 'Apple',
    model: 'Watch Series 10',
    category_slug: 'smartwatches',
  };
  assert.equal(
    formatProductDisplayTitle(appleWatch10, 'vi'),
    'Đồng hồ thông minh Apple Watch Series 10 46mm GPS'
  );
  assert.equal(
    formatProductDisplayTitle(appleWatch10, 'en'),
    'Apple Watch Series 10 46mm GPS'
  );
  assert.equal(
    formatProductDisplayTitle(appleWatch10, 'cs'),
    'Chytré hodinky Apple Watch Series 10 46mm GPS'
  );

  const galaxyWatch7 = {
    name: 'Đồng hồ thông minh Samsung Galaxy Watch7 44 mm LTE Trả góp 0%',
    brand: 'Samsung',
    model: 'Galaxy Watch7',
    category_slug: 'smartwatches',
  };
  assert.equal(
    formatProductDisplayTitle(galaxyWatch7, 'vi'),
    'Đồng hồ thông minh Samsung Galaxy Watch7 44mm LTE'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyWatch7, 'en'),
    'Samsung Galaxy Watch7 44mm LTE'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyWatch7, 'cs'),
    'Chytré hodinky Samsung Galaxy Watch7 44mm LTE'
  );

  const garminForerunner = {
    name: 'Smartwatch Garmin Forerunner 265 46mm Nguyên seal',
    brand: 'Garmin',
    model: 'Forerunner 265',
    category_slug: 'smartwatches',
  };
  assert.equal(
    formatProductDisplayTitle(garminForerunner, 'vi'),
    'Đồng hồ thông minh Garmin Forerunner 265 46mm'
  );
  assert.equal(
    formatProductDisplayTitle(garminForerunner, 'en'),
    'Garmin Forerunner 265 46mm'
  );
  assert.equal(
    formatProductDisplayTitle(garminForerunner, 'cs'),
    'Chytré hodinky Garmin Forerunner 265 46mm'
  );

  const watchUltraTitanium = {
    name: 'Đồng hồ thông minh Apple Watch Ultra 2 49mm GPS + Cellular Vỏ Titan Bảo hành 12 tháng',
    brand: 'Apple',
    model: 'Watch Ultra 2',
    category_slug: 'smartwatches',
  };
  assert.equal(
    formatProductDisplayTitle(watchUltraTitanium, 'vi'),
    'Đồng hồ thông minh Apple Watch Ultra 2 49mm GPS + Cellular Titanium'
  );
  assert.equal(
    formatProductDisplayTitle(watchUltraTitanium, 'en'),
    'Apple Watch Ultra 2 49mm GPS + Cellular Titanium'
  );
  assert.equal(
    formatProductDisplayTitle(watchUltraTitanium, 'cs'),
    'Chytré hodinky Apple Watch Ultra 2 49mm GPS + Cellular Titanium'
  );

  // Strap width 22mm is ignored as case size, while custom_fields.case_size_mm works
  const watchCaseFallback = {
    name: 'Garmin Fenix 8 AMOLED 22mm',
    brand: 'Garmin',
    model: 'Fenix 8 AMOLED 22mm',
    specifications: {
      category_slug: 'smartwatches',
      custom_fields: { case_size_mm: 47 },
    },
  };
  assert.equal(
    formatProductDisplayTitle(watchCaseFallback, 'en'),
    'Garmin Fenix 8 AMOLED 22mm 47mm'
  );

  // Brand "Titan" is preserved and not stripped as material
  const titanBrandWatch = {
    name: 'Đồng hồ thông minh Titan Smart Pro',
    brand: 'Titan',
    model: 'Smart Pro',
    category_slug: 'smartwatches',
  };
  assert.equal(
    formatProductDisplayTitle(titanBrandWatch, 'en'),
    'Titan Smart Pro'
  );

  // Earbuds across vi/en/cs
  const airpodsPro2Noisy = {
    name: 'Tai nghe Bluetooth True Wireless Apple AirPods Pro 2 USB-C Chính hãng VN/A Bảo hành 12 tháng',
    brand: 'Apple',
    model: 'AirPods Pro 2 USB-C',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(airpodsPro2Noisy, 'vi'),
    'Tai nghe Apple AirPods Pro 2 USB-C'
  );
  assert.equal(
    formatProductDisplayTitle(airpodsPro2Noisy, 'en'),
    'Apple AirPods Pro 2 USB-C'
  );
  assert.equal(
    formatProductDisplayTitle(airpodsPro2Noisy, 'cs'),
    'Sluchátka Apple AirPods Pro 2 USB-C'
  );

  const galaxyBuds3Pro = {
    name: 'Tai nghe nhét tai không dây Samsung Galaxy Buds3 Pro ANC Nguyên seal',
    brand: 'Samsung',
    model: 'Galaxy Buds3 Pro',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(galaxyBuds3Pro, 'vi'),
    'Tai nghe Samsung Galaxy Buds3 Pro ANC'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyBuds3Pro, 'en'),
    'Samsung Galaxy Buds3 Pro ANC'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyBuds3Pro, 'cs'),
    'Sluchátka Samsung Galaxy Buds3 Pro ANC'
  );

  const airpods4Anc = {
    name: 'Tai nghe Apple AirPods 4 Chống ồn chủ động (ANC) Trả góp 0%',
    brand: 'Apple',
    model: 'AirPods 4',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(airpods4Anc, 'vi'),
    'Tai nghe Apple AirPods 4 ANC'
  );
  assert.equal(
    formatProductDisplayTitle(airpods4Anc, 'en'),
    'Apple AirPods 4 ANC'
  );
  assert.equal(
    formatProductDisplayTitle(airpods4Anc, 'cs'),
    'Sluchátka Apple AirPods 4 ANC'
  );

  const sonyWfXm5 = {
    name: 'Tai nghe Sony Sony WF-1000XM5 Bluetooth 5.3 Giảm sốc',
    brand: 'Sony',
    model: 'WF-1000XM5',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(sonyWfXm5, 'vi'),
    'Tai nghe Sony WF-1000XM5'
  );
  assert.equal(formatProductDisplayTitle(sonyWfXm5, 'en'), 'Sony WF-1000XM5');
  assert.equal(
    formatProductDisplayTitle(sonyWfXm5, 'cs'),
    'Sluchátka Sony WF-1000XM5'
  );

  // PR #2184 review regressions: trailing "+" on S10+/S9+, "Bluetooth 5.3" prefix,
  // out-of-range 22mm before 41.5mm case size, and orphaned separator pairs
  const galaxyTabS10Plus = {
    name: 'Samsung Galaxy Tab S10+ 12.4 inch 5G 256GB',
    brand: 'Samsung',
    model: 'Galaxy Tab S10+',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(galaxyTabS10Plus, 'vi'),
    'Máy tính bảng Samsung Galaxy Tab S10+ 12.4 inch 5G 256GB'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyTabS10Plus, 'en'),
    'Samsung Galaxy Tab S10+ 12.4" 5G 256GB'
  );
  assert.equal(
    formatProductDisplayTitle(galaxyTabS10Plus, 'cs'),
    'Tablet Samsung Galaxy Tab S10+ 12,4" 5G 256GB'
  );

  const galaxyTabS9Plus = {
    name: 'Máy tính bảng Samsung Galaxy Tab S9+ 12.4 inch Wi-Fi 256GB Chính hãng',
    brand: 'Samsung',
    model: 'Galaxy Tab S9+',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(galaxyTabS9Plus, 'en'),
    'Samsung Galaxy Tab S9+ 12.4" Wi-Fi 256GB'
  );

  const airpodsBt53Prefix = {
    name: 'Tai nghe Bluetooth 5.3 Apple AirPods 4',
    brand: 'Apple',
    model: 'AirPods 4',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(airpodsBt53Prefix, 'vi'),
    'Tai nghe Apple AirPods 4'
  );
  assert.equal(
    formatProductDisplayTitle(airpodsBt53Prefix, 'en'),
    'Apple AirPods 4'
  );
  assert.equal(
    formatProductDisplayTitle(airpodsBt53Prefix, 'cs'),
    'Sluchátka Apple AirPods 4'
  );

  const huaweiWatch22And415 = {
    name: 'Huawei Watch GT 5 Pro Dây 22mm 41.5mm',
    brand: 'Huawei',
    model: 'Watch GT 5 Pro',
    category_slug: 'smartwatches',
  };
  assert.equal(
    formatProductDisplayTitle(huaweiWatch22And415, 'vi'),
    'Đồng hồ thông minh Huawei Watch GT 5 Pro Dây 22mm 41.5mm'
  );
  assert.equal(
    formatProductDisplayTitle(huaweiWatch22And415, 'en'),
    'Huawei Watch GT 5 Pro Dây 22mm 41.5mm'
  );
  assert.equal(
    formatProductDisplayTitle(huaweiWatch22And415, 'cs'),
    'Chytré hodinky Huawei Watch GT 5 Pro Dây 22mm 41,5mm'
  );

  const sonyDashSepPair = {
    name: 'Tai nghe Sony WF-1000XM5 - Bluetooth 5.3 - Black',
    brand: 'Sony',
    model: 'WF-1000XM5',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(sonyDashSepPair, 'vi'),
    'Tai nghe Sony WF-1000XM5 - Black'
  );
  assert.equal(
    formatProductDisplayTitle(sonyDashSepPair, 'en'),
    'Sony WF-1000XM5 - Black'
  );
  assert.equal(
    formatProductDisplayTitle(sonyDashSepPair, 'cs'),
    'Sluchátka Sony WF-1000XM5 - Black'
  );

  const jblCommaSepPair = {
    name: 'Tai nghe JBL Tune Beam 2, True Wireless, Màu đen',
    brand: 'JBL',
    model: 'Tune Beam 2',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(jblCommaSepPair, 'vi'),
    'Tai nghe JBL Tune Beam 2, Màu đen'
  );
  assert.equal(
    formatProductDisplayTitle(jblCommaSepPair, 'en'),
    'JBL Tune Beam 2, Màu đen'
  );
  assert.equal(
    formatProductDisplayTitle(jblCommaSepPair, 'cs'),
    'Sluchátka JBL Tune Beam 2, Màu đen'
  );

  // Mixed consecutive separators (", - ,") and consecutive trailing standalone "+" ("+ +")
  const jblMixedSepPair = {
    name: 'Tai nghe JBL Tune Beam 2, Bluetooth 5.3 - ANC, Black',
    brand: 'JBL',
    model: 'Tune Beam 2',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(jblMixedSepPair, 'vi'),
    'Tai nghe JBL Tune Beam 2, Black ANC'
  );
  assert.equal(
    formatProductDisplayTitle(jblMixedSepPair, 'en'),
    'JBL Tune Beam 2, Black ANC'
  );
  assert.equal(
    formatProductDisplayTitle(jblMixedSepPair, 'cs'),
    'Sluchátka JBL Tune Beam 2, Black ANC'
  );

  const ipadMiniDoublePlus = {
    name: 'iPad mini 7 + Wi-Fi +',
    brand: 'Apple',
    model: 'iPad mini 7',
    category_slug: 'tablets',
  };
  assert.equal(
    formatProductDisplayTitle(ipadMiniDoublePlus, 'vi'),
    'Máy tính bảng Apple iPad mini 7 Wi-Fi'
  );
  assert.equal(
    formatProductDisplayTitle(ipadMiniDoublePlus, 'en'),
    'Apple iPad mini 7 Wi-Fi'
  );
  assert.equal(
    formatProductDisplayTitle(ipadMiniDoublePlus, 'cs'),
    'Tablet Apple iPad mini 7 Wi-Fi'
  );

  // Negated ANC ("No ANC", "không ANC", "non-ANC") must never promote to ANC
  const airpodsNoAnc = {
    name: 'Tai nghe Apple AirPods 4 (No ANC)',
    brand: 'Apple',
    model: 'AirPods 4',
    category_slug: 'earbuds',
  };
  assert.equal(
    formatProductDisplayTitle(airpodsNoAnc, 'en'),
    'Apple AirPods 4 (No ANC)'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tai nghe Apple AirPods 4 không ANC',
        brand: 'Apple',
        model: 'AirPods 4',
        category_slug: 'earbuds',
      },
      'vi'
    ),
    'Tai nghe Apple AirPods 4 không ANC'
  );

  // Top-level unsupported category_slug (smartphones) must not fall through to stale nested specifications.category_slug
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Apple iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        category_slug: 'smartphones',
        specifications: { category_slug: 'tablets' },
      },
      'vi'
    ),
    'Apple iPhone 16 Pro Max 256GB'
  );

  // ReDoS safety guard on pathological repeated separator input (growth ratio, DOS/Rate#3117)
  const formatRepeatedSeparators = (count: number) =>
    formatProductDisplayTitle(
      {
        name: `Tai nghe Sony WF-1000XM5 ${'-\t\t'.repeat(count)}`,
        brand: 'Sony',
        model: 'WF-1000XM5',
        category_slug: 'earbuds',
      },
      'en'
    );
  assert.equal(formatRepeatedSeparators(50), 'Sony WF-1000XM5');
  // The input is only 150 characters, too short to time: grow it far beyond that.
  assertLinearTime(
    'cleanModelRemainder on repeated separators',
    (count) => () => formatRepeatedSeparators(count),
    4_000
  );

  // Strict same-locale & cross-locale idempotency across tablets, smartwatches, earbuds
  const consumerElectronicsFixtures = [
    ipadAirNoisy,
    ipadNoBrand,
    galaxyTabUltra,
    galaxyTabA94G,
    xiaomiPadPair,
    ipadProSpecs,
    ipadCellular,
    tabFeLte,
    appleWatch10,
    galaxyWatch7,
    garminForerunner,
    watchUltraTitanium,
    watchCaseFallback,
    titanBrandWatch,
    airpodsPro2Noisy,
    galaxyBuds3Pro,
    airpods4Anc,
    sonyWfXm5,
    galaxyTabS10Plus,
    galaxyTabS9Plus,
    airpodsBt53Prefix,
    huaweiWatch22And415,
    sonyDashSepPair,
    jblCommaSepPair,
    jblMixedSepPair,
    ipadMiniDoublePlus,
    airpodsNoAnc,
  ];
  for (const fixture of consumerElectronicsFixtures) {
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

      for (const sourceLocale of ['vi', 'en', 'cs'] as const) {
        assert.equal(
          formatProductDisplayTitle(
            {
              name: expectedLocalized[sourceLocale],
              brand: typed.brand,
              model: typed.model,
              category_slug: catSlug,
            },
            locale
          ),
          expectedLocalized[locale],
          `cross-locale ${sourceLocale} -> ${locale}: ${expectedLocalized[sourceLocale]}`
        );
      }
    }
  }

  // 16. Trailing hyphen cleanup in resolveModelSegment & TV panel tech inference (#2508)
  const trailingHyphenFixtures = [
    {
      product: {
        name: 'LG 43UA7350PSB-',
        brand: 'LG',
        model: '43UA7350PSB-',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi LG 43 inch 43UA7350PSB',
        en: 'LG 43" TV 43UA7350PSB',
        cs: 'Televize LG 43" 43UA7350PSB',
      },
    },
    {
      product: {
        name: 'Tivi LG 4K 43 inch 43UA7350PSB-',
        brand: 'LG',
        model: '',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi LG 4K 43 inch 43UA7350PSB',
        en: 'LG 4K 43" TV 43UA7350PSB',
        cs: 'Televize LG 4K 43" 43UA7350PSB',
      },
    },
    {
      product: {
        name: 'Panasonic IFC09M1-',
        brand: 'Panasonic',
        model: 'IFC09M1-',
        category_slug: 'air-conditioners',
      },
      expected: {
        vi: 'Điều hòa Panasonic IFC09M1',
        en: 'Panasonic Air Conditioner IFC09M1',
        cs: 'Klimatizace Panasonic IFC09M1',
      },
    },
    {
      product: {
        name: 'Điều hòa Panasonic Inverter 1 HP IFC09M1-',
        brand: 'Panasonic',
        model: '',
        category_slug: 'air-conditioners',
      },
      expected: {
        vi: 'Điều hòa Panasonic Inverter 1 HP IFC09M1',
        en: 'Panasonic Inverter 1 HP Air Conditioner IFC09M1',
        cs: 'Klimatizace Panasonic Inverter 1 HP IFC09M1',
      },
    },
    {
      product: {
        name: 'Sharp FP-S40V-T-',
        brand: 'Sharp',
        model: 'FP-S40V-T-',
        category_slug: 'air-purifiers',
      },
      expected: {
        vi: 'Máy lọc không khí Sharp FP-S40V-T',
        en: 'Sharp Air Purifier FP-S40V-T',
        cs: 'Čistička vzduchu Sharp FP-S40V-T',
      },
    },
    {
      product: {
        name: 'Máy lọc không khí Sharp FP-S40V-T-',
        brand: 'Sharp',
        model: '',
        category_slug: 'air-purifiers',
      },
      expected: {
        vi: 'Máy lọc không khí Sharp FP-S40V-T',
        en: 'Sharp Air Purifier FP-S40V-T',
        cs: 'Čistička vzduchu Sharp FP-S40V-T',
      },
    },
    {
      product: {
        name: 'Sharp FP-S40V-T',
        brand: 'Sharp',
        model: 'FP-S40V-T',
        category_slug: 'air-purifiers',
      },
      expected: {
        vi: 'Máy lọc không khí Sharp FP-S40V-T',
        en: 'Sharp Air Purifier FP-S40V-T',
        cs: 'Čistička vzduchu Sharp FP-S40V-T',
      },
    },
    {
      product: {
        name: 'Sharp 2T-C32BD1X',
        brand: 'Sharp',
        model: '2T-C32BD1X',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi Sharp 32 inch 2T-C32BD1X',
        en: 'Sharp 32" TV 2T-C32BD1X',
        cs: 'Televize Sharp 32" 2T-C32BD1X',
      },
    },
  ] as const;

  for (const { product, expected } of trailingHyphenFixtures) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      assert.equal(
        formatProductDisplayTitle(product, locale),
        expected[locale],
        `trailing hyphen cleanup (${locale}): ${product.name}`
      );
    }
  }

  // Safe fallback when cleanModelRemainder reduces a non-empty model segment to empty
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sharp +',
        brand: 'Sharp',
        model: '+',
        category_slug: 'air-purifiers',
      },
      'en'
    ),
    'Sharp Air Purifier +'
  );

  // Direct unit checks for inferTvPanelTechFromModelCode
  assert.equal(inferTvPanelTechFromModelCode('65QNED80BSA', 'LG'), 'QNED');
  assert.equal(inferTvPanelTechFromModelCode('65QNED70BSA', 'LG'), 'QNED');
  assert.equal(inferTvPanelTechFromModelCode('OLED55C4PSA', 'LG'), 'OLED');
  assert.equal(inferTvPanelTechFromModelCode('55NANO76SQA', 'LG'), 'NanoCell');
  assert.equal(
    inferTvPanelTechFromModelCode('QA43Q5FAAKXXV', 'Samsung'),
    'QLED'
  );
  assert.equal(inferTvPanelTechFromModelCode('QA43Q5FA', ''), 'QLED');
  assert.equal(inferTvPanelTechFromModelCode('QA55Q60D', 'Samsung'), 'QLED');
  assert.equal(
    inferTvPanelTechFromModelCode('QA65QN70H', 'Samsung'),
    'Neo QLED'
  );
  assert.equal(inferTvPanelTechFromModelCode('QN55QN85D', ''), 'Neo QLED');
  assert.equal(inferTvPanelTechFromModelCode('QA65S90H', 'Samsung'), 'OLED');
  assert.equal(inferTvPanelTechFromModelCode('QA55S95D', ''), 'OLED');
  assert.equal(inferTvPanelTechFromModelCode('QA99QN70H', 'Samsung'), '');
  assert.equal(inferTvPanelTechFromModelCode('QA65QN70H', 'LG'), '');
  assert.equal(inferTvPanelTechFromModelCode('QA55Q60D', 'TCL'), '');
  assert.equal(
    inferTvPanelTechFromModelCode('QA65QN70H', 'unknown'),
    'Neo QLED'
  );
  assert.equal(inferTvPanelTechFromModelCode('2T-C32BD1X', 'Sharp'), '');
  assert.equal(inferTvPanelTechFromModelCode('UA43DU7000', 'Samsung'), '');
  assert.equal(inferTvPanelTechFromModelCode(null, 'Samsung'), '');

  // Embedded TV panel inference across vi, en, and cs (without explicit panel_tech)
  const inferredTvFixtures = [
    {
      product: {
        name: 'LG 65QNED80BSA',
        brand: 'LG',
        model: '65QNED80BSA',
        slug: 'lg-65qned80bsa',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi LG QNED 65 inch 65QNED80BSA',
        en: 'LG QNED 65" TV 65QNED80BSA',
        cs: 'Televize LG QNED 65" 65QNED80BSA',
      },
    },
    {
      product: {
        name: 'LG 65QNED70BSA',
        brand: 'LG',
        model: '65QNED70BSA',
        slug: 'lg-65qned70bsa',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi LG QNED 65 inch 65QNED70BSA',
        en: 'LG QNED 65" TV 65QNED70BSA',
        cs: 'Televize LG QNED 65" 65QNED70BSA',
      },
    },
    {
      product: {
        name: 'LG OLED55C4PSA',
        brand: 'LG',
        model: 'OLED55C4PSA',
        slug: 'lg-oled55c4psa',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi LG OLED 55 inch OLED55C4PSA',
        en: 'LG OLED 55" TV OLED55C4PSA',
        cs: 'Televize LG OLED 55" OLED55C4PSA',
      },
    },
    {
      product: {
        name: 'LG 55NANO76SQA',
        brand: 'LG',
        model: '55NANO76SQA',
        slug: 'lg-55nano76sqa',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi LG NanoCell 55 inch 55NANO76SQA',
        en: 'LG NanoCell 55" TV 55NANO76SQA',
        cs: 'Televize LG NanoCell 55" 55NANO76SQA',
      },
    },
    {
      product: {
        name: 'Samsung QA43Q5FAAKXXV',
        brand: 'Samsung',
        model: 'QA43Q5FAAKXXV',
        slug: 'samsung-qa43q5faakxxv',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi Samsung QLED 43 inch QA43Q5FAAKXXV',
        en: 'Samsung QLED 43" TV QA43Q5FAAKXXV',
        cs: 'Televize Samsung QLED 43" QA43Q5FAAKXXV',
      },
    },
    {
      product: {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        slug: 'samsung-qa65qn70h',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi Samsung Neo QLED 65 inch QA65QN70H',
        en: 'Samsung Neo QLED 65" TV QA65QN70H',
        cs: 'Televize Samsung Neo QLED 65" QA65QN70H',
      },
    },
    {
      product: {
        name: 'Samsung QA65S90H',
        brand: 'Samsung',
        model: 'QA65S90H',
        slug: 'samsung-qa65s90h',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi Samsung OLED 65 inch QA65S90H',
        en: 'Samsung OLED 65" TV QA65S90H',
        cs: 'Televize Samsung OLED 65" QA65S90H',
      },
    },
  ] as const;

  for (const { product, expected } of inferredTvFixtures) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const formatted = formatProductDisplayTitle(product, locale);
      assert.equal(
        formatted,
        expected[locale],
        `inferred TV panel (${locale}): ${product.name}`
      );
      // Idempotent when re-formatted from displayed title
      assert.equal(
        formatProductDisplayTitle({ ...product, name: formatted }, locale),
        formatted,
        `inferred TV panel idempotent (${locale}): ${formatted}`
      );
    }
  }

  // Slug fallback when model and name omit the code, and explicit spec precedence
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tivi LG 55 inch 76SQA',
        brand: 'LG',
        model: '',
        slug: 'lg-55nano76sqa',
        category_slug: 'tvs',
      },
      'en'
    ),
    'LG NanoCell 55" TV 76SQA'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
        specifications: {
          category_slug: 'tvs',
          custom_fields: { panel_tech: 'Mini LED' },
        },
      },
      'en'
    ),
    'Samsung Mini LED 65" TV QA65QN70H'
  );
  // Explicit custom_fields.panel_tech: 'LED' and name token 'LED' are preserved over QA/QN inference
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
        specifications: {
          category_slug: 'tvs',
          custom_fields: { panel_tech: 'LED' },
        },
      },
      'en'
    ),
    'Samsung LED 65" TV QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tivi Samsung LED 65 inch QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
      },
      'vi'
    ),
    'Tivi Samsung LED 65 inch QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tivi Samsung LED 65 inch QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
      },
      'en'
    ),
    'Samsung LED 65" TV QA65QN70H'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tivi Samsung LED 65 inch QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'tvs',
      },
      'cs'
    ),
    'Televize Samsung LED 65" QA65QN70H'
  );

  // Explicit non-Samsung brand with QA/QN model code must not infer Samsung panel tech
  const nonSamsungQaQn = {
    name: 'TCL QA55Q60D',
    brand: 'TCL',
    model: 'QA55Q60D',
    category_slug: 'tvs',
  };
  assert.equal(
    formatProductDisplayTitle(nonSamsungQaQn, 'vi'),
    'Tivi TCL 55 inch QA55Q60D'
  );
  assert.equal(
    formatProductDisplayTitle(nonSamsungQaQn, 'en'),
    'TCL 55" TV QA55Q60D'
  );
  assert.equal(
    formatProductDisplayTitle(nonSamsungQaQn, 'cs'),
    'Televize TCL 55" QA55Q60D'
  );

  // Non-TV categories and non-matching TV codes stay untouched across vi, en, and cs
  const untouchedNonTv = [
    {
      product: {
        name: 'LG 27GR95QE',
        brand: 'LG',
        model: 'OLED27GS95QE',
        category_slug: 'monitors',
      },
      expected: {
        vi: 'Màn hình LG 27GR95QE',
        en: 'LG 27GR95QE',
        cs: 'Monitor LG 27GR95QE',
      },
    },
    {
      product: {
        name: 'Samsung UA43DU7000',
        brand: 'Samsung',
        model: 'UA43DU7000',
        category_slug: 'tvs',
      },
      expected: {
        vi: 'Tivi Samsung 43 inch UA43DU7000',
        en: 'Samsung 43" TV UA43DU7000',
        cs: 'Televize Samsung 43" UA43DU7000',
      },
    },
    {
      product: {
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        category_slug: 'smartphones',
      },
      expected: {
        vi: 'Samsung QA65QN70H',
        en: 'Samsung QA65QN70H',
        cs: 'Samsung QA65QN70H',
      },
    },
  ] as const;

  for (const { product, expected } of untouchedNonTv) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      assert.equal(
        formatProductDisplayTitle(product, locale),
        expected[locale],
        `non-TV / non-matching untouched (${locale}): ${product.name}`
      );
    }
  }

  // 17. Mother & Baby formula display title cleanup (#2522)
  const motherBaby2522Fixtures = [
    {
      product: {
        name: 'Nestlé NAN Sữa bột OPTIPRO PLUS 1 800g/lon với 5HMO Sản Xuất',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '1',
            weight_or_size: '800g',
          },
        },
      },
      expected: {
        vi: 'Sữa bột Nestlé NAN OPTIPRO PLUS 1 với 5HMO Sản Xuất 800g',
        en: 'Nestlé NAN OPTIPRO PLUS 1 5HMO Infant Formula 800g',
        cs: 'Kojenecké mléko Nestlé NAN OPTIPRO PLUS 1 5HMO 800g',
      },
    },
    {
      product: {
        name: 'Friso Sữa Bột Frisolac Gold 3 800g',
        brand: 'Friso',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '3',
            weight_or_size: '800g',
          },
        },
      },
      expected: {
        vi: 'Sữa bột Friso Frisolac Gold 3 800g',
        en: 'Friso Frisolac Gold 3 Infant Formula 800g',
        cs: 'Kojenecké mléko Friso Frisolac Gold 3 800g',
      },
    },
    {
      product: {
        name: 'Nestlé NAN Sữa Optipro Plus số 3 6HMO 1.5kg',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '3',
            weight_or_size: '1500g',
          },
        },
      },
      expected: {
        vi: 'Sữa bột Nestlé NAN Optipro Plus 6HMO Số 3 1500g',
        en: 'Nestlé NAN Optipro Plus 6HMO Infant Formula Stage 3 1500g',
        cs: 'Kojenecké mléko Nestlé NAN Optipro Plus 6HMO Stupeň 3 1500g',
      },
    },
    {
      product: {
        name: 'Nestlé NAN Sữa Optipro Plus số 3 6HMO 1.5kg',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '3',
            weight_or_size: '1.5kg',
          },
        },
      },
      expected: {
        vi: 'Sữa bột Nestlé NAN Optipro Plus 6HMO Số 3 1.5kg',
        en: 'Nestlé NAN Optipro Plus 6HMO Infant Formula Stage 3 1.5kg',
        cs: 'Kojenecké mléko Nestlé NAN Optipro Plus 6HMO Stupeň 3 1,5kg',
      },
    },
    {
      product: {
        name: 'Nestlé NAN Sữa Optipro Plus số 4 6HMO 800g',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '4',
            weight_or_size: '800g',
          },
        },
      },
      expected: {
        vi: 'Sữa bột Nestlé NAN Optipro Plus 6HMO Số 4 800g',
        en: 'Nestlé NAN Optipro Plus 6HMO Infant Formula Stage 4 800g',
        cs: 'Kojenecké mléko Nestlé NAN Optipro Plus 6HMO Stupeň 4 800g',
      },
    },
    {
      product: {
        name: 'Nestlé NAN Sữa bột SUPREMEPRO 1 800g nhập khẩu Đức với 5HMO',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '1',
            weight_or_size: '800g',
          },
        },
      },
      expected: {
        vi: 'Sữa bột Nestlé NAN SUPREMEPRO 1 nhập khẩu Đức với 5HMO 800g',
        en: 'Nestlé NAN SUPREMEPRO 1 5HMO Infant Formula 800g',
        cs: 'Kojenecké mléko Nestlé NAN SUPREMEPRO 1 5HMO 800g',
      },
    },
  ] as const;

  for (const { product, expected } of motherBaby2522Fixtures) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const formatted = formatProductDisplayTitle(product, locale);
      assert.equal(
        formatted,
        expected[locale],
        `mother-baby #2522 (${locale}): ${product.name}`
      );
      assert.equal(
        formatProductDisplayTitle({ ...product, name: formatted }, locale),
        formatted,
        `mother-baby #2522 idempotent (${locale}): ${formatted}`
      );
    }
  }

  // Container suffix stripping across packaging units while preserving unrelated internal slashes
  for (const unit of [
    'lon',
    'hộp',
    'gói',
    'túi',
    'bịch',
    'chai',
    'hũ',
    'tuýp',
    'can',
    'box',
    'pack',
  ]) {
    assert.equal(
      formatProductDisplayTitle(
        {
          name: `Sữa bột Abbott Ensure Gold 850g/${unit} hương vani`,
          brand: 'Abbott',
          category_slug: 'mother-baby',
          specifications: {
            category_slug: 'mother-baby',
            custom_fields: {
              product_type: 'formula_milk',
              weight_or_size: '850g',
            },
          },
        },
        'vi'
      ),
      'Sữa bột Abbott Ensure Gold hương vani 850g'
    );
  }

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sữa bột Abbott Grow Gold 3+ D3/K2 900g / Vị Vani',
        brand: 'Abbott',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            weight_or_size: '900g',
          },
        },
      },
      'vi'
    ),
    'Sữa bột Abbott Grow Gold 3+ D3/K2 / Vị Vani 900g'
  );

  // Equivalent kg <-> g and l <-> ml deduplication (2.5kg <-> 2500g, 1.5L <-> 1500ml)
  for (const [locale, expectedWeight] of [
    ['vi', '2.5kg'],
    ['en', '2.5kg'],
    ['cs', '2,5kg'],
  ] as const) {
    assert.equal(
      formatProductDisplayTitle(
        {
          name: 'Sữa bột Nestlé NAN Optipro Plus 4 2500g',
          brand: 'Nestlé NAN',
          category_slug: 'mother-baby',
          specifications: {
            category_slug: 'mother-baby',
            custom_fields: {
              product_type: 'formula_milk',
              formula_stage: '4',
              weight_or_size: '2.5kg',
            },
          },
        },
        locale
      ),
      locale === 'vi'
        ? `Sữa bột Nestlé NAN Optipro Plus 4 ${expectedWeight}`
        : locale === 'en'
          ? `Nestlé NAN Optipro Plus 4 Infant Formula ${expectedWeight}`
          : `Kojenecké mléko Nestlé NAN Optipro Plus 4 ${expectedWeight}`
    );
  }
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sữa bột Nestlé NAN Optipro Plus 4 2.5kg/túi',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '4',
            weight_or_size: '2500g',
          },
        },
      },
      'vi'
    ),
    'Sữa bột Nestlé NAN Optipro Plus 4 2500g'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sữa pha sẵn Nestlé NAN 1,5L',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'liquid_milk',
            weight_or_size: '1500ml',
          },
        },
      },
      'vi'
    ),
    'Sữa pha sẵn Nestlé NAN 1500ml'
  );

  // Stage detection edge cases: Ensure Gold still gets stage 1; 5HMO/6HMO and age/unit numbers do not
  for (const [locale, expectedTitle] of [
    ['vi', 'Sữa bột Abbott Ensure Gold Số 1 850g'],
    ['en', 'Abbott Ensure Gold Infant Formula Stage 1 850g'],
    ['cs', 'Kojenecké mléko Abbott Ensure Gold Stupeň 1 850g'],
  ] as const) {
    assert.equal(
      formatProductDisplayTitle(
        {
          name: 'Sữa bột Abbott Ensure Gold 850g',
          brand: 'Abbott',
          model: 'Ensure Gold',
          category_slug: 'mother-baby',
          specifications: {
            category_slug: 'mother-baby',
            custom_fields: {
              product_type: 'formula_milk',
              formula_stage: '1',
              weight_or_size: '850g',
            },
          },
        },
        locale
      ),
      expectedTitle
    );
  }

  // 5HMO / 6HMO must not be inferred as stage 5/6 when formula_stage is unset
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Nestlé NAN Sữa bột Optipro Plus 5HMO 6HMO 800g',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            weight_or_size: '800g',
          },
        },
      },
      'vi'
    ),
    'Sữa bột Nestlé NAN Optipro Plus 5HMO 6HMO 800g'
  );

  // Age/unit/qualifier digits (1 tuổi, 1+, 2 trong 1, 1 hộp) must not suppress formula_stage
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sữa bột Abbott Grow 1+ (1 - 3 tuổi) 900g',
        brand: 'Abbott',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '3',
            weight_or_size: '900g',
          },
        },
      },
      'vi'
    ),
    'Sữa bột Abbott Grow 1+ (1 - 3 tuổi) Số 3 900g'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sữa bột Nestlé NAN 1 HMO 800g',
        brand: 'Nestlé NAN',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: '1',
            weight_or_size: '800g',
          },
        },
      },
      'vi'
    ),
    'Sữa bột Nestlé NAN 1 HMO Số 1 800g'
  );

  // Preserve legitimate Vietnamese compound milk qualifiers like "Sữa non"
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sữa non ILDONG 100g',
        brand: 'ILDONG',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            weight_or_size: '100g',
          },
        },
      },
      'vi'
    ),
    'Sữa bột ILDONG Sữa non 100g'
  );

  // 18. Supplements & Cosmetics display title fixes (#2545) and #2522 P2 hardenings
  // 18a. Supplements orphaned container suffix (/hop, /lo, /chai, /goi, /tui) stripped cleanly while preserving D3/K2
  const livespoAmpoules = {
    name: 'Dạng lỏng Livespo Colon 20 ống/hộp',
    brand: 'Livespo',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'liquid',
        serving_size: '20 ống',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(livespoAmpoules), {
    vi: 'Dạng lỏng Livespo Colon 20 ống',
    en: 'Livespo Colon Liquid 20 ampoules',
    cs: 'Tekutá forma Livespo Colon 20 ampulí',
  });

  for (const [rawSuffix, servingSize, enSize, csSize] of [
    ['30 gói/hộp', '30 gói', '30 sachets', '30 sáčků'],
    ['60 viên/lọ', '60 viên', '60 pcs', '60 ks'],
    ['100 viên/chai', '100 viên', '100 pcs', '100 ks'],
    ['30 gói/túi', '30 gói', '30 sachets', '30 sáčků'],
  ] as const) {
    const prod = {
      name: `Viên uống Livespo Navax D3/K2 ${rawSuffix}`,
      brand: 'Livespo',
      category_slug: 'supplements',
      specifications: {
        category_slug: 'supplements',
        custom_fields: {
          serving_size: servingSize,
        },
      },
    };
    assert.deepEqual(buildLocalizedDisplayNames(prod), {
      vi: `Viên uống Livespo Navax D3/K2 ${servingSize}`,
      en: `Livespo Navax D3/K2 ${enSize}`,
      cs: `Livespo Navax D3/K2 ${csSize}`,
    });
  }

  // 18b. Supplements container-prefixed serving_size does not duplicate core count+unit
  const now120 = {
    name: 'Viên nang mềm NOW Vitamin D3 5000 IU 120 Viên',
    brand: 'NOW',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'softgel',
        serving_size: 'Lọ 120 Viên',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(now120), {
    vi: 'Viên nang mềm NOW Vitamin D3 5000 IU 120 Viên',
    en: 'NOW Vitamin D3 5000 IU 120 pcs Softgel',
    cs: 'Měkká tobolka NOW Vitamin D3 5000 IU 120 ks',
  });

  const blackmores90 = {
    name: 'Blackmores Evening Primrose Oil 90 viên',
    brand: 'Blackmores',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'capsule',
        serving_size: 'Chai 90 viên',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(blackmores90), {
    vi: 'Viên nang Blackmores Evening Primrose Oil 90 viên',
    en: 'Blackmores Evening Primrose Oil 90 pcs Capsule',
    cs: 'Kapsle Blackmores Evening Primrose Oil 90 ks',
  });

  const kirkland200 = {
    name: 'Kirkland Signature Fish Oil 200 Viên',
    brand: 'Kirkland Signature',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'softgel',
        serving_size: 'Hộp 200 Viên',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(kirkland200), {
    vi: 'Viên nang mềm Kirkland Signature Fish Oil 200 Viên',
    en: 'Kirkland Signature Fish Oil 200 pcs Softgel',
    cs: 'Měkká tobolka Kirkland Signature Fish Oil 200 ks',
  });

  const bottleOf90 = {
    name: 'NOW Foods Vitamin D3 90 Softgels',
    brand: 'NOW Foods',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'softgel',
        serving_size: 'Bottle of 90',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(bottleOf90), {
    vi: 'Viên nang mềm NOW Foods Vitamin D3 90 Softgels',
    en: 'NOW Foods Vitamin D3 90 Softgels',
    cs: 'Měkká tobolka NOW Foods Vitamin D3 90 Softgels',
  });

  // 18c. Supplements redundant trailing bare count stripped before appending serving_size
  const berocca10 = {
    name: 'Viên sủi Berocca Performance bổ sung vitamin và khoáng chất 10',
    brand: 'Berocca',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'effervescent',
        serving_size: '10 viên',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(berocca10), {
    vi: 'Viên sủi Berocca Performance bổ sung vitamin và khoáng chất 10 viên',
    en: 'Berocca Performance vitamin Effervescent Tablet 10 pcs',
    cs: 'Šumivá tableta Berocca Performance vitamin 10 ks',
  });

  const kudos30 = {
    name: 'Viên uống Kudos Giảm Căng Thẳng 30',
    brand: 'Kudos',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        serving_size: '30 viên',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(kudos30), {
    vi: 'Viên uống Kudos Giảm Căng Thẳng 30 viên',
    en: 'Kudos 30 pcs',
    cs: 'Kudos 30 ks',
  });

  const blackmores50 = {
    name: 'Viên uống Blackmores Multivitamin for men 50',
    brand: 'Blackmores',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'tablet',
        serving_size: '50 viên',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(blackmores50), {
    vi: 'Viên nén Blackmores Multivitamin for men 50 viên',
    en: 'Blackmores Multivitamin for men Tablet 50 pcs',
    cs: 'Tableta Blackmores Multivitamin for men 50 ks',
  });

  // Negative cases for trailing bare count stripping (nutrient/code markers & punctuation)
  for (const [name, brand, servingSize, expectedModel] of [
    ['NOW Vitamin 20-B', 'NOW', '20 viên', 'Vitamin 20-B'],
    ['Blackmores Omega 3', 'Blackmores', '3 viên', 'Omega 3'],
    ['NOW Vitamin B12', 'NOW', '12 viên', 'Vitamin B12'],
    ['NOW CoQ 10', 'NOW', '10 viên', 'CoQ 10'],
    ['Blackmores Vitamin D3 30', 'Blackmores', '30 viên', 'Vitamin D3 30'],
    ['NOW Vitamin K2 10', 'NOW', '10 viên', 'Vitamin K2 10'],
    ['NOW Vitamin C 50', 'NOW', '50 viên', 'Vitamin C 50'],
    ['NOW Vitamin E 50', 'NOW', '50 viên', 'Vitamin E 50'],
    ['NOW Formula - 10', 'NOW', '10 viên', 'Formula - 10'],
    ['NOW Formula / 10', 'NOW', '10 viên', 'Formula / 10'],
    ['NOW Formula + 10', 'NOW', '10 viên', 'Formula + 10'],
  ] as const) {
    assert.equal(
      formatProductDisplayTitle(
        {
          name,
          brand,
          category_slug: 'supplements',
          specifications: {
            category_slug: 'supplements',
            custom_fields: { serving_size: servingSize },
          },
        },
        'vi'
      ),
      `${brand} ${expectedModel} ${servingSize}`
    );
  }

  // 18d. Cosmetics face masks must not be misclassified as sunscreen
  const anTamMask = {
    name: 'An Tâm Khẩu Trang Vải Chống Nắng Tia UV',
    brand: 'An Tâm',
    category_slug: 'cosmetics',
  };
  assert.deepEqual(buildLocalizedDisplayNames(anTamMask), {
    vi: 'An Tâm Khẩu Trang Vải Chống Nắng Tia UV',
    en: 'An Tam UV',
    cs: 'An Tam UV',
  });

  for (const maskPhrase of ['Medical Mask', 'Surgical Mask'] as const) {
    const faceMask = {
      name: `An Tâm ${maskPhrase} Chống Nắng`,
      brand: 'An Tâm',
      category_slug: 'cosmetics',
    };
    assert.deepEqual(buildLocalizedDisplayNames(faceMask), {
      vi: `An Tâm ${maskPhrase} Chống Nắng`,
      en: `An Tam ${maskPhrase}`,
      cs: `An Tam ${maskPhrase}`,
    });
  }

  // 18e. #2522 P2 hardenings: `trong 1` in formula stage + longer unit aliases
  const formulaTrong1 = {
    name: 'Sữa bột Abbott Similac 2 trong 1 800g',
    brand: 'Abbott',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'formula_milk',
        formula_stage: '1',
        weight_or_size: '800g',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(formulaTrong1), {
    vi: 'Sữa bột Abbott Similac 2 trong 1 Số 1 800g',
    en: 'Abbott Similac 2-in-1 Infant Formula Stage 1 800g',
    cs: 'Kojenecké mléko Abbott Similac 2v1 Stupeň 1 800g',
  });

  const formulaLongUnits = {
    name: 'Sữa bột Nestlé NAN Optipro 1.5 litres',
    brand: 'Nestlé NAN',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'liquid_milk',
        weight_or_size: '1.5L',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(formulaLongUnits), {
    vi: 'Sữa pha sẵn Nestlé NAN Optipro 1.5L',
    en: 'Nestlé NAN Optipro Ready-to-Feed Milk 1.5L',
    cs: 'Tekuté kojenecké mléko Nestlé NAN Optipro 1,5L',
  });

  const formulaGramsUnit = {
    name: 'Sữa bột Abbott Ensure Gold 850 grams',
    brand: 'Abbott',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'formula_milk',
        weight_or_size: '850g',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(formulaGramsUnit), {
    vi: 'Sữa bột Abbott Ensure Gold 850g',
    en: 'Abbott Ensure Gold Infant Formula 850g',
    cs: 'Kojenecké mléko Abbott Ensure Gold 850g',
  });

  // Idempotency across vi/en/cs for #2545 fixtures
  for (const fixture of [
    livespoAmpoules,
    now120,
    blackmores90,
    kirkland200,
    bottleOf90,
    berocca10,
    kudos30,
    blackmores50,
    anTamMask,
    formulaTrong1,
    formulaLongUnits,
    formulaGramsUnit,
  ]) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      assert.equal(
        formatProductDisplayTitle({ ...fixture, name: first }, locale),
        first,
        `#2545 idempotent (${locale}): ${first}`
      );
    }
  }

  // 19. Verbose laptop chipset/GPU compaction & unclosed parenthesis fixes (#2551)
  const macbookM4ProLive = {
    name: 'Apple MacBook Pro M4 Pro 14 inch 512GB',
    brand: 'Apple',
    model: 'MacBook Pro M4 Pro',
    category_slug: 'laptops',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'Apple M4 Pro (3 nm)',
        gpu: 'Apple M4 Pro 16-core GPU (273GB/s unified memory bandwidth)',
        ram_gb: 24,
        storage_gb: 512,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(macbookM4ProLive), {
    vi: 'Laptop Apple MacBook Pro M4 Pro 16-core GPU 14 inch 24GB/512GB',
    en: 'Apple MacBook Pro M4 Pro 16-core GPU 14" 24GB/512GB',
    cs: 'Notebook Apple MacBook Pro M4 Pro 16-core GPU 14" 24GB/512GB',
  });

  // Without explicit model field on the same live MacBook M4 Pro record
  assert.deepEqual(
    buildLocalizedDisplayNames({ ...macbookM4ProLive, model: '' }),
    {
      vi: 'Laptop Apple MacBook Pro M4 Pro 16-core GPU 14 inch 24GB/512GB',
      en: 'Apple MacBook Pro M4 Pro 16-core GPU 14" 24GB/512GB',
      cs: 'Notebook Apple MacBook Pro M4 Pro 16-core GPU 14" 24GB/512GB',
    }
  );

  // Chipset absent from model must still deduplicate redundant chip prefix from gpuToken
  const macbookChipNotInModel = {
    name: 'Apple MacBook Pro 14',
    brand: 'Apple',
    model: 'MacBook Pro 14',
    category_slug: 'laptops',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'Apple M4 Pro (3 nm)',
        gpu: 'Apple M4 Pro 16-core GPU (273GB/s unified memory bandwidth)',
        ram_gb: 24,
        storage_gb: 512,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(macbookChipNotInModel), {
    vi: 'Laptop Apple MacBook Pro 14 M4 Pro 16-core GPU 24GB/512GB',
    en: 'Apple MacBook Pro 14 M4 Pro 16-core GPU 24GB/512GB',
    cs: 'Notebook Apple MacBook Pro 14 M4 Pro 16-core GPU 24GB/512GB',
  });

  // M5 Max 32-core GPU deduplication
  const macbookM5MaxLive = {
    name: 'Apple MacBook Pro M5 Max 16 inch 2TB',
    brand: 'Apple',
    model: 'MacBook Pro M5 Max',
    category_slug: 'laptops',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'Apple M5 Max (3 nm)',
        gpu: 'Apple M5 Max 32-core GPU (546GB/s unified memory bandwidth)',
        ram_gb: 64,
        storage_gb: 2048,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(macbookM5MaxLive), {
    vi: 'Laptop Apple MacBook Pro M5 Max 32-core GPU 16 inch 64GB/2TB',
    en: 'Apple MacBook Pro M5 Max 32-core GPU 16" 64GB/2TB',
    cs: 'Notebook Apple MacBook Pro M5 Max 32-core GPU 16" 64GB/2TB',
  });

  // Asus Zenbook S 14: compact Lunar Lake NPU parenthetical, redundant Processor, and Xe2 cores
  const zenbookS14Live = {
    name: 'Asus Zenbook S 14 1TB',
    brand: 'Asus',
    category_slug: 'laptops',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset:
          'Intel Core Ultra 7 Processor 258V (Lunar Lake, 47 TOPS Intel AI Boost NPU)',
        gpu: 'Intel Arc 140V GPU (8 Xe2 cores)',
        ram_gb: 32,
        storage_gb: 1024,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(zenbookS14Live), {
    vi: 'Laptop Asus Zenbook S 14 Intel Core Ultra 7 258V Intel Arc 140V GPU 32GB/1TB',
    en: 'Asus Zenbook S 14 Intel Core Ultra 7 258V Intel Arc 140V GPU 32GB/1TB',
    cs: 'Notebook Asus Zenbook S 14 Intel Core Ultra 7 258V Intel Arc 140V GPU 32GB/1TB',
  });

  // Plain GPU/CPU values and non-matching GPU names (GeForce RTX 4060, Ryzen 7) remain intact
  const plainLaptopHardware = {
    name: 'Asus ROG Strix G16 16 inch',
    brand: 'Asus',
    model: 'ROG Strix G16',
    category_slug: 'laptops',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset: 'AMD Ryzen 7 Processor 7840HS (Zen 4 (Phoenix))',
        gpu: 'NVIDIA GeForce RTX 4060, 8GB',
        ram_gb: 16,
        storage_gb: 512,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(plainLaptopHardware, 'vi'),
    'Laptop Asus ROG Strix G16 AMD Ryzen 7 7840HS NVIDIA GeForce RTX 4060, 8GB 16 inch 16GB/512GB'
  );

  // Long (>120 char) and deeply nested (4-level) parenthetical annotations + ReDoS-safe runtime
  const deepLongLaptopHardware = {
    name: 'Apple MacBook Pro M4 Max 16 inch 1TB',
    brand: 'Apple',
    model: 'MacBook Pro M4 Max',
    category_slug: 'laptops',
    specifications: {
      category_slug: 'laptops',
      hardware: {
        chipset:
          'Apple M4 Max (3 nm TSMC N3E process (level 2 (level 3 (level 4 deep technical specification exceeding one hundred twenty characters with extra words and numbers 1234567890))))',
        gpu: 'Apple M4 Max 40-core GPU (546GB/s unified memory bandwidth (level 2 (level 3 (level 4 hardware-accelerated ray tracing and dynamic caching exceeding 120 chars total))))',
        ram_gb: 48,
        storage_gb: 1024,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(deepLongLaptopHardware), {
    vi: 'Laptop Apple MacBook Pro M4 Max 40-core GPU 16 inch 48GB/1TB',
    en: 'Apple MacBook Pro M4 Max 40-core GPU 16" 48GB/1TB',
    cs: 'Notebook Apple MacBook Pro M4 Max 40-core GPU 16" 48GB/1TB',
  });

  // Pathological whitespace / nested paren inputs complete in linear time (growth ratio,
  // DOS/Rate#3117). `count` scales every adversarial piece: 50,000 / 5,000 / 20,000 at full size.
  const laptopAdversarial = (count: number) => {
    const unit = Math.max(1, Math.floor(count / 10));
    return [
      () =>
        formatProductDisplayTitle(
          {
            name: 'Apple MacBook Pro M4 Pro 14 inch',
            brand: 'Apple',
            model: 'MacBook Pro M4 Pro',
            category_slug: 'laptops',
            specifications: {
              category_slug: 'laptops',
              hardware: {
                chipset: ' '.repeat(count),
                gpu: `a${' '.repeat(count)}x`,
              },
            },
          },
          'en'
        ),
      () =>
        formatProductDisplayTitle(
          {
            name: 'Apple MacBook Pro M4 Pro 14 inch',
            brand: 'Apple',
            model: 'MacBook Pro M4 Pro',
            category_slug: 'laptops',
            specifications: {
              category_slug: 'laptops',
              hardware: {
                chipset: `${'(a('.repeat(unit)}b${')'.repeat(unit)}`,
                gpu: `M4 Pro 16-core GPU (${'x'.repeat(count * 0.4)})`,
              },
            },
          },
          'en'
        ),
    ] as const;
  };
  const [spacesOnly, deepNestedParens] = laptopAdversarial(50_000).map((run) =>
    run()
  );
  assert.equal(spacesOnly, 'Apple MacBook Pro M4 Pro a x 14"');
  assert.equal(deepNestedParens, 'Apple MacBook Pro M4 Pro 16-core GPU 14"');
  for (const [i, label] of ['spaces', 'nested parentheses'].entries()) {
    assertLinearTime(
      `laptop hardware compaction on ${label}`,
      (count) => laptopAdversarial(count)[i]!,
      50_000
    );
  }

  // Appliance SKUs with unclosed trailing parentheses
  const applianceUnclosedParenFixtures = [
    {
      name: 'Aqua AQR-S633XA(SL',
      brand: 'Aqua',
      model: 'AQR-S633XA(SL',
      category_slug: 'refrigerators',
      expectedModel: 'AQR-S633XA(SL)',
      expectedVi: 'Tủ lạnh Aqua AQR-S633XA(SL)',
      expectedEn: 'Aqua Refrigerator AQR-S633XA(SL)',
      expectedCs: 'Lednice Aqua AQR-S633XA(SL)',
    },
    {
      name: 'Aqua AQR-T160FA(GG',
      brand: 'Aqua',
      model: 'AQR-T160FA(GG',
      category_slug: 'refrigerators',
      expectedModel: 'AQR-T160FA(GG)',
      expectedVi: 'Tủ lạnh Aqua AQR-T160FA(GG)',
      expectedEn: 'Aqua Refrigerator AQR-T160FA(GG)',
      expectedCs: 'Lednice Aqua AQR-T160FA(GG)',
    },
    {
      name: 'Aqua AQR-D100FA(PS',
      brand: 'Aqua',
      model: 'AQR-D100FA(PS',
      category_slug: 'refrigerators',
      expectedModel: 'AQR-D100FA(PS)',
      expectedVi: 'Tủ lạnh Aqua AQR-D100FA(PS)',
      expectedEn: 'Aqua Refrigerator AQR-D100FA(PS)',
      expectedCs: 'Lednice Aqua AQR-D100FA(PS)',
    },
    {
      name: 'Aqua AQR-T225FA(LB',
      brand: 'Aqua',
      model: 'AQR-T225FA(LB',
      category_slug: 'refrigerators',
      expectedModel: 'AQR-T225FA(LB)',
      expectedVi: 'Tủ lạnh Aqua AQR-T225FA(LB)',
      expectedEn: 'Aqua Refrigerator AQR-T225FA(LB)',
      expectedCs: 'Lednice Aqua AQR-T225FA(LB)',
    },
    {
      name: 'Aqua AQR-M570XA(FS',
      brand: 'Aqua',
      model: 'AQR-M570XA(FS',
      category_slug: 'refrigerators',
      expectedModel: 'AQR-M570XA(FS)',
      expectedVi: 'Tủ lạnh Aqua AQR-M570XA(FS)',
      expectedEn: 'Aqua Refrigerator AQR-M570XA(FS)',
      expectedCs: 'Lednice Aqua AQR-M570XA(FS)',
    },
    {
      name: 'Toshiba GR-RT236WE-PMV(68',
      brand: 'Toshiba',
      model: 'GR-RT236WE-PMV(68',
      category_slug: 'refrigerators',
      expectedModel: 'GR-RT236WE-PMV(68)',
      expectedVi: 'Tủ lạnh Toshiba GR-RT236WE-PMV(68)',
      expectedEn: 'Toshiba Refrigerator GR-RT236WE-PMV(68)',
      expectedCs: 'Lednice Toshiba GR-RT236WE-PMV(68)',
    },
    {
      name: 'Aqua AQR-M535XA(WGB',
      brand: 'Aqua',
      model: 'AQR-M535XA(WGB',
      category_slug: 'refrigerators',
      expectedModel: 'AQR-M535XA(WGB)',
      expectedVi: 'Tủ lạnh Aqua AQR-M535XA(WGB)',
      expectedEn: 'Aqua Refrigerator AQR-M535XA(WGB)',
      expectedCs: 'Lednice Aqua AQR-M535XA(WGB)',
    },
    {
      name: 'Toshiba AW-DM1100PV(KK',
      brand: 'Toshiba',
      model: 'AW-DM1100PV(KK',
      category_slug: 'washing-machines',
      expectedModel: 'AW-DM1100PV(KK)',
      expectedVi: 'Máy giặt Toshiba AW-DM1100PV(KK)',
      expectedEn: 'Toshiba Washing Machine AW-DM1100PV(KK)',
      expectedCs: 'Pračka Toshiba AW-DM1100PV(KK)',
    },
    {
      name: 'Toshiba TW-T21BU140UWV(MG',
      brand: 'Toshiba',
      model: 'TW-T21BU140UWV(MG',
      category_slug: 'washing-machines',
      expectedModel: 'TW-T21BU140UWV(MG)',
      expectedVi: 'Máy giặt Toshiba TW-T21BU140UWV(MG)',
      expectedEn: 'Toshiba Washing Machine TW-T21BU140UWV(MG)',
      expectedCs: 'Pračka Toshiba TW-T21BU140UWV(MG)',
    },
    {
      name: 'Aqua AWM72-316K(S',
      brand: 'Aqua',
      model: 'AWM72-316K(S',
      category_slug: 'washing-machines',
      expectedModel: 'AWM72-316K(S)',
      expectedVi: 'Máy giặt Aqua AWM72-316K(S)',
      expectedEn: 'Aqua Washing Machine AWM72-316K(S)',
      expectedCs: 'Pračka Aqua AWM72-316K(S)',
    },
  ] as const;

  for (const item of applianceUnclosedParenFixtures) {
    assert.deepEqual(buildLocalizedDisplayNames(item), {
      vi: item.expectedVi,
      en: item.expectedEn,
      cs: item.expectedCs,
    });
    // Also when model is omitted and SKU comes from name
    assert.deepEqual(buildLocalizedDisplayNames({ ...item, model: '' }), {
      vi: item.expectedVi,
      en: item.expectedEn,
      cs: item.expectedCs,
    });
    // Already-balanced parentheses stay unchanged
    assert.equal(
      formatProductDisplayTitle(
        {
          ...item,
          name: `${item.brand} ${item.expectedModel}`,
          model: item.expectedModel,
        },
        'vi'
      ),
      item.expectedVi
    );
  }

  // Appliance SKU with specs + unclosed parenthesis
  const aquaInverterFridge = {
    name: 'Tủ lạnh Aqua Inverter 549 lít Side by Side AQR-S633XA(SL',
    brand: 'Aqua',
    model: '',
    category_slug: 'refrigerators',
    specifications: {
      category_slug: 'refrigerators',
      custom_fields: {
        inverter: true,
        capacity_liters: 549,
        door_style: 'side_by_side',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(aquaInverterFridge), {
    vi: 'Tủ lạnh Aqua Inverter 549 lít Side by Side AQR-S633XA(SL)',
    en: 'Aqua Inverter 549L Side-by-Side Refrigerator AQR-S633XA(SL)',
    cs: 'Lednice Aqua Inverter 549 l Side-by-Side AQR-S633XA(SL)',
  });

  // Internet-telecom: strip truncated prose clause vs close complete speed token
  const telecomTruncatedFixtures = [
    ['FPT Telecom Combo META-V.VIP (Internet', 'FPT Telecom Combo META-V.VIP'],
    ['FPT Telecom Combo SKY-V.VIP (Internet', 'FPT Telecom Combo SKY-V.VIP'],
    ['FPT Telecom Combo GIGA-V.VIP (Internet', 'FPT Telecom Combo GIGA-V.VIP'],
    ['FPT Telecom Combo Lux800 (Internet', 'FPT Telecom Combo Lux800'],
    ['FPT Telecom Combo Lux500 (Internet', 'FPT Telecom Combo Lux500'],
    ['FPT Telecom Combo F-Game (Internet Game', 'FPT Telecom Combo F-Game'],
  ] as const;

  for (const [rawName, expectedName] of telecomTruncatedFixtures) {
    assert.deepEqual(
      buildLocalizedDisplayNames({
        name: rawName,
        brand: 'FPT Telecom',
        category_slug: 'internet-telecom',
      }),
      {
        vi: expectedName,
        en: expectedName,
        cs: expectedName,
      }
    );
  }

  const fptSuper500Biz = {
    name: 'FPT Telecom Super500 Biz Plus (500Mbps',
    brand: 'FPT Telecom',
    category_slug: 'internet-telecom',
    specifications: {
      category_slug: 'internet-telecom',
      custom_fields: {
        download_mbps: 500,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(fptSuper500Biz), {
    vi: 'FPT Telecom Super500 Biz Plus (500Mbps)',
    en: 'FPT Telecom Super500 Biz Plus (500Mbps)',
    cs: 'FPT Telecom Super500 Biz Plus (500Mbps)',
  });

  const fptSuper300Biz = {
    name: 'FPT Telecom Super300 Biz Plus (300Mbps',
    brand: 'FPT Telecom',
    category_slug: 'internet-telecom',
    specifications: {
      category_slug: 'internet-telecom',
      custom_fields: {
        download_mbps: 300,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(fptSuper300Biz), {
    vi: 'FPT Telecom Super300 Biz Plus (300Mbps)',
    en: 'FPT Telecom Super300 Biz Plus (300Mbps)',
    cs: 'FPT Telecom Super300 Biz Plus (300Mbps)',
  });

  // Balanced internet-telecom parenthesis remains untouched
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'FPT Telecom Combo F-Game (Internet Game)',
        brand: 'FPT Telecom',
        category_slug: 'internet-telecom',
      },
      'vi'
    ),
    'FPT Telecom Combo F-Game (Internet Game)'
  );

  // Idempotency across all #2551 fixtures
  for (const fixture of [
    macbookM4ProLive,
    macbookChipNotInModel,
    macbookM5MaxLive,
    zenbookS14Live,
    plainLaptopHardware,
    aquaInverterFridge,
    fptSuper500Biz,
    fptSuper300Biz,
  ]) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      assert.equal(
        formatProductDisplayTitle({ ...fixture, name: first }, locale),
        first,
        `#2551 idempotent with model (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          { ...fixture, model: '', name: first },
          locale
        ),
        first,
        `#2551 idempotent without model (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          {
            name: first,
            brand: fixture.brand,
            category_slug: fixture.category_slug,
          },
          locale
        ),
        first,
        `#2551 idempotent without specs (${locale}): ${first}`
      );
    }
  }

  // 23. ReDoS hardening parity and 50,000-char linear-time benchmarks (#2557)
  // 23a. Normal parity: cleanModelRemainder repeated delimiters & paren cleanup
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Dell XPS 13 // OLED || Touch , , 2024 ( , - )',
        brand: 'Dell',
        category_slug: 'laptops',
      },
      'en'
    ),
    'Dell XPS 13 / OLED | Touch, 2024'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Lenovo ThinkPad X1 (Gen 12 - )',
        brand: 'Lenovo',
        category_slug: 'laptops',
      },
      'en'
    ),
    'Lenovo ThinkPad X1 (Gen 12)'
  );

  // 23b. Normal parity: GPU VRAM suffix deduping (single/multi-space)
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'ASUS ROG Strix G16 RTX 4060',
        brand: 'ASUS',
        category_slug: 'laptops',
        specifications: {
          category_slug: 'laptops',
          hardware: { gpu: 'NVIDIA GeForce RTX 4060   8 GB' },
        },
      },
      'en'
    ),
    'ASUS ROG Strix G16 RTX 4060'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Acer Nitro 5 RTX 4050',
        brand: 'Acer',
        category_slug: 'laptops',
        specifications: {
          category_slug: 'laptops',
          hardware: { gpu: 'RTX 4050 6GB' },
        },
      },
      'en'
    ),
    'Acer Nitro 5 RTX 4050'
  );

  // 23c. Normal parity: Camera kit lens mm spacing normalization
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Canon EOS R50 Kit 18-45   mm f/4.5-6.3 IS STM',
        brand: 'Canon',
        category_slug: 'cameras',
      },
      'en'
    ),
    'Canon EOS R50 Kit 18-45mm f/4.5-6.3 IS STM'
  );

  // 23d. Normal parity: Supplements serving size slash normalization
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Blackmores Bio C 1000mg 60 viên / hộp',
        brand: 'Blackmores',
        category_slug: 'supplements',
        specifications: {
          category_slug: 'supplements',
          custom_fields: {
            serving_size: '60 viên / hộp',
          },
        },
      },
      'vi'
    ),
    'Blackmores Bio C 1000mg 60 viên/hộp'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Ostelin Vitamin D3 1 viên / ngày',
        brand: 'Ostelin',
        category_slug: 'supplements',
      },
      'vi'
    ),
    'Ostelin Vitamin D3 1 viên/ngày'
  );

  // 23e. Normal parity: Mother-baby clothing/diaper size parsing
  for (const [rawSize, expectedToken] of [
    ['size:XL', 'Size XL'],
    ['sizeXL', 'Size XL'],
    ['cỡ: L', 'Size L'],
    ['XL', 'Size XL'],
    ['size   XXL', 'Size XXL'],
  ] as const) {
    assert.equal(
      formatProductDisplayTitle(
        {
          name: 'Huggies Dry Pants',
          brand: 'Huggies',
          category_slug: 'mother-baby',
          specifications: {
            category_slug: 'mother-baby',
            custom_fields: {
              product_type: 'diaper',
              weight_or_size: rawSize,
            },
          },
        },
        'en'
      ),
      `Huggies Dry Pants Diaper ${expectedToken}`
    );
  }

  // 23f. Adversarial 50,000-char linear-time checks (growth ratio, DOS/Rate#3117)
  const buildAdversarialCases = (
    count: number
  ): ReadonlyArray<readonly [string, () => string]> => {
    const spaces50k = ' '.repeat(count);
    const aSpacesX50k = `a${spaces50k}x`;
    const slashes50k = '/'.repeat(count);
    const pipes50k = '|'.repeat(count);
    const commas50k = ','.repeat(count);
    const dashes50k = '-'.repeat(count);
    const sizeSpacesXl50k = `size${spaces50k}xl`;

    return [
      [
        'laptops cleanModelRemainder spaces50k',
        () =>
          formatProductDisplayTitle(
            { name: spaces50k, brand: 'Dell', category_slug: 'laptops' },
            'en'
          ),
      ],
      [
        'laptops cleanModelRemainder aSpacesX50k',
        () =>
          formatProductDisplayTitle(
            { name: aSpacesX50k, brand: 'Dell', category_slug: 'laptops' },
            'en'
          ),
      ],
      [
        'laptops cleanModelRemainder slashes50k',
        () =>
          formatProductDisplayTitle(
            { name: slashes50k, brand: 'Dell', category_slug: 'laptops' },
            'en'
          ),
      ],
      [
        'laptops cleanModelRemainder pipes50k',
        () =>
          formatProductDisplayTitle(
            { name: pipes50k, brand: 'Dell', category_slug: 'laptops' },
            'en'
          ),
      ],
      [
        'laptops cleanModelRemainder commas50k',
        () =>
          formatProductDisplayTitle(
            { name: commas50k, brand: 'Dell', category_slug: 'laptops' },
            'en'
          ),
      ],
      [
        'laptops cleanModelRemainder dashes50k',
        () =>
          formatProductDisplayTitle(
            { name: dashes50k, brand: 'Dell', category_slug: 'laptops' },
            'en'
          ),
      ],
      [
        'laptops hasNormalizedHardwareToken aSpacesX50k',
        () =>
          formatProductDisplayTitle(
            {
              name: 'ASUS VivoBook 15',
              brand: 'ASUS',
              category_slug: 'laptops',
              specifications: {
                category_slug: 'laptops',
                hardware: { gpu: aSpacesX50k },
              },
            },
            'en'
          ),
      ],
      [
        'cameras formatCameraTitle spaces50k before mm',
        () =>
          formatProductDisplayTitle(
            {
              name: `Canon EOS R50 Kit 18-45${spaces50k}mm`,
              brand: 'Canon',
              category_slug: 'cameras',
            },
            'en'
          ),
      ],
      [
        'supplements normalizeSlashSpacing slashes50k & spaces50k',
        () =>
          formatProductDisplayTitle(
            {
              name: `Blackmores Vitamin C ${slashes50k}`,
              brand: 'Blackmores',
              category_slug: 'supplements',
              specifications: {
                category_slug: 'supplements',
                custom_fields: {
                  serving_size: `60 viên${spaces50k}/${spaces50k}hộp`,
                },
              },
            },
            'vi'
          ),
      ],
      [
        'mother-baby parseClothingOrDiaperSize sizeSpacesXl50k',
        () =>
          formatProductDisplayTitle(
            {
              name: `Huggies Dry Pants ${spaces50k}`,
              brand: 'Huggies',
              category_slug: 'mother-baby',
              specifications: {
                category_slug: 'mother-baby',
                custom_fields: {
                  product_type: 'diaper',
                  weight_or_size: sizeSpacesXl50k,
                },
              },
            },
            'en'
          ),
      ],
      [
        'bank-savings cleanServiceRemainder aSpacesX50k',
        () =>
          formatProductDisplayTitle(
            {
              name: `Vietcombank ${aSpacesX50k}`,
              brand: 'Vietcombank',
              category_slug: 'bank-savings',
            },
            'vi'
          ),
      ],
    ];
  };

  for (const [i, [label]] of buildAdversarialCases(4).entries()) {
    assertLinearTime(
      label,
      (count) => buildAdversarialCases(count)[i]![1],
      50_000
    );
  }

  // 24. Plain-record and own-property hardening (#2791)
  const nullProto = <T extends Record<string, unknown>>(obj: T): T =>
    Object.assign(Object.create(null) as Record<string, unknown>, obj) as T;

  // 24a. Array-shaped inputs ([], expando arrays) handled safely
  const expandoProductArray = Object.assign([], {
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    category_slug: 'tvs',
    screen_size_inch: 65,
    metadata: Object.assign([], { category_slug: 'tvs' }),
    specifications: Object.assign([], {
      category_slug: 'tvs',
      custom_fields: Object.assign([], {
        panel_tech: 'OLED',
        resolution: '4K',
      }),
    }),
    key_specs: Object.assign([], { panel: 'OLED' }),
  }) as unknown as ProductDisplayTitleInput;

  assert.equal(resolveDisplayTitleCategorySlug([] as never), null);
  assert.equal(resolveDisplayTitleCategorySlug(expandoProductArray), null);
  assert.equal(resolveTvScreenSizeInch([] as never), null);
  assert.equal(resolveTvScreenSizeInch(expandoProductArray), null);
  assert.equal(formatProductDisplayTitle([] as never, 'vi'), '');
  assert.equal(formatProductDisplayTitle(expandoProductArray, 'vi'), '');
  assert.equal(buildLocalizedDisplayNames([] as never), undefined);
  assert.equal(buildLocalizedDisplayNames(expandoProductArray), undefined);
  assert.equal(
    withFormattedDisplayName(expandoProductArray, 'vi'),
    expandoProductArray
  );

  // Expando options array ignored safely
  const expandoOptionsArray = Object.assign([], {
    categorySlug: 'tvs',
  }) as unknown as Parameters<typeof formatProductDisplayTitle>[2];
  assert.equal(
    formatProductDisplayTitle(
      { name: 'Generic Item' },
      'vi',
      expandoOptionsArray
    ),
    'Generic Item'
  );
  assert.equal(
    buildLocalizedDisplayNames({ name: 'Generic Item' }, expandoOptionsArray),
    undefined
  );

  // Expando nested metadata, specifications, custom_fields, and key_specs arrays
  const expandoNestedMeta = Object.assign([], {
    category_slug: 'tvs',
    term_months: 12,
    custom_fields: Object.assign([], { panel_tech: 'OLED' }),
  });
  const expandoNestedSpecs = Object.assign([], {
    category_slug: 'tvs',
    custom_fields: Object.assign([], {
      panel_tech: 'OLED',
      resolution: '4K',
      screen_size_inch: 65,
    }),
    display: Object.assign([], { size_inch: 65, resolution: '4K' }),
  });
  const expandoNestedKeySpecs = Object.assign([], { panel: 'OLED' });
  const productWithExpandoNested = {
    name: 'Sony Bravia',
    brand: 'Sony',
    metadata: expandoNestedMeta as unknown as Record<string, unknown>,
    specifications: expandoNestedSpecs as unknown as Record<string, unknown>,
    key_specs: expandoNestedKeySpecs as unknown as Record<string, unknown>,
  };
  assert.equal(resolveDisplayTitleCategorySlug(productWithExpandoNested), null);
  assert.equal(buildLocalizedDisplayNames(productWithExpandoNested), undefined);
  assert.equal(
    formatProductDisplayTitle(productWithExpandoNested, 'vi'),
    'Sony Bravia'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sony Bravia',
        brand: 'Sony',
        category_slug: 'tvs',
        specifications: {
          category_slug: 'tvs',
          custom_fields: Object.assign([], {
            panel_tech: 'OLED',
            resolution: '4K',
            screen_size_inch: 65,
          }) as unknown as Record<string, unknown>,
          display: Object.assign([], {
            size_inch: 65,
            resolution: '4K',
          }) as unknown as Record<string, unknown>,
        },
        key_specs: expandoNestedKeySpecs,
      } as Parameters<typeof formatProductDisplayTitle>[0],
      'vi'
    ),
    'Tivi Sony Bravia'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'ASUS Zenbook 14',
        brand: 'ASUS',
        category_slug: 'laptops',
        specifications: {
          category_slug: 'laptops',
          hardware: Object.assign([], {
            ram_gb: 32,
            storage_gb: 1024,
            chipset: 'Core Ultra 9',
            gpu: 'RTX 4070',
          }) as unknown as Record<string, unknown>,
        },
      },
      'en'
    ),
    'ASUS Zenbook 14'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Galaxy Tab S10',
        brand: 'Samsung',
        category_slug: 'tablets',
        specifications: {
          category_slug: 'tablets',
          display: Object.assign([], {
            size_inch: 12.4,
          }) as unknown as Record<string, unknown>,
          hardware: Object.assign([], {
            ram_gb: 12,
            storage_gb: 256,
          }) as unknown as Record<string, unknown>,
          cellular: Object.assign([], {
            has_5g: true,
          }) as unknown as Record<string, unknown>,
        },
      },
      'en'
    ),
    'Samsung Galaxy Tab S10'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Vietcombank Savings',
        brand: 'Vietcombank',
        category_slug: 'bank-savings',
        metadata: Object.assign([], {
          term_months: 12,
        }) as unknown as Record<string, unknown>,
      },
      'en'
    ),
    'Vietcombank Savings'
  );

  assert.equal(
    localizedDealProductName(
      Object.assign([], {
        productName: 'Expando Deal',
        displayNames: { vi: 'Expando VI' },
      }) as unknown as Parameters<typeof localizedDealProductName>[0],
      'vi'
    ),
    ''
  );
  assert.equal(
    localizedDealProductName(
      {
        productName: 'Plain Deal',
        displayNames: Object.assign([], {
          vi: 'Expando VI',
        }) as unknown as Record<'vi', string>,
      },
      'vi'
    ),
    'Plain Deal'
  );

  // 24b. Prototype-inherited properties ignored cleanly
  const protoProduct = Object.create({
    name: 'Samsung QA65QN70H',
    brand: 'Samsung',
    model: 'QA65QN70H',
    slug: 'samsung-qa65qn70h',
    category_slug: 'tvs',
    screen_size_inch: 65,
    ram_gb: 16,
    storage_gb: 512,
    has_5g: true,
    metadata: {
      category_slug: 'tvs',
      term_months: 12,
      custom_fields: { panel_tech: 'OLED' },
    },
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'OLED',
        resolution: '4K',
        screen_size_inch: 65,
      },
      display: { size_inch: 65, resolution: '4K' },
    },
    key_specs: { panel: 'OLED' },
  }) as ProductDisplayTitleInput;

  assert.equal(resolveDisplayTitleCategorySlug(protoProduct), null);
  assert.equal(resolveTvScreenSizeInch(protoProduct), null);
  assert.equal(formatProductDisplayTitle(protoProduct, 'vi'), '');
  assert.equal(buildLocalizedDisplayNames(protoProduct), undefined);
  assert.equal(withFormattedDisplayName(protoProduct, 'vi'), protoProduct);

  const protoMetadata = Object.create({
    category_slug: 'tvs',
    term_months: 12,
    custom_fields: { panel_tech: 'OLED', resolution: '4K' },
  }) as Record<string, unknown>;
  const protoSpecs = Object.create({
    category_slug: 'tvs',
    custom_fields: {
      panel_tech: 'OLED',
      resolution: '4K',
      screen_size_inch: 65,
    },
    display: { size_inch: 65, resolution: '4K' },
  }) as Record<string, unknown>;
  const protoKeySpecs = Object.create({
    panel: 'OLED',
    ram: '16GB',
  }) as Record<string, unknown>;

  assert.equal(
    resolveDisplayTitleCategorySlug({
      name: 'Sony Bravia',
      metadata: protoMetadata,
      specifications: protoSpecs,
      key_specs: protoKeySpecs,
    } as Parameters<typeof resolveDisplayTitleCategorySlug>[0]),
    null
  );
  assert.equal(
    buildLocalizedDisplayNames({
      name: 'Sony Bravia',
      metadata: protoMetadata,
      specifications: protoSpecs,
      key_specs: protoKeySpecs,
    } as Parameters<typeof buildLocalizedDisplayNames>[0]),
    undefined
  );

  const protoCustomFields = Object.create({
    panel_tech: 'OLED',
    resolution: '4K',
    screen_size_inch: 65,
    inverter: true,
    hp_rating: 2,
    two_way: true,
    tenor_months: 12,
    channel: 'online',
  }) as Record<string, unknown>;
  const protoDisplay = Object.create({
    size_inch: 65,
    resolution: '4K',
    panel_type: 'OLED',
    refresh_rate_hz: 240,
  }) as Record<string, unknown>;
  const protoHardware = Object.create({
    ram_gb: 32,
    storage_gb: 1024,
    chipset: 'M4 Max',
    gpu: 'RTX 4090',
  }) as Record<string, unknown>;
  const protoCellular = Object.create({
    has_5g: true,
  }) as Record<string, unknown>;

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sony Bravia',
        brand: 'Sony',
        category_slug: 'tvs',
        metadata: protoMetadata,
        specifications: {
          category_slug: 'tvs',
          custom_fields: protoCustomFields,
          display: protoDisplay,
        },
        key_specs: protoKeySpecs,
      } as Parameters<typeof formatProductDisplayTitle>[0],
      'vi'
    ),
    'Tivi Sony Bravia'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'LG UltraGear',
        brand: 'LG',
        category_slug: 'monitors',
        specifications: {
          category_slug: 'monitors',
          custom_fields: protoCustomFields,
          display: protoDisplay,
        },
      },
      'en'
    ),
    'LG UltraGear'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'MacBook Pro',
        brand: 'Apple',
        category_slug: 'laptops',
        specifications: {
          category_slug: 'laptops',
          custom_fields: protoCustomFields,
          hardware: protoHardware,
        },
      },
      'en'
    ),
    'Apple MacBook Pro'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Galaxy Tab S10',
        brand: 'Samsung',
        category_slug: 'tablets',
        specifications: {
          category_slug: 'tablets',
          custom_fields: protoCustomFields,
          display: protoDisplay,
          hardware: protoHardware,
          cellular: protoCellular,
        },
      },
      'en'
    ),
    'Samsung Galaxy Tab S10'
  );

  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Vietcombank Savings',
        brand: 'Vietcombank',
        category_slug: 'bank-savings',
        metadata: protoMetadata,
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: protoCustomFields,
        },
      },
      'en'
    ),
    'Vietcombank Savings'
  );

  assert.equal(
    formatProductDisplayTitle(
      { name: 'Generic Item' },
      'vi',
      Object.create({ categorySlug: 'tvs' }) as Parameters<
        typeof formatProductDisplayTitle
      >[2]
    ),
    'Generic Item'
  );
  assert.equal(
    localizedDealProductName(
      Object.create({
        productName: 'Proto Deal',
        displayNames: { vi: 'Proto VI' },
      }) as Parameters<typeof localizedDealProductName>[0],
      'vi'
    ),
    ''
  );
  assert.equal(
    localizedDealProductName(
      {
        productName: 'Own Deal',
        displayNames: Object.create({ vi: 'Proto VI' }) as Record<'vi', string>,
      },
      'vi'
    ),
    'Own Deal'
  );

  // 24c. Valid Object.create(null) objects produce exact output parity
  const nullProtoFixtures: ReadonlyArray<
    readonly [string, ProductDisplayTitleInput, ProductDisplayTitleInput]
  > = [
    [
      'tvs',
      qa65qn70h,
      nullProto({
        name: 'Samsung QA65QN70H',
        brand: 'Samsung',
        model: 'QA65QN70H',
        slug: 'samsung-qa65qn70h',
        category_slug: 'tvs',
        metadata: nullProto({ category_slug: 'tvs' }),
        specifications: nullProto({
          category_slug: 'tvs',
          custom_fields: nullProto({
            panel_tech: 'Neo QLED',
            resolution: '4K',
            screen_size_inch: 65,
          }),
        }),
        key_specs: nullProto({ panel_tech: 'Neo QLED' }),
      }) as ProductDisplayTitleInput,
    ],
    [
      'tvs display fallback',
      tvWithDisplayRes,
      nullProto({
        name: 'Sony KD-75X85L',
        brand: 'Sony',
        model: 'KD-75X85L',
        metadata: nullProto({ category_slug: 'tvs' }),
        specifications: nullProto({
          category_slug: 'tvs',
          display: nullProto({
            size_inch: 75,
            resolution: '8K',
            refresh_rate_hz: 120,
          }),
        }),
        key_specs: nullProto({ size_inch: 75 }),
      }) as ProductDisplayTitleInput,
    ],
    [
      'air-conditioners',
      daikin2Way,
      nullProto({
        name: 'Daikin FTKZ35VVMV',
        brand: 'Daikin',
        model: 'FTKZ35VVMV',
        specifications: nullProto({
          category_slug: 'air-conditioners',
          custom_fields: nullProto({
            inverter: true,
            two_way: true,
            hp_rating: 1.5,
          }),
        }),
      }),
    ],
    [
      'laptops',
      {
        name: 'MacBook Pro 14',
        brand: 'Apple',
        model: 'MacBook Pro 14',
        category_slug: 'laptops',
        specifications: {
          category_slug: 'laptops',
          hardware: {
            chipset: 'Apple M4 Pro',
            gpu: 'Apple M4 Pro 20-core GPU',
            ram_gb: 24,
            storage_gb: 512,
          },
        },
      },
      nullProto({
        name: 'MacBook Pro 14',
        brand: 'Apple',
        model: 'MacBook Pro 14',
        category_slug: 'laptops',
        specifications: nullProto({
          category_slug: 'laptops',
          hardware: nullProto({
            chipset: 'Apple M4 Pro',
            gpu: 'Apple M4 Pro 20-core GPU',
            ram_gb: 24,
            storage_gb: 512,
          }),
        }),
        key_specs: nullProto({ ram_gb: 24 }),
      }) as ProductDisplayTitleInput,
    ],
    [
      'tablets',
      {
        name: 'iPad Air M2',
        brand: 'Apple',
        model: 'iPad Air M2',
        category_slug: 'tablets',
        specifications: {
          category_slug: 'tablets',
          display: { size_inch: 11 },
          hardware: { ram_gb: 8, storage_gb: 256 },
          cellular: { has_5g: true },
        },
      },
      nullProto({
        name: 'iPad Air M2',
        brand: 'Apple',
        model: 'iPad Air M2',
        category_slug: 'tablets',
        specifications: nullProto({
          category_slug: 'tablets',
          display: nullProto({ size_inch: 11 }),
          hardware: nullProto({ ram_gb: 8, storage_gb: 256 }),
          cellular: nullProto({ has_5g: true }),
        }),
      }),
    ],
    [
      'cosmetics',
      {
        name: 'La Roche-Posay Anthelios UVMune 400 Fluid',
        brand: 'La Roche-Posay',
        category_slug: 'cosmetics',
        specifications: {
          category_slug: 'cosmetics',
          custom_fields: {
            product_form: 'sunscreen',
            spf_pa: 'SPF50+ PA++++',
            volume_ml_g: '50ml',
          },
        },
      },
      nullProto({
        name: 'La Roche-Posay Anthelios UVMune 400 Fluid',
        brand: 'La Roche-Posay',
        category_slug: 'cosmetics',
        specifications: nullProto({
          category_slug: 'cosmetics',
          custom_fields: nullProto({
            product_form: 'sunscreen',
            spf_pa: 'SPF50+ PA++++',
            volume_ml_g: '50ml',
          }),
        }),
      }),
    ],
    [
      'bank-savings',
      {
        name: 'Vietcombank Tiết kiệm VND',
        brand: 'Vietcombank',
        category_slug: 'bank-savings',
        metadata: { category_slug: 'bank-savings', term_months: 12 },
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: { account_type: 'online' },
        },
      },
      nullProto({
        name: 'Vietcombank Tiết kiệm VND',
        brand: 'Vietcombank',
        category_slug: 'bank-savings',
        metadata: nullProto({
          category_slug: 'bank-savings',
          term_months: 12,
        }),
        specifications: nullProto({
          category_slug: 'bank-savings',
          custom_fields: nullProto({ account_type: 'online' }),
        }),
      }),
    ],
  ];

  for (const [label, plainProduct, nullProtoProduct] of nullProtoFixtures) {
    assert.equal(
      resolveDisplayTitleCategorySlug(nullProtoProduct),
      resolveDisplayTitleCategorySlug(plainProduct),
      `null-proto category parity (${label})`
    );
    assert.deepEqual(
      buildLocalizedDisplayNames(nullProtoProduct),
      buildLocalizedDisplayNames(plainProduct),
      `null-proto localized names parity (${label})`
    );
    for (const locale of ['vi', 'en', 'cs'] as const) {
      assert.equal(
        formatProductDisplayTitle(nullProtoProduct, locale),
        formatProductDisplayTitle(plainProduct, locale),
        `null-proto format parity (${label}, ${locale})`
      );
    }
  }

  // Phone category (unsupported display category) parity with Object.create(null)
  const nullProtoPhone = nullProto({
    name: 'Apple iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    category_slug: 'smartphones',
    metadata: nullProto({ category_slug: 'smartphones' }),
    specifications: nullProto({ category_slug: 'smartphones' }),
    key_specs: nullProto({ storage: '256GB' }),
  }) as ProductDisplayTitleInput;
  assert.equal(resolveDisplayTitleCategorySlug(nullProtoPhone), null);
  assert.equal(buildLocalizedDisplayNames(nullProtoPhone), undefined);
  assert.equal(
    formatProductDisplayTitle(nullProtoPhone, 'vi'),
    'Apple iPhone 16 Pro Max 256GB'
  );

  // withFormattedDisplayName & localizedDealProductName with Object.create(null)
  const nullProtoFormatted = withFormattedDisplayName(
    nullProto({
      name: 'Samsung 55M77H',
      brand: 'Samsung',
      model: '55M77H',
      slug: 'samsung-55m77h',
      specifications: nullProto({
        category_slug: 'tvs',
        custom_fields: nullProto({ panel_tech: 'Mini LED', resolution: '4K' }),
      }),
    }),
    'vi'
  );
  assert.equal(
    nullProtoFormatted.name,
    'Tivi Samsung Mini LED 4K 55 inch 55M77H'
  );
  assert.equal(
    localizedDealProductName(
      nullProto({
        productName: 'Samsung QA65QN70H',
        displayNames: nullProto({
          vi: 'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H',
        }),
      }),
      'vi'
    ),
    'Tivi Samsung Neo QLED 4K 65 inch QA65QN70H'
  );

  console.warn('✅ product-display-title suite passed');
}

runTests();
