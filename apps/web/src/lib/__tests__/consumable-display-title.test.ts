import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import {
  CONSUMABLE_DISPLAY_CATEGORIES,
  buildLocalizedDisplayNames,
  formatProductDisplayTitle,
  isConsumableDisplayCategory,
  isDisplayTitleCategory,
  resolveDisplayTitleCategorySlug,
  withFormattedDisplayName,
} from '../product-display-title';
import { assertLinearTime } from './timing';

function runTests() {
  // 1. Exports and category resolution
  assert.deepEqual(Array.from(CONSUMABLE_DISPLAY_CATEGORIES).sort(), [
    'cosmetics',
    'mother-baby',
    'supplements',
  ]);
  for (const slug of ['cosmetics', 'supplements', 'mother-baby'] as const) {
    assert.equal(isConsumableDisplayCategory(slug), true);
    assert.equal(isDisplayTitleCategory(slug), true);
    assert.equal(
      resolveDisplayTitleCategorySlug({ category_slug: slug }),
      slug
    );
  }
  assert.equal(isConsumableDisplayCategory('smartphones'), false);

  // 2. Cosmetics across vi/en/cs + localized display names
  const larocheSunscreen = {
    name: 'La Roche-Posay Anthelios UVMune 400',
    brand: 'La Roche-Posay',
    model: 'Anthelios UVMune 400',
    category_slug: 'cosmetics',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'sunscreen',
        spf_pa: 'SPF 50+ PA++++',
        volume_ml_g: '50ml',
        skin_type: 'da_dau_mun',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(larocheSunscreen, 'vi'),
    'Kem chống nắng La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml'
  );
  assert.equal(
    formatProductDisplayTitle(larocheSunscreen, 'en'),
    'La Roche-Posay Anthelios UVMune 400 Sunscreen SPF 50+ PA++++ 50ml'
  );
  assert.equal(
    formatProductDisplayTitle(larocheSunscreen, 'cs'),
    'Opalovací krém La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml'
  );
  assert.deepEqual(buildLocalizedDisplayNames(larocheSunscreen), {
    vi: 'Kem chống nắng La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml',
    en: 'La Roche-Posay Anthelios UVMune 400 Sunscreen SPF 50+ PA++++ 50ml',
    cs: 'Opalovací krém La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml',
  });

  // Cosmetics enum coverage + decimal localization on cs
  const bodyWash = {
    name: 'Bioderma Atoderm',
    brand: 'Bioderma',
    model: 'Atoderm',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'wash',
        volume_ml_g: '1.5L',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(bodyWash, 'vi'),
    'Sữa tắm Bioderma Atoderm 1.5L'
  );
  assert.equal(
    formatProductDisplayTitle(bodyWash, 'en'),
    'Bioderma Atoderm Wash 1.5L'
  );
  assert.equal(
    formatProductDisplayTitle(bodyWash, 'cs'),
    'Mycí gel Bioderma Atoderm 1,5L'
  );

  // Cosmetics: leading brand duplication + NFD/NFC + form/SPF/PA/volume dedup
  const anuaDupBrand = {
    name: 'Anua Anua Heartleaf 77% Soothing Toner 250ml Chính hãng',
    brand: 'Anua',
    category_slug: 'cosmetics',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'toner',
        volume_ml_g: '250ml',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(anuaDupBrand, 'vi'),
    'Anua Heartleaf 77% Soothing Toner 250ml'
  );
  assert.equal(
    formatProductDisplayTitle(anuaDupBrand, 'en'),
    'Anua Heartleaf 77% Soothing Toner 250ml'
  );
  assert.equal(
    formatProductDisplayTitle(anuaDupBrand, 'cs'),
    'Tonikum Anua Heartleaf 77% Soothing Toner 250ml'
  );

  const cosmeticsRawDupNfd = {
    name: 'Kem ch\u1ed1ng n\u1eafng La Roche-Posay Anthelios UVMune 400 SPF50+ PA++++ 50ml'.normalize(
      'NFD'
    ),
    brand: 'La Roche-Posay',
    model: 'Anthelios UVMune 400',
    category_slug: 'cosmetics',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'sunscreen',
        spf_pa: 'SPF 50+ PA++++',
        volume_ml_g: '50ml',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(cosmeticsRawDupNfd, 'vi'),
    'Kem chống nắng La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml'
  );
  assert.equal(
    formatProductDisplayTitle(cosmeticsRawDupNfd, 'en'),
    'La Roche-Posay Anthelios UVMune 400 Sunscreen SPF 50+ PA++++ 50ml'
  );
  assert.equal(
    formatProductDisplayTitle(cosmeticsRawDupNfd, 'cs'),
    'Opalovací krém La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml'
  );

  // Cosmetics accented brand in NFD vs NFC must not duplicate
  const accentedBrandNfd = {
    name: 'Gel rửa mặt Dạ Hương Dạ Hương 100ml'.normalize('NFD'),
    brand: 'Dạ Hương'.normalize('NFC'),
    category_slug: 'cosmetics',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'cleanser',
        volume_ml_g: '100ml',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(accentedBrandNfd, 'vi'),
    'Sữa rửa mặt Dạ Hương 100ml'
  );

  // Mid-title brand stripped when brand slot is emitted at start
  const obagiMidBrand = {
    name: 'Serum Retinol 1% Obagi 28g',
    brand: 'Obagi',
    category_slug: 'cosmetics',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'serum',
        volume_ml_g: '28g',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(obagiMidBrand, 'vi'),
    'Serum Obagi Retinol 1% 28g'
  );

  // 3. Supplements across vi/en/cs + deduplication
  const blackmoresOmega = {
    name: 'Viên uống Blackmores Omega 3 Fish Oil 1000mg Chính hãng',
    brand: 'Blackmores',
    model: 'Omega 3 Fish Oil 1000mg',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'softgel',
        serving_size: '2 viên/ngày',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(blackmoresOmega, 'vi'),
    'Viên nang mềm Blackmores Omega 3 Fish Oil 1000mg 2 viên/ngày'
  );
  assert.equal(
    formatProductDisplayTitle(blackmoresOmega, 'en'),
    'Blackmores Omega 3 Fish Oil 1000mg Softgel 2 pcs/day'
  );
  assert.equal(
    formatProductDisplayTitle(blackmoresOmega, 'cs'),
    'Měkká tobolka Blackmores Omega 3 Fish Oil 1000mg 2 ks/den'
  );

  // Supplements: raw title already contains "60 viên" (both NFC and NFD)
  const suppCountDup = {
    name: 'Viên nang Blackmores Blackmores Fish Oil 1000mg (60 viên)'.normalize(
      'NFD'
    ),
    brand: 'Blackmores',
    category_slug: 'supplements',
    specifications: {
      category_slug: 'supplements',
      custom_fields: {
        dosage_form: 'capsule',
        serving_size: '60 viên',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(suppCountDup, 'vi'),
    'Viên nang Blackmores Fish Oil 1000mg 60 viên'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        ...suppCountDup,
        name: 'Blackmores Fish Oil 1000mg 60 viên',
        model: 'Fish Oil 1000mg 60 viên',
      },
      'vi'
    ),
    'Viên nang Blackmores Fish Oil 1000mg 60 viên'
  );

  // Supplements without dosage_form keeps generic "Viên uống" in vi only
  const suppGenericPill = {
    name: 'Viên uống Vitamin E 400IU',
    brand: 'Kirkland',
    category_slug: 'supplements',
  };
  assert.equal(
    formatProductDisplayTitle(suppGenericPill, 'vi'),
    'Viên uống Kirkland Vitamin E 400IU'
  );
  assert.equal(
    formatProductDisplayTitle(suppGenericPill, 'en'),
    'Kirkland Vitamin E 400IU'
  );
  assert.equal(
    formatProductDisplayTitle(suppGenericPill, 'cs'),
    'Kirkland Vitamin E 400IU'
  );

  // 4. Mother & Baby across vi/en/cs + deduplication
  const aptamilFormula = {
    name: 'Aptamil Profutura 800g',
    brand: 'Aptamil',
    model: 'Profutura',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'formula_milk',
        formula_stage: 'Số 1',
        weight_or_size: '800g',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(aptamilFormula, 'vi'),
    'Sữa bột Aptamil Profutura Số 1 800g'
  );
  assert.equal(
    formatProductDisplayTitle(aptamilFormula, 'en'),
    'Aptamil Profutura Infant Formula Stage 1 800g'
  );
  assert.equal(
    formatProductDisplayTitle(aptamilFormula, 'cs'),
    'Kojenecké mléko Aptamil Profutura Stupeň 1 800g'
  );

  // Mother & Baby: raw title already has "Số 1", "Stage 1", and "800g" in NFC and NFD
  const aptamilWithStageNfd = {
    name: 'Sữa bột Aptamil Profutura Số 1 800g'.normalize('NFD'),
    brand: 'Aptamil',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'formula_milk',
        formula_stage: 'Stage 1',
        weight_or_size: '800g',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(aptamilWithStageNfd, 'vi'),
    'Sữa bột Aptamil Profutura Số 1 800g'
  );
  assert.equal(
    formatProductDisplayTitle(aptamilWithStageNfd, 'en'),
    'Aptamil Profutura Infant Formula Stage 1 800g'
  );
  assert.equal(
    formatProductDisplayTitle(aptamilWithStageNfd, 'cs'),
    'Kojenecké mléko Aptamil Profutura Stupeň 1 800g'
  );

  // Stage 1 in explicit model must not duplicate
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Aptamil Profutura Stage 1 800g',
        brand: 'Aptamil',
        model: 'Profutura Stage 1',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'formula_milk',
            formula_stage: 'Stage 1',
            weight_or_size: '800g',
          },
        },
      },
      'en'
    ),
    'Aptamil Profutura Infant Formula Stage 1 800g'
  );

  // Mother & Baby diapers: 72 miếng / Size M / shorthand L54
  const merriesDiaper = {
    name: 'Tã dán Merries Size M 72 miếng',
    brand: 'Merries',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'diaper',
        weight_or_size: 'Size M',
        diaper_count: 72,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(merriesDiaper, 'vi'),
    'Tã dán Merries Size M 72 miếng'
  );
  assert.equal(
    formatProductDisplayTitle(merriesDiaper, 'en'),
    'Merries Diaper Size M 72 pcs'
  );
  assert.equal(
    formatProductDisplayTitle(merriesDiaper, 'cs'),
    'Plenky Merries Size M 72 ks'
  );

  const merriesShorthand = {
    name: 'Bỉm quần Merries L54',
    brand: 'Merries',
    category_slug: 'mother-baby',
    specifications: {
      category_slug: 'mother-baby',
      custom_fields: {
        product_type: 'diaper',
        weight_or_size: 'Size L',
        diaper_count: 54,
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(merriesShorthand, 'vi'),
    'Bỉm quần Merries Size L 54 miếng'
  );
  assert.equal(
    formatProductDisplayTitle(merriesShorthand, 'en'),
    'Merries Diaper Size L 54 pcs'
  );
  assert.equal(
    formatProductDisplayTitle(merriesShorthand, 'cs'),
    'Plenky Merries Size L 54 ks'
  );

  // Diaper with explicit formula_stage noise ignores formula_stage
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tã dán Merries',
        brand: 'Merries',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'diaper',
            formula_stage: 'Số 1',
            diaper_count: 72,
          },
        },
      },
      'vi'
    ),
    'Tã dán Merries 72 miếng'
  );

  // 5. Same-locale idempotency across all consumable fixtures
  const consumableFixtures = [
    larocheSunscreen,
    bodyWash,
    anuaDupBrand,
    obagiMidBrand,
    blackmoresOmega,
    suppCountDup,
    aptamilFormula,
    merriesDiaper,
    merriesShorthand,
  ];
  for (const fixture of consumableFixtures) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      assert.equal(
        formatProductDisplayTitle({ ...fixture, name: first }, locale),
        first,
        `idempotent (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          { ...fixture, model: '', name: first },
          locale
        ),
        first,
        `idempotent without model (${locale}): ${first}`
      );
    }
  }

  // 6. withFormattedDisplayName keeps slug & model_key untouched
  const masterCosmetic = {
    id: 'cos-1',
    slug: 'la-roche-posay-anthelios-uvmune-400',
    model_key: 'la-roche-posay:anthelios-uvmune-400:50ml',
    name: 'La Roche-Posay Anthelios UVMune 400',
    brand: 'La Roche-Posay',
    model: 'Anthelios UVMune 400',
    specifications: {
      category_slug: 'cosmetics',
      custom_fields: {
        product_form: 'sunscreen',
        spf_pa: 'SPF 50+ PA++++',
        volume_ml_g: '50ml',
      },
    },
  } as unknown as MasterProduct;
  const formattedCosmetic = withFormattedDisplayName(masterCosmetic, 'vi');
  assert.equal(formattedCosmetic.slug, 'la-roche-posay-anthelios-uvmune-400');
  assert.equal(
    formattedCosmetic.model_key,
    'la-roche-posay:anthelios-uvmune-400:50ml'
  );
  assert.equal(
    formattedCosmetic.name,
    'Kem chống nắng La Roche-Posay Anthelios UVMune 400 SPF 50+ PA++++ 50ml'
  );

  // 7. Graceful fallback when custom_fields is absent, empty, or invalid/extreme
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sản phẩm chăm sóc da hàng ngày',
        category_slug: 'cosmetics',
      },
      'vi'
    ),
    'Sản phẩm chăm sóc da hàng ngày'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Thực phẩm bảo vệ sức khỏe Blackmores Fish Oil',
        brand: 'Blackmores',
        category_slug: 'supplements',
        specifications: { category_slug: 'supplements', custom_fields: {} },
      },
      'en'
    ),
    'Blackmores Fish Oil'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Aptamil Profutura',
        brand: 'Aptamil',
        category_slug: 'mother-baby',
        specifications: {
          category_slug: 'mother-baby',
          custom_fields: {
            product_type: 'unknown_type',
            formula_stage: 'Stage 99',
            weight_or_size: '999999ml',
            diaper_count: -10,
          },
        },
      },
      'vi'
    ),
    'Aptamil Profutura'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'La Roche-Posay Anthelios',
        brand: 'La Roche-Posay',
        category_slug: 'cosmetics',
        specifications: {
          category_slug: 'cosmetics',
          custom_fields: {
            product_form: 'invalid_form',
            spf_pa: 'SPF 99999',
            volume_ml_g: '999999kg',
          },
        },
      },
      'en'
    ),
    'La Roche-Posay Anthelios'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Blackmores CoQ10',
        brand: 'Blackmores',
        category_slug: 'supplements',
        specifications: {
          category_slug: 'supplements',
          custom_fields: {
            dosage_form: 'x'.repeat(500),
            serving_size: 'no digits invalid garbage <script>',
          },
        },
      },
      'vi'
    ),
    'Blackmores CoQ10'
  );
  // Extreme brand (> 120 chars) is ignored gracefully without crashing
  const oversizedBrandOut = formatProductDisplayTitle(
    {
      name: 'Serum B5 30ml',
      brand: 'B'.repeat(500),
      category_slug: 'cosmetics',
    },
    'vi'
  );
  assert.equal(oversizedBrandOut, 'Serum B5 30ml');

  // 8. Linear runtime ReDoS check on ~5,000-char adversarial payloads (growth ratio,
  // DOS/Rate#3117): [payload for `count` repeats, the repeat count of the 5,000-char payload].
  const adversarialInputs: Array<[(count: number) => string, number]> = [
    [(count) => `${'-\t\t'.repeat(count)}`, 1670],
    [(count) => `(${'-'.repeat(count)}`, 4998],
    [(count) => `${'Anua '.repeat(count)}Toner 250ml`, 1000],
    [(count) => `${'SPF 50+ PA++++ 50ml '.repeat(count)}`, 250],
    [(count) => `${'Vitamin D3 2 viên/ngày '.repeat(count)}`, 220],
    [(count) => `${'Số 1 Size L 54 miếng '.repeat(count)}`, 240],
  ];

  // Warm up regex compilation before timing
  formatProductDisplayTitle(larocheSunscreen, 'vi');
  formatProductDisplayTitle(blackmoresOmega, 'vi');
  formatProductDisplayTitle(aptamilFormula, 'vi');

  for (const [i, [makePayload, n]] of adversarialInputs.entries()) {
    assertLinearTime(
      `consumable formatting on adversarial payload ${i}`,
      (count) => {
        const payload = makePayload(count);
        return () => {
          for (const cat of [
            'cosmetics',
            'supplements',
            'mother-baby',
          ] as const) {
            for (const locale of ['vi', 'en', 'cs'] as const) {
              const res = formatProductDisplayTitle(
                {
                  name: payload,
                  brand: 'Anua',
                  category_slug: cat,
                },
                locale
              );
              assert.ok(
                res.length <= 260,
                `bounded output length: ${res.length}`
              );
            }
          }
        };
      },
      n
    );
  }

  console.warn(
    `✅ consumable-display-title suite passed (ReDoS growth-ratio check)`
  );
}

runTests();
