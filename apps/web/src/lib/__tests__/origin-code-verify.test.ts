import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  OFFICIAL_BRAND_WARRANTY_PORTALS,
  ORIGIN_SAMPLE_CODES,
  VIETNAM_REGULATORY_PORTALS,
  VIETNAM_SUBLABEL_CHECKLIST,
  classifyQrPayload,
  computeGs1CheckDigit,
  computeLuhnCheckDigit,
  formatOriginCountryLabel,
  isLocalOrPrivateHost,
  isOriginCodeCandidate,
  isSensitiveSerialOrImei,
  lookupGs1Prefix,
  sanitizeOriginInput,
  verifyGs1Barcode,
  verifyImei,
  verifyOriginCode,
} from '../origin-code-verify';

describe('origin-code-verify: GS1 barcodes (EAN-13, EAN-8, UPC-A)', () => {
  test('validates EAN-13 with GS1 Mod-10 checksum and Vietnam 893 prefix', () => {
    assert.equal(computeGs1CheckDigit('893458801211'), 2);
    const res = verifyGs1Barcode('8934588012112');
    assert.ok(res);
    assert.equal(res.kind, 'ean13');
    assert.equal(res.normalizedCode, '8934588012112');
    assert.equal(res.formattedCode, '893 4588 01211 2');
    assert.equal(res.validChecksum, true);
    assert.equal(res.actualCheckDigit, 2);
    assert.equal(res.expectedCheckDigit, 2);
    assert.equal(res.isManufacturingOriginGuaranteed, false);
    assert.equal(res.catalogSearchToken, '8934588012112');
    assert.ok(res.gs1Prefix);
    assert.equal(res.gs1Prefix.prefix, '893');
    assert.equal(res.gs1Prefix.countryCode, 'VN');
    assert.equal(res.gs1Prefix.countryNameVi, 'Việt Nam');
    assert.equal(res.gs1Prefix.countryNameEn, 'Vietnam');
    assert.equal(res.gs1Prefix.isSpecial, false);
  });

  test('detects invalid EAN-13 checksum and reports expected digit', () => {
    const res = verifyGs1Barcode('893 4588 01211 9');
    assert.ok(res);
    assert.equal(res.kind, 'ean13');
    assert.equal(res.validChecksum, false);
    assert.equal(res.actualCheckDigit, 9);
    assert.equal(res.expectedCheckDigit, 2);
    assert.equal(res.isManufacturingOriginGuaranteed, false);
  });

  test('validates EAN-8 valid and invalid checksums', () => {
    assert.equal(computeGs1CheckDigit('8934588'), 7);
    const valid = verifyGs1Barcode('89345887');
    assert.ok(valid);
    assert.equal(valid.kind, 'ean8');
    assert.equal(valid.formattedCode, '8934 5887');
    assert.equal(valid.validChecksum, true);
    assert.equal(valid.gs1Prefix?.countryCode, 'VN');

    const invalid = verifyGs1Barcode('89345880');
    assert.ok(invalid);
    assert.equal(invalid.validChecksum, false);
    assert.equal(invalid.expectedCheckDigit, 7);
  });

  test('validates UPC-A valid and invalid checksums and maps US/CA prefix', () => {
    assert.equal(computeGs1CheckDigit('03600029145'), 2);
    const valid = verifyGs1Barcode('036000291452');
    assert.ok(valid);
    assert.equal(valid.kind, 'upca');
    assert.equal(valid.formattedCode, '0 36000 29145 2');
    assert.equal(valid.validChecksum, true);
    assert.equal(valid.gs1Prefix?.prefix, '003');
    assert.equal(valid.gs1Prefix?.countryCode, 'US/CA');
    assert.equal(valid.isManufacturingOriginGuaranteed, false);

    const invalid = verifyGs1Barcode('036000291455');
    assert.ok(invalid);
    assert.equal(invalid.validChecksum, false);
    assert.equal(invalid.expectedCheckDigit, 2);
  });

  test('decodes key GS1 country/region prefixes accurately', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['8930000000000', 'VN'],
      ['8806095658483', 'KR'],
      ['4901234567894', 'JP'],
      ['4501234567890', 'JP'],
      ['6901234567892', 'CN'],
      ['8851234567890', 'TH'],
      ['4001234567890', 'DE'],
      ['3001234567890', 'FR'],
      ['5001234567890', 'GB'],
      ['8001234567890', 'IT'],
      ['8401234567890', 'ES'],
      ['4711234567890', 'TW'],
      ['4891234567890', 'HK'],
      ['8881234567890', 'SG'],
      ['9551234567890', 'MY'],
      ['8991234567890', 'ID'],
      ['9301234567890', 'AU'],
      ['9780141036144', 'ISBN'],
    ];
    for (const [code, expectedCountryCode] of cases) {
      const info = lookupGs1Prefix(code);
      assert.ok(info, `expected GS1 prefix for ${code}`);
      assert.equal(info.countryCode, expectedCountryCode);
    }
    assert.equal(lookupGs1Prefix('12345'), null);
  });
});

