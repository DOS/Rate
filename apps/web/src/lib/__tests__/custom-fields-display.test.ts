import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CATEGORY_CUSTOM_FIELD_ORDER,
  CUSTOM_FIELD_KEY_ALIASES,
  CUSTOM_FIELD_METADATA,
  buildCustomFieldDisplayRows,
  buildCustomFieldExportRows,
  customFieldHigherIsBetter,
  customFieldLabel,
  customFieldsGroupHeading,
  customFieldsSectionEyebrow,
  formatCustomFieldEntry,
  humanizeCustomFieldKey,
  orderCustomFieldKeys,
} from '../custom-fields-display';
import { NBSP } from '../locale-format';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  CORE_TECH_CATEGORY_SLUGS,
} from '../rate-domain-core';
import { compareRowIsShown } from '../product-spec-rows';
import { getSpecUiDictionary, specSectionBadge } from '../spec-localizer';
import {
  buildProductSpecExportRows,
  formatSpecsMarkdownTable,
} from '../../components/leaderboard/ProductSpecsExportToolbar';
import type { MasterProduct } from '@repo/shared-data';
import { timeBest } from './timing';

const ALL_29_CATEGORIES = [
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'tvs',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'vps-hosting',
  'cosmetics',
  'mother-baby',
  'supplements',
  'monitors',
  'cameras',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
] as const;

