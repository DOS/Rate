import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import { describe, it } from 'node:test';
import { CustomFieldsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { ProductNormalizer, extractBankBranchCustomFields } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makeBankBranchInput(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    itemId: 'bank-branch-2356-1',
    shopId: 'bank-directory',
    url: 'https://rate.vn/bank-branches/sample',
    title: 'Sample Bank Branch',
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
      shopId: 'bank-directory',
      name: 'Bank Directory',
      isMall: false,
    },
    reviews: [],
    pricesOnly: true,
    ...overrides,
  };
}

describe('extractBankBranchCustomFields (DOS/Rate#2356)', () => {
  it('extracts deterministic branch_type, services, and boolean facilities with NFC/NFD parity', () => {
    const cases: Array<[string, string | undefined, Record<string, string | number | boolean>]> = [
      [
        'Vietcombank - Hội sở chính Trần Quang Khải',
        'Có quầy giao dịch, thu đổi ngoại tệ, thuê két sắt an toàn, dịch vụ khách hàng doanh nghiệp, làm việc thứ 2 - thứ 6',
        {
          branch_type: 'headquarters',
          services: 'teller, foreign_exchange, safe_deposit, business_banking',
          open_saturday: false,
        },
      ],
      [
        'BIDV Sở Giao Dịch 1 - Chi nhánh chính Hà Nội',
        'ATM 24/7, máy nộp tiền tự động CDM, tư vấn vay mua nhà thế chấp, mở cửa sáng thứ 7, có bãi đậu xe ô tô',
        {
          branch_type: 'main_branch',
          services: 'atm, cdm, mortgage',
          atm_24_7: true,
          cdm_deposit: true,
          open_saturday: true,
          has_parking: true,
        },
      ],
      [
        'ACB - Chi nhánh Bến Thành',
        'Quầy giao dịch viên, máy ATM 24/7, máy CDM, giao dịch T2 - T6, sáng T7: 8h-11h30, free parking',
        {
          branch_type: 'branch',
          services: 'teller, atm, cdm',
          atm_24_7: true,
          cdm_deposit: true,
          open_saturday: true,
          has_parking: true,
        },
      ],
      [
        'Techcombank - CN Hoàn Kiếm',
        'Quản lý gia sản, khách hàng ưu tiên, cho vay bất động sản, có hầm gửi xe',
        {
          branch_type: 'branch',
          services: 'wealth_management, mortgage',
          has_parking: true,
        },
      ],
      [
        'Sacombank - Phòng giao dịch Phú Nhuận (trực thuộc Chi nhánh Sài Gòn)',
        'Phục vụ giao dịch tại quầy, đổi ngoại tệ, làm việc thứ 7',
        {
          branch_type: 'transaction_office',
          services: 'teller, foreign_exchange',
          open_saturday: true,
        },
      ],
      [
        'TPBank LiveBank 24/7 - Cầu Giấy',
        'Điểm giao dịch tự động có ATM 24/7 và máy nộp tiền tự động CDM, không có giao dịch viên',
        {
          branch_type: 'atm_kiosk',
          services: 'atm, cdm',
          atm_24_7: true,
          cdm_deposit: true,
        },
      ],
      [
        'Techcombank Priority Lounge - Quận 1',
        'Private banking, wealth management, safe deposit box, open on Saturdays, car parking available',
        {
          branch_type: 'priority_lounge',
          services: 'wealth_management, safe_deposit',
          open_saturday: true,
          has_parking: true,
        },
      ],
      [
        'HSBC Vietnam Head Office - Transaction Counter',
        'Corporate banking, foreign exchange, teller counter, cash deposit machine, 24/7 ATM',
        {
          branch_type: 'headquarters',
          services: 'business_banking, foreign_exchange, teller, cdm, atm',
          atm_24_7: true,
          cdm_deposit: true,
        },
      ],
    ];

    for (const [title, description, expected] of cases) {
      assert.deepEqual(
        extractBankBranchCustomFields('bank-branches', title, description),
        expected,
        title
      );
      assert.deepEqual(
        extractBankBranchCustomFields(
          'bank-branches',
          title.normalize('NFD'),
          description?.normalize('NFD')
        ),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('guards negations, compound false positives, and never fabricates SBV/SWIFT/limits/security/wait claims', () => {
    // Explicit negations must yield false flags and omit negated services
    assert.deepEqual(
      extractBankBranchCustomFields(
        'bank-branches',
        'VPBank PGD Đống Đa - không làm việc thứ 7',
        'Không có CDM, không có ATM 24/7, hết chỗ đậu xe, không có dịch vụ két sắt, chưa hỗ trợ thu đổi ngoại tệ'
      ),
      {
        branch_type: 'transaction_office',
        atm_24_7: false,
        cdm_deposit: false,
        open_saturday: false,
        has_parking: false,
      }
    );

    // Title precedence over description (both branch_type and negated flags/services)
    assert.deepEqual(
      extractBankBranchCustomFields(
        'bank-branches',
        'Vietcombank Chi nhánh Ba Đình - nghỉ thứ 7, tạm ngưng CDM, hết chỗ đậu xe',
        'Hội sở chính hỗ trợ khách hàng, mở cửa thứ 7, có máy CDM, có chỗ gửi xe ô tô, ATM 24/7'
      ),
      {
        branch_type: 'branch',
        services: 'atm',
        atm_24_7: true,
        cdm_deposit: false,
        open_saturday: false,
        has_parking: false,
      }
    );

    // Compound false-positive guards + anti-fabrication (SBV license, SWIFT/BIC, limits, security grade, wait time)
    assert.deepEqual(
      extractBankBranchCustomFields(
        'bank-branches',
        'Ngân hàng ABC Quận 7 khai trương T7/2026 - hotline CSKH T2 - CN 24/7',
        'Trực thuộc Hội sở chính, gần Chi nhánh Quận 1, có 2 cây ATM giờ hành chính, sử dụng phần mềm CRM chăm sóc khách hàng. Giấy phép NHNN số 99/GP-NHNN, SWIFT: ABCVVNVX, hạn mức rút 100 triệu/ngày, bảo mật cấp độ 3, thời gian chờ trung bình 3 phút.'
      ),
      {
        services: 'atm',
      }
    );

    // ATM operating hours only vs 24/7 ATM negation
    assert.deepEqual(
      extractBankBranchCustomFields(
        'bank-branches',
        'Agribank - Phòng giao dịch Tây Hồ',
        'ATM không hoạt động 24/7, không có máy nộp tiền tự động, đóng cửa ngày thứ 7, không có bãi xe'
      ),
      {
        branch_type: 'transaction_office',
        services: 'atm',
        atm_24_7: false,
        cdm_deposit: false,
        open_saturday: false,
        has_parking: false,
      }
    );

    // Non-matching categories and invalid inputs must return {}
    assert.deepEqual(
      extractBankBranchCustomFields('banks', 'Vietcombank Hội sở chính ATM 24/7'),
      {}
    );
    assert.deepEqual(extractBankBranchCustomFields('restaurants', 'Nhà hàng Chi nhánh Quận 1'), {});
    assert.deepEqual(extractBankBranchCustomFields('bank-branches', '   '), {});
    assert.deepEqual(extractBankBranchCustomFields('bank-branches', null as unknown as string), {});
    assert.deepEqual(
      extractBankBranchCustomFields(null as unknown as string, 'Vietcombank Chi nhánh'),
      {}
    );
  });

  it('wires extractBankBranchCustomFields into ProductNormalizer.normalize with caller precedence', () => {
    const normalizer = new ProductNormalizer();

    const candidate = normalizer.normalize(
      makeBankBranchInput({
        categorySlug: 'bank-branches',
        title: 'Vietcombank - Chi nhánh Hoàn Kiếm',
        description:
          'Có ATM 24/7, máy nộp tiền CDM, giao dịch tại quầy, làm việc sáng thứ 7, có chỗ gửi xe ô tô'.normalize(
            'NFD'
          ),
        brand: 'Vietcombank',
        metadata: {
          custom_fields: {
            branch_type: 'main_branch',
            cdm_deposit: false,
            open_saturday: '   ',
            official_website: 'https://vietcombank.com.vn',
          },
        },
      })
    );

    assert.equal(candidate.entity_type, 'place');
    assert.deepEqual(candidate.specifications.custom_fields, {
      branch_type: 'main_branch',
      cdm_deposit: false,
      official_website: 'https://vietcombank.com.vn',
      services: 'atm, cdm, teller',
      atm_24_7: true,
      open_saturday: true,
      has_parking: true,
    });
    assert.equal(
      CustomFieldsSchema.safeParse(candidate.specifications.custom_fields).success,
      true
    );
    assert.equal(ProductSpecificationsSchema.safeParse(candidate.specifications).success, true);
  });

  it('runs in linear time on adversarial 2,000+ character payloads', () => {
    const adversarialPayloads = [
      ' '.repeat(5000),
      '0'.repeat(5000),
      '(tặng '.repeat(600),
      'không làm việc thứ 7 không có CDM hết chỗ đậu xe ATM 24/7 '.repeat(80),
      'Vietcombank Chi nhánh PGD Sở giao dịch LiveBank Priority Lounge '.repeat(70),
      'CN T2 - CN T7/2026 quầy giao dịch thu đổi ngoại tệ két sắt an toàn '.repeat(70),
    ];

    extractBankBranchCustomFields('bank-branches', 'warmup', 'warmup');

    // DOS/Rate#3510: judged by growth (payloads scale with count), not a millisecond budget.
    assertLinearTime(
      'extractBankBranchCustomFields',
      count => {
        const payloads = adversarialPayloads.map(payload => shrink(payload, count, 1000));
        return () => {
          for (const payload of payloads) {
            extractBankBranchCustomFields('bank-branches', payload, payload);
          }
        };
      },
      1000,
      REDOS_LINEAR_OPTIONS
    );
    // The extractor cuts its input at 500 characters, so a payload longer than that is
    // judged only up to the cut: a second check at the cut itself keeps a quadratic pass after it visible.
    assertLinearTime(
      'extractBankBranchCustomFields at the input cut',
      count => {
        const payloads = adversarialPayloads.map(payload => payload.slice(0, count));
        return () => {
          for (const payload of payloads) {
            extractBankBranchCustomFields('bank-branches', payload, payload);
          }
        };
      },
      500,
      REDOS_LINEAR_OPTIONS
    );
  });
});