describe('origin-code-verify: IMEI Luhn validation & privacy helpers', () => {
  test('validates valid 15-digit IMEI with Luhn checksum and local_only privacy mode', () => {
    assert.equal(computeLuhnCheckDigit('49015420323751'), 8);
    const res = verifyImei('490154203237518');
    assert.ok(res);
    assert.equal(res.kind, 'imei');
    assert.equal(res.normalizedCode, '490154203237518');
    assert.equal(res.formattedCode, '49-015420-323751-8');
    assert.equal(res.tac, '49015420');
    assert.equal(res.validChecksum, true);
    assert.equal(res.actualCheckDigit, 8);
    assert.equal(res.expectedCheckDigit, 8);
    assert.equal(res.privacyMode, 'local_only');
  });

  test('accepts hyphenated or spaced IMEI and detects invalid Luhn check digit', () => {
    const valid = verifyImei('49-015420-323751-8');
    assert.ok(valid);
    assert.equal(valid.validChecksum, true);

    const invalid = verifyImei('490154203237510');
    assert.ok(invalid);
    assert.equal(invalid.validChecksum, false);
    assert.equal(invalid.actualCheckDigit, 0);
    assert.equal(invalid.expectedCheckDigit, 8);
    assert.equal(invalid.privacyMode, 'local_only');
  });

  test('flags 15-digit IMEI, IMEI:-prefixed, and 16-digit IMEISV inputs as sensitive while keeping EAN-13 public', () => {
    assert.equal(isSensitiveSerialOrImei('490154203237518'), true);
    assert.equal(isSensitiveSerialOrImei('49-015420-323751-8'), true);
    assert.equal(isSensitiveSerialOrImei('IMEI: 490154203237518'), true);
    assert.equal(isSensitiveSerialOrImei('4901542032375101'), true);
    assert.equal(isSensitiveSerialOrImei('IMEISV: 4901542032375101'), true);
    assert.equal(isOriginCodeCandidate('IMEI: 490154203237518'), true);
    assert.equal(isOriginCodeCandidate('4901542032375101'), true);
    assert.equal(verifyImei('IMEI: 490154203237518')?.validChecksum, true);
    assert.equal(isSensitiveSerialOrImei('8934588012112'), false);
    assert.equal(isSensitiveSerialOrImei('https://shopee.vn/item'), false);
  });
});

