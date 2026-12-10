import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import { describe, it } from 'node:test';
import { CustomFieldsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { ProductNormalizer, extractRealEstateAndOrgCustomFields } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makeOrgOrProjectInput(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    itemId: 're-org-2275-1',
    shopId: 'official-directory',
    url: 'https://example.com/entity',
    title: 'Sample Entity',
    priceMin: 0,
    priceMax: 0,
    currency: 'VND',
    historicalSold: 0,
    ratingStar: 0,
    ratingCount: 0,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'official-directory',
      name: 'Official Directory',
      isMall: true,
    },
    reviews: [],
    pricesOnly: true,
    ...overrides,
  };
}

describe('extractRealEstateAndOrgCustomFields (DOS/Rate#2275)', () => {
  it('extracts deterministic real-estate-projects custom_fields from Vietnamese and English titles', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Khu đô thị Vinhomes Grand Park 271 ha mật độ xây dựng 22.5% 71 tòa tháp 44.000 căn hộ đã có sổ hồng bàn giao 2024 phí quản lý 18.000đ/m2 tỷ lệ đỗ xe 1:1.2',
        {
          property_type: 'urban_area',
          legal_status: 'pink_book_ready',
          total_area_ha: 271,
          building_density_pct: 22.5,
          total_towers: 71,
          total_units: 44000,
          handover_year: 2024,
          management_fee_vnd_m2: 18000,
          parking_ratio: '1:1.2',
        },
      ],
      [
        'Chung cư Masteri Thảo Điền 8.0 ha building density 34.7% 5 towers 3,021 units pink book in progress handover Q4/2026 management fee 22,000 VND/m2 parking ratio 1.2 slots/unit',
        {
          property_type: 'apartment',
          legal_status: 'pink_book_in_progress',
          total_area_ha: 8,
          building_density_pct: 34.7,
          total_towers: 5,
          total_units: 3021,
          handover_year: 2026,
          management_fee_vnd_m2: 22000,
          parking_ratio: '1.2 slots/unit',
        },
      ],
      [
        'Dự án căn hộ cao cấp The Metropole Thủ Thiêm 7.6ha MĐXD 28% hợp đồng mua bán bàn giao dự kiến năm 2025 phí QL 25k/m²',
        {
          property_type: 'apartment',
          legal_status: 'spa_signed',
          total_area_ha: 7.6,
          building_density_pct: 28,
          handover_year: 2025,
          management_fee_vnd_m2: 25000,
        },
      ],
      [
        'Biệt thự & Nhà phố liền kề Aqua City 1000 ha có giấy phép xây dựng bàn giao 2027',
        {
          property_type: 'townhouse_villa',
          legal_status: 'construction_permit',
          total_area_ha: 1000,
          handover_year: 2027,
        },
      ],
      [
        'Condotel nghỉ dưỡng Grand World Phú Quốc 85 ha sở hữu 50 năm 12 blocks 1200 units',
        {
          property_type: 'resort',
          legal_status: 'fifty_year_ownership',
          total_area_ha: 85,
          total_towers: 12,
          total_units: 1200,
        },
      ],
      [
        'Tổ hợp thương mại Officetel Sky Center pháp lý đang xét duyệt số tòa: 4',
        {
          property_type: 'officetel_commercial',
          legal_status: 'in_review',
          total_towers: 4,
        },
      ],
    ];

    for (const [title, expected] of cases) {
      assert.deepEqual(
        extractRealEstateAndOrgCustomFields('real-estate-projects', title),
        expected,
        title
      );
      assert.deepEqual(
        extractRealEstateAndOrgCustomFields('real-estate-projects', title.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('extracts deterministic banks custom_fields with strict enum and allowlist guards', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Ngân hàng TMCP Kỹ thương Việt Nam (TCB) - HOSE: TCB thành lập 1993 Trụ sở chính: Hà Nội Hotline: 1800 588 822 Bảo hiểm tiền gửi',
        {
          bank_type: 'joint_stock',
          bank_code: 'TCB',
          stock_ticker: 'HOSE: TCB',
          established_year: 1993,
          headquarters: 'Hà Nội',
          hotline: '1800 588 822',
          deposit_insurance: true,
        },
      ],
      [
        'Agribank State-owned commercial bank (VBA) founded 1988 HQ: Hanoi Hotline 1900 558818 deposit insurance',
        {
          bank_type: 'state_owned',
          bank_code: 'VBA',
          established_year: 1988,
          headquarters: 'Hanoi',
          hotline: '1900 558818',
          deposit_insurance: true,
        },
      ],
      [
        'Ngân hàng TMCP Ngoại thương Việt Nam (VCB) HSX: VCB thành lập năm 1963 trụ sở tại Hà Nội Tổng đài: 1900 545 413',
        {
          bank_type: 'joint_stock',
          bank_code: 'VCB',
          stock_ticker: 'HSX: VCB',
          established_year: 1963,
          headquarters: 'Hà Nội',
          hotline: '1900 545 413',
        },
      ],
      [
        'Ngân hàng 100% vốn nước ngoài HSBC Việt Nam (Bank code: HSBC) Est. 1870 Trụ sở: TP. Hồ Chí Minh không tham gia bảo hiểm tiền gửi',
        {
          bank_type: 'foreign',
          bank_code: 'HSBC',
          headquarters: 'TP. Hồ Chí Minh',
          deposit_insurance: false,
        },
      ],
      [
        'Ngân hàng số Cake by VPBank Digital Bank founded in 2021 Mã NH: CAKE HQ: Ho Chi Minh City, Hotline 1900 636 686',
        {
          bank_type: 'digital_bank',
          bank_code: 'CAKE',
          established_year: 2021,
          headquarters: 'Ho Chi Minh City',
          hotline: '1900 636 686',
        },
      ],
      [
        'Ngân hàng TMCP Quân đội (MB) - Mã CK: MBB Thành lập 1994 Tổng đài hỗ trợ: 1900 545426',
        {
          bank_type: 'joint_stock',
          bank_code: 'MB',
          stock_ticker: 'MBB',
          established_year: 1994,
          hotline: '1900 545426',
        },
      ],
    ];

    for (const [title, expected] of cases) {
      assert.deepEqual(extractRealEstateAndOrgCustomFields('banks', title), expected, title);
      assert.deepEqual(
        extractRealEstateAndOrgCustomFields('banks', title.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('extracts deterministic custom_fields across chains, developers, contractors, and property-management', () => {
    const cases: Array<[string, string, Record<string, string | number | boolean>]> = [
      [
        'chains',
        'Highlands Coffee - Doanh nghiệp trong nước thành lập 1999 Trụ sở chính: TP. Hồ Chí Minh Ticker: HLC',
        {
          founded_year: 1999,
          headquarters: 'TP. Hồ Chí Minh',
          stock_ticker: 'HLC',
          origin_type: 'domestic',
        },
      ],
      [
        'real-estate-developers',
        'Công ty Cổ phần Vinhomes - HOSE: VHM founded 2008 HQ: Hanoi domestic enterprise',
        {
          founded_year: 2008,
          headquarters: 'Hanoi',
          stock_ticker: 'HOSE: VHM',
          origin_type: 'domestic',
        },
      ],
      [
        'real-estate-contractors',
        'Coteccons Construction (HOSE: CTD) thành lập năm 2004 Trụ sở: TP. HCM liên doanh',
        {
          founded_year: 2004,
          headquarters: 'TP. HCM',
          stock_ticker: 'HOSE: CTD',
          origin_type: 'joint_venture',
        },
      ],
      [
        'property-management',
        'Savills Việt Nam - doanh nghiệp nước ngoài thành lập 1995 Trụ sở tại Hà Nội Tiêu chuẩn quốc tế',
        {
          founded_year: 1995,
          headquarters: 'Hà Nội',
          origin_type: 'foreign',
          operating_standard: 'international',
        },
      ],
      [
        'property-management',
        'Anabuki NL Vietnam Japanese operating standard Est 2012 HQ: Ho Chi Minh City',
        {
          founded_year: 2012,
          headquarters: 'Ho Chi Minh City',
          operating_standard: 'japanese',
        },
      ],
      [
        'property-management',
        'Vinhomes Management - Cao cấp nội địa',
        {
          operating_standard: 'domestic_premium',
        },
      ],
      [
        'property-management',
        'Ban quản lý Tiêu chuẩn nội địa',
        {
          operating_standard: 'domestic_standard',
        },
      ],
      [
        'hosting-providers',
        'VinaHost - vn_hosting_vps thành lập 2008 Trụ sở chính: TP. Hồ Chí Minh SLA 99.9% Tier 3 IPv6 Support 24/7',
        {
          founded_year: 2008,
          headquarters_city: 'TP. Hồ Chí Minh',
          hosting_provider_type: 'vn_hosting_vps',
          sla_uptime_pct: 99.9,
          tier3_datacenter: true,
          ipv6_support: true,
          support_24_7: true,
        },
      ],
      [
        'telecom-providers',
        'Viettel Telecom - Full-service Carrier thành lập 2004 Trụ sở: Hà Nội Hotline: 1800 8098 ASN: AS7552',
        {
          founded_year: 2004,
          headquarters_city: 'Hà Nội',
          telecom_provider_type: 'full_service_carrier',
          hotline: '1800 8098',
          asn_number: 'AS7552',
        },
      ],
    ];

    for (const [slug, title, expected] of cases) {
      assert.deepEqual(
        extractRealEstateAndOrgCustomFields(slug, title),
        expected,
        `${slug}: ${title}`
      );
      assert.deepEqual(
        extractRealEstateAndOrgCustomFields(slug, title.normalize('NFD')),
        expected,
        `${slug}: ${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('rejects ambiguous numbers, unprefixed codes/tickers, promo clauses, and never fabricates URLs or dates', () => {
    // Real estate false-positive guards
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'real-estate-projects',
        'Dự án Sky Garden 2026 pháp lý minh bạch chiết khấu 15% tầng 15 tòa A 2 căn hộ miễn phí quản lý 2 năm (Ưu đãi 2026: tặng phí quản lý 18k/m2) https://example.com'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'real-estate-projects',
        'Vinhomes Grand Park - Căn hộ 2PN tặng ngay gói nội thất 50tr bàn giao 2028'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'real-estate-projects',
        'Dự án mẫu không có sổ hồng không có sổ hồng lâu dài'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'real-estate-projects',
        'Dự án mẫu phí quản lý 2024: 18k/m2'
      ),
      {
        management_fee_vnd_m2: 18000,
      }
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields('real-estate-projects', 'Dự án mẫu phí quản lý 2024'),
      {}
    );

    // Banks false-positive guards: generic abbreviations, bare years, year ranges, bare tickers, MB storage
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'banks',
        'Ngân hàng ABC VIP PRO ATM VND 2025 App 50 MB hỗ trợ QR OTP'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'banks',
        'Vietcombank Techcombank 1900-2025 1800-1950 Est 1880 Founded 2045 HQ: 1900 https://vcb.vn'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields('banks', 'Ngân hàng mẫu 1900-2025 CSKH: 1900 545 413'),
      {
        hotline: '1900 545 413',
      }
    );

    // Orgs false-positive guards: unprefixed tickers, bare years, promo brackets, operating_standard scope
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'real-estate-developers',
        'Vinhomes VIC 2025 Tiêu chuẩn quốc tế [Khuyến mãi: thành lập 2010 HOSE: VHM] https://vinhomes.vn'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'chains',
        'Highlands Coffee 2024 since 1890 Tiêu chuẩn quốc tế https://highlandscoffee.com.vn'
      ),
      {}
    );
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(
        'real-estate-contractors',
        'Coteccons Tiêu chuẩn quốc tế Japanese operating standard'
      ),
      {}
    );

    // Unsupported categories and invalid inputs
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields('smartphones', 'iPhone 16 Pro Max Est 2024 HOSE: AAPL'),
      {}
    );
    assert.deepEqual(extractRealEstateAndOrgCustomFields('banks', '   '), {});
    assert.deepEqual(extractRealEstateAndOrgCustomFields('banks', null as unknown as string), {});
    assert.deepEqual(
      extractRealEstateAndOrgCustomFields(null as unknown as string, 'Techcombank (TCB)'),
      {}
    );
  });

  it('integrates into ProductNormalizer.normalize while preserving caller metadata.custom_fields precedence', () => {
    const normalizer = new ProductNormalizer();

    const projectCandidate = normalizer.normalize(
      makeOrgOrProjectInput({
        categorySlug: 'real-estate-projects',
        title:
          'Khu đô thị EcoPark 500 ha mật độ xây dựng 20% 10 tòa tháp 15.000 căn hộ đã có sổ hồng bàn giao 2025 phí quản lý 16k/m2',
        brand: 'Ecopark',
        metadata: {
          custom_fields: {
            legal_status: 'spa_signed',
            handover_year: '   ',
            official_website: 'https://ecopark.com.vn',
          },
        },
      })
    );
    assert.equal(projectCandidate.entity_type, 'place');
    assert.deepEqual(projectCandidate.specifications.custom_fields, {
      legal_status: 'spa_signed',
      official_website: 'https://ecopark.com.vn',
      property_type: 'urban_area',
      total_area_ha: 500,
      building_density_pct: 20,
      total_towers: 10,
      total_units: 15000,
      handover_year: 2025,
      management_fee_vnd_m2: 16000,
    });
    assert.equal(
      CustomFieldsSchema.safeParse(projectCandidate.specifications.custom_fields).success,
      true
    );
    assert.equal(
      ProductSpecificationsSchema.safeParse(projectCandidate.specifications).success,
      true
    );

    const bankCandidate = normalizer.normalize(
      makeOrgOrProjectInput({
        categorySlug: 'banks',
        title:
          'Ngân hàng TMCP Á Châu (ACB) HOSE: ACB thành lập 1993 Trụ sở chính: TP. Hồ Chí Minh Hotline: 1900 545 486 Bảo hiểm tiền gửi',
        brand: 'ACB',
        metadata: {
          custom_fields: {
            bank_code: 'ACB',
            official_website: 'https://acb.com.vn',
          },
        },
      })
    );
    assert.equal(bankCandidate.entity_type, 'organization');
    assert.deepEqual(bankCandidate.specifications.custom_fields, {
      bank_code: 'ACB',
      official_website: 'https://acb.com.vn',
      bank_type: 'joint_stock',
      stock_ticker: 'HOSE: ACB',
      established_year: 1993,
      headquarters: 'TP. Hồ Chí Minh',
      hotline: '1900 545 486',
      deposit_insurance: true,
    });
    assert.equal(ProductSpecificationsSchema.safeParse(bankCandidate.specifications).success, true);

    const pmCandidate = normalizer.normalize(
      makeOrgOrProjectInput({
        categorySlug: 'property-management',
        title: 'Savills Việt Nam thành lập 1995 Trụ sở: Hà Nội Tiêu chuẩn quốc tế',
        brand: 'Savills Việt Nam',
      })
    );
    assert.equal(pmCandidate.entity_type, 'organization');
    assert.deepEqual(pmCandidate.specifications.custom_fields, {
      founded_year: 1995,
      headquarters: 'Hà Nội',
      operating_standard: 'international',
    });
    assert.equal(ProductSpecificationsSchema.safeParse(pmCandidate.specifications).success, true);
  });

  it('runs in linear time on adversarial 2,000+ character payloads', () => {
    const adversarialPayloads = [
      ' '.repeat(5000),
      '0'.repeat(5000),
      '1800 588 822 1900 545 413 HOSE: TCB VCB ACB '.repeat(120),
      '(tặng '.repeat(600),
      'mật độ xây dựng 22.5% 271 ha 10 tòa 1000 căn hộ '.repeat(100),
      'Trụ sở chính: Hà Nội thành lập 1993 tiêu chuẩn quốc tế '.repeat(100),
    ];

    const slugs = [
      'real-estate-projects',
      'banks',
      'hosting-providers',
      'telecom-providers',
      'chains',
      'real-estate-developers',
      'real-estate-contractors',
      'property-management',
    ] as const;

    for (const slug of slugs) {
      extractRealEstateAndOrgCustomFields(slug, 'warmup');
    }

    // DOS/Rate#3510: judged by growth (payloads shrink with count), not a millisecond budget.
    assertLinearTime(
      'extractRealEstateAndOrgCustomFields',
      count => {
        const payloads = adversarialPayloads.map(payload => shrink(payload, count, 1000));
        return () => {
          for (const payload of payloads) {
            for (const slug of slugs) {
              extractRealEstateAndOrgCustomFields(slug, payload);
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
      'extractRealEstateAndOrgCustomFields at the input cut',
      count => {
        const payloads = adversarialPayloads.map(payload => payload.slice(0, count));
        return () => {
          for (const payload of payloads) {
            for (const slug of slugs) {
              extractRealEstateAndOrgCustomFields(slug, payload);
            }
          }
        };
      },
      256,
      REDOS_LINEAR_OPTIONS
    );
  });
});
