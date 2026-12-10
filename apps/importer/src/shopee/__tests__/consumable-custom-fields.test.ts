import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import { describe, it } from 'node:test';
import { CustomFieldsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { ProductNormalizer, extractConsumableCustomFields } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makeProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'consumable-2261-1',
    shopId: 'shop-2261',
    url: 'https://shopee.vn/product/2261/1',
    title: 'Sample Consumable Product',
    priceMin: 250_000,
    priceMax: 250_000,
    currency: 'VND',
    historicalSold: 10,
    ratingStar: 4.9,
    ratingCount: 5,
    images: ['https://cf.shopee.vn/file/sample.jpg'],
    models: [],
    attributes: [],
    shop: {
      shopId: 'shop-2261',
      name: 'Official Store',
      isMall: true,
    },
    reviews: [],
    ...overrides,
  };
}

describe('extractConsumableCustomFields (DOS/Rate#2261)', () => {
  it('extracts deterministic cosmetics custom_fields from Vietnamese and English titles', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Kem chống nắng La Roche-Posay Anthelios UVmune 400 SPF50+ PA++++ 50ml cho da dầu mụn Pháp',
        {
          product_form: 'sunscreen',
          volume_ml_g: '50ml',
          skin_type: 'da_dau_mun',
          spf_pa: 'SPF 50+ PA++++',
          origin_country: 'France',
        },
      ],
      [
        'Serum The Ordinary Niacinamide 10% + Zinc 1% 30ml mọi loại da Canada',
        {
          product_form: 'serum',
          volume_ml_g: '30ml',
          skin_type: 'moi_loai_da',
          active_ingredients: 'Niacinamide, Zinc',
          origin_country: 'Canada',
        },
      ],
      [
        'Kem dưỡng La Roche-Posay Cicaplast Baume B5 40ml cho da nhạy cảm',
        {
          product_form: 'cream',
          volume_ml_g: '40ml',
          skin_type: 'da_nhay_cam',
          active_ingredients: 'Vitamin B5',
        },
      ],
      [
        'Nước tẩy trang Bioderma Sensibio H2O 500ml da nhạy cảm (tặng bông tẩy trang 30g)',
        {
          product_form: 'micellar_water',
          volume_ml_g: '500ml',
          skin_type: 'da_nhay_cam',
        },
      ],
      [
        'Gel dưỡng ẩm Klairs Vitamin C 15% + HA 30g Hàn Quốc tặng sữa rửa mặt 20ml',
        {
          product_form: 'gel',
          volume_ml_g: '30g',
          active_ingredients: 'Vitamin C, Hyaluronic Acid',
          origin_country: 'South Korea',
        },
      ],
      [
        'Serum Retinol 1% Obagi 28g da khô Mỹ',
        {
          product_form: 'serum',
          volume_ml_g: '28g',
          skin_type: 'da_kho',
          active_ingredients: 'Retinol',
          origin_country: 'USA',
        },
      ],
      [
        'Sữa rửa mặt CeraVe Foaming Cleanser 473ml da hỗn hợp',
        {
          product_form: 'cleanser',
          volume_ml_g: '473ml',
          skin_type: 'da_hon_hop',
        },
      ],
    ];

    for (const [title, expected] of cases) {
      assert.deepEqual(extractConsumableCustomFields('cosmetics', title), expected, title);
      assert.deepEqual(
        extractConsumableCustomFields('cosmetics', title.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }

    // Compound words like "Mỹ phẩm" / "giải pháp" and English "My" must not falsely extract USA or France.
    assert.deepEqual(
      extractConsumableCustomFields('cosmetics', 'Mỹ phẩm chính hãng giải pháp chăm sóc da'),
      {}
    );
    assert.deepEqual(extractConsumableCustomFields('cosmetics', 'Mặt nạ My Beauty Diary 23ml'), {
      product_form: 'mask',
      volume_ml_g: '23ml',
    });
    assert.deepEqual(
      extractConsumableCustomFields(
        'cosmetics',
        'Oh My Skin Serum Niacinamide 10% + Zinc PCA 1% 30ml'
      ),
      {
        product_form: 'serum',
        volume_ml_g: '30ml',
        active_ingredients: 'Niacinamide, Zinc PCA',
      }
    );
  });

  it('extracts deterministic mother-baby custom_fields across milk, diapers, bottles, and baby food', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Sữa bột Meiji Infant Formula số 0 800g (0-12 tháng) Nội địa Nhật',
        {
          product_type: 'formula_milk',
          formula_stage: 'Số 0',
          age_range_months: '0-12',
          weight_or_size: '800g',
          origin_country: 'Japan',
        },
      ],
      [
        'Sữa bột Aptamil Profutura Stage 3 900g cho bé 1-3 tuổi Úc',
        {
          product_type: 'formula_milk',
          formula_stage: 'Stage 3',
          age_range_months: '12-36',
          weight_or_size: '900g',
          origin_country: 'Australia',
        },
      ],
      [
        'Sữa pha sẵn GrowPLUS+ 180ml cho bé từ 1 tuổi',
        {
          product_type: 'liquid_milk',
          age_range_months: '12+',
          weight_or_size: '180ml',
        },
      ],
      [
        'Tã quần Bobby Size L 54 miếng (9-13kg) tặng gói khăn ướt',
        {
          product_type: 'diaper',
          weight_or_size: 'Size L',
          diaper_count: 54,
        },
      ],
      [
        'Tã dán Merries Size NB 90 miếng Nhật Bản',
        {
          product_type: 'diaper',
          weight_or_size: 'Size NB',
          diaper_count: 90,
          origin_country: 'Japan',
        },
      ],
      [
        'Bỉm quần Merries L54 nội địa Nhật',
        {
          product_type: 'diaper',
          weight_or_size: 'Size L',
          diaper_count: 54,
          origin_country: 'Japan',
        },
      ],
      [
        'Bình sữa Pigeon PPSU 240ml cho bé 3+ tháng',
        {
          product_type: 'feeding_bottle',
          age_range_months: '3+',
          weight_or_size: '240ml',
        },
      ],
      [
        'Núm ti bình sữa Pigeon cổ rộng Size M',
        {
          product_type: 'pacifier_teat',
          weight_or_size: 'Size M',
        },
      ],
      [
        'Bột ăn dặm HiPP Organic vị sữa đào 250g cho bé từ 6 tháng Đức',
        {
          product_type: 'baby_food',
          age_range_months: '6+',
          weight_or_size: '250g',
          origin_country: 'Germany',
        },
      ],
    ];

    for (const [title, expected] of cases) {
      assert.deepEqual(extractConsumableCustomFields('mother-baby', title), expected, title);
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }

    // Non-diaper items with "miếng" or warranty/expiry months must not extract diaper_count or age_range_months,
    // and unaccented "ta" ("gà ta") or English "My" ("My Baby") must not trigger diaper or USA.
    assert.deepEqual(
      extractConsumableCustomFields('mother-baby', 'Bánh ăn dặm Pigeon 12 miếng HSD 12 tháng'),
      {
        product_type: 'baby_food',
      }
    );
    assert.deepEqual(
      extractConsumableCustomFields('mother-baby', 'Bột ăn dặm HiPP vị gà ta cà rốt 250g'),
      {
        product_type: 'baby_food',
        weight_or_size: '250g',
      }
    );
    assert.deepEqual(extractConsumableCustomFields('mother-baby', 'My Baby Lotion 200ml'), {
      weight_or_size: '200ml',
    });
  });

  it('extracts deterministic supplements custom_fields and never fabricates is_otc_safe', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Viên nang mềm Blackmores Omega 3 Fish Oil 1000mg hộp 400 viên Úc',
        {
          dosage_form: 'softgel',
          key_actives: 'Omega 3',
          origin_country: 'Australia',
        },
      ],
      [
        'Vitamin D3 K2 MK7 Sunday Natural 20ml dạng nhỏ giọt hỗ trợ xương khớp Đức (2 giọt/ngày)',
        {
          dosage_form: 'drops',
          serving_size: '2 giọt/ngày',
          key_actives: 'Vitamin D3, Vitamin K2',
          target_benefit: 'bone_joint',
          origin_country: 'Germany',
        },
      ],
      [
        'Nước uống Collagen DHC 7000mg hỗ trợ đẹp da Nhật Bản',
        {
          dosage_form: 'liquid',
          key_actives: 'Collagen',
          target_benefit: 'skin_beauty',
          origin_country: 'Japan',
        },
      ],
      [
        'Viên sủi Vitamin C 1000mg tăng cường đề kháng',
        {
          dosage_form: 'effervescent',
          key_actives: 'Vitamin C',
          target_benefit: 'immunity',
        },
      ],
      [
        "Kẹo dẻo bổ sung Biotin & Vitamin tổng hợp Nature's Bounty 2 gummies daily USA",
        {
          dosage_form: 'gummy',
          serving_size: '2 gummies daily',
          key_actives: 'Biotin, Multivitamin',
          origin_country: 'USA',
        },
      ],
      [
        'Viên nén Canxi D3 hỗ trợ xương khớp ngày uống 2 viên',
        {
          dosage_form: 'tablet',
          serving_size: '2 viên/ngày',
          key_actives: 'Calcium, Vitamin D3',
          target_benefit: 'bone_joint',
        },
      ],
    ];

    for (const [title, expected] of cases) {
      const extracted = extractConsumableCustomFields('supplements', title);
      assert.deepEqual(extracted, expected, title);
      assert.equal('is_otc_safe' in extracted, false, `must not fabricate is_otc_safe: ${title}`);
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }

    // Even explicit OTC wording in an untrusted title must not fabricate is_otc_safe.
    assert.deepEqual(
      extractConsumableCustomFields(
        'supplements',
        'Viên uống không kê đơn OTC Pharmaton Energy hộp 30 viên'
      ),
      {}
    );

    // Unaccented "kem" must not match "kẽm" (Zinc), and /lần must stay /lần rather than becoming /ngày.
    assert.deepEqual(
      extractConsumableCustomFields(
        'supplements',
        'Viên uống Kẽm Blackmores 2 viên/lần, ngày 2 lần'
      ),
      {
        serving_size: '2 viên/lần',
        key_actives: 'Zinc',
      }
    );
    assert.deepEqual(
      extractConsumableCustomFields('supplements', 'Viên uống Vitamin E + kem dưỡng da'),
      {
        key_actives: 'Vitamin E',
      }
    );
  });

  it('returns empty object for absent attributes, non-consumable categories, and invalid inputs', () => {
    assert.deepEqual(
      extractConsumableCustomFields('cosmetics', 'Sản phẩm chăm sóc da hàng ngày'),
      {}
    );
    assert.deepEqual(extractConsumableCustomFields('mother-baby', 'Đồ dùng cho bé yêu'), {});
    assert.deepEqual(extractConsumableCustomFields('supplements', 'Thực phẩm bảo vệ sức khỏe'), {});
    assert.deepEqual(extractConsumableCustomFields('smartphones', 'iPhone 16 Pro Max 256GB'), {});
    assert.deepEqual(extractConsumableCustomFields('tvs', 'Smart Tivi Samsung 55 inch'), {});
    assert.deepEqual(extractConsumableCustomFields('cosmetics', '   '), {});
    assert.deepEqual(extractConsumableCustomFields('cosmetics', null as unknown as string), {});
    assert.deepEqual(extractConsumableCustomFields(null as unknown as string, 'Serum B5 30ml'), {});
  });

  it('integrates into ProductNormalizer.normalize with caller metadata precedence', () => {
    const normalizer = new ProductNormalizer();

    const extractedOnly = normalizer.normalize(
      makeProduct({
        categorySlug: 'cosmetics',
        title: 'Kem chống nắng Anessa Perfect UV Sunscreen SPF50+ PA++++ 60ml Nhật Bản',
      })
    );
    assert.deepEqual(extractedOnly.specifications.custom_fields, {
      product_form: 'sunscreen',
      volume_ml_g: '60ml',
      spf_pa: 'SPF 50+ PA++++',
      origin_country: 'Japan',
    });
    assert.equal(ProductSpecificationsSchema.safeParse(extractedOnly.specifications).success, true);

    const callerPrecedence = normalizer.normalize(
      makeProduct({
        platform: 'pharmacity',
        categorySlug: 'supplements',
        title: 'Viên nang mềm Omega 3 Fish Oil tăng cường đề kháng uống 2 viên/ngày Úc',
        metadata: {
          custom_fields: {
            dosage_form: 'capsule',
            origin_country: '   ',
            is_otc_safe: true,
            pack_count: 60,
          },
        },
      })
    );
    assert.deepEqual(callerPrecedence.specifications.custom_fields, {
      dosage_form: 'capsule',
      is_otc_safe: true,
      pack_count: 60,
      serving_size: '2 viên/ngày',
      key_actives: 'Omega 3',
      target_benefit: 'immunity',
      origin_country: 'Australia',
    });
    assert.equal(
      CustomFieldsSchema.safeParse(callerPrecedence.specifications.custom_fields).success,
      true
    );
  });

  it('runs in linear time on adversarial 2,000+ character payloads', () => {
    const adversarialPayloads = [
      ' '.repeat(5000),
      '0'.repeat(5000),
      'Pháp Mỹ Đức Úc '.repeat(350),
      'SPF 50+ PA++++ 50ml '.repeat(250),
      '9-13kg Size L 54 miếng '.repeat(250),
      '(tặng '.repeat(600),
      'Vitamin D3 K2 MK7 Omega 3 '.repeat(250),
    ];

    // Warm up regex compilation before measuring worst-case matching time.
    for (const slug of ['cosmetics', 'mother-baby', 'supplements'] as const) {
      extractConsumableCustomFields(slug, 'warmup');
    }

    // DOS/Rate#3510: judged by growth (payloads shrink with count), not a millisecond budget.
    assertLinearTime(
      'extractConsumableCustomFields',
      count => {
        const payloads = adversarialPayloads.map(payload => shrink(payload, count, 1000));
        return () => {
          for (const payload of payloads) {
            for (const slug of ['cosmetics', 'mother-baby', 'supplements'] as const) {
              extractConsumableCustomFields(slug, payload);
            }
          }
        };
      },
      1000,
      REDOS_LINEAR_OPTIONS
    );
    // The extractor cuts its input at 256 characters, so a payload longer than that is
    // judged only up to the cut: a second check at the cut itself keeps a quadratic pass after it visible.
    assertLinearTime(
      'extractConsumableCustomFields at the input cut',
      count => {
        const payloads = adversarialPayloads.map(payload => payload.slice(0, count));
        return () => {
          for (const payload of payloads) {
            for (const slug of ['cosmetics', 'mother-baby', 'supplements'] as const) {
              extractConsumableCustomFields(slug, payload);
            }
          }
        };
      },
      256,
      REDOS_LINEAR_OPTIONS
    );
  });
});