describe('origin-code-verify: QR payload classification & XSS/phishing guards', () => {
  test('classifies https QR URLs cleanly and detects punycode, IP host, and credentials', () => {
    const cleanUrl = classifyQrPayload('https://shopee.vn/item-i.123.456');
    assert.equal(cleanUrl.kind, 'qr_url');
    if (cleanUrl.kind === 'qr_url') {
      assert.equal(cleanUrl.hostname, 'shopee.vn');
      assert.equal(cleanUrl.isHttps, true);
      assert.equal(cleanUrl.isPunycode, false);
      assert.equal(cleanUrl.isIpHost, false);
      assert.equal(cleanUrl.hasSuspiciousCredentials, false);
      assert.equal(cleanUrl.safeToInspect, true);
    }

    const suspiciousUrl = classifyQrPayload(
      'http://apple:verify@xn--pple-43d.example/check'
    );
    assert.equal(suspiciousUrl.kind, 'qr_url');
    if (suspiciousUrl.kind === 'qr_url') {
      assert.equal(suspiciousUrl.isHttps, false);
      assert.equal(suspiciousUrl.isPunycode, true);
      assert.equal(suspiciousUrl.hasSuspiciousCredentials, true);
      assert.equal(suspiciousUrl.safeToInspect, true);
      // Credentials stripped before handoff.
      assert.equal(
        suspiciousUrl.normalizedUrl.includes('apple:verify@'),
        false
      );
    }

    const localUrl = classifyQrPayload('http://127.0.0.1:8080/admin');
    assert.equal(localUrl.kind, 'qr_url');
    if (localUrl.kind === 'qr_url') {
      assert.equal(localUrl.isIpHost, true);
      assert.equal(localUrl.safeToInspect, false);
    }
  });

  test('blocks IPv4-mapped IPv6, IPv6 ULA/link-local, CGNAT, and *.internal hosts without false positives', () => {
    const blockedUrls = [
      'http://[::ffff:127.0.0.1]/admin',
      'http://[::ffff:10.0.0.1]/internal',
      'http://[::ffff:192.168.1.50]/router',
      'http://[::ffff:172.16.0.1]/svc',
      'http://[::ffff:172.31.255.254]/svc',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:100.64.0.1]/cgnat',
      'http://[::ffff:0.0.0.0]/zero',
      'http://[0:0:0:0:0:ffff:127.0.0.1]/expanded',
      'http://[::127.0.0.1]/ipv4-compat-loopback',
      'http://[::10.0.0.1]/ipv4-compat-private',
      'http://[64:ff9b::127.0.0.1]/nat64-loopback',
      'http://[64:ff9b::10.0.0.1]/nat64-private',
      'http://[::]/unspecified',
      'http://[::1]:3000/local',
      'http://[fc00::1]/ula-fc',
      'http://[fd12:3456:789a::1]/ula-fd',
      'http://[fdff:ffff::1]/ula-max',
      'http://[fe80::1]/link-local-min',
      'http://[febf:ffff::1]/link-local-max',
      'http://[ff02::1]/multicast-v6',
      'http://100.64.0.0/cgnat-min',
      'http://100.100.100.200/cgnat-mid',
      'http://100.127.255.255/cgnat-max',
      'http://198.18.0.1/benchmark-min',
      'http://198.19.255.254/benchmark-max',
      'http://224.0.0.1/multicast-v4',
      'http://240.0.0.1/reserved-v4',
      'http://255.255.255.255/broadcast',
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://api.internal/health',
      'https://service.internal./health',
    ];
    for (const rawUrl of blockedUrls) {
      const classified = classifyQrPayload(rawUrl);
      assert.equal(classified.kind, 'qr_url', `expected qr_url for ${rawUrl}`);
      if (classified.kind === 'qr_url') {
        assert.equal(
          classified.safeToInspect,
          false,
          `expected safeToInspect=false for ${rawUrl} (hostname=${classified.hostname})`
        );
      }
    }

    // Direct isLocalOrPrivateHost checks for dotted, hex, unbracketed, zone-id, and malformed inputs
    assert.equal(isLocalOrPrivateHost('[::ffff:127.0.0.1]'), true);
    assert.equal(isLocalOrPrivateHost('::ffff:10.1.2.3'), true);
    assert.equal(isLocalOrPrivateHost('[::ffff:c0a8:101]'), true);
    assert.equal(isLocalOrPrivateHost('[fe80::1%eth0]'), true);
    assert.equal(isLocalOrPrivateHost('internal'), true);
    assert.equal(isLocalOrPrivateHost('app.internal.'), true);
    assert.equal(isLocalOrPrivateHost(''), false);
    assert.equal(isLocalOrPrivateHost('[]'), false);
    assert.equal(isLocalOrPrivateHost(':::'), false);
    assert.equal(isLocalOrPrivateHost('::1::2'), false);
    assert.equal(isLocalOrPrivateHost('[1:2:3:4:5:6:7::8]'), false);
    assert.equal(isLocalOrPrivateHost('[::ffff:999.0.0.1]'), false);

    const allowedUrls = [
      'https://shopee.vn/item-i.1.2',
      'https://internal.example.com/status',
      'https://myinternal.vn/check',
      'https://100.63.255.255/public-below-cgnat',
      'https://100.128.0.0/public-above-cgnat',
      'https://172.15.255.255/public-below-172',
      'https://172.32.0.1/public-above-172',
      'https://198.20.0.1/public-above-benchmark',
      'http://[::ffff:8.8.8.8]/public-mapped',
      'http://[::ffff:172.32.0.1]/public-mapped-172',
      'http://[::ffff:100.63.255.255]/public-mapped-cgnat',
      'http://[64:ff9b::8.8.8.8]/public-nat64',
      'http://[fbff::1]/public-below-ula',
      'http://[fe00::1]/public-between-ula-and-ll',
      'http://[fec0::1]/public-above-ll',
      'https://[2001:4860:4860::8888]/public-ipv6',
    ];
    for (const rawUrl of allowedUrls) {
      const classified = classifyQrPayload(rawUrl);
      assert.equal(classified.kind, 'qr_url', `expected qr_url for ${rawUrl}`);
      if (classified.kind === 'qr_url') {
        assert.equal(
          classified.safeToInspect,
          true,
          `expected safeToInspect=true for ${rawUrl} (hostname=${classified.hostname})`
        );
      }
    }
  });

  test('blocks unsafe schemes and classifies structured non-URL QR payloads safely', () => {
    const jsPayload = classifyQrPayload('javascript:alert(1)');
    assert.equal(jsPayload.kind, 'qr_text');
    if (jsPayload.kind === 'qr_text') {
      assert.equal(jsPayload.subtype, 'unsafe_scheme');
      assert.equal(jsPayload.unsafeScheme, 'javascript');
    }

    const wifiPayload = classifyQrPayload('WIFI:T:WPA;S:RateGuest;P:secret;;');
    assert.equal(wifiPayload.kind, 'qr_text');
    if (wifiPayload.kind === 'qr_text') {
      assert.equal(wifiPayload.subtype, 'wifi');
      assert.equal(wifiPayload.unsafeScheme, null);
    }

    const plainPayload = classifyQrPayload('LOT-2026-VN <script>x</script>');
    assert.equal(plainPayload.kind, 'qr_text');
    if (plainPayload.kind === 'qr_text') {
      assert.equal(plainPayload.subtype, 'plain_text');
      assert.ok(plainPayload.safePreview.includes('LOT-2026-VN'));
    }
  });

  test('verifyOriginCode dispatches barcode, IMEI, QR URL, and QR text cleanly', () => {
    assert.equal(verifyOriginCode('   '), null);
    assert.equal(verifyOriginCode('8934588012112')?.kind, 'ean13');
    assert.equal(verifyOriginCode('89345887')?.kind, 'ean8');
    assert.equal(verifyOriginCode('036000291452')?.kind, 'upca');
    assert.equal(verifyOriginCode('490154203237518')?.kind, 'imei');
    assert.equal(verifyOriginCode('https://rate.vn/inspect')?.kind, 'qr_url');
    assert.equal(verifyOriginCode('BATCH-99182')?.kind, 'qr_text');
  });

  test('isOriginCodeCandidate detects barcodes (including GTIN-14) and IMEIs without hijacking normal product queries or URLs', () => {
    assert.equal(isOriginCodeCandidate('89345887'), true);
    assert.equal(isOriginCodeCandidate('8934588012112'), true);
    assert.equal(isOriginCodeCandidate('036000291452'), true);
    assert.equal(isOriginCodeCandidate('18934588012119'), true);
    assert.equal(isOriginCodeCandidate('1 893 4588 01211 9'), true);
    assert.equal(isOriginCodeCandidate('08934588012112'), true);
    assert.equal(isOriginCodeCandidate('490154203237518'), true);
    assert.equal(isOriginCodeCandidate('WIFI:T:WPA;S:Shop;;'), true);
    assert.equal(isOriginCodeCandidate('javascript:alert(1)'), true);
    assert.equal(isOriginCodeCandidate('iPhone 16 Pro Max'), false);
    assert.equal(isOriginCodeCandidate('https://shopee.vn/item-i.1.2'), false);
  });

  test('formatOriginCountryLabel localizes ISO-2 codes and preserves non-ISO strings cleanly', () => {
    assert.equal(formatOriginCountryLabel('VN', 'vi'), 'Việt Nam (VN)');
    assert.equal(formatOriginCountryLabel('VN', 'en'), 'Vietnam (VN)');
    assert.equal(formatOriginCountryLabel('JP', 'vi'), 'Nhật Bản (JP)');
    assert.equal(formatOriginCountryLabel('JP', 'en'), 'Japan (JP)');
    assert.equal(formatOriginCountryLabel('China', 'en'), 'China');
    assert.equal(formatOriginCountryLabel('ZZ', 'en'), 'ZZ');
    assert.equal(formatOriginCountryLabel('VN'), 'VN');
  });

  test('sanitizeOriginInput strips control chars, bidi overrides, and lone surrogates', () => {
    const dirty = `\u202E8934588012112\u0000\uD800`;
    assert.equal(sanitizeOriginInput(dirty), '8934588012112');
  });
});