async function main() {
  console.warn(
    '🧪 Category custom_fields display & compare suite (#1980, #2333)'
  );

  // 1. Dictionary completeness: all non-core-tech canonical categories (29/29), canonical keys match metadata 1:1, zero em/en-dashes.
  const coreTechSet = new Set<string>(CORE_TECH_CATEGORY_SLUGS);
  const nonCoreTechCanonical = ALL_CANONICAL_CATEGORY_SLUGS.filter(
    (slug) => !coreTechSet.has(slug)
  );
  assert.deepEqual(
    [...ALL_29_CATEGORIES].sort(),
    [...nonCoreTechCanonical].sort(),
    'ALL_29_CATEGORIES must cover 100% of non-core-tech canonical categories'
  );
  assert.equal(
    Object.keys(CATEGORY_CUSTOM_FIELD_ORDER).length,
    nonCoreTechCanonical.length
  );
  const allCanonicalKeys = new Set<string>();
  for (const slug of ALL_29_CATEGORIES) {
    const keys = CATEGORY_CUSTOM_FIELD_ORDER[slug];
    assert.ok(
      keys && keys.length >= 3,
      `Missing canonical key order for ${slug}`
    );
    for (const k of keys) {
      allCanonicalKeys.add(k);
      assert.ok(
        Object.hasOwn(CUSTOM_FIELD_METADATA, k),
        `Missing metadata entry for canonical key ${k} (${slug})`
      );
    }
  }
  assert.ok(allCanonicalKeys.size >= 111);
  assert.equal(
    Object.keys(CUSTOM_FIELD_METADATA).length,
    allCanonicalKeys.size
  );

  for (const [key, meta] of Object.entries(CUSTOM_FIELD_METADATA)) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const label = meta.labels[locale];
      assert.ok(label && label.trim().length > 0, `${key}.${locale} label`);
      assert.doesNotMatch(
        label,
        /[\u2013\u2014]|&\x6ddash;/,
        `${key}.${locale} must not contain en/em-dash`
      );
    }
  }

  // 2. Group headings & section eyebrow invariants (#1529, no leading digit, no `(` in VI).
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const eyebrow = customFieldsSectionEyebrow(locale);
    assert.ok(eyebrow.length > 0);
    assert.doesNotMatch(eyebrow, /[\u2013\u2014]|&\x6ddash;/);
    for (const slug of [...ALL_29_CATEGORIES, 'unknown-cat', '']) {
      const heading = customFieldsGroupHeading(locale, slug);
      assert.ok(heading.length > 0, `${locale} heading for ${slug}`);
      assert.doesNotMatch(
        heading,
        /^\d/,
        `${locale} heading starts with digit: ${heading}`
      );
      assert.doesNotMatch(heading, /[\u2013\u2014]|&\x6ddash;/);
      if (locale === 'vi') {
        assert.doesNotMatch(
          heading,
          /\(/,
          `vi heading must not have (: ${heading}`
        );
      }
    }
  }

  // 3. Empty/undefined returns [] (zero smartphone DOM/prop overhead).
  assert.deepEqual(
    buildCustomFieldDisplayRows(undefined, 'smartphones', 'vi'),
    []
  );
  assert.deepEqual(buildCustomFieldDisplayRows(null, 'smartphones', 'en'), []);
  assert.deepEqual(buildCustomFieldDisplayRows({}, 'monitors', 'vi'), []);
  assert.deepEqual(
    buildCustomFieldExportRows(undefined, 'smartphones', 'vi'),
    []
  );
  assert.deepEqual(buildCustomFieldExportRows({}, 'cameras', 'en'), []);

  // 4. Prototype-pollution safety.
  const hostile = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","size_inch":27}'
  ) as Record<string, unknown>;
  const safeRows = buildCustomFieldDisplayRows(hostile, 'monitors', 'en');
  assert.deepEqual(
    safeRows.map((r) => r.key),
    ['size_inch']
  );
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.equal(customFieldLabel('__proto__', 'en'), 'Proto');
  assert.equal(customFieldHigherIsBetter('constructor'), undefined);

  // 5. Wave E1 appliances formatting, enums, semantic booleans, and directions.
  const acVi = buildCustomFieldDisplayRows(
    {
      refrigerant_gas: 'R32',
      two_way: true,
      inverter: true,
      hp_rating: 1.5,
      capacity_btu: 12000,
    },
    'air-conditioners',
    'vi'
  );
  assert.deepEqual(
    acVi.map((r) => r.key),
    ['capacity_btu', 'hp_rating', 'inverter', 'two_way', 'refrigerant_gas']
  );
  assert.equal(acVi[0]?.value, '12.000 BTU');
  assert.equal(acVi[0]?.numericValue, 12000);
  assert.equal(acVi[0]?.higherIsBetter, true);
  assert.equal(acVi[1]?.value, '1,5 HP');
  assert.equal(acVi[2]?.value, 'Có');
  assert.equal(acVi[3]?.value, '2 chiều (làm lạnh & sưởi)');
  assert.equal(acVi[4]?.value, 'R32');

  const acEn = buildCustomFieldDisplayRows(
    { capacity_btu: 12000, hp_rating: 1.5, inverter: false, two_way: false },
    'air-conditioners',
    'en'
  );
  assert.equal(acEn[0]?.value, '12,000 BTU');
  assert.equal(acEn[1]?.value, '1.5 HP');
  assert.equal(acEn[2]?.value, 'No');
  assert.equal(acEn[3]?.value, '1-way (cooling only)');

  const acCs = buildCustomFieldDisplayRows(
    { capacity_btu: 12000, two_way: true },
    'air-conditioners',
    'cs'
  );
  assert.equal(acCs[0]?.value, `12${NBSP}000${NBSP}BTU`);
  assert.equal(acCs[1]?.value, 'Dvoucestná');

  // Refrigerators: all 6 door styles + energy rating localization
  for (const [rawDoor, expectedEn] of [
    ['side_by_side', 'Side-by-side'],
    ['french_door', 'French door'],
    ['multidoor', 'Multi-door'],
    ['ngan_da_duoi', 'Bottom freezer'],
    ['ngan_da_tren', 'Top freezer'],
    ['mini', 'Mini fridge'],
  ] as const) {
    const r = buildCustomFieldDisplayRows(
      { door_style: rawDoor },
      'refrigerators',
      'en'
    );
    assert.equal(r[0]?.value, expectedEn, rawDoor);
    assert.equal(r[0]?.lang, undefined);
  }
  const energyVi = buildCustomFieldDisplayRows(
    { energy_rating: '5 sao' },
    'refrigerators',
    'vi'
  );
  const energyEn = buildCustomFieldDisplayRows(
    { energy_rating: '5 sao' },
    'refrigerators',
    'en'
  );
  const energyCs = buildCustomFieldDisplayRows(
    { energy_rating: '5 sao' },
    'refrigerators',
    'cs'
  );
  assert.equal(energyVi[0]?.value, '5 sao');
  assert.equal(energyEn[0]?.value, '5 stars');
  assert.equal(energyCs[0]?.value, `5${NBSP}hvězdiček`);
  assert.equal(energyEn[0]?.numericValue, 5);
  assert.equal(energyEn[0]?.higherIsBetter, true);

  // Washing machines: drum_type, spin_rpm, washer_dryer
  const wmVi = buildCustomFieldDisplayRows(
    {
      capacity_kg: 10.5,
      drum_type: 'front_load',
      spin_rpm: 1400,
      washer_dryer: true,
    },
    'washing-machines',
    'vi'
  );
  assert.equal(wmVi[0]?.value, '10,5 kg');
  assert.equal(wmVi[1]?.value, 'Cửa trước (lồng ngang)');
  assert.equal(wmVi[2]?.value, '1.400 vòng/phút');
  assert.equal(wmVi[3]?.value, 'Có');
  assert.equal(
    buildCustomFieldDisplayRows(
      { drum_type: 'top_load', spin_rpm: 1400 },
      'washing-machines',
      'en'
    )
      .map((r) => r.value)
      .join(' | '),
    'Top-load | 1,400 RPM'
  );

  // TVs & Air purifiers (noise_db lower is better, filter_grades list)
  const tvEn = buildCustomFieldDisplayRows(
    {
      screen_size_inch: 65,
      panel_tech: 'OLED',
      resolution: '4K UHD',
      refresh_rate_hz: 120,
      smart_os: 'webOS',
    },
    'tvs',
    'en'
  );
  assert.equal(tvEn.length, 5);
  assert.equal(tvEn[0]?.value, '65 inch');
  assert.equal(tvEn[3]?.value, '120 Hz');

  const apVi = buildCustomFieldDisplayRows(
    {
      cadr_m3h: 400,
      room_area_m2: 48,
      filter_grades: ['HEPA H13', 'Carbon'],
      noise_db: 32,
      has_pm25_sensor: true,
    },
    'air-purifiers',
    'vi'
  );
  assert.equal(apVi[0]?.value, '400 m³/h');
  assert.equal(apVi[1]?.value, '48 m²');
  assert.equal(apVi[2]?.value, 'HEPA H13, Carbon');
  assert.equal(apVi[3]?.value, '32 dB');
  assert.equal(apVi[3]?.higherIsBetter, false);
  assert.equal(apVi[4]?.value, 'Có');

  // 6. Wave E2/E5/E6 services: bank-savings, internet-telecom, credit-cards, vps-hosting.
  const bankVi = buildCustomFieldDisplayRows(
    {
      tenor_label: '12 tháng',
      tenor_months: 12,
      interest_rate_pct: 5.8,
      account_type: 'online',
      product_line: 'Tiết kiệm trực tuyến',
    },
    'bank-savings',
    'vi'
  );
  assert.equal(bankVi[0]?.value, '12 tháng');
  assert.equal(bankVi[1]?.value, '12 tháng');
  assert.equal(bankVi[1]?.higherIsBetter, undefined);
  assert.equal(bankVi[2]?.value, '5,8%/năm');
  assert.equal(bankVi[2]?.higherIsBetter, true);
  assert.equal(bankVi[3]?.value, 'Gửi trực tuyến');
  assert.equal(bankVi[4]?.lang, undefined);

  const bankEn = buildCustomFieldDisplayRows(
    {
      tenor_months: 12,
      interest_rate_pct: 5.8,
      account_type: 'counter',
      product_line: 'Tiết kiệm Phát Lộc',
    },
    'bank-savings',
    'en'
  );
  assert.equal(bankEn[0]?.value, '12 months');
  assert.equal(bankEn[1]?.value, '5.8%/yr');
  assert.equal(bankEn[2]?.value, 'Over-the-counter');
  assert.equal(bankEn[3]?.lang, 'vi');

  for (const [kind, expVi, expEn] of [
    ['fiber', 'Cáp quang', 'Fiber broadband'],
    ['mobile_data', 'Data di động', 'Mobile data'],
    ['combo', 'Combo Internet & Truyền hình', 'Internet & TV combo'],
  ] as const) {
    assert.equal(
      buildCustomFieldDisplayRows(
        { package_kind: kind },
        'internet-telecom',
        'vi'
      )[0]?.value,
      expVi
    );
    assert.equal(
      buildCustomFieldDisplayRows(
        { package_kind: kind },
        'internet-telecom',
        'en'
      )[0]?.value,
      expEn
    );
  }

  // Credit cards: VND formatting across vi/en/cs, decimal percent, lang tagging, higherIsBetter.
  const ccPayload = {
    card_network: 'Visa',
    card_tier: 'Signature',
    annual_fee_vnd: 1_650_000,
    annual_fee_waiver_rule: 'Miễn phí năm đầu khi chi tiêu 2 triệu',
    cashback_rate_pct: 5,
    cashback_cap_vnd: 600_000,
    min_income_vnd: 15_000_000,
    fx_fee_pct: 1.99,
  };
  const ccVi = buildCustomFieldDisplayRows(ccPayload, 'credit-cards', 'vi');
  const ccEn = buildCustomFieldDisplayRows(ccPayload, 'credit-cards', 'en');
  const ccCs = buildCustomFieldDisplayRows(ccPayload, 'credit-cards', 'cs');
  assert.equal(ccVi[2]?.value, '1.650.000 ₫');
  assert.equal(ccEn[2]?.value, '1,650,000 ₫');
  assert.equal(ccCs[2]?.value, `1${NBSP}650${NBSP}000${NBSP}₫`);
  assert.equal(ccVi[2]?.higherIsBetter, false);
  assert.equal(ccVi[3]?.lang, undefined);
  assert.equal(ccEn[3]?.lang, 'vi');
  assert.equal(ccCs[3]?.lang, 'vi');
  assert.equal(ccVi[4]?.value, '5%');
  assert.equal(ccVi[4]?.higherIsBetter, true);
  assert.equal(ccVi[5]?.value, '600.000 ₫');
  assert.equal(ccVi[5]?.higherIsBetter, true);
  assert.equal(ccVi[6]?.value, '15.000.000 ₫');
  assert.equal(ccVi[6]?.higherIsBetter, false);
  assert.equal(ccVi[7]?.value, '1,99%');
  assert.equal(ccEn[7]?.value, '1.99%');
  assert.equal(ccCs[7]?.value, `1,99${NBSP}%`);
  assert.equal(ccVi[7]?.higherIsBetter, false);

  // VPS hosting
  const vpsVi = buildCustomFieldDisplayRows(
    {
      vcpu: 4,
      ram_gb: 8,
      storage_gb: 160,
      storage_type: 'NVMe SSD',
      bandwidth: 'Unlimited',
      bandwidth_tb: 5,
      datacenter_location: 'Hà Nội',
      virtualization: 'KVM',
      billing_cycle: 'monthly',
    },
    'vps-hosting',
    'vi'
  );
  assert.equal(vpsVi[0]?.value, '4 vCPU');
  assert.equal(vpsVi[1]?.value, '8 GB');
  assert.equal(vpsVi[2]?.value, '160 GB');
  assert.equal(vpsVi[4]?.value, 'Không giới hạn');
  assert.equal(vpsVi[5]?.value, '5 TB');
  assert.equal(vpsVi[8]?.value, 'Hàng tháng');
  assert.equal(
    buildCustomFieldDisplayRows(
      { billing_cycle: 'monthly', datacenter_location: 'Hà Nội' },
      'vps-hosting',
      'cs'
    )[1]?.value,
    'Měsíčně'
  );
  // The two big cities read in en and cs (DOS/Rate#2798); other Vietnamese
  // text is still marked `lang="vi"`.
  const hanoiEn = buildCustomFieldDisplayRows(
    { datacenter_location: 'Hà Nội' },
    'vps-hosting',
    'en'
  )[0];
  assert.equal(hanoiEn?.value, 'Hanoi');
  assert.equal(hanoiEn?.lang, undefined);
  assert.equal(
    buildCustomFieldDisplayRows(
      { datacenter_location: 'Khu công nghệ cao Hòa Lạc' },
      'vps-hosting',
      'en'
    )[0]?.lang,
    'vi'
  );

  // 7. Wave E3 retail: cosmetics, mother-baby, supplements.
  for (const form of [
    'sunscreen',
    'micellar_water',
    'cleanser',
    'serum',
    'mask',
    'toner',
    'lotion',
    'scrub',
    'balm',
    'gel',
    'cream',
    'wash',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { product_form: form },
        'cosmetics',
        locale
      )[0];
      assert.ok(
        row && row.value.length > 0 && row.value !== form,
        `${form}/${locale}`
      );
      assert.equal(row.lang, undefined);
    }
  }
  for (const [rawSkin, expectedVi, expectedEn] of [
    ['da dau mun', 'Da dầu mụn', 'Oily & acne-prone skin'],
    ['da nhay cam', 'Da nhạy cảm', 'Sensitive skin'],
    ['da kho', 'Da khô', 'Dry skin'],
    ['da hon hop', 'Da hỗn hợp', 'Combination skin'],
    ['moi loai da', 'Mọi loại da', 'All skin types'],
  ] as const) {
    assert.equal(
      buildCustomFieldDisplayRows({ skin_type: rawSkin }, 'cosmetics', 'vi')[0]
        ?.value,
      expectedVi
    );
    assert.equal(
      buildCustomFieldDisplayRows({ skin_type: rawSkin }, 'cosmetics', 'en')[0]
        ?.value,
      expectedEn
    );
  }
  for (const [country, expVi, expCs] of [
    ['France', 'Pháp', 'Francie'],
    ['Japan', 'Nhật Bản', 'Japonsko'],
    ['South Korea', 'Hàn Quốc', 'Jižní Korea'],
    ['Germany', 'Đức', 'Německo'],
    ['USA', 'Mỹ', 'USA'],
    ['Australia', 'Úc', 'Austrálie'],
    ['Switzerland', 'Thụy Sĩ', 'Švýcarsko'],
    ['UK', 'Anh', 'Spojené království'],
    ['Vietnam', 'Việt Nam', 'Vietnam'],
    ['Canada', 'Canada', 'Kanada'],
    ['New Zealand', 'New Zealand', 'Nový Zéland'],
    ['Thailand', 'Thái Lan', 'Thajsko'],
    ['Netherlands', 'Hà Lan', 'Nizozemsko'],
    ['Italy', 'Ý', 'Itálie'],
  ] as const) {
    assert.equal(
      buildCustomFieldDisplayRows(
        { origin_country: country },
        'cosmetics',
        'vi'
      )[0]?.value,
      expVi
    );
    assert.equal(
      buildCustomFieldDisplayRows(
        { origin_country: country },
        'cosmetics',
        'cs'
      )[0]?.value,
      expCs
    );
  }

  for (const ptype of [
    'formula_milk',
    'liquid_milk',
    'diaper',
    'feeding_bottle',
    'pacifier_teat',
    'baby_food',
  ] as const) {
    assert.notEqual(
      buildCustomFieldDisplayRows(
        { product_type: ptype },
        'mother-baby',
        'vi'
      )[0]?.value,
      ptype
    );
  }
  const mbRows = buildCustomFieldDisplayRows(
    { age_range_months: '0-6', diaper_count: 60 },
    'mother-baby',
    'vi'
  );
  assert.equal(mbRows[0]?.value, '0-6 tháng');
  assert.equal(mbRows[1]?.value, '60 miếng');
  assert.equal(mbRows[1]?.higherIsBetter, true);
  assert.equal(
    buildCustomFieldDisplayRows(
      { age_range_months: '6+' },
      'mother-baby',
      'en'
    )[0]?.value,
    '6+ months'
  );

  for (const form of [
    'effervescent',
    'softgel',
    'capsule',
    'tablet',
    'liquid',
    'gummy',
    'powder',
    'drops',
    'spray',
  ] as const) {
    assert.notEqual(
      buildCustomFieldDisplayRows({ dosage_form: form }, 'supplements', 'vi')[0]
        ?.value,
      form
    );
  }
  for (const benefit of [
    'bone_joint',
    'energy_vitality',
    'immunity',
    'digestive_gut',
    'brain_sleep',
    'heart_eye',
    'women_hormone',
    'liver',
    'skin_beauty',
  ] as const) {
    assert.notEqual(
      buildCustomFieldDisplayRows(
        { target_benefit: benefit },
        'supplements',
        'vi'
      )[0]?.value,
      benefit
    );
  }
  const suppEn = buildCustomFieldDisplayRows(
    {
      serving_size: '2 capsules daily',
      key_actives: ['Vitamin D3', 'K2'],
      is_otc_safe: true,
    },
    'supplements',
    'vi'
  );
  assert.equal(suppEn[0]?.lang, 'en');
  assert.equal(suppEn[1]?.value, 'Vitamin D3, K2');
  assert.equal(suppEn[2]?.value, 'Có');

  // 8. Wave E6 monitors & cameras.
  const monVi = buildCustomFieldDisplayRows(
    {
      size_inch: 27,
      panel_type: 'QD-OLED',
      resolution: '2560 x 1440',
      refresh_rate_hz: 360,
      response_time_ms: 0.03,
      curved: false,
      usb_c_pd_w: 90,
    },
    'monitors',
    'vi'
  );
  assert.equal(monVi[0]?.value, '27 inch');
  assert.equal(monVi[3]?.value, '360 Hz');
  assert.equal(monVi[4]?.value, '0,03 ms');
  assert.equal(monVi[4]?.higherIsBetter, false);
  assert.equal(monVi[5]?.value, 'Màn hình phẳng');
  assert.equal(monVi[6]?.value, '90 W');
  assert.equal(
    buildCustomFieldDisplayRows({ curved: true }, 'monitors', 'en')[0]?.value,
    'Curved'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ curved: true }, 'monitors', 'cs')[0]?.value,
    'Zakřivený'
  );

  const camEn = buildCustomFieldDisplayRows(
    {
      camera_type: 'mirrorless',
      sensor_format: 'full_frame',
      megapixels: 33,
      video_resolution: '4K 60fps',
      lens_mount: 'Sony E',
      ibis: true,
    },
    'cameras',
    'en'
  );
  assert.equal(camEn[0]?.value, 'Mirrorless');
  assert.equal(camEn[1]?.value, 'Full-Frame');
  assert.equal(camEn[2]?.value, '33 MP');
  assert.equal(camEn[2]?.higherIsBetter, true);
  assert.equal(camEn[5]?.value, 'Yes');

  // 9. Unknown future key fallback & canonical ordering.
  assert.equal(humanizeCustomFieldKey('warranty_months'), 'Warranty months');
  assert.equal(humanizeCustomFieldKey('usb_c_ports'), 'USB c ports');
  assert.deepEqual(
    orderCustomFieldKeys(
      ['z_extra', 'curved', 'a_extra', 'size_inch'],
      'monitors'
    ),
    ['size_inch', 'curved', 'a_extra', 'z_extra']
  );

  // 10. ProductSpecsExportToolbar custom export rows + smartphone 13-row invariant.
  const phoneRows = buildProductSpecExportRows({}, {}, 'smartphones');
  assert.equal(phoneRows.length, 13);
  const monCustomExport = buildCustomFieldExportRows(
    { size_inch: 27, refresh_rate_hz: 165, curved: false },
    'monitors',
    'vi'
  );
  assert.equal(monCustomExport.length, 3);
  const monExport = buildProductSpecExportRows(
    { custom_fields: { size_inch: 27, refresh_rate_hz: 165, curved: false } },
    {},
    'monitors',
    monCustomExport
  );
  assert.ok(
    monExport.some(
      ([, attr, val]) => attr === 'Tần số quét' && val === '165 Hz'
    )
  );
  assert.ok(
    monExport.some(
      ([, attr, val]) =>
        attr === 'Thiết kế màn hình' && val === 'Màn hình phẳng'
    )
  );
  // Fallback export path when customExportRows is omitted still emits sanitized custom_fields.
  const monFallbackExport = buildProductSpecExportRows(
    { custom_fields: { size_inch: 27, curved: true } },
    {},
    'monitors'
  );
  assert.ok(
    monFallbackExport.some(
      ([grp, attr, val]) =>
        grp === 'Category specifications' &&
        attr === 'Size inch' &&
        val === '27'
    )
  );

  // 11. Perf-budget architectural guard: ProductSpecsExportToolbar stays free of custom-fields-display.
  const toolbarSrc = readFileSync(
    new URL(
      '../../components/leaderboard/ProductSpecsExportToolbar.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.equal(
    toolbarSrc.includes('custom-fields-display'),
    false,
    'ProductSpecsExportToolbar must not bundle custom-fields-display into /smartphones/[slug] client JS'
  );
  const detailSrc = readFileSync(
    new URL('../../app/[locale]/smartphones/[slug]/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(detailSrc.includes('data-testid="custom-fields-spec-card"'));
  assert.ok(
    detailSrc.includes('...(customExportRows ? { customExportRows } : {})')
  );

  // 12. CompareWorkspace custom_fields synthesis, ordering, winner direction, diff-only & specPart.
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  const {
    buildSpecGroups,
    filterSpecGroupsForCategory,
    buildCustomFieldsCompareGroup,
    mergeCustomFieldsCompareGroup,
  } = await import('../../components/compare/CompareWorkspace');
  const t = ((k: string) => k) as unknown as Parameters<
    typeof buildSpecGroups
  >[0];

  const phoneNoCustom = {
    id: 'p1',
    slug: 'iphone-16',
    specifications: {},
  } as unknown as MasterProduct;
  assert.equal(
    buildCustomFieldsCompareGroup([phoneNoCustom], 'smartphones', 'vi'),
    null
  );

  const cardA = {
    id: 'cc1',
    slug: 'vib-cashback',
    specifications: {
      category_slug: 'credit-cards',
      custom_fields: {
        card_network: 'Mastercard',
        annual_fee_vnd: 0,
        cashback_rate_pct: 6,
        fx_fee_pct: 1.99,
        annual_fee_waiver_rule: 'Miễn phí trọn đời',
      },
    },
  } as unknown as MasterProduct;
  const cardB = {
    id: 'cc2',
    slug: 'vpbank-stepup',
    specifications: {
      category_slug: 'credit-cards',
      custom_fields: {
        card_network: 'Mastercard',
        annual_fee_vnd: 1_650_000,
        cashback_rate_pct: 15,
        fx_fee_pct: 3.5,
      },
    },
  } as unknown as MasterProduct;

  const customGroup = buildCustomFieldsCompareGroup(
    [cardA, cardB],
    'credit-cards',
    'en'
  );
  assert.ok(customGroup, 'expected synthesized custom_fields compare group');
  assert.equal(customGroup.id, 'custom_fields');
  assert.equal(customGroup.title, 'Card fees & rewards');
  assert.deepEqual(
    customGroup.rows.map((r) => r.id),
    [
      'custom_card_network',
      'custom_annual_fee_vnd',
      'custom_annual_fee_waiver_rule',
      'custom_cashback_rate_pct',
      'custom_fx_fee_pct',
    ]
  );

  const merged = mergeCustomFieldsCompareGroup(
    filterSpecGroupsForCategory(buildSpecGroups(t, 'en'), 'credit-cards'),
    customGroup
  );
  assert.equal(merged[0]?.id, 'market_trust');
  assert.equal(merged[1]?.id, 'custom_fields');
  assert.equal(merged[2]?.id, 'availability');

  const feeRow = customGroup.rows.find(
    (r) => r.id === 'custom_annual_fee_vnd'
  )!;
  assert.equal(feeRow.higherIsBetter, false);
  assert.equal(feeRow.numericValue?.(cardA), 0);
  assert.equal(feeRow.numericValue?.(cardB), 1_650_000);
  assert.equal(feeRow.renderValue(cardA), '0 ₫');
  assert.equal(feeRow.renderValue(cardB), '1,650,000 ₫');

  const cashbackRow = customGroup.rows.find(
    (r) => r.id === 'custom_cashback_rate_pct'
  )!;
  assert.equal(cashbackRow.higherIsBetter, true);
  assert.equal(cashbackRow.numericValue?.(cardA), 6);
  assert.equal(cashbackRow.numericValue?.(cardB), 15);

  const networkRow = customGroup.rows.find(
    (r) => r.id === 'custom_card_network'
  )!;
  assert.equal(
    compareRowIsShown(
      [networkRow.renderValue(cardA), networkRow.renderValue(cardB)],
      true
    ),
    false,
    'identical custom_fields row hides under showDiffOnly'
  );
  assert.equal(
    compareRowIsShown(
      [feeRow.renderValue(cardA), feeRow.renderValue(cardB)],
      true
    ),
    true,
    'differing custom_fields row stays visible under showDiffOnly'
  );

  const waiverRow = customGroup.rows.find(
    (r) => r.id === 'custom_annual_fee_waiver_rule'
  )!;
  assert.doesNotMatch(waiverRow.renderValue(cardA), /[\uE000\uE001]/);
  assert.deepEqual(waiverRow.renderLocalizedCell!(cardA), {
    text: 'Miễn phí trọn đời',
    lang: 'vi',
  });
  assert.deepEqual(waiverRow.renderLocalizedCell!(cardB), { text: '-' });

  // 13. Round 1 P1/P2/P3 regression checks (#1980):
  // - Never split enum values on `/` ("2GB/ngày", "30GB/tháng", "1/1.3-inch")
  assert.equal(
    buildCustomFieldDisplayRows(
      { data_quota: '2GB/ngày' },
      'internet-telecom',
      'vi'
    )[0]?.value,
    '2GB/ngày'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { data_quota: '2GB/ngày' },
      'internet-telecom',
      'en'
    )[0]?.lang,
    'vi'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { data_quota: '30GB/tháng' },
      'internet-telecom',
      'en'
    )[0]?.value,
    '30GB/tháng'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { sensor_format: '1/1.3-inch' },
      'cameras',
      'en'
    )[0]?.value,
    '1/1.3-inch'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { sensor_format: '1/1.7-inch' },
      'cameras',
      'en'
    )[0]?.value,
    '1/1.7-inch'
  );
  // Multi-value enums split on comma/semicolon only when at least one part matches
  assert.equal(
    buildCustomFieldDisplayRows(
      { skin_type: 'da dau mun, da nhay cam' },
      'cosmetics',
      'vi'
    )[0]?.value,
    'Da dầu mụn, Da nhạy cảm'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bandwidth: 'Custom plan, peak burst' },
      'vps-hosting',
      'en'
    )[0]?.value,
    'Custom plan, peak burst'
  );

  // - Linear ReDoS timing guard on exported formatCustomFieldEntry (< 20ms)
  {
    const elapsed = timeBest(() => {
      formatCustomFieldEntry(
        'energy_rating',
        '5' + ' '.repeat(15_000) + 'x',
        'en'
      );
      formatCustomFieldEntry(
        'age_range_months',
        '0-6' + ' '.repeat(15_000) + 'x',
        'en'
      );
      formatCustomFieldEntry('bandwidth', ' '.repeat(15_000) + 'x', 'en');
      formatCustomFieldEntry(
        'tenor_label',
        '12' + ' '.repeat(15_000) + 'x',
        'vi'
      );
    }, 20).ms;
    assert.ok(
      elapsed < 20,
      `Expected linear formatCustomFieldEntry runtime (<20ms), got ${elapsed.toFixed(2)}ms`
    );
  }

  // - Missing live camera_type & vps-hosting bandwidth entries
  assert.equal(
    buildCustomFieldDisplayRows(
      { camera_type: '360_camera' },
      'cameras',
      'vi'
    )[0]?.value,
    'Camera 360'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { camera_type: '360_camera' },
      'cameras',
      'cs'
    )[0]?.value,
    '360° kamera'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { camera_type: 'vlog_camera' },
      'cameras',
      'en'
    )[0]?.value,
    'Vlog camera'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ bandwidth: 'shared' }, 'vps-hosting', 'vi')[0]
      ?.value,
    'Chia sẻ'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ bandwidth: 'shared' }, 'vps-hosting', 'cs')[0]
      ?.value,
    'Sdílená'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bandwidth: 'Unlimited (100 Mbps)' },
      'vps-hosting',
      'vi'
    )[0]?.value,
    'Không giới hạn (100 Mbps)'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bandwidth: 'Unlimited (100 Mbps)' },
      'vps-hosting',
      'en'
    )[0]?.value,
    'Unlimited (100 Mbps)'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bandwidth: 'Unlimited (100 Mbps)' },
      'vps-hosting',
      'cs'
    )[0]?.value,
    'Neomezený (100 Mbps)'
  );

  // - Compare pre-localized cell bypasses phone localizeSpecValue (no half-translated mashup)
  const cardMashup = {
    id: 'cc3',
    slug: 'card-mashup',
    specifications: {
      category_slug: 'credit-cards',
      custom_fields: {
        annual_fee_waiver_rule: 'Không hỗ trợ trả góp',
      },
    },
  } as unknown as MasterProduct;
  for (const loc of ['en', 'cs'] as const) {
    const grp = buildCustomFieldsCompareGroup(
      [cardMashup],
      'credit-cards',
      loc
    )!;
    const row = grp.rows[0]!;
    assert.equal(row.renderValue(cardMashup), 'Không hỗ trợ trả góp');
    assert.deepEqual(row.renderLocalizedCell!(cardMashup), {
      text: 'Không hỗ trợ trả góp',
      lang: 'vi',
    });
  }

  // - Markdown export escapes pipes on all 3 cells (group, attribute, value)
  const mdOut = formatSpecsMarkdownTable('Demo', 'Acme', 'Fair', [
    ['Group | A', 'Attr | B', 'Val | C'],
  ]);
  assert.ok(
    mdOut.includes('| Group / A | Attr / B | Val / C |'),
    `Expected all 3 Markdown columns pipe-escaped, got:\n${mdOut}`
  );

  // - Singular/plural specSectionBadge across vi/en/cs
  assert.equal(
    specSectionBadge(getSpecUiDictionary('vi'), 1),
    '1 nhóm thông số'
  );
  assert.equal(specSectionBadge(getSpecUiDictionary('en'), 1), '1 spec group');
  assert.equal(specSectionBadge(getSpecUiDictionary('en'), 2), '2 spec groups');
  assert.equal(specSectionBadge(getSpecUiDictionary('en'), 0), '0 spec groups');
  assert.equal(
    specSectionBadge(getSpecUiDictionary('cs'), 1),
    '1 skupina parametrů'
  );
  assert.equal(
    specSectionBadge(getSpecUiDictionary('cs'), 2),
    '2 skupiny parametrů'
  );
  assert.equal(
    specSectionBadge(getSpecUiDictionary('cs'), 4),
    '4 skupiny parametrů'
  );
  assert.equal(
    specSectionBadge(getSpecUiDictionary('cs'), 5),
    '5 skupin parametrů'
  );
  assert.equal(
    specSectionBadge(getSpecUiDictionary('cs'), 0),
    '0 skupin parametrů'
  );

  // - P3 formatting polish: sentence-case volume_ml_g, single-value age_range_months, short tenor_label
  assert.equal(customFieldLabel('volume_ml_g', 'en'), 'Volume / weight');
  assert.equal(customFieldLabel('volume_ml_g', 'cs'), 'Objem / hmotnost');
  assert.equal(
    buildCustomFieldDisplayRows(
      { age_range_months: '12 tháng' },
      'mother-baby',
      'vi'
    )[0]?.value,
    '12 tháng'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { age_range_months: '12 tháng' },
      'mother-baby',
      'en'
    )[0]?.value,
    '12 months'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { age_range_months: '12 tháng' },
      'mother-baby',
      'cs'
    )[0]?.value,
    `12${NBSP}měsíců`
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { tenor_label: '7 ngày' },
      'bank-savings',
      'en'
    )[0]?.value,
    '7 days'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { tenor_label: '7 ngày' },
      'bank-savings',
      'cs'
    )[0]?.value,
    `7${NBSP}dní`
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { tenor_label: '1 tuần' },
      'bank-savings',
      'en'
    )[0]?.value,
    '1 week'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { tenor_label: '1 tuần' },
      'bank-savings',
      'cs'
    )[0]?.value,
    `1${NBSP}týden`
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { tenor_label: '1-2 tuần' },
      'bank-savings',
      'en'
    )[0]?.value,
    '1-2 weeks'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { tenor_label: '1-2 tuần' },
      'bank-savings',
      'cs'
    )[0]?.value,
    `1-2${NBSP}týdny`
  );

  // Banks custom_fields formatting across all 4 bank_type enum values & 8 fields (#2157)
  const bankTypePairs = [
    ['state_owned', 'Ngân hàng TM Nhà nước (Big4)'],
    ['joint_stock', 'Ngân hàng TMCP'],
    ['foreign', 'Ngân hàng 100% vốn nước ngoài'],
    ['digital_bank', 'Ngân hàng số'],
  ] as const;
  for (const [code, expectedVi] of bankTypePairs) {
    assert.equal(
      buildCustomFieldDisplayRows({ bank_type: code }, 'banks', 'vi')[0]?.value,
      expectedVi
    );
  }
  const bankRows = buildCustomFieldDisplayRows(
    {
      bank_type: 'joint_stock',
      bank_code: 'TCB',
      stock_ticker: 'HOSE: TCB',
      established_year: 1993,
      headquarters: 'Hà Nội',
      hotline: '1800 588 822',
      official_website: 'https://techcombank.com',
      deposit_insurance: true,
    },
    'banks',
    'vi'
  );
  assert.equal(bankRows.length, 8);
  assert.equal(bankRows[0]?.value, 'Ngân hàng TMCP');
  assert.equal(bankRows[1]?.value, 'TCB');
  assert.equal(bankRows[2]?.value, 'HOSE: TCB');
  assert.equal(bankRows[3]?.value, '1993');
  assert.equal(bankRows[4]?.value, 'Hà Nội');
  assert.equal(bankRows[5]?.value, '1800 588 822');
  assert.equal(bankRows[6]?.value, 'https://techcombank.com');
  assert.equal(bankRows[7]?.value, 'Có');

  // 14. Wave H-L importer parity cross-check & Wave L place formatting (#2333).
  // Every `fields.<key>` emitted by extractWaveE1CustomFields .. extractPlaceCustomFields
  // in product-normalizer.ts must resolve to a localized metadata label (never raw fallback).
  const normalizerSrc = readFileSync(
    new URL(
      '../../../../importer/src/shopee/product-normalizer.ts',
      import.meta.url
    ),
    'utf8'
  );
  const extractorStart = normalizerSrc.indexOf(
    'export function extractWaveE1CustomFields('
  );
  const extractorEnd = normalizerSrc.indexOf('export class ProductNormalizer');
  assert.ok(
    extractorStart >= 0 && extractorEnd > extractorStart,
    'Expected extractor range in product-normalizer.ts'
  );
  const extractorSlice = normalizerSrc.slice(extractorStart, extractorEnd);
  const emittedKeys = new Set<string>();
  for (const match of extractorSlice.matchAll(/\bfields\.([a-z0-9_]+)\s*=/g)) {
    emittedKeys.add(match[1]!);
  }
  assert.ok(
    emittedKeys.size >= 60,
    `Expected >= 60 emitted keys across Waves E1/H/I/J/L, got ${emittedKeys.size}`
  );
  for (const emittedKey of emittedKeys) {
    const resolvedKey = Object.hasOwn(CUSTOM_FIELD_KEY_ALIASES, emittedKey)
      ? CUSTOM_FIELD_KEY_ALIASES[emittedKey]!
      : emittedKey;
    assert.ok(
      Object.hasOwn(CUSTOM_FIELD_METADATA, resolvedKey),
      `Emitted key "${emittedKey}" (resolved: "${resolvedKey}") is missing from CUSTOM_FIELD_METADATA`
    );
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const label = customFieldLabel(emittedKey, locale);
      assert.ok(
        label.trim().length > 0 && !label.includes('_'),
        `Label for "${emittedKey}" (${locale}) invalid: "${label}"`
      );
      assert.doesNotMatch(
        label,
        /[\u2013\u2014]|&\x6ddash;/,
        `Label for "${emittedKey}" (${locale}) must not contain em/en-dash`
      );
    }
  }

  // Wave H & Wave E2 formatting enhancements: duration, formula_stage, skin_type aliases.
  assert.equal(
    buildCustomFieldDisplayRows(
      { duration: '12 tháng' },
      'internet-telecom',
      'en'
    )[0]?.value,
    '12 months'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { duration: '12 tháng' },
      'internet-telecom',
      'cs'
    )[0]?.value,
    `12${NBSP}měsíců`
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { duration: '7 ngày' },
      'internet-telecom',
      'en'
    )[0]?.value,
    '7 days'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { formula_stage: 'Số 1' },
      'mother-baby',
      'en'
    )[0]?.value,
    'Stage 1'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { formula_stage: 'Stage 2' },
      'mother-baby',
      'vi'
    )[0]?.value,
    'Số 2'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { formula_stage: 'Số 3' },
      'mother-baby',
      'cs'
    )[0]?.value,
    'Stupeň 3'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ skin_type: 'oily' }, 'cosmetics', 'cs')[0]
      ?.value,
    'Mastná pleť'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ skin_type: 'normal' }, 'cosmetics', 'vi')[0]
      ?.value,
    'Da thường'
  );

  // Wave L restaurants: all 11 cuisines, 6 service styles, dietary options, amenities (string & array).
  for (const cuisine of [
    'seafood',
    'vegetarian',
    'japanese',
    'korean',
    'chinese',
    'thai',
    'indian',
    'italian',
    'western_steak',
    'hotpot_bbq',
    'vietnamese',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { cuisine_type: cuisine },
        'restaurants',
        locale
      )[0];
      assert.ok(row && row.value !== cuisine && row.lang === undefined);
    }
  }
  for (const style of [
    'buffet',
    'omakase',
    'fine_dining',
    'fast_casual',
    'a_la_carte',
    'street_food',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { service_style: style },
        'restaurants',
        locale
      )[0];
      assert.ok(row && row.value !== style && row.lang === undefined);
    }
  }
  const restVi = buildCustomFieldDisplayRows(
    {
      amenities: 'Private room, Outdoor seating, Delivery, Wi-Fi',
      dietary_options: ['Vegetarian', 'Vegan', 'Halal', 'Gluten-free'],
      service_style: 'buffet',
      cuisine_type: 'seafood',
    },
    'restaurants',
    'vi'
  );
  assert.deepEqual(
    restVi.map((r) => r.key),
    ['cuisine_type', 'service_style', 'dietary_options', 'amenities']
  );
  assert.equal(restVi[0]?.value, 'Hải sản');
  assert.equal(restVi[1]?.value, 'Buffet tự chọn');
  assert.equal(restVi[2]?.value, 'Chay, Thuần chay, Halal, Không gluten');
  assert.equal(
    restVi[3]?.value,
    'Phòng riêng, Chỗ ngồi ngoài trời, Giao hàng, Wi-Fi'
  );
  assert.equal(restVi[2]?.lang, undefined);
  assert.equal(restVi[3]?.lang, undefined);
  assert.equal(
    buildCustomFieldDisplayRows(
      { dietary_options: 'Vegetarian, Vegan, Halal, Gluten-free' },
      'restaurants',
      'cs'
    )[0]?.value,
    'Vegetariánské, Veganské, Halal, Bezlepkové'
  );

  // Wave L cafes: styles, drink focus, booleans, 24/7 amenity.
  for (const style of [
    'specialty_roastery',
    'work_study',
    'tea_milk_tea',
    'garden_scenic',
    'bakery_cafe',
    'pet_cafe',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { cafe_style: style },
        'cafes',
        locale
      )[0];
      assert.ok(row && row.value !== style && row.lang === undefined);
    }
  }
  const cafeCs = buildCustomFieldDisplayRows(
    {
      cafe_style: 'specialty_roastery',
      drink_focus: 'Coffee, Matcha, Milk tea, Tea, Bakery',
      has_wifi: true,
      has_power_outlets: false,
      amenities: ['24/7', 'Air conditioning', 'Pet-friendly'],
    },
    'cafes',
    'cs'
  );
  assert.equal(cafeCs[0]?.value, 'Výběrová káva a pražírna');
  assert.equal(
    cafeCs[1]?.value,
    'Káva, Matcha, Mléčný čaj, Čaj, Pečivo a zákusky'
  );
  assert.equal(cafeCs[2]?.value, 'Ano');
  assert.equal(cafeCs[3]?.value, 'Ne');
  assert.equal(
    cafeCs[4]?.value,
    'Otevřeno 24/7, Klimatizace, Vhodné pro mazlíčky'
  );
  assert.equal(cafeCs[4]?.lang, undefined);

  // Wave L hotels: property_type, hospitality star_rating tier, room_count plurals, amenities.
  for (const ptype of [
    'resort',
    'boutique_hotel',
    'aparthotel',
    'business_hotel',
    'hotel',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { property_type: ptype },
        'hotels',
        locale
      )[0];
      assert.ok(row && row.value !== ptype && row.lang === undefined);
    }
  }
  const hotelVi = buildCustomFieldDisplayRows(
    {
      property_type: 'resort',
      star_rating: 5,
      room_count: 280,
      amenities:
        'Swimming pool, Gym, Spa, Breakfast included, Airport shuttle, Beachfront',
    },
    'hotels',
    'vi'
  );
  assert.equal(hotelVi[0]?.value, 'Khu nghỉ dưỡng');
  assert.equal(hotelVi[1]?.label, 'Hạng sao khách sạn');
  assert.equal(hotelVi[1]?.value, '5 sao');
  assert.equal(hotelVi[1]?.numericValue, 5);
  assert.equal(hotelVi[1]?.higherIsBetter, true);
  assert.equal(hotelVi[2]?.value, '280 phòng');
  assert.equal(hotelVi[2]?.numericValue, 280);
  assert.equal(hotelVi[2]?.higherIsBetter, true);
  assert.equal(
    hotelVi[3]?.value,
    'Hồ bơi, Phòng gym, Spa, Bao gồm bữa sáng, Đưa đón sân bay, Giáp biển'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ star_rating: 5 }, 'hotels', 'en')[0]?.value,
    '5-star'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ star_rating: 5 }, 'hotels', 'cs')[0]?.value,
    `5${NBSP}hvězdiček`
  );
  assert.equal(
    buildCustomFieldDisplayRows({ star_rating: 4 }, 'hotels', 'cs')[0]?.value,
    `4${NBSP}hvězdičky`
  );
  assert.equal(
    buildCustomFieldDisplayRows({ star_rating: 1 }, 'hotels', 'cs')[0]?.value,
    `1${NBSP}hvězdička`
  );
  assert.equal(
    buildCustomFieldDisplayRows({ room_count: 1 }, 'hotels', 'en')[0]?.value,
    '1 room'
  );
  assert.equal(
    buildCustomFieldDisplayRows({ room_count: 3 }, 'hotels', 'cs')[0]?.value,
    `3${NBSP}pokoje`
  );
  assert.equal(
    buildCustomFieldDisplayRows({ room_count: 280 }, 'hotels', 'cs')[0]?.value,
    `280${NBSP}pokojů`
  );

  // Wave L homestays: lodging_type, bedroom_count, max_guests, amenities.
  for (const lodging of [
    'farmstay',
    'glamping',
    'villa',
    'bungalow',
    'serviced_apartment',
    'homestay',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { lodging_type: lodging },
        'homestays',
        locale
      )[0];
      assert.ok(row && row.value !== lodging && row.lang === undefined);
    }
  }
  const homestayEn = buildCustomFieldDisplayRows(
    {
      lodging_type: 'villa',
      bedroom_count: 4,
      max_guests: 10,
      amenities: 'Kitchen, BBQ, Balcony / View, Self check-in',
    },
    'homestays',
    'en'
  );
  assert.equal(homestayEn[0]?.value, 'Villa');
  assert.equal(homestayEn[1]?.value, '4 bedrooms');
  assert.equal(homestayEn[2]?.value, '10 guests');
  assert.equal(
    homestayEn[3]?.value,
    'Kitchen, BBQ, Balcony / View, Self check-in'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bedroom_count: 1, max_guests: 1 },
      'homestays',
      'en'
    )
      .map((r) => r.value)
      .join(' | '),
    '1 bedroom | 1 guest'
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bedroom_count: 3, max_guests: 4 },
      'homestays',
      'cs'
    )
      .map((r) => r.value)
      .join(' | '),
    `3${NBSP}ložnice | 4${NBSP}hosté`
  );
  assert.equal(
    buildCustomFieldDisplayRows(
      { bedroom_count: 5, max_guests: 10 },
      'homestays',
      'cs'
    )
      .map((r) => r.value)
      .join(' | '),
    `5${NBSP}ložnic | 10${NBSP}hostů`
  );

  // Wave L dental-clinics, gyms-fitness, spas-aesthetics, english-centers.
  const dentalVi = buildCustomFieldDisplayRows(
    {
      facility_type: 'clinic_chain',
      dental_services:
        'Implant, Orthodontics, Cosmetic veneers / Crowns, Teeth whitening, General dentistry, Pediatric dentistry',
      equipment: 'CT Cone Beam 3D, iTero / 3D Scanner, CAD/CAM',
      amenities: 'Installment plan, Appointment booking, Parking',
    },
    'dental-clinics',
    'vi'
  );
  assert.equal(dentalVi[0]?.value, 'Hệ thống phòng khám');
  assert.equal(
    dentalVi[1]?.value,
    'Cấy ghép Implant, Chỉnh nha / Niềng răng, Bọc răng sứ & Dán sứ, Tẩy trắng răng, Nha khoa tổng quát, Nha khoa trẻ em'
  );
  assert.equal(
    dentalVi[2]?.value,
    'Chụp CT Cone Beam 3D, Máy quét dấu răng iTero 3D, Công nghệ CAD/CAM'
  );
  assert.equal(dentalVi[3]?.value, 'Hỗ trợ trả góp, Đặt lịch hẹn, Chỗ đỗ xe');
  assert.equal(dentalVi[1]?.lang, undefined);
  assert.equal(dentalVi[2]?.lang, undefined);

  const gymCs = buildCustomFieldDisplayRows(
    {
      facility_type: 'boxing_martial_arts',
      training_programs:
        'Gym / Strength, Yoga, Pilates, Group classes, Personal training (PT), Boxing / Kickfit',
      is_24_7: true,
      facilities:
        'Swimming pool, Sauna / Steam, Locker & Shower, Parking, InBody scan',
    },
    'gyms-fitness',
    'cs'
  );
  assert.equal(gymCs[0]?.value, 'Klub boxu a bojových umění');
  assert.equal(
    gymCs[1]?.value,
    'Posilovna a silový trénink, Jóga, Pilates, Skupinové lekce, Osobní trenér (PT), Box a kickfit'
  );
  assert.equal(gymCs[2]?.value, 'Ano');
  assert.equal(
    gymCs[3]?.value,
    'Bazén, Sauna / Pára, Skříňky a sprchy, Parkování, Měření InBody'
  );
  assert.equal(gymCs[1]?.lang, undefined);
  assert.equal(gymCs[3]?.lang, undefined);

  const spaVi = buildCustomFieldDisplayRows(
    {
      facility_type: 'aesthetic_hospital',
      treatments:
        'Acne & Skincare, Laser & Rejuvenation, Hair removal, Massage & Relaxation, Whitening & Peel, Injectable / Filler / Botox',
      amenities: ['Private room', 'Sauna / Steam', 'Parking'],
    },
    'spas-aesthetics',
    'vi'
  );
  assert.equal(spaVi[0]?.value, 'Bệnh viện thẩm mỹ');
  assert.equal(
    spaVi[1]?.value,
    'Trị mụn & Chăm sóc da, Laser & Trẻ hóa da, Triệt lông, Massage & Thư giãn, Tắm trắng & Peel da, Tiêm thẩm mỹ (Filler / Botox)'
  );
  assert.equal(spaVi[2]?.value, 'Phòng riêng, Xông hơi / Sauna, Chỗ đỗ xe');

  const engVi = buildCustomFieldDisplayRows(
    {
      exam_tracks:
        'IELTS, TOEIC, TOEFL, Cambridge, SAT, Communication, Kids & Teens, Business English',
      delivery_modes: 'In-person, Online, 1-on-1',
      has_native_teachers: true,
      target_score: 'IELTS 7.0+',
    },
    'english-centers',
    'vi'
  );
  assert.equal(
    engVi[0]?.value,
    'Luyện thi IELTS, Luyện thi TOEIC, Luyện thi TOEFL, Chứng chỉ Cambridge, Luyện thi SAT, Tiếng Anh giao tiếp, Tiếng Anh trẻ em & thiếu niên, Tiếng Anh thương mại'
  );
  assert.equal(
    engVi[1]?.value,
    'Học trực tiếp tại trung tâm, Học trực tuyến (Online), Kèm 1-1'
  );
  assert.equal(engVi[2]?.value, 'Có');
  assert.equal(engVi[3]?.value, 'IELTS 7.0+');
  assert.equal(engVi[3]?.lang, undefined);

  // CompareWorkspace support for Wave L hotel custom_fields (star_rating & room_count winner direction).
  const hotelA = {
    id: 'h1',
    slug: 'hotel-a',
    specifications: {
      category_slug: 'hotels',
      custom_fields: {
        property_type: 'hotel',
        star_rating: 5,
        room_count: 280,
      },
    },
  } as unknown as MasterProduct;
  const hotelB = {
    id: 'h2',
    slug: 'hotel-b',
    specifications: {
      category_slug: 'hotels',
      custom_fields: {
        property_type: 'boutique_hotel',
        star_rating: 4,
        room_count: 75,
      },
    },
  } as unknown as MasterProduct;
  const hotelCompare = buildCustomFieldsCompareGroup(
    [hotelA, hotelB],
    'hotels',
    'cs'
  )!;
  assert.equal(hotelCompare.title, 'Parametry hotelu a vybavení');
  const starRow = hotelCompare.rows.find((r) => r.id === 'custom_star_rating')!;
  assert.equal(starRow.higherIsBetter, true);
  assert.equal(starRow.renderValue(hotelA), `5${NBSP}hvězdiček`);
  assert.equal(starRow.renderValue(hotelB), `4${NBSP}hvězdičky`);

  // 15. Wave O bank-branches display parity across vi/en/cs (#2356).
  for (const branchType of [
    'headquarters',
    'main_branch',
    'branch',
    'transaction_office',
    'atm_kiosk',
    'priority_lounge',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { branch_type: branchType },
        'bank-branches',
        locale
      )[0];
      assert.ok(
        row && row.value !== branchType && row.lang === undefined,
        `bank-branches branch_type=${branchType} (${locale}) must be localized`
      );
    }
  }

  for (const service of [
    'atm',
    'cdm',
    'teller',
    'foreign_exchange',
    'safe_deposit',
    'wealth_management',
    'business_banking',
    'mortgage',
  ] as const) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const row = buildCustomFieldDisplayRows(
        { services: service },
        'bank-branches',
        locale
      )[0];
      assert.ok(
        row && row.value !== service && row.lang === undefined,
        `bank-branches service=${service} (${locale}) must be localized`
      );
    }
  }

  const branchVi = buildCustomFieldDisplayRows(
    {
      has_parking: true,
      open_saturday: false,
      cdm_deposit: true,
      atm_24_7: true,
      services:
        'atm, cdm, teller, foreign_exchange, safe_deposit, wealth_management, business_banking, mortgage',
      branch_type: 'priority_lounge',
    },
    'bank-branches',
    'vi'
  );
  assert.deepEqual(
    branchVi.map((r) => r.key),
    [
      'branch_type',
      'services',
      'atm_24_7',
      'cdm_deposit',
      'open_saturday',
      'has_parking',
    ]
  );
  assert.equal(branchVi[0]?.value, 'Trung tâm khách hàng ưu tiên');
  assert.equal(
    branchVi[1]?.value,
    'Rút tiền ATM, Nộp tiền tự động CDM, Giao dịch tại quầy, Thu đổi ngoại tệ, Thuê két sắt an toàn, Quản lý tài sản & ưu tiên, Khách hàng doanh nghiệp, Vay mua nhà & thế chấp'
  );
  assert.equal(branchVi[1]?.lang, undefined);
  assert.equal(branchVi[2]?.value, 'Có ATM 24/7');
  assert.equal(branchVi[3]?.value, 'Có máy nộp tiền CDM');
  assert.equal(branchVi[4]?.value, 'Không');
  assert.equal(branchVi[5]?.value, 'Có');

  const branchEn = buildCustomFieldDisplayRows(
    {
      branch_type: 'atm_kiosk',
      services: ['atm', 'cdm'],
      atm_24_7: true,
      cdm_deposit: false,
      open_saturday: true,
      has_parking: false,
    },
    'bank-branches',
    'en'
  );
  assert.equal(branchEn[0]?.value, 'ATM / Self-service kiosk');
  assert.equal(branchEn[1]?.value, 'ATM, Cash deposit (CDM)');
  assert.equal(branchEn[2]?.value, '24/7 ATM available');
  assert.equal(branchEn[3]?.value, 'No CDM machine');
  assert.equal(branchEn[4]?.value, 'Yes');
  assert.equal(branchEn[5]?.value, 'No');

  const branchCs = buildCustomFieldDisplayRows(
    {
      branch_type: 'main_branch',
      services: 'teller, foreign_exchange',
      has_atm_24_7: true,
      has_cdm: false,
      open_saturday: true,
      has_parking: true,
    },
    'bank-branches',
    'cs'
  );
  assert.deepEqual(
    branchCs.map((r) => r.key),
    [
      'branch_type',
      'services',
      'has_atm_24_7',
      'has_cdm',
      'open_saturday',
      'has_parking',
    ]
  );
  assert.equal(branchCs[0]?.value, 'Hlavní pobočka');
  assert.equal(branchCs[1]?.value, 'Přepážka, Směnárna / Devizy');
  assert.equal(branchCs[2]?.value, 'Bankomat 24/7 k dispozici');
  assert.equal(branchCs[3]?.value, 'Bez vkladomatu CDM');
  assert.equal(branchCs[4]?.value, 'Ano');
  assert.equal(branchCs[5]?.value, 'Ano');
  assert.equal(
    customFieldsGroupHeading('vi', 'bank-branches'),
    'Thông tin điểm giao dịch'
  );
  assert.equal(
    customFieldsGroupHeading('en', 'bank-branches'),
    'Branch details'
  );
  assert.equal(
    customFieldsGroupHeading('cs', 'bank-branches'),
    'Parametry pobočky'
  );

  console.warn('✅ Category custom_fields display & compare suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
