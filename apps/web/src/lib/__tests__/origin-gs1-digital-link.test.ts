import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  computeGtinMod10CheckDigit,
  hasGs1DigitalLinkSerial,
  maskGs1Serial,
  parseGs1Date,
  parseGs1DigitalLink,
} from '../origin-gs1-digital-link';

const FIXED_NOW = new Date('2026-12-18T12:00:00Z');

describe('origin-gs1-digital-link: GS1 Digital Link URI parser', () => {
  test('parses full path-format GS1 Digital Link with GTIN-14 -> EAN-13, lot, mfg, expiry, and masked serial', () => {
    const url =
      'https://example.com/01/08934588012112/10/LOT2026A/11/250601/17/270630/21/SN998877';
    const res = parseGs1DigitalLink(url, FIXED_NOW);
    assert.ok(res);
    assert.equal(res.hostname, 'example.com');
    assert.equal(res.gtin.rawValue, '08934588012112');
    assert.equal(res.gtin.gtin14, '08934588012112');
    assert.equal(res.gtin.format, 'ean13');
    assert.equal(res.gtin.normalizedCode, '8934588012112');
    assert.equal(res.gtin.formattedCode, '893 4588 01211 2');
    assert.equal(res.gtin.validChecksum, true);
    assert.equal(res.gtin.actualCheckDigit, 2);
    assert.equal(res.gtin.expectedCheckDigit, 2);
    assert.equal(res.gtin.gs1Prefix?.prefix, '893');
    assert.equal(res.gtin.gs1Prefix?.countryCode, 'VN');
    assert.equal(res.gtin.isManufacturingOriginGuaranteed, false);
    assert.equal(res.gtin.catalogSearchToken, '8934588012112');

    assert.equal(res.lot, 'LOT2026A');
    assert.equal(res.productionDate?.valid, true);
    assert.equal(res.productionDate?.isoDate, '2025-06-01');
    assert.equal(res.expiryDate?.valid, true);
    assert.equal(res.expiryDate?.isoDate, '2027-06-30');
    assert.equal(res.expiryStatus, 'valid');

    // Privacy invariant: raw serial NEVER exposed in result, maskedUrl, or safeHandoffUrl.
    assert.equal(res.hasSerial, true);
    assert.equal(res.maskedSerial, 'SN****77');
    assert.equal(res.maskedUrl.includes('SN998877'), false);
    assert.equal(res.maskedUrl.includes('/21/****'), true);
    assert.equal(res.safeHandoffUrl.includes('SN998877'), false);
    assert.equal(res.safeHandoffUrl.includes('/21/'), false);
    assert.equal(
      res.safeHandoffUrl,
      'https://example.com/01/08934588012112/10/LOT2026A/11/250601/17/270630'
    );
    assert.equal(JSON.stringify(res).includes('SN998877'), false);
  });

  test('parses query-string AI variants, custom path prefix, and alpha AI aliases', () => {
    const mixedUrl =
      'https://brand.example/dl/01/08934588012112?10=BATCH-9&17=250115&11=240115&21=SER123456';
    const mixed = parseGs1DigitalLink(mixedUrl, FIXED_NOW);
    assert.ok(mixed);
    assert.equal(mixed.gtin.normalizedCode, '8934588012112');
    assert.equal(mixed.lot, 'BATCH-9');
    assert.equal(mixed.productionDate?.isoDate, '2024-01-15');
    assert.equal(mixed.expiryDate?.isoDate, '2025-01-15');
    assert.equal(mixed.expiryStatus, 'expired');
    assert.equal(mixed.hasSerial, true);
    assert.equal(mixed.maskedSerial, 'SE****56');
    assert.equal(mixed.maskedUrl.includes('SER123456'), false);
    assert.equal(mixed.safeHandoffUrl.includes('SER123456'), false);
    assert.equal(mixed.safeHandoffUrl.includes('21='), false);

    const queryOnly = parseGs1DigitalLink(
      'https://verify.example/check?01=036000291452&10=USLOT1&17=280200',
      FIXED_NOW
    );
    assert.ok(queryOnly);
    assert.equal(queryOnly.gtin.format, 'upca');
    assert.equal(queryOnly.gtin.normalizedCode, '036000291452');
    assert.equal(queryOnly.gtin.validChecksum, true);
    assert.equal(queryOnly.gtin.gs1Prefix?.countryCode, 'US/CA');
    assert.equal(queryOnly.expiryDate?.valid, true);
    assert.equal(queryOnly.expiryDate?.monthOnly, true);
    assert.equal(queryOnly.expiryDate?.isoDate, '2028-02');
    assert.equal(queryOnly.expiryDate?.effectiveDay, 29); // 2028 is a leap year!
    assert.equal(queryOnly.expiryStatus, 'valid');
    assert.equal(queryOnly.hasSerial, false);
    assert.equal(queryOnly.maskedSerial, null);

    const alphaAlias = parseGs1DigitalLink(
      'https://id.gs1.org/gtin/08934588012112/lot/L42/ser/ABCDEFGH',
      FIXED_NOW
    );
    assert.ok(alphaAlias);
    assert.equal(alphaAlias.gtin.normalizedCode, '8934588012112');
    assert.equal(alphaAlias.lot, 'L42');
    assert.equal(alphaAlias.hasSerial, true);
    assert.equal(alphaAlias.maskedSerial, 'AB****GH');
    assert.equal(alphaAlias.safeHandoffUrl.includes('ABCDEFGH'), false);
  });

  test('supports packaging GTIN-14 with non-zero indicator digit and flags invalid checksum', () => {
    const check = computeGtinMod10CheckDigit('1893458801211');
    assert.equal(check, 9);
    const validCarton = parseGs1DigitalLink(
      'https://example.com/01/18934588012119',
      FIXED_NOW
    );
    assert.ok(validCarton);
    assert.equal(validCarton.gtin.format, 'gtin14');
    assert.equal(validCarton.gtin.normalizedCode, '18934588012119');
    assert.equal(validCarton.gtin.validChecksum, true);
    assert.equal(validCarton.gtin.gs1Prefix?.prefix, '893');
    assert.equal(validCarton.gtin.gs1Prefix?.countryCode, 'VN');

    const badChecksum = parseGs1DigitalLink(
      'https://example.com/01/08934588012119',
      FIXED_NOW
    );
    assert.ok(badChecksum);
    assert.equal(badChecksum.gtin.validChecksum, false);
    assert.equal(badChecksum.gtin.actualCheckDigit, 9);
    assert.equal(badChecksum.gtin.expectedCheckDigit, 2);
  });

  test('validates GS1 YYMMDD dates strictly including leap years, DD=00, and invalid dates', () => {
    const normal = parseGs1Date('270630', FIXED_NOW);
    assert.equal(normal.valid, true);
    assert.equal(normal.isoDate, '2027-06-30');
    assert.equal(normal.monthOnly, false);

    const monthOnly = parseGs1Date('260200', FIXED_NOW);
    assert.equal(monthOnly.valid, true);
    assert.equal(monthOnly.monthOnly, true);
    assert.equal(monthOnly.effectiveDay, 28);
    assert.equal(monthOnly.isoDate, '2026-02');

    const leapDay = parseGs1Date('280229', FIXED_NOW);
    assert.equal(leapDay.valid, true);
    assert.equal(leapDay.isoDate, '2028-02-29');

    const nonLeapDay = parseGs1Date('260229', FIXED_NOW);
    assert.equal(nonLeapDay.valid, false);

    const badMonth = parseGs1Date('261301', FIXED_NOW);
    assert.equal(badMonth.valid, false);

    const badLen = parseGs1Date('20261218', FIXED_NOW);
    assert.equal(badLen.valid, false);
  });

  test('masks short and long serials safely and detects AI 21 even on malformed GS1 URLs', () => {
    assert.equal(maskGs1Serial('12'), '****');
    assert.equal(maskGs1Serial('1234'), '****');
    assert.equal(maskGs1Serial('12345'), '1****5');
    assert.equal(maskGs1Serial('SN998877'), 'SN****77');

    assert.equal(
      hasGs1DigitalLinkSerial(
        'https://example.com/01/08934588012112/21/SN998877'
      ),
      true
    );
    assert.equal(
      hasGs1DigitalLinkSerial(
        'https://example.com/01/08934588012112?21=SN998877'
      ),
      true
    );
    assert.equal(
      hasGs1DigitalLinkSerial('https://example.com/01/badgtin/21/SN998877'),
      true
    );
    assert.equal(
      hasGs1DigitalLinkSerial(
        'https://example.com/01/08934588012112/10/LOT2026A'
      ),
      false
    );
    assert.equal(
      hasGs1DigitalLinkSerial('https://shopee.vn/item-i.88201679.27110898667'),
      false
    );
  });

  test('returns null for normal e-commerce URLs, non-GTIN paths, and unsafe schemes', () => {
    assert.equal(
      parseGs1DigitalLink('https://shopee.vn/item-i.88201679.27110898667'),
      null
    );
    assert.equal(
      parseGs1DigitalLink('https://example.com/2026/01/new-year-post'),
      null
    );
    assert.equal(parseGs1DigitalLink('https://example.com/01/12345'), null);
    assert.equal(parseGs1DigitalLink('javascript:alert(1)'), null);
    assert.equal(parseGs1DigitalLink('8934588012112'), null);
  });

  test('strips embedded URL credentials from maskedUrl and safeHandoffUrl', () => {
    const res = parseGs1DigitalLink(
      'https://user:pass@example.com/01/08934588012112/21/SECRET99',
      FIXED_NOW
    );
    assert.ok(res);
    assert.equal(res.maskedUrl.includes('user:pass'), false);
    assert.equal(res.safeHandoffUrl.includes('user:pass'), false);
    assert.equal(res.safeHandoffUrl.includes('SECRET99'), false);
  });
});