describe('origin-code-verify: official brand portals, samples & regulatory references', () => {
  test('all sample codes pass checksum verification', () => {
    assert.ok(ORIGIN_SAMPLE_CODES.length >= 3);
    for (const sample of ORIGIN_SAMPLE_CODES) {
      const res = verifyOriginCode(sample.code);
      assert.ok(res, `sample ${sample.id} should verify`);
      assert.equal(res.kind, sample.kind);
      if (res.kind === 'ean13' || res.kind === 'upca' || res.kind === 'imei') {
        assert.equal(
          res.validChecksum,
          true,
          `sample ${sample.id} (${sample.code}) must have valid checksum`
        );
      }
    }
  });

  test('official brand warranty portals use strict https URLs and cover core brands', () => {
    const brands = new Set(OFFICIAL_BRAND_WARRANTY_PORTALS.map((p) => p.brand));
    for (const required of [
      'Apple',
      'Samsung',
      'Sony',
      'Xiaomi',
      'OPPO',
      'Dyson',
      'LG',
      'ASUS',
      'Dell',
    ]) {
      assert.ok(brands.has(required), `missing brand portal for ${required}`);
    }
    for (const portal of OFFICIAL_BRAND_WARRANTY_PORTALS) {
      assert.ok(
        portal.url.startsWith('https://'),
        `portal ${portal.id} must use https`
      );
      assert.equal(/[\u2013\u2014]/.test(portal.labelVi), false);
      assert.equal(/[\u2013\u2014]/.test(portal.labelEn), false);
    }
  });

  test('Vietnam packaging checklist and regulatory portals are complete and dash-clean', () => {
    assert.equal(VIETNAM_SUBLABEL_CHECKLIST.length, 4);
    assert.equal(VIETNAM_REGULATORY_PORTALS.length, 3);
    for (const portal of VIETNAM_REGULATORY_PORTALS) {
      assert.ok(portal.url.startsWith('https://'));
      assert.ok(portal.domain.endsWith('.gov.vn'));
    }
    for (const item of VIETNAM_SUBLABEL_CHECKLIST) {
      assert.equal(/[\u2013\u2014]/.test(item.titleVi + item.detailVi), false);
      assert.equal(/[\u2013\u2014]/.test(item.titleEn + item.detailEn), false);
    }
  });
});
