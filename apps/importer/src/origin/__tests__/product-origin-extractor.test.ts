import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeGs1Mod10CheckDigit,
  DB_CERTIFICATION_TYPE_MAP,
  DB_CERTIFICATION_VERIFICATION_STATUS,
  DB_EXTRACTED_PROVENANCE,
  EXTRACTOR_SOURCE,
  EXTRACTOR_VERIFICATION_STATUS,
  extractMarketCodes,
  extractProductOrigin,
  extractRegulatoryCertifications,
  isRetailerInternalSku,
  lookupGs1PrefixCountry,
  mapCertificationTypeToDb,
  mapExtractedCertificationToDbRow,
  mapExtractedIdentifierToDbRow,
  normalizeOriginCountryIso2,
  resolveMasterOriginConsensus,
  validateAndNormalizeGtin,
} from '../product-origin-extractor.js';

describe('product-origin-extractor (Phase 2.5 dry-run, DOS/Rate#4357)', () => {
  describe('GS1 Mod-10 validation and canonical GTIN-14 normalization', () => {
    it('computes GS1 Mod-10 check digits for EAN-8, UPC-A, EAN-13, and GTIN-14', () => {
      assert.equal(computeGs1Mod10CheckDigit('8934588'), 7);
      assert.equal(computeGs1Mod10CheckDigit('03600029145'), 2);
      assert.equal(computeGs1Mod10CheckDigit('893458801211'), 2);
      assert.equal(computeGs1Mod10CheckDigit('1893458801211'), 9);
      assert.equal(computeGs1Mod10CheckDigit('490177728430'), 2);
      assert.equal(computeGs1Mod10CheckDigit('333787559738'), 8);
      assert.equal(computeGs1Mod10CheckDigit('12345'), null);
      assert.equal(computeGs1Mod10CheckDigit('89345880121A'), null);
    });

    it('validates and normalizes EAN-13, EAN-8, UPC-A, and GTIN-14 to canonical gtin14', () => {
      const ean13 = validateAndNormalizeGtin('893 4588 01211 2');
      assert.deepEqual(ean13, {
        ok: true,
        identifier_type: 'ean13',
        identifier_value: '8934588012112',
        normalized_value: '8934588012112',
        gtin14: '08934588012112',
        gs1_prefix_country: 'VN',
      });

      const ean8 = validateAndNormalizeGtin('8934-5887');
      assert.deepEqual(ean8, {
        ok: true,
        identifier_type: 'ean8',
        identifier_value: '89345887',
        normalized_value: '89345887',
        gtin14: '00000089345887',
        gs1_prefix_country: 'VN',
      });

      const upca = validateAndNormalizeGtin('036-000-29145-2');
      assert.deepEqual(upca, {
        ok: true,
        identifier_type: 'upc_a',
        identifier_value: '036000291452',
        normalized_value: '036000291452',
        gtin14: '00036000291452',
        gs1_prefix_country: 'US',
      });

      const gtin14 = validateAndNormalizeGtin('18934588012119');
      assert.deepEqual(gtin14, {
        ok: true,
        identifier_type: 'gtin14',
        identifier_value: '18934588012119',
        normalized_value: '18934588012119',
        gtin14: '18934588012119',
        gs1_prefix_country: 'VN',
      });

      const zeroPaddedUpcaGtin14 = validateAndNormalizeGtin('00036000291452');
      assert.deepEqual(zeroPaddedUpcaGtin14, {
        ok: true,
        identifier_type: 'gtin14',
        identifier_value: '00036000291452',
        normalized_value: '00036000291452',
        gtin14: '00036000291452',
        gs1_prefix_country: 'US',
      });

      const zeroPaddedEan8Gtin14 = validateAndNormalizeGtin('00000089345887');
      assert.deepEqual(zeroPaddedEan8Gtin14, {
        ok: true,
        identifier_type: 'gtin14',
        identifier_value: '00000089345887',
        normalized_value: '00000089345887',
        gtin14: '00000089345887',
        gs1_prefix_country: 'VN',
      });

      // Pure-digit US UPC-A starting with 842 and zero-padded 0084* GTINs must not collide with VN +84 phones.
      const us842Upca = validateAndNormalizeGtin('842000123453');
      assert.deepEqual(us842Upca, {
        ok: true,
        identifier_type: 'upc_a',
        identifier_value: '842000123453',
        normalized_value: '842000123453',
        gtin14: '00842000123453',
        gs1_prefix_country: 'US',
      });

      const us842Gtin14 = validateAndNormalizeGtin('00842000123453');
      assert.deepEqual(us842Gtin14, {
        ok: true,
        identifier_type: 'gtin14',
        identifier_value: '00842000123453',
        normalized_value: '00842000123453',
        gtin14: '00842000123453',
        gs1_prefix_country: 'US',
      });

      const us0084Ean13 = validateAndNormalizeGtin('0084300012345');
      assert.deepEqual(us0084Ean13, {
        ok: true,
        identifier_type: 'ean13',
        identifier_value: '0084300012345',
        normalized_value: '0084300012345',
        gtin14: '00084300012345',
        gs1_prefix_country: 'US',
      });
    });

    it('rejects invalid check digits, all-zero placeholders, and unsupported lengths', () => {
      assert.deepEqual(validateAndNormalizeGtin('8934588012119'), {
        ok: false,
        reason: 'invalid_checksum',
      });
      assert.deepEqual(validateAndNormalizeGtin('89345880'), {
        ok: false,
        reason: 'invalid_checksum',
      });
      assert.deepEqual(validateAndNormalizeGtin('00000000'), {
        ok: false,
        reason: 'all_zero_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('0000000000000'), {
        ok: false,
        reason: 'all_zero_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('00000000000000'), {
        ok: false,
        reason: 'all_zero_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('1234567'), {
        ok: false,
        reason: 'invalid_length',
      });
      assert.deepEqual(validateAndNormalizeGtin('12345678901'), {
        ok: false,
        reason: 'invalid_length',
      });
      assert.deepEqual(validateAndNormalizeGtin(''), {
        ok: false,
        reason: 'empty',
      });
    });

    it('resolves GS1 registrant prefix countries while returning null for internal/special ranges', () => {
      assert.equal(lookupGs1PrefixCountry('8934588012112'), 'VN');
      assert.equal(lookupGs1PrefixCountry('4901777284302'), 'JP');
      assert.equal(lookupGs1PrefixCountry('3337875597388'), 'FR');
      assert.equal(lookupGs1PrefixCountry('00000089345887'), 'VN');
      assert.equal(lookupGs1PrefixCountry('0000089345887'), 'VN');
      assert.equal(lookupGs1PrefixCountry('10000089345884'), 'VN');
      assert.equal(lookupGs1PrefixCountry('01234565'), null);
      assert.equal(lookupGs1PrefixCountry('20123457'), null);
      assert.equal(lookupGs1PrefixCountry('0000001234565'), null);
      assert.equal(lookupGs1PrefixCountry('00000001234565'), null);
      assert.equal(lookupGs1PrefixCountry('2001234567890'), null);
      assert.equal(lookupGs1PrefixCountry('9780131103627'), null);
    });
  });

  describe('Zero-PII invariant (strict rejection of IMEI, serials, phones, 12-digit MST/CCCD)', () => {
    it('rejects 15-digit IMEI and 16-digit IMEISV in direct validation and PDP text', () => {
      assert.deepEqual(validateAndNormalizeGtin('490154203237518'), {
        ok: false,
        reason: 'imei_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('4901542032375182'), {
        ok: false,
        reason: 'imei_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('IMEI: 35-123456-789012-3'), {
        ok: false,
        reason: 'imei_rejected',
      });

      const res = extractProductOrigin({
        title: 'Samsung Galaxy S25 Ultra 5G',
        barcode: '490154203237518',
        attributes: [
          { name: 'IMEI', value: '356789012345678' },
          { name: 'IMEISV', value: '3567890123456789' },
        ],
        description: 'IMEI 1: 490154203237518\nIMEI 2: 490154203237519',
      });

      assert.equal(res.identifiers.length, 0);
      assert.ok(res.rejected.length >= 4);
      for (const item of res.rejected) {
        assert.equal(item.reason, 'imei_rejected');
        assert.ok(!item.redacted_hint.includes('490154203237518'));
        assert.ok(!item.redacted_hint.includes('356789012345678'));
      }
    });

    it('rejects personal device serial numbers and never promotes them to brand_mpn', () => {
      assert.deepEqual(validateAndNormalizeGtin('Serial: C02ZN123MD6R'), {
        ok: false,
        reason: 'serial_rejected',
      });

      const res = extractProductOrigin({
        title: 'MacBook Air M4 13 inch',
        mpn: 'S/N: C02ZN123MD6R',
        attributes: [
          { name: 'Số seri', value: 'F2LZN0123456' },
          { name: 'Serial Number', value: 'SN9876543210' },
        ],
        description: 'Serial No: C02ZN123MD6R\nS/N: F2LZN0123456',
      });

      assert.equal(res.identifiers.length, 0);
      assert.ok(res.rejected.some(r => r.reason === 'serial_rejected'));
      for (const item of res.rejected) {
        assert.ok(!item.redacted_hint.includes('C02ZN123MD6R'));
        assert.ok(!item.redacted_hint.includes('F2LZN0123456'));
      }
    });

    it('rejects Vietnamese hotlines and phone numbers even when they pass Mod-10 checksum', () => {
      // 18001068 has a valid EAN-8 Mod-10 check digit (8) and MUST still be rejected as a hotline.
      assert.equal(computeGs1Mod10CheckDigit('1800106'), 8);
      assert.deepEqual(validateAndNormalizeGtin('18001068'), {
        ok: false,
        reason: 'phone_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('1900 6369'), {
        ok: false,
        reason: 'phone_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('0909 123 456'), {
        ok: false,
        reason: 'phone_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('+84 28 3812 3456'), {
        ok: false,
        reason: 'phone_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('84-2838123456'), {
        ok: false,
        reason: 'phone_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('0084 909123456'), {
        ok: false,
        reason: 'phone_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('0909.123.456'), {
        ok: false,
        reason: 'phone_rejected',
      });

      const res = extractProductOrigin({
        barcode: '1800 1068',
        attributes: [
          { name: 'Hotline', value: '18001068' },
          { name: 'Số điện thoại', value: '0909123456' },
        ],
        description: 'Hotline CSKH: 1800 1068 | Zalo: 0909.123.456 | Tel: +84 28 3812 3456',
      });

      assert.equal(res.identifiers.length, 0);
      assert.ok(res.rejected.every(r => r.reason === 'phone_rejected'));
      for (const item of res.rejected) {
        assert.ok(!item.redacted_hint.includes('18001068'));
        assert.ok(!item.redacted_hint.includes('0909123456'));
      }
    });

    it('rejects 12-digit personal/household MST/CCCD and 10+3 branch MST even with valid Mod-10 checksum', () => {
      // Both 079092001233 and 001095012343 pass UPC-A Mod-10, and 0301234567-001 passes EAN-13 Mod-10.
      assert.equal(computeGs1Mod10CheckDigit('07909200123'), 3);
      assert.equal(computeGs1Mod10CheckDigit('00109501234'), 3);
      assert.equal(computeGs1Mod10CheckDigit('030123456700'), 1);

      assert.deepEqual(validateAndNormalizeGtin('MST: 079092001233'), {
        ok: false,
        reason: 'pii_mst_cccd_rejected',
      });
      assert.deepEqual(validateAndNormalizeGtin('CCCD: 001095012343'), {
        ok: false,
        reason: 'pii_mst_cccd_rejected',
      });
      assert.deepEqual(
        validateAndNormalizeGtin('079092001233', { contextLabel: 'Mã số thuế hộ kinh doanh' }),
        {
          ok: false,
          reason: 'pii_mst_cccd_rejected',
        }
      );
      assert.deepEqual(validateAndNormalizeGtin('0301234567-001'), {
        ok: false,
        reason: 'pii_mst_cccd_rejected',
      });

      const res = extractProductOrigin({
        barcode: '0301234567-001',
        attributes: [
          { name: 'Mã số thuế', value: '079092001233' },
          { name: 'CCCD chủ hộ', value: '001095012343' },
          { name: 'Số định danh cá nhân', value: '079092001233' },
        ],
        description:
          'MST hộ kinh doanh: 079092001233\nCCCD chủ hộ: 001095012343\nLiên hệ chủ hộ 079092001233 để nhận hàng.',
      });

      assert.equal(res.identifiers.length, 0);
      assert.ok(res.rejected.length >= 5);
      for (const item of res.rejected) {
        assert.equal(item.reason, 'pii_mst_cccd_rejected');
        assert.ok(!item.redacted_hint.includes('079092001233'));
        assert.ok(!item.redacted_hint.includes('001095012343'));
        assert.ok(!item.redacted_hint.includes('0301234567'));
      }
    });

    it('blocks PII (9-digit CMND, 12-digit CCCD/MST, phone numbers, prose) from leaking into certifications', () => {
      const res = extractProductOrigin({
        title: 'Sản phẩm kiểm thử chống rò rỉ PII vào chứng nhận',
        attributes: [
          { name: 'Số tự công bố', value: '079092001233' },
          { name: 'Số công bố mỹ phẩm', value: 'Liên hệ 0909123456' },
          { name: 'Chứng nhận hợp quy', value: '123456789' },
          { name: 'Giấy phép nhập khẩu', value: '0301234567-001' },
          { name: 'Chứng nhận hợp quy ICT', value: 'Đang cập nhật 2025' },
        ],
        description: [
          'Chứng nhận hợp quy: 079092001233',
          'Chứng nhận hợp quy ICT: 001095012343',
          'Hợp quy CR: 123456789',
          'Số ĐKSP: 0909123456',
          'Số ĐKSP: 490154203237518',
          'Chứng nhận hợp quy: CBMP-079092001233',
          'Chứng nhận hợp quy ICT: A079092001233',
          'Chứng nhận hợp quy: X123456789',
        ].join('\n'),
      });

      assert.deepEqual(res.certifications, []);
    });

    it('rejects numeric barcode attributes so leading zeros are never silently dropped', () => {
      const res = extractProductOrigin({
        title: 'Sản phẩm UPC-A truyền dạng số',
        attributes: {
          UPC: 36000291452,
          EAN: 8934588012112,
        },
      });

      assert.deepEqual(res.identifiers, []);
      assert.equal(res.rejected.length, 2);
      assert.ok(res.rejected.every(r => r.reason === 'non_gtin_format'));
    });

    it('redacts sensitive attribute key names in rejected diagnostics to prevent PII leaks', () => {
      const res = extractProductOrigin({
        attributes: {
          'Hotline 1800 1068': '18001068',
          'MST 079092001233': '079092001233',
        },
      });
      assert.equal(res.identifiers.length, 0);
      assert.equal(res.rejected.length, 2);
      for (const item of res.rejected) {
        assert.equal(item.field, 'attribute:<redacted>');
        assert.ok(!item.field.includes('1800'));
        assert.ok(!item.field.includes('079092001233'));
      }
    });

    it('rejects embedded PII inside MPN values while accepting valid MPNs like DTX-200 and ESN-123', () => {
      const piiMpnRes = extractProductOrigin({
        attributes: {
          'Mã sản phẩm': 'SP-0909123456',
          Model: 'HKD-079092001233',
        },
        description: 'Mã sản phẩm: SP-0909123456\nModel: HKD-079092001233',
      });
      assert.deepEqual(piiMpnRes.identifiers, []);
      assert.ok(piiMpnRes.rejected.some(r => r.reason === 'phone_rejected'));
      assert.ok(piiMpnRes.rejected.some(r => r.reason === 'pii_mst_cccd_rejected'));
      for (const item of piiMpnRes.rejected) {
        assert.ok(!item.redacted_hint.includes('0909123456'));
        assert.ok(!item.redacted_hint.includes('079092001233'));
      }

      const validMpnRes = extractProductOrigin({
        attributes: {
          Model: 'DTX-200',
          MPN: 'ESN-123',
        },
        description: 'Part Number: FAX-2840',
      });
      assert.deepEqual(
        validMpnRes.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [
          ['brand_mpn', 'DTX-200'],
          ['brand_mpn', 'ESN-123'],
          ['brand_mpn', 'FAX-2840'],
        ]
      );
    });
  });

  describe('Vietnamese and English country-of-origin normalization to ISO-3166-1 alpha-2', () => {
    it('normalizes Vietnamese and English origin labels to ISO-3166-1 alpha-2 codes', () => {
      const cases: ReadonlyArray<readonly [string, string]> = [
        ['Việt Nam', 'VN'],
        ['Made in Vietnam', 'VN'],
        ['Nhật Bản', 'JP'],
        ['Nơi sản xuất: Nhật', 'JP'],
        ['Hàn Quốc', 'KR'],
        ['South Korea', 'KR'],
        ['Trung Quốc', 'CN'],
        ['Made in P.R.C.', 'CN'],
        ['Đức', 'DE'],
        ['CHLB Đức', 'DE'],
        ['Made in Germany', 'DE'],
        ['Mỹ', 'US'],
        ['Hoa Kỳ', 'US'],
        ['USA', 'US'],
        ['Thái Lan', 'TH'],
        ['Đài Loan', 'TW'],
        ['Malaysia', 'MY'],
        ['Indonesia', 'ID'],
        ['Pháp', 'FR'],
        ['Ý', 'IT'],
        ['Italy', 'IT'],
        ['Thụy Sĩ', 'CH'],
        ['Vương quốc Anh', 'GB'],
        ['UK', 'GB'],
        ['Singapore', 'SG'],
        ['Úc', 'AU'],
        ['Hà Lan', 'NL'],
        ['Tây Ban Nha', 'ES'],
        ['Cộng hòa Séc', 'CZ'],
      ];

      for (const [input, expected] of cases) {
        assert.equal(normalizeOriginCountryIso2(input), expected, `Failed for input: ${input}`);
      }
    });

    it('rejects sentinels, false Vietnamese word contexts, and conflicting multi-country strings', () => {
      for (const bad of [
        'Nhiều nước',
        'Tùy lô hàng',
        'Đang cập nhật',
        'Chưa rõ',
        'Châu Âu',
        'EU',
        'Khác',
        'N/A',
        'Việt Nam / Trung Quốc',
        'Pháp, Đức',
        'Bắc Hàn',
        'North Korea',
        'Mỹ phẩm cao cấp',
        'Biện pháp bảo vệ',
        'Thủ Đức',
        'Sản xuất tại Đức Hòa',
        'Đức Trọng',
        'Mỹ Tho',
        'Nơi sản xuất: Mỹ Tho',
        'KCN Mỹ Phước',
        'Sản xuất tại Mỹ Phước',
        'Nga Sơn',
        'Ý Yên',
        'Xuất xứ: cập nhật sau',
        'Quần áo trẻ em',
        'Tiếng Anh',
        'Lưu ý khi sử dụng',
      ]) {
        assert.equal(normalizeOriginCountryIso2(bad), null, `Expected null for: ${bad}`);
      }
      assert.equal(normalizeOriginCountryIso2('Sản xuất tại Đức Hòa - Việt Nam'), 'VN');
      assert.equal(
        extractProductOrigin({ description: 'Xuất xứ:Việt Nam' }).country_of_origin,
        'VN'
      );
      assert.equal(extractProductOrigin({ description: 'Made in:Japan' }).country_of_origin, 'JP');
      assert.equal(extractProductOrigin({ description: 'Xuất xứ:Ý' }).country_of_origin, 'IT');
    });

    it('keeps gs1_prefix_country strictly separate from country_of_origin and ignores brand origin', () => {
      const gs1Only = extractProductOrigin({
        title: 'Sữa tươi tiệt trùng',
        ean: '8934588012112',
      });
      assert.equal(gs1Only.gs1_prefix_country, 'VN');
      assert.equal(gs1Only.country_of_origin, null);

      const brandVsFactory = extractProductOrigin({
        title: 'iPhone 16 Pro Max 256GB VN/A',
        attributes: [
          { name: 'Xuất xứ thương hiệu', value: 'Mỹ' },
          { name: 'Nơi sản xuất', value: 'Trung Quốc' },
        ],
        description: 'Xuất xứ thương hiệu: Mỹ. Sản xuất tại Trung Quốc.',
      });
      assert.equal(brandVsFactory.country_of_origin, 'CN');
    });
  });

  describe('Market code extraction', () => {
    it('extracts Apple and regional market codes while rejecting N/A and negated comparisons', () => {
      assert.deepEqual(extractMarketCodes('iPhone 16 Pro Max 256GB Chính hãng VN/A'), ['VN/A']);
      assert.deepEqual(extractMarketCodes('MacBook Pro M4 MYW33LL/A'), ['LL/A']);
      assert.deepEqual(extractMarketCodes('iPad Pro MTUX3J/A'), ['J/A']);
      assert.deepEqual(extractMarketCodes('iPhone 16 Pro MYW33ZD/A'), ['ZD/A']);
      assert.deepEqual(extractMarketCodes('iPhone 16 Pro JP/A & CH/A'), ['JP/A', 'CH/A']);
      assert.deepEqual(extractMarketCodes('Status: N/A | Warranty: N/A'), []);
      assert.deepEqual(
        extractMarketCodes('Hàng chính hãng VN/A, không phải bản LL/A hay so với bản ZP/A'),
        ['VN/A']
      );

      // Description MPN comparison prose must never override explicit title market_code.
      const res = extractProductOrigin({
        title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
        description:
          'Khác biệt so với model: MYW33LL/A, sản phẩm có Model: MYW33ZP/A trong phần so sánh.',
      });
      assert.equal(res.market_code, 'VN/A');

      // Characters whose uppercase changes length (e.g. German sharp s -> SS) must not skew prefix window.
      assert.deepEqual(extractMarketCodes('Straße không phải bản LL/A mà là VN/A'), ['VN/A']);
    });
  });

  describe('Vietnamese retail PDP fixtures and regulatory certification extraction', () => {
    it('extracts identifiers, origin, market code, and ICT conformity from a Vietnam electronics PDP', () => {
      const res = extractProductOrigin({
        title: 'Điện thoại iPhone 16 Pro Max 256GB Titan Sa Mạc Chính hãng VN/A',
        attributes: [
          { name: 'Mã sản phẩm', value: 'MYW33VN/A' },
          { name: 'Mã vạch', value: '036000291452' },
          { name: 'Xuất xứ thương hiệu', value: 'Mỹ' },
          { name: 'Xuất xứ', value: 'Trung Quốc' },
          { name: 'IMEI mẫu', value: '490154203237518' },
        ],
        description: [
          'Hàng chính hãng phân phối tại Việt Nam (mã VN/A, không phải bản LL/A).',
          'Chứng nhận hợp quy ICT: A012345678924A04A2',
          'Tiêu chuẩn áp dụng: QCVN 117:2023/BTTTT và QCVN 54:2020/BTTTT.',
          'Hotline hỗ trợ: 1800 1068.',
        ].join('\n'),
      });

      assert.equal(res.country_of_origin, 'CN');
      assert.equal(res.gs1_prefix_country, 'US');
      assert.equal(res.market_code, 'VN/A');

      assert.deepEqual(
        res.identifiers.map(id => [id.identifier_type, id.normalized_value, id.gtin14]),
        [
          ['brand_mpn', 'MYW33VN/A', null],
          ['upc_a', '036000291452', '00036000291452'],
          ['market_code', 'VN/A', null],
        ]
      );

      assert.deepEqual(
        res.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['ict_conformity', 'vn_cr_ict', 'QCVN 117:2023/BTTTT'],
          ['ict_conformity', 'vn_cr_ict', 'QCVN 54:2020/BTTTT'],
          ['ict_conformity', 'vn_cr_ict', 'A012345678924A04A2'],
        ]
      );

      for (const cert of res.certifications) {
        assert.equal(cert.verification_status, EXTRACTOR_VERIFICATION_STATUS);
        assert.equal(cert.source, EXTRACTOR_SOURCE);
      }

      assert.ok(res.rejected.some(r => r.reason === 'imei_rejected'));
    });

    it('extracts EAN-13, FR origin, CBMP cosmetic notification, ISO 22716, and FSC from a cosmetics PDP', () => {
      const res = extractProductOrigin({
        title: 'Gel rửa mặt La Roche-Posay Effaclar 400ml',
        attributes: [
          { name: 'EAN-13', value: '3337875597388' },
          { name: 'Xuất xứ', value: 'Pháp' },
          { name: 'Số công bố mỹ phẩm', value: '189456/22/CBMP-QLD' },
        ],
        description: [
          'Made in France.',
          'Số phiếu công bố sản phẩm mỹ phẩm: 189456/22/CBMP-QLD (Cục Quản lý Dược).',
          'Nhà máy đạt chuẩn ISO 22716 và bao bì giấy FSC-C012345.',
        ].join('\n'),
      });

      assert.equal(res.country_of_origin, 'FR');
      assert.equal(res.gs1_prefix_country, 'FR');
      assert.deepEqual(res.identifiers, [
        {
          identifier_type: 'ean13',
          identifier_value: '3337875597388',
          normalized_value: '3337875597388',
          gtin14: '03337875597388',
          market_code: null,
          gs1_prefix_country: 'FR',
          source: 'crawler_extracted',
          db_provenance: 'open_catalog',
        },
      ]);

      assert.deepEqual(
        res.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['cosmetic_notification', 'vn_cbmp', '189456/22/CBMP-QLD'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 22716'],
          ['iso_standard', 'other', 'FSC-C012345'],
        ]
      );
      assert.equal(
        res.certifications[0]?.issuing_authority,
        'Drug Administration of Vietnam (CBMP-QLD)'
      );
      assert.equal(res.certifications[1]?.issuing_authority, 'unknown (crawler_extracted)');
      assert.equal(res.certifications[2]?.issuing_authority, 'Forest Stewardship Council (FSC)');
      for (const cert of res.certifications) {
        assert.equal(cert.verification_status, 'unverified');
        assert.equal(cert.db_verification_status, DB_CERTIFICATION_VERIFICATION_STATUS);
        assert.equal(cert.source, 'crawler_extracted');
        assert.equal(cert.db_provenance, DB_EXTRACTED_PROVENANCE);
      }
    });

    it('extracts ATTP registration (DKSP), self-declaration (TCB), TCCS, and ISO 22000 from food/supplement PDPs', () => {
      const res = extractProductOrigin({
        title: 'Thực phẩm bảo vệ sức khỏe Vitamin D3+K2 & Sữa tươi Vinamilk',
        description: [
          'Mã vạch: 8934588012112',
          'Xuất xứ: Việt Nam',
          'Số tiếp nhận đăng ký bản công bố sản phẩm: 5432/2021/ĐKSP',
          'Số TCB: 01/VINAMILK/2023',
          'Tiêu chuẩn cơ sở: TCCS 01:2023/VNM',
          'Hệ thống quản lý an toàn thực phẩm ISO 22000:2018.',
        ].join('\n'),
      });

      assert.equal(res.country_of_origin, 'VN');
      assert.equal(res.gs1_prefix_country, 'VN');
      assert.equal(res.identifiers.length, 1);
      assert.equal(res.identifiers[0]?.identifier_type, 'ean13');
      assert.equal(res.identifiers[0]?.gtin14, '08934588012112');

      assert.deepEqual(
        res.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['attp_registration', 'vn_attp_dksp', '5432/2021/ĐKSP'],
          ['attp_self_declaration', 'vn_attp_self_decl', '01/VINAMILK/2023'],
          ['tccs', 'other', 'TCCS 01:2023/VNM'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 22000:2018'],
        ]
      );
    });

    it('extracts CR conformity, import permit, MPN, and MY origin from an appliance PDP', () => {
      const res = extractProductOrigin({
        title: 'Máy lạnh Panasonic Inverter 1 HP CU-XU9ZKH-8',
        attributes: {
          Model: 'CU-XU9ZKH-8',
          'Nơi sản xuất': 'Malaysia',
          'GTIN-14': '18934588012119',
        },
        description: [
          'Chứng nhận hợp quy CR: QCVN 4:2009/BKHCN',
          'Chứng nhận hợp quy CR số 01234-23/QUATEST3',
          'Giấy phép nhập khẩu số 1234/BYT-TB-CT',
          'Nhà máy đạt chuẩn ISO 9001:2015 và ISO 14001:2015.',
        ].join('\n'),
      });

      assert.equal(res.country_of_origin, 'MY');
      assert.equal(res.gs1_prefix_country, 'VN');
      assert.deepEqual(
        res.identifiers.map(i => [i.identifier_type, i.normalized_value, i.gtin14]),
        [
          ['brand_mpn', 'CU-XU9ZKH-8', null],
          ['gtin14', '18934588012119', '18934588012119'],
        ]
      );

      assert.deepEqual(
        res.certifications.map(c => [c.cert_type, c.cert_number]),
        [
          ['cr_conformity', 'QCVN 4:2009/BKHCN'],
          ['cr_conformity', '01234-23/QUATEST3'],
          ['import_permit', '1234/BYT-TB-CT'],
          ['iso_standard', 'ISO 9001:2015'],
          ['iso_standard', 'ISO 14001:2015'],
        ]
      );
    });

    it('never false-positives on camera ISO light sensitivity specs', () => {
      const certs = extractRegulatoryCertifications({
        title: 'Máy ảnh Sony Alpha A7 IV Body',
        description:
          'Dải ISO 100-51200, mở rộng ISO 50 đến ISO 204800. Chụp thiếu sáng mượt ở ISO 6400 và ISO 12800.',
        attributes: [{ name: 'Dải ISO', value: 'ISO 100 - ISO 51200' }],
      });
      assert.deepEqual(certs, []);
    });

    it('maps every extracted certification type cleanly to its database enum and DB insert rows', () => {
      assert.equal(DB_CERTIFICATION_TYPE_MAP.attp_registration, 'vn_attp_dksp');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.attp_self_declaration, 'vn_attp_self_decl');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.cosmetic_notification, 'vn_cbmp');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.cr_conformity, 'vn_cr_ict');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.ict_conformity, 'vn_cr_ict');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.import_permit, 'vn_import_permit');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.tccs, 'other');
      assert.equal(DB_CERTIFICATION_TYPE_MAP.iso_standard, 'gmp_haccp_iso');
      assert.equal(mapCertificationTypeToDb('cosmetic_notification'), 'vn_cbmp');

      const res = extractProductOrigin({
        ean: '8934588012112',
        description: 'Xuất xứ: Việt Nam\nSố ĐKSP: 5432/2021/ĐKSP',
      });
      const idRow = mapExtractedIdentifierToDbRow(res.identifiers[0]!, {
        master_product_id: '11111111-1111-4111-8111-111111111111',
        country_of_origin: res.country_of_origin,
      });
      assert.equal(idRow.provenance, 'open_catalog');
      assert.equal(idRow.country_of_origin, 'VN');
      assert.equal(idRow.gs1_prefix_country, 'VN');

      const certRow = mapExtractedCertificationToDbRow(res.certifications[0]!, {
        master_product_id: '11111111-1111-4111-8111-111111111111',
      });
      assert.equal(certRow.cert_type, 'vn_attp_dksp');
      assert.equal(certRow.verification_status, 'format_valid');
      assert.equal(certRow.provenance, 'open_catalog');
      assert.equal(certRow.issuing_authority, 'unknown (crawler_extracted)');
    });

    it('dedupes identical cert numbers across CR and ICT labels onto a single vn_cr_ict row', () => {
      const res = extractProductOrigin({
        description: ['Chứng nhận hợp quy: ABC-12345', 'Chứng nhận hợp quy ICT: ABC-12345'].join(
          '\n'
        ),
      });
      assert.equal(res.certifications.length, 1);
      assert.equal(res.certifications[0]?.db_cert_type, 'vn_cr_ict');
      assert.equal(res.certifications[0]?.cert_number, 'ABC-12345');
    });

    it('handles NFD-decomposed Vietnamese text identically to NFC text', () => {
      const nfdOrigin = 'Việt Nam'.normalize('NFD');
      const nfdDesc =
        'Xuất xứ: Việt Nam\nSố công bố mỹ phẩm: 189456/22/CBMP-QLD\nMã số thuế: 079092001233'.normalize(
          'NFD'
        );
      assert.equal(normalizeOriginCountryIso2(nfdOrigin), 'VN');
      const res = extractProductOrigin({ description: nfdDesc });
      assert.equal(res.country_of_origin, 'VN');
      assert.equal(res.certifications.length, 1);
      assert.equal(res.certifications[0]?.cert_number, '189456/22/CBMP-QLD');
      assert.equal(res.identifiers.length, 0);
      assert.ok(res.rejected.some(r => r.reason === 'pii_mst_cccd_rejected'));
    });
  });

  describe('Determinism, edge cases, and ReDoS safety', () => {
    it('does not merge barcodes across newlines or trailing prose hyphens', () => {
      const res = extractProductOrigin({
        description: 'Barcode: 8934588012112 - 2025\nEAN-8: 89345887\n2026',
      });
      assert.deepEqual(
        res.identifiers.map(i => [i.identifier_type, i.normalized_value, i.gtin14]),
        [
          ['ean13', '8934588012112', '08934588012112'],
          ['ean8', '89345887', '00000089345887'],
        ]
      );
    });

    it('is deterministic and completes quickly on large adversarial inputs', () => {
      const hostile = `${'Số ĐKSP: '.repeat(2000)}${'1234-'.repeat(2000)}${'Xuất xứ: '.repeat(2000)}`;
      const startedAt = performance.now();
      const first = extractProductOrigin({
        title: `iPhone 16 Pro Max ${'\u202E'}VN/A`,
        description: hostile,
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      });
      const elapsedMs = performance.now() - startedAt;
      const second = extractProductOrigin({
        title: `iPhone 16 Pro Max ${'\u202E'}VN/A`,
        description: hostile,
        attributes: [{ name: 'Xuất xứ', value: 'Việt Nam' }],
      });

      assert.deepEqual(first, second);
      assert.equal(first.country_of_origin, 'VN');
      assert.equal(first.market_code, 'VN/A');
      assert.ok(first.identifiers.length <= 64);
      assert.ok(first.certifications.length <= 64);
      assert.ok(elapsedMs < 2000, `Extractor took too long on adversarial input: ${elapsedMs}ms`);
    });
  });

  describe('Wave 58X P0 precision & coverage fixes (DOS/Rate#4402)', () => {
    it('excludes consumer watch water-resistance and ingress ISO specs while preserving QMS/GMP/HACCP standards', () => {
      const watchRes = extractRegulatoryCertifications({
        title: 'Apple Watch Series 10 42mm GPS Chống nước 50m ISO 22810:2010',
        description: [
          'Chuẩn chống nước 50m theo ISO 22810:2010 và chuẩn lặn ISO 6425:2018.',
          'Tiêu chuẩn chống bụi nước IP68 theo ISO 20653:2013 và ISO 2281.',
          'Hỗ trợ NFC ISO 14443:2018 và ngày giờ ISO 8601:2019.',
          'Đạt chuẩn GMP và cGMP Độ uy tín thương hiệu hàng đầu (marketing prose without cert number).',
        ].join('\n'),
        attributes: [
          { name: 'Chứng nhận ISO', value: 'ISO 22810:2010' },
          { name: 'Chứng nhận ISO', value: '22810:2010' },
          { name: 'Chứng nhận ISO', value: 'ISO_22810:2010' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO 6425' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO-9241-307:2008' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO-22810:2010/AMD1' },
          { name: 'ISO Standard', value: 'ISO-22810:2010' },
        ],
      });
      assert.deepEqual(watchRes, []);

      // Pure dates after GMP/HACCP labels must never be emitted as certification numbers.
      const dateOnlyRes = extractRegulatoryCertifications({
        title: 'Sản phẩm dinh dưỡng',
        description: 'Chứng nhận GMP: 15/03/2024\nChứng nhận HACCP: 2024-03-15',
        attributes: [{ name: 'Chứng nhận GMP', value: '15/03/2024' }],
      });
      assert.deepEqual(dateOnlyRes, []);

      const qmsRes = extractRegulatoryCertifications({
        title: 'Máy đo huyết áp & Thực phẩm bảo vệ sức khỏe',
        description: [
          'Nhà máy đạt chứng nhận ISO 9001:2015, ISO 13485:2016, ISO 22000:2018 và ISO 22716.',
          'Chứng nhận GMP số 123/2024/ATTP-CNGMP.',
          'Chứng nhận WHO-GMP: 0456/2024/QLD.',
          'HACCP cert no: HACCP-2024-001.',
        ].join('\n'),
        attributes: [{ name: 'Chứng nhận cGMP', value: 'CGMP-2024-889' }],
      });
      assert.deepEqual(
        qmsRes.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['iso_standard', 'gmp_haccp_iso', 'CGMP-2024-889'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 9001:2015'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 13485:2016'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 22000:2018'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 22716'],
          ['iso_standard', 'gmp_haccp_iso', '123/2024/ATTP-CNGMP'],
          ['iso_standard', 'gmp_haccp_iso', '0456/2024/QLD'],
          ['iso_standard', 'gmp_haccp_iso', 'HACCP-2024-001'],
        ]
      );
    });

    it('filters internal retailer SKUs from brand_mpn while preserving genuine manufacturer MPNs', () => {
      const retailerSkus = [
        'DTAP0341',
        'DTAP0266',
        'DTAP0274',
        'DTAP0281',
        'DTAP0286',
        'DTAP0357',
        'LTAU0913',
        'MTBP0324',
        'TNSO0311',
        'LAHP0320',
        'LTAC1055',
        'MOAS0337',
        'NBAP0267',
        'MOAS0186',
        'IPAD0088',
        'HACOM-0341',
        'TGDD-123456',
        'CPS-0012345',
        'DMX_123456',
      ];
      for (const sku of retailerSkus) {
        assert.equal(isRetailerInternalSku(sku), true, `Expected retailer SKU rejected: ${sku}`);
        const res = extractProductOrigin({
          attributes: [{ name: 'Mã sản phẩm', value: sku }],
        });
        assert.deepEqual(res.identifiers, [], `Retailer SKU ${sku} must not become brand_mpn`);
        assert.equal(res.rejected.length, 1);
        assert.equal(res.rejected[0]?.reason, 'invalid_mpn');
        assert.ok(
          !res.rejected[0]!.redacted_hint.includes(sku),
          'Rejection hint must stay redacted'
        );
      }

      const genuineMpns = [
        'CPH2859',
        'VA1650',
        'U2424H',
        'GS25F2A',
        'SM-X526B',
        'AC0650/10',
        'ATKB35ZVMV',
        'MDHA4SA/A',
        'MHWT4SA/A',
        'DTX-200',
        'ESN-123',
        'WF-1000XM5',
        'CU-XU9ZKH-8',
        'F2515RNTG',
        'DMX512',
        'DMX-512',
        'CPS-1500',
        'CPS-3205',
        'CPS1000',
      ];
      for (const mpn of genuineMpns) {
        assert.equal(isRetailerInternalSku(mpn), false, `Expected genuine MPN preserved: ${mpn}`);
        const res = extractProductOrigin({
          attributes: [{ name: 'Mã sản phẩm', value: mpn }],
        });
        assert.ok(
          res.identifiers.some(
            i => i.identifier_type === 'brand_mpn' && i.normalized_value === mpn
          ),
          `Genuine MPN ${mpn} must be preserved`
        );
      }
    });

    it('reads nested specifications.custom_fields.origin_country and custom:origin_country safely', () => {
      const masterRes = extractProductOrigin({
        title: 'Nestle Nutren Junior 800g',
        specifications: {
          custom_fields: {
            origin_country: 'Switzerland',
          },
        },
      });
      assert.equal(masterRes.country_of_origin, 'CH');

      const listingRes = extractProductOrigin({
        title: 'Sữa bột Nutren Junior',
        attributes: [
          { name: 'custom:origin_country', value: 'Vietnam' },
          { name: 'Nơi sản xuất', value: 'Việt Nam' },
        ],
      });
      assert.equal(listingRes.country_of_origin, 'VN');

      const specsNestedRes = extractProductOrigin({
        specifications: {
          specs: {
            'Xuất xứ': 'Nhật Bản',
          },
          custom_fields: {
            IMEI: '490154203237518',
          },
        },
      });
      assert.equal(specsNestedRes.country_of_origin, 'JP');
      assert.deepEqual(specsNestedRes.identifiers, []);
      assert.ok(specsNestedRes.rejected.some(r => r.reason === 'imei_rejected'));
    });

    it('supports Vietnamese spelling variant "Thụy Sỹ" -> CH and Apple regional market code SA/A', () => {
      assert.equal(normalizeOriginCountryIso2('Thụy Sỹ'), 'CH');
      assert.equal(normalizeOriginCountryIso2('Thụy Sỹ'.normalize('NFD')), 'CH');
      assert.equal(normalizeOriginCountryIso2('Thụy Sĩ'), 'CH');

      assert.deepEqual(extractMarketCodes('MacBook Air M4 MDHA4SA/A Chính hãng SA/A'), ['SA/A']);
      assert.deepEqual(extractMarketCodes('Hàng VN/A, không phải bản SA/A'), ['VN/A']);

      const macRes = extractProductOrigin({
        title: 'MacBook Air M4 13 inch 16GB/256GB',
        attributes: [
          { name: 'Mã sản phẩm', value: 'MDHA4SA/A' },
          { name: 'Xuất xứ', value: 'Thụy Sỹ' },
        ],
      });
      assert.equal(macRes.country_of_origin, 'CH');
      assert.equal(macRes.market_code, 'SA/A');
      assert.deepEqual(
        macRes.identifiers.map(i => [i.identifier_type, i.normalized_value, i.market_code]),
        [
          ['brand_mpn', 'MDHA4SA/A', 'SA/A'],
          ['market_code', 'SA/A', 'SA/A'],
        ]
      );
    });

    it('computes permutation-invariant master origin consensus and fails closed on equal-tier conflicts', () => {
      assert.deepEqual(resolveMasterOriginConsensus([]), {
        countryOfOrigin: null,
        winningTier: null,
        conflictInWinningTier: false,
      });

      assert.deepEqual(
        resolveMasterOriginConsensus([
          { countryOfOrigin: 'CN', sourcePriority: 1, confidence: 0 },
          { countryOfOrigin: 'CN', sourcePriority: 1, confidence: 0 },
        ]),
        {
          countryOfOrigin: 'CN',
          winningTier: { sourcePriority: 1, confidence: 0 },
          conflictInWinningTier: false,
        }
      );

      assert.deepEqual(
        resolveMasterOriginConsensus([
          { countryOfOrigin: 'VN', sourcePriority: 2, confidence: 0 },
          { countryOfOrigin: 'CN', sourcePriority: 1, confidence: 0 },
          { countryOfOrigin: 'TH', sourcePriority: 1, confidence: 0 },
        ]),
        {
          countryOfOrigin: 'VN',
          winningTier: { sourcePriority: 2, confidence: 0 },
          conflictInWinningTier: false,
        }
      );

      assert.deepEqual(
        resolveMasterOriginConsensus([
          { countryOfOrigin: 'VN', sourcePriority: 1, confidence: 0 },
          { countryOfOrigin: 'CN', sourcePriority: 1, confidence: 0 },
        ]),
        {
          countryOfOrigin: null,
          winningTier: { sourcePriority: 1, confidence: 0 },
          conflictInWinningTier: true,
        }
      );

      // Permutation-invariant even if non-finite sourcePriority / confidence values are passed.
      const nanForward = resolveMasterOriginConsensus([
        { countryOfOrigin: 'VN', sourcePriority: Number.NaN, confidence: Number.NaN },
        { countryOfOrigin: 'CN', sourcePriority: 1, confidence: 0.5 },
      ]);
      const nanReverse = resolveMasterOriginConsensus([
        { countryOfOrigin: 'CN', sourcePriority: 1, confidence: 0.5 },
        { countryOfOrigin: 'VN', sourcePriority: Number.NaN, confidence: Number.NaN },
      ]);
      assert.deepEqual(nanForward, nanReverse);
      assert.equal(nanForward.countryOfOrigin, 'CN');
      assert.deepEqual(nanForward.winningTier, { sourcePriority: 1, confidence: 0.5 });
    });
  });

  describe('Wave 58Y P2 hardening: dash-year ISO exclusion & isolated custom_fields budget (DOS/Rate#4407)', () => {
    it('rejects dash-year and non-standard-separator excluded ISO standards in inline and fallback attribute paths while preserving valid QMS ISO certs', () => {
      const excludedWatchRes = extractRegulatoryCertifications({
        title: 'Đồng hồ lặn chuyên nghiệp chống nước ISO-22810-2010 và ISO 6425-1996',
        description: [
          'Chuẩn chống nước 50m ISO-22810-2010 và chuẩn đồng hồ lặn ISO 6425-1996.',
          'Chứng nhận GMP: ISO-22810-2010',
          'Chứng nhận GMP: ISO-6425-1996',
          'Chứng nhận GMP: ISO.22810-2010',
          'NFC chuẩn ISO/IEC 14443-1-2018 và IP68 ISO-20653-2013.',
          'Dải ISO 100-2000, ISO 1000-2000 và ISO 1600-2000 trên cảm biến máy ảnh.',
        ].join('\n'),
        attributes: [
          { name: 'Chứng nhận ISO', value: 'ISO-22810-2010' },
          { name: 'Chứng nhận ISO', value: 'ISO 22810-2010' },
          { name: 'Chứng nhận ISO', value: 'ISO.22810-2010' },
          { name: 'Chứng nhận ISO', value: 'ISO/22810-2010' },
          { name: 'Chứng nhận ISO', value: '22810-2010' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO 6425-1996' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO-6425-1996' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO:6425-1996' },
          { name: 'Tiêu chuẩn ISO', value: '6425-1996' },
          { name: 'ISO Standard', value: 'ISO-22810-2010-REV2' },
          { name: 'ISO Standard', value: 'ISO/IEC-14443-1-2018' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO 100-2000' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO 1600-2000' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO 1000-2000' },
        ],
      });
      assert.deepEqual(excludedWatchRes, []);

      const acceptedQmsRes = extractRegulatoryCertifications({
        title: 'Thiết bị y tế chuẩn ISO 13485:2016',
        description: [
          'Hệ thống quản lý chất lượng đạt chuẩn ISO 9001:2015 và ISO 13485:2016.',
          'Chứng nhận GMP số 6425/2024/ATTP-CNGMP.',
          'Chứng nhận WHO-GMP: 6425-2024/ATTP-CNGMP.',
        ].join('\n'),
        attributes: [
          { name: 'Chứng nhận ISO', value: 'ISO-9001-2015' },
          { name: 'Tiêu chuẩn ISO', value: 'ISO 9001-2015' },
          { name: 'ISO Standard', value: 'ISO 13485:2016' },
        ],
      });
      assert.deepEqual(
        acceptedQmsRes.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['iso_standard', 'gmp_haccp_iso', 'ISO 9001:2015'],
          ['iso_standard', 'gmp_haccp_iso', 'ISO 13485:2016'],
          ['iso_standard', 'gmp_haccp_iso', '6425/2024/ATTP-CNGMP'],
          ['iso_standard', 'gmp_haccp_iso', '6425-2024/ATTP-CNGMP'],
        ]
      );

      const inlineDashYearRes = extractRegulatoryCertifications({
        description: 'Nhà máy đạt tiêu chuẩn ISO 9001-2015 và ISO 9001.',
      });
      assert.deepEqual(
        inlineDashYearRes.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [['iso_standard', 'gmp_haccp_iso', 'ISO 9001:2015']]
      );
    });

    it('never starves specifications.custom_fields.origin_country or specs when a listing has 205+ flat attributes', () => {
      const flatArrayAttrs = Array.from({ length: 210 }, (_, idx) => ({
        name: `Flat Spec ${idx}`,
        value: `Value ${idx}`,
      }));

      // Even if custom_fields has >100 entries, specs still gets its own isolated budget.
      const denseCustomFields: Record<string, string> = {
        origin_country: 'Switzerland',
        IMEI: '490154203237518',
      };
      for (let idx = 0; idx < 110; idx += 1) {
        denseCustomFields[`cf_${idx}`] = `cf_val_${idx}`;
      }

      const arrayStarveRes = extractProductOrigin({
        title: 'Sữa dinh dưỡng cao cấp 800g',
        attributes: flatArrayAttrs,
        specifications: {
          custom_fields: denseCustomFields,
          specs: {
            'Mã sản phẩm': 'VA1650',
          },
        },
      });
      assert.equal(arrayStarveRes.country_of_origin, 'CH');
      assert.ok(
        arrayStarveRes.identifiers.some(
          i => i.identifier_type === 'brand_mpn' && i.normalized_value === 'VA1650'
        )
      );
      assert.ok(arrayStarveRes.rejected.some(r => r.reason === 'imei_rejected'));

      // Also guard against 205+ flat keys inside `specifications` itself, mixed-case container
      // names, and prototype-pollution keys.
      const flatRecordAttrs: Record<string, string> = {};
      const hugeSpecs: Record<string, unknown> = {};
      for (let idx = 0; idx < 220; idx += 1) {
        flatRecordAttrs[`attr_${idx}`] = `val_${idx}`;
        hugeSpecs[`spec_${idx}`] = `spec_val_${idx}`;
      }
      const pollutedSpecs = JSON.parse(
        JSON.stringify({
          ...hugeSpecs,
          Custom_Fields: {
            origin_country: 'Japan',
          },
        })
      ) as Record<string, unknown>;
      Object.defineProperty(pollutedSpecs, '__proto__', {
        value: { origin_country: 'Germany' },
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(pollutedSpecs, 'constructor', {
        value: { origin_country: 'France' },
        enumerable: true,
        configurable: true,
      });

      const recordStarveRes = extractProductOrigin({
        title: 'Máy lọc không khí nội địa',
        attributes: flatRecordAttrs,
        specifications: pollutedSpecs,
      });
      assert.equal(recordStarveRes.country_of_origin, 'JP');

      // Bounded DoS check: thousands of flat keys + custom_fields must still complete quickly.
      const hostileSpecs: Record<string, unknown> = {};
      for (let idx = 0; idx < 5000; idx += 1) {
        hostileSpecs[`k_${idx}`] = `v_${idx}`;
      }
      hostileSpecs.custom_fields = { origin_country: 'Germany' };
      const startedAt = performance.now();
      const hostileRes = extractProductOrigin({
        attributes: Array.from({ length: 5000 }, (_, idx) => ({
          name: `attr_${idx}`,
          value: `val_${idx}`,
        })),
        specifications: hostileSpecs,
      });
      const elapsedMs = performance.now() - startedAt;
      assert.equal(hostileRes.country_of_origin, 'DE');
      assert.ok(elapsedMs < 1000, `Large attribute budget check took too long: ${elapsedMs}ms`);
    });
  });

  describe('Origin key, MPN alias, URL-slug guard, and VN drug/DKCB cert expansion (DOS/Rate#4498)', () => {
    it('extracts physical origin from "San xuat tai" attribute variants without conflating GS1 or brand origin', () => {
      const variants: ReadonlyArray<readonly [string, string, string]> = [
        ['Sản xuất tại', 'Trung Quốc', 'CN'],
        ['Sản xuất tại', 'Việt Nam', 'VN'],
        ['san xuat tai', 'Nhật Bản', 'JP'],
        ['SẢN XUẤT TẠI', 'Thái Lan', 'TH'],
        ['Sản  xuất   tại ', 'Hàn Quốc', 'KR'],
        ['Sản xuất tại:'.normalize('NFD'), 'Trung Quốc'.normalize('NFD'), 'CN'],
      ];

      for (const [attrName, attrValue, expectedIso2] of variants) {
        const res = extractProductOrigin({
          attributes: [{ name: attrName, value: attrValue }],
        });
        assert.equal(
          res.country_of_origin,
          expectedIso2,
          `Expected ${expectedIso2} for attribute "${attrName}: ${attrValue}"`
        );
      }

      // Keeps gs1_prefix_country strictly separate from physical country_of_origin
      // and ignores brand origin when "San xuat tai" is present.
      const separated = extractProductOrigin({
        title: 'Camera hành trình MWG',
        ean: '8934588012112',
        attributes: [
          { name: 'Xuất xứ thương hiệu', value: 'Mỹ' },
          { name: 'Sản xuất tại', value: 'Trung Quốc' },
        ],
      });
      assert.equal(separated.gs1_prefix_country, 'VN');
      assert.equal(separated.country_of_origin, 'CN');

      // Fails closed on sentinels, Vietnamese domestic place names, and multi-country values.
      for (const badVal of [
        'Tùy lô hàng',
        'Đang cập nhật',
        'Đức Hòa',
        'Mỹ Tho',
        'Việt Nam / Trung Quốc',
      ]) {
        const badRes = extractProductOrigin({
          attributes: [{ name: 'Sản xuất tại', value: badVal }],
        });
        assert.equal(badRes.country_of_origin, null, `Expected null origin for "${badVal}"`);
        assert.ok(
          badRes.rejected.some(r => r.kind === 'origin_country'),
          `Expected origin_country rejection for "${badVal}"`
        );
      }
    });

    it('extracts brand_mpn from Part-number, Partnumber, P/N, and Ma part aliases in attributes and prose', () => {
      const attrCases: ReadonlyArray<readonly [string, string, string, string | null]> = [
        ['Part-number', 'LS49DG930SEXXV', 'LS49DG930SEXXV', null],
        ['Part-number', 'LS27HG310EEXXV', 'LS27HG310EEXXV', null],
        ['Part-number', 'MXP63ZP/A', 'MXP63ZP/A', 'ZP/A'],
        ['Partnumber', 'MK2G4X/A', 'MK2G4X/A', 'X/A'],
        ['Mã part', 'Z1L9000QT', 'Z1L9000QT', null],
        ['P/N', 'MXP63ZP/A', 'MXP63ZP/A', 'ZP/A'],
        ['Part-no', 'U2424H', 'U2424H', null],
        ['Part No.', 'VA1650', 'VA1650', null],
      ];

      for (const [attrName, attrValue, expectedMpn, expectedMarket] of attrCases) {
        const res = extractProductOrigin({
          attributes: [{ name: attrName, value: attrValue }],
        });
        assert.ok(
          res.identifiers.some(
            id =>
              id.identifier_type === 'brand_mpn' &&
              id.normalized_value === expectedMpn &&
              id.market_code === expectedMarket
          ),
          `Expected brand_mpn ${expectedMpn} from "${attrName}: ${attrValue}"`
        );
        assert.equal(res.market_code, expectedMarket);
      }

      const proseRes = extractProductOrigin({
        description: [
          'Part-number: LS49DG930SEXXV',
          'Partnumber: MK2G4X/A',
          'P/N: MXP63ZP/A',
          'Mã part: Z1L9000QT',
        ].join('\n'),
      });
      assert.deepEqual(
        proseRes.identifiers
          .filter(id => id.identifier_type === 'brand_mpn')
          .map(id => id.normalized_value),
        ['LS49DG930SEXXV', 'MK2G4X/A', 'MXP63ZP/A', 'Z1L9000QT']
      );
    });

    it('rejects lowercase multi-hyphen URL slugs, PII, standalone market codes, and VN certs from brand_mpn', () => {
      const rejectedSlugs = [
        'iphone-17-pro-512gb',
        'iphone-17-pro-max-512gb',
        'samsung-galaxy-s25-ultra-256gb',
        'macbook-air-m4-13-inch',
        'tai-nghe-sony-wh-1000xm5',
        'iphone-17-pro',
        'macbook-air-m4',
        'airpods-pro-2',
        'iphone-16-256gb',
      ];
      for (const slug of rejectedSlugs) {
        const res = extractProductOrigin({
          attributes: [{ name: 'Part-number', value: slug }],
          description: `Part-number: ${slug}`,
        });
        assert.deepEqual(res.identifiers, [], `URL slug "${slug}" must never become brand_mpn`);
        assert.ok(
          res.rejected.some(r => r.reason === 'invalid_mpn' && !r.redacted_hint.includes(slug)),
          `Expected redacted invalid_mpn rejection for URL slug "${slug}"`
        );
      }

      // Preserve uppercase multi-hyphen MPNs and compact lowercase MPNs.
      const validMpns: ReadonlyArray<readonly [string, string]> = [
        ['CU-XU9ZKH-8', 'CU-XU9ZKH-8'],
        ['ROG-STRIX-G16-2025', 'ROG-STRIX-G16-2025'],
        ['cu-xu9zkh-8', 'CU-XU9ZKH-8'],
        ['wh-1000xm5-b', 'WH-1000XM5-B'],
        ['an515-58-52sp', 'AN515-58-52SP'],
        ['dtx-200', 'DTX-200'],
      ];
      for (const [raw, expected] of validMpns) {
        const res = extractProductOrigin({
          attributes: [{ name: 'Part-number', value: raw }],
        });
        assert.ok(
          res.identifiers.some(
            id => id.identifier_type === 'brand_mpn' && id.normalized_value === expected
          ),
          `Genuine MPN "${raw}" must be preserved`
        );
      }

      // Strict Zero-PII and non-MPN token guards under new MPN aliases.
      const hostileMpnRes = extractProductOrigin({
        attributes: [
          { name: 'Part-number', value: '490154203237518' },
          { name: 'Partnumber', value: 'Serial: C02ZN123MD6R' },
          { name: 'P/N', value: 'SP-0909123456' },
          { name: 'Mã part', value: 'HKD-079092001233' },
          { name: 'Part-number', value: 'VN/A' },
          { name: 'Part-number', value: 'VN-20129-16' },
          { name: 'Mã sản phẩm', value: '2/2020/0100520429-DKCB' },
        ],
      });
      assert.deepEqual(
        hostileMpnRes.identifiers.filter(id => id.identifier_type === 'brand_mpn'),
        []
      );
      assert.ok(hostileMpnRes.rejected.some(r => r.reason === 'imei_rejected'));
      assert.ok(hostileMpnRes.rejected.some(r => r.reason === 'serial_rejected'));
      assert.ok(hostileMpnRes.rejected.some(r => r.reason === 'phone_rejected'));
      assert.ok(hostileMpnRes.rejected.some(r => r.reason === 'pii_mst_cccd_rejected'));
      for (const rej of hostileMpnRes.rejected) {
        assert.ok(!rej.redacted_hint.includes('490154203237518'));
        assert.ok(!rej.redacted_hint.includes('C02ZN123MD6R'));
        assert.ok(!rej.redacted_hint.includes('0909123456'));
        assert.ok(!rej.redacted_hint.includes('079092001233'));
      }
    });

    it('extracts Pharmacity VN drug registrations, DKCB enterprise declarations, and company self-declarations', () => {
      // 1. Berocca Bayer: VN-20129-16 under "So dang ky"
      const berocca = extractProductOrigin({
        title: 'Viên sủi Berocca Performance Mango Bayer',
        attributes: [{ name: 'Số đăng ký', value: 'VN-20129-16' }],
      });
      assert.deepEqual(
        berocca.certifications.map(c => [
          c.db_cert_type,
          c.cert_number,
          c.issuing_authority,
          c.verification_status,
          c.db_verification_status,
        ]),
        [
          [
            'other',
            'VN-20129-16',
            'Drug Administration of Vietnam (DAV)',
            'unverified',
            'format_valid',
          ],
        ]
      );
      const beroccaRow = mapExtractedCertificationToDbRow(berocca.certifications[0]!, {
        master_product_id: '11111111-1111-4111-8111-111111111111',
      });
      assert.equal(beroccaRow.cert_type, 'other');
      assert.equal(beroccaRow.cert_number, 'VN-20129-16');
      assert.equal(beroccaRow.verification_status, 'format_valid');
      assert.equal(beroccaRow.provenance, 'open_catalog');

      // 2. Blackmores Omega: 2/2020/0100520429-DKCB under "So Giay cong bo"
      const blackmores = extractProductOrigin({
        title: 'Viên uống dầu cá Blackmores Omega Daily',
        attributes: [{ name: 'Số Giấy công bố', value: '2/2020/0100520429-DKCB' }],
      });
      assert.deepEqual(
        blackmores.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [['attp_self_declaration', 'vn_attp_self_decl', '2/2020/0100520429-DKCB']]
      );

      // 3. Welson & Kolmar: 03/PROFA/2024 and 08.2025 - HK/Cordyceps Gold under "So Giay cong bo"
      const welson = extractProductOrigin({
        title: 'Thực phẩm bảo vệ sức khỏe Welson',
        attributes: [{ name: 'Số Giấy công bố', value: '03/PROFA/2024' }],
      });
      assert.deepEqual(
        welson.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [['attp_self_declaration', 'vn_attp_self_decl', '03/PROFA/2024']]
      );

      const kolmar = extractProductOrigin({
        title: 'Thực phẩm bảo vệ sức khỏe Kolmar Cordyceps Gold',
        attributes: [{ name: 'Số Giấy công bố', value: '08.2025 - HK/Cordyceps Gold' }],
      });
      assert.deepEqual(
        kolmar.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [['attp_self_declaration', 'vn_attp_self_decl', '08.2025 - HK/CORDYCEPS GOLD']]
      );

      // 4. All DAV drug registration prefixes + DKCB diacritic + free-text labeled "So Giay cong bo"
      const multiCert = extractProductOrigin({
        description: [
          'Số đăng ký thuốc: VN-20129-16, VD-25678-16, VS-0123-21, QLDB-512-15, QLĐB-721-18, GC-0245-16.',
          'Bản công bố: 2/2020/0100520429-ĐKCB và 15/2021/ĐKCB.',
          'Số Giấy công bố: 03/PROFA/2024.',
        ].join('\n'),
      });
      assert.deepEqual(
        multiCert.certifications.map(c => [c.db_cert_type, c.cert_number]),
        [
          ['vn_attp_self_decl', '2/2020/0100520429-ĐKCB'],
          ['vn_attp_self_decl', '15/2021/ĐKCB'],
          ['vn_attp_self_decl', '03/PROFA/2024'],
          ['other', 'VN-20129-16'],
          ['other', 'VD-25678-16'],
          ['other', 'VS-0123-21'],
          ['other', 'QLDB-512-15'],
          ['other', 'QLĐB-721-18'],
          ['other', 'GC-0245-16'],
        ]
      );

      // 5. Cross-attribute dedupe: repeating an explicit DKSP or CBMP token under "So Giay cong bo"
      // must not create a duplicate vn_attp_self_decl row, and "So Giay cong bo my pham" stays vn_cbmp.
      const dedupeRes = extractProductOrigin({
        attributes: [
          { name: 'Số ĐKSP', value: '5432/2021/ĐKSP' },
          { name: 'Số Giấy công bố', value: '5432/2021/ĐKSP' },
          { name: 'Số Giấy công bố mỹ phẩm', value: '189456/22/CBMP-QLD' },
          { name: 'Số Giấy công bố', value: '189456/22/CBMP-QLD' },
        ],
      });
      assert.deepEqual(
        dedupeRes.certifications.map(c => [c.db_cert_type, c.cert_number]),
        [
          ['vn_attp_dksp', '5432/2021/ĐKSP'],
          ['vn_cbmp', '189456/22/CBMP-QLD'],
        ]
      );

      // 6. Conformity attributes with "giay cong bo" stay in CR/ICT buckets and never leak into vn_attp_self_decl.
      const conformityRes = extractProductOrigin({
        attributes: [
          { name: 'Số giấy công bố hợp quy', value: '01234-23/QUATEST3' },
          { name: 'Giấy công bố hợp quy ICT', value: 'HQ-123/2023' },
          { name: 'Giấy công bố hợp chuẩn', value: 'TC-999/2024' },
        ],
      });
      assert.deepEqual(
        conformityRes.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['cr_conformity', 'vn_cr_ict', '01234-23/QUATEST3'],
          ['ict_conformity', 'vn_cr_ict', 'HQ-123/2023'],
        ]
      );

      // 7. Uppercase multi-token company self-declarations (ASCII and Vietnamese diacritics) pass under "So Giay cong bo".
      const uppercaseCompanyRes = extractProductOrigin({
        attributes: [
          { name: 'Số Giấy công bố', value: '01/CONG TY ABC/2024' },
          { name: 'Số Giấy công bố', value: '01/CÔNG TY ABC/2024' },
        ],
      });
      assert.deepEqual(
        uppercaseCompanyRes.certifications.map(c => [c.cert_type, c.db_cert_type, c.cert_number]),
        [
          ['attp_self_declaration', 'vn_attp_self_decl', '01/CONG TY ABC/2024'],
          ['attp_self_declaration', 'vn_attp_self_decl', '01/CÔNG TY ABC/2024'],
        ]
      );

      // 8. Non-drug appliance model GC-0245-16 stays brand_mpn with 0 certs, while
      // labeled drug registration GC-0245-16 emits a DAV cert without duplicating as brand_mpn.
      const applianceModelRes = extractProductOrigin({
        attributes: [{ name: 'Model', value: 'GC-0245-16' }],
      });
      assert.deepEqual(applianceModelRes.certifications, []);
      assert.deepEqual(
        applianceModelRes.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [['brand_mpn', 'GC-0245-16']]
      );

      const labeledDrugGcRes = extractProductOrigin({
        attributes: [
          { name: 'Số đăng ký', value: 'GC-0245-16' },
          { name: 'Mã sản phẩm', value: 'GC-0245-16' },
        ],
      });
      assert.deepEqual(
        labeledDrugGcRes.certifications.map(c => [c.db_cert_type, c.cert_number]),
        [['other', 'GC-0245-16']]
      );
      assert.deepEqual(
        labeledDrugGcRes.identifiers.filter(id => id.identifier_type === 'brand_mpn'),
        []
      );
    });

    it('enforces Zero-PII and rejects malformed drug/DKCB/self-declaration inputs without ReDoS', () => {
      const rejectedRes = extractProductOrigin({
        title: 'Bàn ủi hơi nước Philips GC-0245-16 & Màn hình VS-1234-21',
        attributes: [
          { name: 'Model', value: 'GC-0245-16' },
          { name: 'Mã sản phẩm', value: 'VS-1234-21' },
          { name: 'Số đăng ký bảo hành', value: 'VD-500-12' },
          { name: 'Số đăng ký kinh doanh', value: 'VN-20129-16' },
          { name: 'Số Giấy công bố', value: '079092001233' },
          { name: 'Số Giấy công bố', value: '0909123456' },
          { name: 'Số Giấy công bố', value: '0301234567-001' },
          { name: 'Số Giấy công bố', value: '2/2020/079092001233-DKCB' },
          { name: 'Số Giấy công bố', value: '2/2020/0909123456-DKCB' },
          { name: 'Số Giấy công bố', value: '2/2020/0301234567-001-DKCB' },
          { name: 'Số Giấy công bố', value: '2/2020/123456789-DKCB' },
          { name: 'Số Giấy công bố', value: '2/2020/490154203237518-DKCB' },
          { name: 'Số Giấy công bố', value: '03/PROFA-079092001233/2024' },
          { name: 'Số Giấy công bố', value: '08.2025 - HK/079092001233' },
          { name: 'Số Giấy công bố', value: '08.2025 - HK/Liên hệ 0909123456' },
          { name: 'Số Giấy công bố', value: '08/05/2025' },
          { name: 'Số Giấy công bố', value: 'Đang cập nhật 2025' },
          { name: 'Số Giấy công bố', value: '01/Đang cập nhật/2025' },
          { name: 'Số Giấy công bố', value: '1/Hàng nhập khẩu chính hãng/2024' },
          { name: 'Số Giấy công bố', value: '2.2024 - Xem bao bì/sản phẩm' },
          { name: 'Số đăng ký', value: 'VN-12-34' },
          { name: 'Số đăng ký', value: 'VN-20129-160' },
          { name: 'Số đăng ký', value: 'SM-VN-20129-16' },
        ],
        description: [
          'https://example.com/vn-20129-16',
          'Bàn ủi hơi nước Philips GC-0245-16 và bộ phát VD-500-12 dùng điện 220V.',
          'Số đăng ký kinh doanh: VN-20129-16',
          'Số đăng ký bảo hành: VS-1234-21',
          'Số Giấy công bố: 079092001233',
          'Số Giấy công bố: 08/05/2025',
          'Số Giấy công bố: 01/Đang cập nhật/2025',
          'Số Giấy công bố: 01/CONG TY ABC/2024',
          'Số ĐKCB: 2/2020/079092001233-DKCB',
          'Số ĐKCB: 2/2020/0909123456-DKCB',
          'Mã tham chiếu berocca-vn-20129-16 và Số đăng ký: VN-0909123456-20.',
        ].join('\n'),
      });
      assert.deepEqual(rejectedRes.certifications, []);

      // ReDoS bound check on repeated adversarial drug/DKCB/self-declaration text.
      const hostileCertText = `${'Số Giấy công bố: 08.2025 - '.repeat(500)}${'2/2020/'.repeat(500)}${'VN-'.repeat(500)}`;
      const startedAt = performance.now();
      const hostileCertRes = extractProductOrigin({
        description: hostileCertText,
        attributes: [{ name: 'Số Giấy công bố', value: `08.2025 - ${'A'.repeat(200)}/` }],
      });
      const elapsedMs = performance.now() - startedAt;
      assert.deepEqual(hostileCertRes.certifications, []);
      assert.ok(elapsedMs < 1000, `Adversarial cert input took too long: ${elapsedMs}ms`);
    });
  });

  describe('VN drug-reg context tightening and cert-collision MPN audit (DOS/Rate#4525)', () => {
    it('binds VN drug-registration prose context directly so same-line model codes remain brand_mpn', () => {
      // Same-line non-drug registration + model code without colon, paired with structured Model attribute.
      const sameLineWithAttr = extractProductOrigin({
        attributes: [{ name: 'Model', value: 'VS-1234-21' }],
        description: 'So dang ky: 123/2024, model VS-1234-21',
      });
      assert.deepEqual(sameLineWithAttr.certifications, []);
      assert.deepEqual(
        sameLineWithAttr.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [['brand_mpn', 'VS-1234-21']]
      );

      // Same-line prose with labeled model and clause/sentence breaks must not classify model codes as DAV drugs.
      const sameLineProse = extractProductOrigin({
        description: [
          'So dang ky: 123/2024, model: VS-1234-21',
          'Số đăng ký: 123/2024; ma sp: GC-0245-16',
          'Số đăng ký: 123/2024. Tặng kèm bàn ủi GC-0245-16',
          'SĐK: đã cấp. Quạt cây VS-1234-21',
        ].join('\n'),
      });
      assert.deepEqual(sameLineProse.certifications, []);
      assert.deepEqual(
        sameLineProse.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [['brand_mpn', 'VS-1234-21']]
      );

      // Valid DAV drug reg followed on the same line by an unrelated model/MPN label keeps both cleanly separated.
      const mixedValidAndModel = extractProductOrigin({
        description: [
          'Số đăng ký: VN-20129-16, model: VS-1234-21',
          'Số đăng ký: VD-25678-16; mã sản phẩm: GC-0245-16',
        ].join('\n'),
      });
      assert.deepEqual(
        mixedValidAndModel.certifications.map(c => [
          c.db_cert_type,
          c.cert_number,
          c.issuing_authority,
        ]),
        [
          ['other', 'VN-20129-16', 'Drug Administration of Vietnam (DAV)'],
          ['other', 'VD-25678-16', 'Drug Administration of Vietnam (DAV)'],
        ]
      );
      assert.deepEqual(
        mixedValidAndModel.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [
          ['brand_mpn', 'VS-1234-21'],
          ['brand_mpn', 'GC-0245-16'],
        ]
      );

      // Direct list bindings (conjunctions, slashes, parenthesized SDK, and abbreviated So DK) still extract DAV certs.
      const validDirectList = extractProductOrigin({
        description: [
          'SĐK: VN-20129-16 và VD-25678-16',
          'Số đăng ký (SĐK): VS-0123-21 / GC-0245-16',
          'Số ĐK lưu hành: QLĐB-721-18',
        ].join('\n'),
      });
      assert.deepEqual(
        validDirectList.certifications.map(c => [c.db_cert_type, c.cert_number]),
        [
          ['other', 'VN-20129-16'],
          ['other', 'VD-25678-16'],
          ['other', 'VS-0123-21'],
          ['other', 'GC-0245-16'],
          ['other', 'QLĐB-721-18'],
        ]
      );

      // Non-breaking spaces (U+00A0) in title and generic attributes still bind drug-reg labels.
      const nbspDirect = extractProductOrigin({
        title: 'Thuốc cảm Số\u00A0đăng\u00A0ký:\u00A0VN-20129-16',
        attributes: [{ name: 'Thông tin khác', value: 'SĐK:\u00A0VD-25678-16' }],
      });
      assert.deepEqual(
        nbspDirect.certifications.map(c => [c.db_cert_type, c.cert_number]),
        [
          ['other', 'VD-25678-16'],
          ['other', 'VN-20129-16'],
        ]
      );

      // Long comma-separated drug-registration lists preserve list-continuation context past 12 items
      // while still stopping immediately at intervening model labels.
      const longDrugListTokens = Array.from(
        { length: 15 },
        (_, idx) => `VN-${String(10000 + idx)}-24`
      );
      const longDrugListRes = extractProductOrigin({
        description: `Số đăng ký: ${longDrugListTokens.join(', ')}, model: VS-1234-21`,
      });
      assert.deepEqual(
        longDrugListRes.certifications.map(c => c.cert_number),
        longDrugListTokens
      );
      assert.deepEqual(
        longDrugListRes.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [['brand_mpn', 'VS-1234-21']]
      );

      // ReDoS bound check on repeated drug-reg list prefixes terminated by unrelated text.
      const adversarialPrefixLine = `Số đăng ký: ${'VN-12345-12, '.repeat(200)}model VS-1234-21`;
      const startedAt = performance.now();
      const adversarialRes = extractProductOrigin({ description: adversarialPrefixLine });
      const elapsedMs = performance.now() - startedAt;
      assert.ok(
        !adversarialRes.certifications.some(c => c.cert_number === 'VS-1234-21'),
        'Trailing model token after repeated drug-reg list must not be classified as DAV cert'
      );
      assert.ok(
        elapsedMs < 1000,
        `Adversarial drug-reg context line took too long: ${elapsedMs}ms`
      );
    });

    it('narrows allowUnlabeledDrugReg to drug-registration and attp_registration attributes only', () => {
      // Unlabeled GC-/VS- appliance prose inside generic Giay cong bo must not emit DAV certs or shadow brand_mpn.
      const proseInSelfDecl = extractProductOrigin({
        attributes: [
          { name: 'Giấy công bố', value: 'Bàn ủi hơi nước Philips GC-0245-16 đang cập nhật' },
          { name: 'Số Giấy công bố', value: 'Hồ sơ công bố màn hình VS-1234-21' },
          { name: 'Số tự công bố', value: 'Áp dụng cho thiết bị GC-0245-16' },
          { name: 'Model', value: 'GC-0245-16' },
          { name: 'Mã sản phẩm', value: 'VS-1234-21' },
        ],
      });
      assert.deepEqual(proseInSelfDecl.certifications, []);
      assert.deepEqual(
        proseInSelfDecl.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [
          ['brand_mpn', 'GC-0245-16'],
          ['brand_mpn', 'VS-1234-21'],
        ]
      );

      // Bare GC-/VS- tokens inside generic Giay cong bo must not emit DAV or self-decl certs and must not shadow brand_mpn.
      const bareInSelfDecl = extractProductOrigin({
        attributes: [
          { name: 'Giấy công bố', value: 'GC-0245-16' },
          { name: 'Số tự công bố', value: 'VS-1234-21' },
          { name: 'Model', value: 'GC-0245-16' },
          { name: 'Mã sản phẩm', value: 'VS-1234-21' },
        ],
      });
      assert.deepEqual(bareInSelfDecl.certifications, []);
      assert.deepEqual(
        bareInSelfDecl.identifiers.map(id => [id.identifier_type, id.normalized_value]),
        [
          ['brand_mpn', 'GC-0245-16'],
          ['brand_mpn', 'VS-1234-21'],
        ]
      );

      // Drug-registration attributes, attp_registration attributes, and explicitly labeled values still emit DAV certs.
      const allowedDrugAttrs = extractProductOrigin({
        attributes: [
          { name: 'Số đăng ký', value: 'GC-0245-16' },
          { name: 'Số ĐKSP', value: 'VN-20129-16' },
          { name: 'Giấy công bố', value: 'Số đăng ký thuốc: VS-0123-21' },
        ],
      });
      assert.deepEqual(
        allowedDrugAttrs.certifications.map(c => [
          c.db_cert_type,
          c.cert_number,
          c.issuing_authority,
        ]),
        [
          ['other', 'GC-0245-16', 'Drug Administration of Vietnam (DAV)'],
          ['other', 'VN-20129-16', 'Drug Administration of Vietnam (DAV)'],
          ['other', 'VS-0123-21', 'Drug Administration of Vietnam (DAV)'],
        ]
      );
    });

    it('records redacted cert_number_collision in rejected when an MPN candidate collides with an extracted cert', () => {
      const collisionRes = extractProductOrigin({
        mpn: 'GC-0245-16',
        attributes: [
          { name: 'Số đăng ký', value: 'GC-0245-16' },
          { name: 'Mã sản phẩm', value: 'GC-0245-16' },
        ],
        description: 'Số đăng ký: VS-0123-21\nModel: VS-0123-21',
      });

      assert.deepEqual(
        collisionRes.certifications.map(c => [c.db_cert_type, c.cert_number]),
        [
          ['other', 'GC-0245-16'],
          ['other', 'VS-0123-21'],
        ]
      );
      assert.deepEqual(
        collisionRes.identifiers.filter(id => id.identifier_type === 'brand_mpn'),
        []
      );

      assert.deepEqual(collisionRes.rejected, [
        {
          kind: 'identifier',
          reason: 'invalid_mpn',
          field: 'mpn',
          redacted_hint: 'cert_number_collision:len=10,digits=6',
        },
        {
          kind: 'identifier',
          reason: 'invalid_mpn',
          field: 'attribute:Mã sản phẩm',
          redacted_hint: 'cert_number_collision:len=10,digits=6',
        },
        {
          kind: 'identifier',
          reason: 'invalid_mpn',
          field: 'description',
          redacted_hint: 'cert_number_collision:len=10,digits=6',
        },
      ]);
      for (const rej of collisionRes.rejected) {
        assert.ok(!rej.redacted_hint.includes('GC-0245-16'));
        assert.ok(!rej.redacted_hint.includes('VS-0123-21'));
      }
    });
  });

  describe('Listing brand mismatch origin guard (DOS/Rate#5469)', () => {
    it('ignores origin attribute and text origin when listing brand contradicts expectedBrand (ViewSonic vs T-WOLF)', () => {
      const mismatched = extractProductOrigin({
        title: 'Màn hình ViewSonic VX2758-C-MH 27 inch Full HD',
        expectedBrand: 'ViewSonic',
        attributes: [
          { name: 'Thương hiệu', value: 'T-WOLF' },
          { name: 'Xuất xứ (Made in)', value: 'Anh' },
        ],
        description: 'Xuất xứ: United Kingdom. Bảo hành chính hãng.',
      });

      assert.equal(mismatched.country_of_origin, null);
      assert.ok(
        mismatched.rejected.some(
          r =>
            r.kind === 'origin_country' &&
            r.reason === 'brand_mismatch_origin' &&
            r.field === 'attribute:Xuất xứ (Made in)' &&
            r.redacted_hint === 'origin:brand_mismatch'
        )
      );
      assert.ok(
        mismatched.rejected.some(
          r =>
            r.kind === 'origin_country' &&
            r.reason === 'brand_mismatch_origin' &&
            r.field === 'description'
        )
      );

      // Plain record attributes format with English "Brand" key also triggers guard
      const mismatchedRecord = extractProductOrigin({
        title: 'ViewSonic VX2758-C-MH Monitor',
        expectedBrand: 'ViewSonic',
        attributes: {
          Brand: 'T-WOLF',
          'Made in': 'United Kingdom',
        },
      });
      assert.equal(mismatchedRecord.country_of_origin, null);
      assert.ok(mismatchedRecord.rejected.some(r => r.reason === 'brand_mismatch_origin'));
    });

    it('still extracts origin when listing brand matches expectedBrand, uses corporate suffix, is generic/missing, or only specifies brand origin', () => {
      const exactMatch = extractProductOrigin({
        title: 'Màn hình ViewSonic VX2758-C-MH',
        expectedBrand: 'ViewSonic',
        attributes: [
          { name: 'Thương hiệu', value: 'View Sonic Corp.' },
          { name: 'Xuất xứ (Made in)', value: 'Trung Quốc' },
        ],
      });
      assert.equal(exactMatch.country_of_origin, 'CN');
      assert.equal(
        exactMatch.rejected.some(r => r.reason === 'brand_mismatch_origin'),
        false
      );

      const placeholderBrand = extractProductOrigin({
        title: 'Màn hình ViewSonic VX2758-C-MH',
        expectedBrand: 'ViewSonic',
        attributes: [
          { name: 'Brand', value: 'No Brand' },
          { name: 'Xuất xứ', value: 'Trung Quốc' },
        ],
      });
      assert.equal(placeholderBrand.country_of_origin, 'CN');

      // "Xuất xứ thương hiệu" (brand origin) must never be treated as a contradicting listing brand name
      const brandOriginOnly = extractProductOrigin({
        title: 'Dell Pro E2225HM',
        expectedBrand: 'Dell',
        attributes: [
          { name: 'Xuất xứ thương hiệu', value: 'Trung Quốc' },
          { name: 'Xuất xứ (Made in)', value: 'Việt Nam' },
        ],
      });
      assert.equal(brandOriginOnly.country_of_origin, 'VN');
      assert.equal(
        brandOriginOnly.rejected.some(r => r.reason === 'brand_mismatch_origin'),
        false
      );

      // Parent-company manufacturer fields ("Hãng sản xuất" / "Nhà sản xuất") must not reject sub-brand listings
      const parentManufacturer = extractProductOrigin({
        title: 'Sữa tắm Dove 500g',
        expectedBrand: 'Dove',
        attributes: [
          { name: 'Hãng sản xuất', value: 'Unilever' },
          { name: 'Xuất xứ', value: 'Việt Nam' },
        ],
      });
      assert.equal(parentManufacturer.country_of_origin, 'VN');
      assert.equal(
        parentManufacturer.rejected.some(r => r.reason === 'brand_mismatch_origin'),
        false
      );

      // Canonical brand-family aliases (Redmi -> Xiaomi, Hewlett-Packard -> HP) stay compatible
      const redmiOnXiaomi = extractProductOrigin({
        title: 'Xiaomi Redmi Note 14 Pro',
        expectedBrand: 'Xiaomi',
        attributes: [
          { name: 'Thương hiệu', value: 'Redmi' },
          { name: 'Xuất xứ', value: 'Trung Quốc' },
        ],
      });
      assert.equal(redmiOnXiaomi.country_of_origin, 'CN');
      assert.equal(
        redmiOnXiaomi.rejected.some(r => r.reason === 'brand_mismatch_origin'),
        false
      );

      const hpAlias = extractProductOrigin({
        title: 'HP ProBook 450 G10',
        expectedBrand: 'HP',
        attributes: [
          { name: 'Brand', value: 'Hewlett-Packard' },
          { name: 'Made in', value: 'China' },
        ],
      });
      assert.equal(hpAlias.country_of_origin, 'CN');
      assert.equal(
        hpAlias.rejected.some(r => r.reason === 'brand_mismatch_origin'),
        false
      );

      // Non-brand storefront/placeholder strings ("Hàng chính hãng", "Others", "ODM", "Không xác định")
      // never trigger false brand mismatches
      for (const nonBrand of ['Hàng chính hãng', 'Others', 'ODM', 'Không xác định']) {
        const res = extractProductOrigin({
          title: 'ViewSonic VX2758-C-MH',
          expectedBrand: 'ViewSonic',
          attributes: [
            { name: 'Thương hiệu', value: nonBrand },
            { name: 'Xuất xứ', value: 'Trung Quốc' },
          ],
        });
        assert.equal(res.country_of_origin, 'CN', `non-brand "${nonBrand}" must not reject origin`);
      }
    });
  });
});
