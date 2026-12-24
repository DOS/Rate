/**
 * Pure, deterministic client/shared verification helpers for 1D retail barcodes
 * (EAN-13, EAN-8, UPC-A), 15-digit IMEI Luhn validation, QR payload
 * classification, official brand warranty check deep-links, and Vietnam
 * packaging/regulatory quick-reference metadata (DOS/Rate#4320).
 *
 * Security & privacy invariants:
 * - Zero network calls, zero DOM/Node dependencies, zero side effects.
 * - Raw IMEI values are verified 100% locally in memory and marked `local_only`
 *   so callers never persist, log, or transmit raw IMEIs to backend APIs or
 *   URL query strings.
 * - Anti-misleading invariant: GS1 country prefix decoding ALWAYS reports
 *   `isManufacturingOriginGuaranteed: false` because a GS1 prefix identifies
 *   the barcode registrant country, never guaranteed physical manufacturing
 *   origin or per-unit authenticity.
 */

const MAX_ORIGIN_INPUT_LENGTH = 2_048;
const MAX_SAFE_PREVIEW_LENGTH = 512;

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;

const DIGITS_WITH_SEPARATORS_RE = /^[0-9][0-9\s-]{6,28}$/;
const PURE_DIGITS_RE = /^[0-9]+$/;
const UNSAFE_SCHEME_RE = /^(javascript|data|vbscript|file|blob|about):/i;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const IPV4_HOST_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export type OriginBarcodeKind = 'ean13' | 'ean8' | 'upca';

export type OriginInputKind = OriginBarcodeKind | 'imei' | 'qr_url' | 'qr_text';

export interface Gs1PrefixRange {
  readonly min: number;
  readonly max: number;
  readonly countryCode: string;
  readonly countryNameVi: string;
  readonly countryNameEn: string;
  readonly isSpecial?: boolean;
}

export interface Gs1PrefixInfo {
  readonly prefix: string;
  readonly countryCode: string;
  readonly countryNameVi: string;
  readonly countryNameEn: string;
  readonly isSpecial: boolean;
}

export interface BarcodeVerificationResult {
  readonly kind: OriginBarcodeKind;
  readonly rawInput: string;
  readonly normalizedCode: string;
  readonly formattedCode: string;
  readonly validChecksum: boolean;
  readonly actualCheckDigit: number;
  readonly expectedCheckDigit: number;
  readonly gs1Prefix: Gs1PrefixInfo | null;
  readonly isManufacturingOriginGuaranteed: false;
  readonly catalogSearchToken: string;
}

export interface ImeiVerificationResult {
  readonly kind: 'imei';
  readonly rawInput: string;
  readonly normalizedCode: string;
  readonly formattedCode: string;
  readonly tac: string;
  readonly validChecksum: boolean;
  readonly actualCheckDigit: number;
  readonly expectedCheckDigit: number;
  readonly privacyMode: 'local_only';
}

export interface QrUrlVerificationResult {
  readonly kind: 'qr_url';
  readonly rawInput: string;
  readonly normalizedUrl: string;
  readonly hostname: string;
  readonly protocol: 'http:' | 'https:';
  readonly isHttps: boolean;
  readonly isPunycode: boolean;
  readonly isIpHost: boolean;
  readonly hasSuspiciousCredentials: boolean;
  readonly safeToInspect: boolean;
}

export type QrTextSubtype =
  'wifi' | 'vcard' | 'email' | 'phone' | 'geo' | 'unsafe_scheme' | 'plain_text';

export interface QrTextVerificationResult {
  readonly kind: 'qr_text';
  readonly rawInput: string;
  readonly safePreview: string;
  readonly subtype: QrTextSubtype;
  readonly unsafeScheme: string | null;
}

export type OriginVerificationResult =
  | BarcodeVerificationResult
  | ImeiVerificationResult
  | QrUrlVerificationResult
  | QrTextVerificationResult;

export interface BrandWarrantyPortal {
  readonly id: string;
  readonly brand: string;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly url: string;
  readonly accepts: 'imei_or_serial' | 'serial' | 'imei';
}

export interface RegulatoryLookupPortal {
  readonly id: string;
  readonly authorityVi: string;
  readonly authorityEn: string;
  readonly sectorVi: string;
  readonly sectorEn: string;
  readonly licenseHintVi: string;
  readonly licenseHintEn: string;
  readonly url: string;
  readonly domain: string;
}

export interface VietnamLabelChecklistItem {
  readonly id: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly detailVi: string;
  readonly detailEn: string;
}

export interface OriginSampleCode {
  readonly id: string;
  readonly kind: 'ean13' | 'upca' | 'imei';
  readonly labelVi: string;
  readonly labelEn: string;
  readonly code: string;
}

/**
 * GS1 prefix allocation ranges (3-digit GTIN-13 prefix).
 * Ordered cleanly for deterministic linear lookup across ~100 entries.
 */
const GS1_PREFIX_RANGES: readonly Gs1PrefixRange[] = [
  {
    min: 0,
    max: 19,
    countryCode: 'US/CA',
    countryNameVi: 'Mỹ & Canada (GS1 US)',
    countryNameEn: 'United States & Canada (GS1 US)',
  },
  {
    min: 20,
    max: 29,
    countryCode: 'INT',
    countryNameVi: 'Mã nội bộ siêu thị / cân điện tử',
    countryNameEn: 'Internal / in-store restricted circulation',
    isSpecial: true,
  },
  {
    min: 30,
    max: 39,
    countryCode: 'US',
    countryNameVi: 'Mỹ (GS1 US - dược phẩm / hàng bán lẻ)',
    countryNameEn: 'United States (GS1 US)',
  },
  {
    min: 40,
    max: 49,
    countryCode: 'INT',
    countryNameVi: 'Mã nội bộ doanh nghiệp',
    countryNameEn: 'Internal company restricted circulation',
    isSpecial: true,
  },
  {
    min: 50,
    max: 59,
    countryCode: 'CPN',
    countryNameVi: 'Phiếu giảm giá (GS1 US Coupon)',
    countryNameEn: 'Coupons (GS1 US)',
    isSpecial: true,
  },
  {
    min: 60,
    max: 139,
    countryCode: 'US/CA',
    countryNameVi: 'Mỹ & Canada (GS1 US)',
    countryNameEn: 'United States & Canada (GS1 US)',
  },
  {
    min: 200,
    max: 299,
    countryCode: 'INT',
    countryNameVi: 'Mã nội bộ siêu thị / lưu hành nội bộ',
    countryNameEn: 'In-store / restricted circulation',
    isSpecial: true,
  },
  {
    min: 300,
    max: 379,
    countryCode: 'FR',
    countryNameVi: 'Pháp',
    countryNameEn: 'France',
  },
  {
    min: 380,
    max: 380,
    countryCode: 'BG',
    countryNameVi: 'Bulgaria',
    countryNameEn: 'Bulgaria',
  },
  {
    min: 383,
    max: 383,
    countryCode: 'SI',
    countryNameVi: 'Slovenia',
    countryNameEn: 'Slovenia',
  },
  {
    min: 385,
    max: 385,
    countryCode: 'HR',
    countryNameVi: 'Croatia',
    countryNameEn: 'Croatia',
  },
  {
    min: 387,
    max: 387,
    countryCode: 'BA',
    countryNameVi: 'Bosnia & Herzegovina',
    countryNameEn: 'Bosnia & Herzegovina',
  },
  {
    min: 400,
    max: 440,
    countryCode: 'DE',
    countryNameVi: 'Đức',
    countryNameEn: 'Germany',
  },
  {
    min: 450,
    max: 459,
    countryCode: 'JP',
    countryNameVi: 'Nhật Bản (JAN)',
    countryNameEn: 'Japan (JAN)',
  },
  {
    min: 460,
    max: 469,
    countryCode: 'RU',
    countryNameVi: 'Nga',
    countryNameEn: 'Russia',
  },
  {
    min: 470,
    max: 470,
    countryCode: 'KG',
    countryNameVi: 'Kyrgyzstan',
    countryNameEn: 'Kyrgyzstan',
  },
  {
    min: 471,
    max: 471,
    countryCode: 'TW',
    countryNameVi: 'Đài Loan',
    countryNameEn: 'Taiwan',
  },
  {
    min: 474,
    max: 474,
    countryCode: 'EE',
    countryNameVi: 'Estonia',
    countryNameEn: 'Estonia',
  },
  {
    min: 475,
    max: 475,
    countryCode: 'LV',
    countryNameVi: 'Latvia',
    countryNameEn: 'Latvia',
  },
  {
    min: 476,
    max: 476,
    countryCode: 'AZ',
    countryNameVi: 'Azerbaijan',
    countryNameEn: 'Azerbaijan',
  },
  {
    min: 477,
    max: 477,
    countryCode: 'LT',
    countryNameVi: 'Lithuania',
    countryNameEn: 'Lithuania',
  },
  {
    min: 478,
    max: 478,
    countryCode: 'UZ',
    countryNameVi: 'Uzbekistan',
    countryNameEn: 'Uzbekistan',
  },
  {
    min: 479,
    max: 479,
    countryCode: 'LK',
    countryNameVi: 'Sri Lanka',
    countryNameEn: 'Sri Lanka',
  },
  {
    min: 480,
    max: 480,
    countryCode: 'PH',
    countryNameVi: 'Philippines',
    countryNameEn: 'Philippines',
  },
  {
    min: 481,
    max: 481,
    countryCode: 'BY',
    countryNameVi: 'Belarus',
    countryNameEn: 'Belarus',
  },
  {
    min: 482,
    max: 482,
    countryCode: 'UA',
    countryNameVi: 'Ukraine',
    countryNameEn: 'Ukraine',
  },
  {
    min: 484,
    max: 484,
    countryCode: 'MD',
    countryNameVi: 'Moldova',
    countryNameEn: 'Moldova',
  },
  {
    min: 485,
    max: 485,
    countryCode: 'AM',
    countryNameVi: 'Armenia',
    countryNameEn: 'Armenia',
  },
  {
    min: 486,
    max: 486,
    countryCode: 'GE',
    countryNameVi: 'Georgia',
    countryNameEn: 'Georgia',
  },
  {
    min: 487,
    max: 487,
    countryCode: 'KZ',
    countryNameVi: 'Kazakhstan',
    countryNameEn: 'Kazakhstan',
  },
  {
    min: 488,
    max: 488,
    countryCode: 'TJ',
    countryNameVi: 'Tajikistan',
    countryNameEn: 'Tajikistan',
  },
  {
    min: 489,
    max: 489,
    countryCode: 'HK',
    countryNameVi: 'Hồng Kông',
    countryNameEn: 'Hong Kong',
  },
  {
    min: 490,
    max: 499,
    countryCode: 'JP',
    countryNameVi: 'Nhật Bản (JAN)',
    countryNameEn: 'Japan (JAN)',
  },
  {
    min: 500,
    max: 509,
    countryCode: 'GB',
    countryNameVi: 'Vương quốc Anh',
    countryNameEn: 'United Kingdom',
  },
  {
    min: 520,
    max: 521,
    countryCode: 'GR',
    countryNameVi: 'Hy Lạp',
    countryNameEn: 'Greece',
  },
  {
    min: 528,
    max: 528,
    countryCode: 'LB',
    countryNameVi: 'Lebanon',
    countryNameEn: 'Lebanon',
  },
  {
    min: 529,
    max: 529,
    countryCode: 'CY',
    countryNameVi: 'Síp',
    countryNameEn: 'Cyprus',
  },
  {
    min: 530,
    max: 530,
    countryCode: 'AL',
    countryNameVi: 'Albania',
    countryNameEn: 'Albania',
  },
  {
    min: 531,
    max: 531,
    countryCode: 'MK',
    countryNameVi: 'Bắc Macedonia',
    countryNameEn: 'North Macedonia',
  },
  {
    min: 535,
    max: 535,
    countryCode: 'MT',
    countryNameVi: 'Malta',
    countryNameEn: 'Malta',
  },
  {
    min: 539,
    max: 539,
    countryCode: 'IE',
    countryNameVi: 'Ireland',
    countryNameEn: 'Ireland',
  },
  {
    min: 540,
    max: 549,
    countryCode: 'BE/LU',
    countryNameVi: 'Bỉ & Luxembourg',
    countryNameEn: 'Belgium & Luxembourg',
  },
  {
    min: 560,
    max: 560,
    countryCode: 'PT',
    countryNameVi: 'Bồ Đào Nha',
    countryNameEn: 'Portugal',
  },
  {
    min: 569,
    max: 569,
    countryCode: 'IS',
    countryNameVi: 'Iceland',
    countryNameEn: 'Iceland',
  },
  {
    min: 570,
    max: 579,
    countryCode: 'DK',
    countryNameVi: 'Đan Mạch',
    countryNameEn: 'Denmark',
  },
  {
    min: 590,
    max: 590,
    countryCode: 'PL',
    countryNameVi: 'Ba Lan',
    countryNameEn: 'Poland',
  },
  {
    min: 594,
    max: 594,
    countryCode: 'RO',
    countryNameVi: 'Romania',
    countryNameEn: 'Romania',
  },
  {
    min: 599,
    max: 599,
    countryCode: 'HU',
    countryNameVi: 'Hungary',
    countryNameEn: 'Hungary',
  },
  {
    min: 600,
    max: 601,
    countryCode: 'ZA',
    countryNameVi: 'Nam Phi',
    countryNameEn: 'South Africa',
  },
  {
    min: 608,
    max: 608,
    countryCode: 'BH',
    countryNameVi: 'Bahrain',
    countryNameEn: 'Bahrain',
  },
  {
    min: 611,
    max: 611,
    countryCode: 'MA',
    countryNameVi: 'Ma-rốc',
    countryNameEn: 'Morocco',
  },
  {
    min: 613,
    max: 613,
    countryCode: 'DZ',
    countryNameVi: 'Algeria',
    countryNameEn: 'Algeria',
  },
  {
    min: 616,
    max: 616,
    countryCode: 'KE',
    countryNameVi: 'Kenya',
    countryNameEn: 'Kenya',
  },
  {
    min: 619,
    max: 619,
    countryCode: 'TN',
    countryNameVi: 'Tunisia',
    countryNameEn: 'Tunisia',
  },
  {
    min: 621,
    max: 621,
    countryCode: 'SY',
    countryNameVi: 'Syria',
    countryNameEn: 'Syria',
  },
  {
    min: 622,
    max: 622,
    countryCode: 'EG',
    countryNameVi: 'Ai Cập',
    countryNameEn: 'Egypt',
  },
  {
    min: 625,
    max: 625,
    countryCode: 'JO',
    countryNameVi: 'Jordan',
    countryNameEn: 'Jordan',
  },
  {
    min: 626,
    max: 626,
    countryCode: 'IR',
    countryNameVi: 'Iran',
    countryNameEn: 'Iran',
  },
  {
    min: 627,
    max: 627,
    countryCode: 'KW',
    countryNameVi: 'Kuwait',
    countryNameEn: 'Kuwait',
  },
  {
    min: 628,
    max: 628,
    countryCode: 'SA',
    countryNameVi: 'Ả Rập Xê Út',
    countryNameEn: 'Saudi Arabia',
  },
  {
    min: 629,
    max: 629,
    countryCode: 'AE',
    countryNameVi: 'UAE',
    countryNameEn: 'United Arab Emirates',
  },
  {
    min: 640,
    max: 649,
    countryCode: 'FI',
    countryNameVi: 'Phần Lan',
    countryNameEn: 'Finland',
  },
  {
    min: 690,
    max: 699,
    countryCode: 'CN',
    countryNameVi: 'Trung Quốc',
    countryNameEn: 'China',
  },
  {
    min: 700,
    max: 709,
    countryCode: 'NO',
    countryNameVi: 'Na Uy',
    countryNameEn: 'Norway',
  },
  {
    min: 729,
    max: 729,
    countryCode: 'IL',
    countryNameVi: 'Israel',
    countryNameEn: 'Israel',
  },
  {
    min: 730,
    max: 739,
    countryCode: 'SE',
    countryNameVi: 'Thụy Điển',
    countryNameEn: 'Sweden',
  },
  {
    min: 740,
    max: 740,
    countryCode: 'GT',
    countryNameVi: 'Guatemala',
    countryNameEn: 'Guatemala',
  },
  {
    min: 741,
    max: 741,
    countryCode: 'SV',
    countryNameVi: 'El Salvador',
    countryNameEn: 'El Salvador',
  },
  {
    min: 742,
    max: 742,
    countryCode: 'HN',
    countryNameVi: 'Honduras',
    countryNameEn: 'Honduras',
  },
  {
    min: 743,
    max: 743,
    countryCode: 'NI',
    countryNameVi: 'Nicaragua',
    countryNameEn: 'Nicaragua',
  },
  {
    min: 744,
    max: 744,
    countryCode: 'CR',
    countryNameVi: 'Costa Rica',
    countryNameEn: 'Costa Rica',
  },
  {
    min: 745,
    max: 745,
    countryCode: 'PA',
    countryNameVi: 'Panama',
    countryNameEn: 'Panama',
  },
  {
    min: 746,
    max: 746,
    countryCode: 'DO',
    countryNameVi: 'Cộng hòa Dominica',
    countryNameEn: 'Dominican Republic',
  },
  {
    min: 750,
    max: 750,
    countryCode: 'MX',
    countryNameVi: 'Mexico',
    countryNameEn: 'Mexico',
  },
  {
    min: 754,
    max: 755,
    countryCode: 'CA',
    countryNameVi: 'Canada',
    countryNameEn: 'Canada',
  },
  {
    min: 759,
    max: 759,
    countryCode: 'VE',
    countryNameVi: 'Venezuela',
    countryNameEn: 'Venezuela',
  },
  {
    min: 760,
    max: 769,
    countryCode: 'CH',
    countryNameVi: 'Thụy Sĩ',
    countryNameEn: 'Switzerland',
  },
  {
    min: 770,
    max: 771,
    countryCode: 'CO',
    countryNameVi: 'Colombia',
    countryNameEn: 'Colombia',
  },
  {
    min: 773,
    max: 773,
    countryCode: 'UY',
    countryNameVi: 'Uruguay',
    countryNameEn: 'Uruguay',
  },
  {
    min: 775,
    max: 775,
    countryCode: 'PE',
    countryNameVi: 'Peru',
    countryNameEn: 'Peru',
  },
  {
    min: 777,
    max: 777,
    countryCode: 'BO',
    countryNameVi: 'Bolivia',
    countryNameEn: 'Bolivia',
  },
  {
    min: 778,
    max: 779,
    countryCode: 'AR',
    countryNameVi: 'Argentina',
    countryNameEn: 'Argentina',
  },
  {
    min: 780,
    max: 780,
    countryCode: 'CL',
    countryNameVi: 'Chile',
    countryNameEn: 'Chile',
  },
  {
    min: 784,
    max: 784,
    countryCode: 'PY',
    countryNameVi: 'Paraguay',
    countryNameEn: 'Paraguay',
  },
  {
    min: 786,
    max: 786,
    countryCode: 'EC',
    countryNameVi: 'Ecuador',
    countryNameEn: 'Ecuador',
  },
  {
    min: 789,
    max: 790,
    countryCode: 'BR',
    countryNameVi: 'Brazil',
    countryNameEn: 'Brazil',
  },
  {
    min: 800,
    max: 839,
    countryCode: 'IT',
    countryNameVi: 'Ý',
    countryNameEn: 'Italy',
  },
  {
    min: 840,
    max: 849,
    countryCode: 'ES',
    countryNameVi: 'Tây Ban Nha',
    countryNameEn: 'Spain',
  },
  {
    min: 850,
    max: 850,
    countryCode: 'CU',
    countryNameVi: 'Cuba',
    countryNameEn: 'Cuba',
  },
  {
    min: 858,
    max: 858,
    countryCode: 'SK',
    countryNameVi: 'Slovakia',
    countryNameEn: 'Slovakia',
  },
  {
    min: 859,
    max: 859,
    countryCode: 'CZ',
    countryNameVi: 'Cộng hòa Séc',
    countryNameEn: 'Czech Republic',
  },
  {
    min: 860,
    max: 860,
    countryCode: 'RS',
    countryNameVi: 'Serbia',
    countryNameEn: 'Serbia',
  },
  {
    min: 865,
    max: 865,
    countryCode: 'MN',
    countryNameVi: 'Mông Cổ',
    countryNameEn: 'Mongolia',
  },
  {
    min: 867,
    max: 867,
    countryCode: 'KP',
    countryNameVi: 'Triều Tiên',
    countryNameEn: 'North Korea',
  },
  {
    min: 868,
    max: 869,
    countryCode: 'TR',
    countryNameVi: 'Thổ Nhĩ Kỳ',
    countryNameEn: 'Turkey',
  },
  {
    min: 870,
    max: 879,
    countryCode: 'NL',
    countryNameVi: 'Hà Lan',
    countryNameEn: 'Netherlands',
  },
  {
    min: 880,
    max: 880,
    countryCode: 'KR',
    countryNameVi: 'Hàn Quốc',
    countryNameEn: 'South Korea',
  },
  {
    min: 883,
    max: 883,
    countryCode: 'MM',
    countryNameVi: 'Myanmar',
    countryNameEn: 'Myanmar',
  },
  {
    min: 884,
    max: 884,
    countryCode: 'KH',
    countryNameVi: 'Campuchia',
    countryNameEn: 'Cambodia',
  },
  {
    min: 885,
    max: 885,
    countryCode: 'TH',
    countryNameVi: 'Thái Lan',
    countryNameEn: 'Thailand',
  },
  {
    min: 888,
    max: 888,
    countryCode: 'SG',
    countryNameVi: 'Singapore',
    countryNameEn: 'Singapore',
  },
  {
    min: 890,
    max: 890,
    countryCode: 'IN',
    countryNameVi: 'Ấn Độ',
    countryNameEn: 'India',
  },
  {
    min: 893,
    max: 893,
    countryCode: 'VN',
    countryNameVi: 'Việt Nam',
    countryNameEn: 'Vietnam',
  },
  {
    min: 896,
    max: 896,
    countryCode: 'PK',
    countryNameVi: 'Pakistan',
    countryNameEn: 'Pakistan',
  },
  {
    min: 899,
    max: 899,
    countryCode: 'ID',
    countryNameVi: 'Indonesia',
    countryNameEn: 'Indonesia',
  },
  {
    min: 900,
    max: 919,
    countryCode: 'AT',
    countryNameVi: 'Áo',
    countryNameEn: 'Austria',
  },
  {
    min: 930,
    max: 939,
    countryCode: 'AU',
    countryNameVi: 'Úc',
    countryNameEn: 'Australia',
  },
  {
    min: 940,
    max: 949,
    countryCode: 'NZ',
    countryNameVi: 'New Zealand',
    countryNameEn: 'New Zealand',
  },
  {
    min: 955,
    max: 955,
    countryCode: 'MY',
    countryNameVi: 'Malaysia',
    countryNameEn: 'Malaysia',
  },
  {
    min: 958,
    max: 958,
    countryCode: 'MO',
    countryNameVi: 'Ma Cao',
    countryNameEn: 'Macau',
  },
  {
    min: 977,
    max: 977,
    countryCode: 'ISSN',
    countryNameVi: 'Ấn phẩm định kỳ (ISSN)',
    countryNameEn: 'Serial publications (ISSN)',
    isSpecial: true,
  },
  {
    min: 978,
    max: 979,
    countryCode: 'ISBN',
    countryNameVi: 'Sách xuất bản (ISBN)',
    countryNameEn: 'Books (ISBN)',
    isSpecial: true,
  },
  {
    min: 980,
    max: 980,
    countryCode: 'RFN',
    countryNameVi: 'Biên lai hoàn tiền',
    countryNameEn: 'Refund receipts',
    isSpecial: true,
  },
  {
    min: 981,
    max: 984,
    countryCode: 'CPN',
    countryNameVi: 'Phiếu giảm giá dùng chung',
    countryNameEn: 'Common currency coupons',
    isSpecial: true,
  },
  {
    min: 990,
    max: 999,
    countryCode: 'CPN',
    countryNameVi: 'Phiếu giảm giá (GS1 Coupon)',
    countryNameEn: 'Coupons (GS1)',
    isSpecial: true,
  },
];

export const OFFICIAL_BRAND_WARRANTY_PORTALS: readonly BrandWarrantyPortal[] = [
  {
    id: 'apple',
    brand: 'Apple',
    labelVi: 'Apple Check Coverage',
    labelEn: 'Apple Check Coverage',
    url: 'https://checkcoverage.apple.com/',
    accepts: 'serial',
  },
  {
    id: 'samsung',
    brand: 'Samsung',
    labelVi: 'Samsung Việt Nam',
    labelEn: 'Samsung Vietnam',
    url: 'https://www.samsung.com/vn/support/warranty/',
    accepts: 'imei_or_serial',
  },
  {
    id: 'sony',
    brand: 'Sony',
    labelVi: 'Sony Việt Nam',
    labelEn: 'Sony Vietnam',
    url: 'https://baohanhdientu.sony.com.vn/tracuu',
    accepts: 'serial',
  },
  {
    id: 'xiaomi',
    brand: 'Xiaomi',
    labelVi: 'Xiaomi Product Authentication',
    labelEn: 'Xiaomi Product Authentication',
    url: 'https://www.mi.com/global/verify/',
    accepts: 'imei_or_serial',
  },
  {
    id: 'oppo',
    brand: 'OPPO',
    labelVi: 'OPPO Việt Nam',
    labelEn: 'OPPO Vietnam',
    url: 'https://support.oppo.com/vn/warranty-check/',
    accepts: 'imei',
  },
  {
    id: 'dyson',
    brand: 'Dyson',
    labelVi: 'Dyson Việt Nam',
    labelEn: 'Dyson Vietnam',
    url: 'https://www.dyson.vn/vi-VN/support/register-your-machine',
    accepts: 'serial',
  },
  {
    id: 'lg',
    brand: 'LG',
    labelVi: 'LG Việt Nam',
    labelEn: 'LG Vietnam',
    url: 'https://www.lg.com/vn/ho-tro/bao-hanh',
    accepts: 'serial',
  },
  {
    id: 'asus',
    brand: 'ASUS',
    labelVi: 'ASUS Việt Nam',
    labelEn: 'ASUS Vietnam',
    url: 'https://www.asus.com/vn/support/warranty-status-inquiry/',
    accepts: 'serial',
  },
  {
    id: 'dell',
    brand: 'Dell',
    labelVi: 'Dell Support',
    labelEn: 'Dell Support',
    url: 'https://www.dell.com/support/home/vi-vn',
    accepts: 'serial',
  },
];

export const VIETNAM_SUBLABEL_CHECKLIST: readonly VietnamLabelChecklistItem[] =
  [
    {
      id: 'sublabel-name',
      titleVi: 'Tên hàng hóa & nhãn phụ tiếng Việt',
      titleEn: 'Product name & Vietnamese sub-label',
      detailVi:
        'Hàng nhập khẩu lưu thông tại Việt Nam bắt buộc có nhãn phụ tiếng Việt rõ nét, không che khuất nội dung nhãn gốc (Nghị định 43/2017 & 111/2021/NĐ-CP).',
      detailEn:
        'Imported goods sold in Vietnam require a clear Vietnamese sub-label that does not obscure the original label (Decree 43/2017 & 111/2021/ND-CP).',
    },
    {
      id: 'sublabel-origin',
      titleVi: 'Xuất xứ hàng hóa thực tế (Made in...)',
      titleEn: 'Actual physical country of origin (Made in...)',
      detailVi:
        'Ghi rõ nước hoặc vùng lãnh thổ sản xuất thực tế trên bao bì; có thể khác với quốc gia đăng ký mã vạch GS1 của doanh nghiệp.',
      detailEn:
        'Must state the actual country or territory of manufacture on the box; this can differ from the GS1 barcode registration country.',
    },
    {
      id: 'sublabel-entity',
      titleVi: 'Đơn vị nhập khẩu & chịu trách nhiệm',
      titleEn: 'Importer & responsible legal entity',
      detailVi:
        'Phải ghi đầy đủ tên và địa chỉ tổ chức/cá nhân sản xuất hoặc nhập khẩu, phân phối chịu trách nhiệm về hàng hóa tại Việt Nam.',
      detailEn:
        'Must list the full name and address of the manufacturer or responsible importer/distributor in Vietnam.',
    },
    {
      id: 'sublabel-lot-dates',
      titleVi: 'NSX, HSD, số lô & cảnh báo an toàn',
      titleEn: 'MFG/EXP dates, batch number & safety warnings',
      detailVi:
        'Kiểm tra trực tiếp ngày sản xuất, hạn sử dụng, số lô dập nổi/in phun trên vỏ hộp cùng định lượng và hướng dẫn bảo quản.',
      detailEn:
        'Inspect the stamped/printed manufacturing date, expiry date, lot number, net content, and storage/safety warnings directly on the package.',
    },
  ];

export const VIETNAM_REGULATORY_PORTALS: readonly RegulatoryLookupPortal[] = [
  {
    id: 'vfa',
    authorityVi: 'Cục An toàn thực phẩm (Bộ Y tế)',
    authorityEn: 'Vietnam Food Administration (MOH)',
    sectorVi: 'Thực phẩm, sữa, thực phẩm bảo vệ sức khỏe',
    sectorEn: 'Food, dairy & dietary supplements',
    licenseHintVi: 'Tra cứu Số ĐKSP & Số Tự công bố sản phẩm',
    licenseHintEn: 'Look up product registration & self-declaration numbers',
    url: 'https://nghidinh15.vfa.gov.vn/',
    domain: 'vfa.gov.vn',
  },
  {
    id: 'dav',
    authorityVi: 'Cục Quản lý Dược (Bộ Y tế)',
    authorityEn: 'Drug Administration of Vietnam (MOH)',
    sectorVi: 'Mỹ phẩm nhập khẩu & sản xuất trong nước',
    sectorEn: 'Imported & domestic cosmetics',
    licenseHintVi: 'Tra cứu Số Phiếu công bố mỹ phẩm (CBMP-QLD)',
    licenseHintEn: 'Look up cosmetic proclamation numbers (CBMP-QLD)',
    url: 'https://dav.gov.vn/',
    domain: 'dav.gov.vn',
  },
  {
    id: 'vnta',
    authorityVi: 'Cục Viễn thông',
    authorityEn: 'Vietnam Telecommunications Authority',
    sectorVi: 'Thiết bị điện tử, điện thoại, phát sóng không dây',
    sectorEn: 'Electronics, phones & wireless devices',
    licenseHintVi: 'Tra cứu chứng nhận hợp quy dấu CR / ICT',
    licenseHintEn: 'Look up CR / ICT conformity certification',
    url: 'https://vnta.gov.vn/',
    domain: 'vnta.gov.vn',
  },
];

export const ORIGIN_SAMPLE_CODES: readonly OriginSampleCode[] = [
  {
    id: 'sample-ean13-vn',
    kind: 'ean13',
    labelVi: 'EAN-13 VN (893)',
    labelEn: 'EAN-13 VN (893)',
    code: '8934588012112',
  },
  {
    id: 'sample-upca-us',
    kind: 'upca',
    labelVi: 'UPC-A Mỹ (036)',
    labelEn: 'UPC-A US (036)',
    code: '036000291452',
  },
  {
    id: 'sample-imei-luhn',
    kind: 'imei',
    labelVi: 'IMEI mẫu (15 số)',
    labelEn: 'Sample IMEI (15 digits)',
    code: '490154203237518',
  },
];

/**
 * Strips lone surrogates, bidi overrides, and control characters from user or
 * camera-decoded text while enforcing a strict upper length bound.
 */
export function sanitizeOriginInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_ORIGIN_INPUT_LENGTH
      ? raw.slice(0, MAX_ORIGIN_INPUT_LENGTH)
      : raw;
  return bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .trim();
}

function stripDigitSeparators(input: string): string {
  return input.replace(/[\s-]+/g, '');
}

/**
 * Computes the standard GS1 Mod-10 check digit for EAN-8 (7 data digits),
 * UPC-A (11 data digits), or EAN-13 (12 data digits).
 */
export function computeGs1CheckDigit(
  digitsWithoutCheck: string
): number | null {
  if (!PURE_DIGITS_RE.test(digitsWithoutCheck)) return null;
  const len = digitsWithoutCheck.length;
  if (len !== 7 && len !== 11 && len !== 12) return null;

  let sum = 0;
  // Walk right-to-left: rightmost data digit has weight 3, alternating 3, 1, 3, 1...
  for (let i = len - 1, posFromRight = 1; i >= 0; i -= 1, posFromRight += 1) {
    const digit = digitsWithoutCheck.charCodeAt(i) - 48;
    sum += posFromRight % 2 === 1 ? digit * 3 : digit;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Decodes the 3-digit GS1 registration country/region prefix from a normalized
 * EAN-13, EAN-8, or UPC-A code.
 *
 * For UPC-A (12 digits), prepends `0` to obtain its canonical GTIN-13 prefix.
 */
export function lookupGs1Prefix(digits: string): Gs1PrefixInfo | null {
  if (!PURE_DIGITS_RE.test(digits)) return null;
  let gtinPrefixStr: string | null = null;
  if (digits.length === 13 || digits.length === 8) {
    gtinPrefixStr = digits.slice(0, 3);
  } else if (digits.length === 12) {
    gtinPrefixStr = `0${digits.slice(0, 2)}`;
  } else {
    return null;
  }

  const numericPrefix = Number.parseInt(gtinPrefixStr, 10);
  if (!Number.isInteger(numericPrefix)) return null;

  for (const range of GS1_PREFIX_RANGES) {
    if (numericPrefix >= range.min && numericPrefix <= range.max) {
      return {
        prefix: gtinPrefixStr,
        countryCode: range.countryCode,
        countryNameVi: range.countryNameVi,
        countryNameEn: range.countryNameEn,
        isSpecial: Boolean(range.isSpecial),
      };
    }
  }
  return null;
}

function formatBarcodeDigits(kind: OriginBarcodeKind, digits: string): string {
  if (kind === 'ean13' && digits.length === 13) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 7)} ${digits.slice(7, 12)} ${digits.slice(12)}`;
  }
  if (kind === 'ean8' && digits.length === 8) {
    return `${digits.slice(0, 4)} ${digits.slice(4)}`;
  }
  if (kind === 'upca' && digits.length === 12) {
    return `${digits.slice(0, 1)} ${digits.slice(1, 6)} ${digits.slice(6, 11)} ${digits.slice(11)}`;
  }
  return digits;
}

/**
 * Validates EAN-13, EAN-8, or UPC-A retail barcodes strictly using GS1 Mod-10
 * checksum verification and GS1 registration prefix decoding.
 */
export function verifyGs1Barcode(
  rawInput: string
): BarcodeVerificationResult | null {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean || !DIGITS_WITH_SEPARATORS_RE.test(clean)) return null;
  const digits = stripDigitSeparators(clean);
  if (!PURE_DIGITS_RE.test(digits)) return null;

  let kind: OriginBarcodeKind;
  if (digits.length === 13) {
    kind = 'ean13';
  } else if (digits.length === 12) {
    kind = 'upca';
  } else if (digits.length === 8) {
    kind = 'ean8';
  } else {
    return null;
  }

  const expectedCheckDigit = computeGs1CheckDigit(digits.slice(0, -1));
  if (expectedCheckDigit === null) return null;
  const actualCheckDigit = digits.charCodeAt(digits.length - 1) - 48;

  return {
    kind,
    rawInput: clean,
    normalizedCode: digits,
    formattedCode: formatBarcodeDigits(kind, digits),
    validChecksum: actualCheckDigit === expectedCheckDigit,
    actualCheckDigit,
    expectedCheckDigit,
    gs1Prefix: lookupGs1Prefix(digits),
    isManufacturingOriginGuaranteed: false,
    catalogSearchToken: digits,
  };
}

/**
 * Computes the Luhn check digit for a 14-digit IMEI body.
 */
export function computeLuhnCheckDigit(
  digitsWithoutCheck: string
): number | null {
  if (!PURE_DIGITS_RE.test(digitsWithoutCheck)) return null;
  if (digitsWithoutCheck.length !== 14) return null;

  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    let d = digitsWithoutCheck.charCodeAt(i) - 48;
    // In a 15-digit IMEI, every second digit from the left (1-based even positions -> 0-based odd) is doubled.
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

function formatImeiDigits(digits: string): string {
  if (digits.length !== 15) return digits;
  return `${digits.slice(0, 2)}-${digits.slice(2, 8)}-${digits.slice(8, 14)}-${digits.slice(14)}`;
}

const IMEI_LABEL_PREFIX_RE = /^(?:IMEISV|IMEI)\s*[:#-]?\s*/i;

function stripOptionalImeiPrefix(clean: string): string {
  return clean.replace(IMEI_LABEL_PREFIX_RE, '').trim();
}

/**
 * Validates a 15-digit IMEI strictly in local memory using the Luhn checksum.
 */
export function verifyImei(rawInput: string): ImeiVerificationResult | null {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean) return null;
  const candidate = stripOptionalImeiPrefix(clean);
  if (!candidate || !DIGITS_WITH_SEPARATORS_RE.test(candidate)) return null;
  const digits = stripDigitSeparators(candidate);
  if (digits.length !== 15 || !PURE_DIGITS_RE.test(digits)) return null;

  const expectedCheckDigit = computeLuhnCheckDigit(digits.slice(0, 14));
  if (expectedCheckDigit === null) return null;
  const actualCheckDigit = digits.charCodeAt(14) - 48;

  return {
    kind: 'imei',
    rawInput: clean,
    normalizedCode: digits,
    formattedCode: formatImeiDigits(digits),
    tac: digits.slice(0, 8),
    validChecksum: actualCheckDigit === expectedCheckDigit,
    actualCheckDigit,
    expectedCheckDigit,
    privacyMode: 'local_only',
  };
}

const IPV6_HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

function parseIpv4Octets(
  host: string
): readonly [number, number, number, number] | null {
  if (!IPV4_HOST_RE.test(host)) return null;
  const parts = host.split('.');
  const octets: number[] = [];
  for (const part of parts) {
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateIpv4Octets(
  a: number,
  b: number,
  _c: number,
  _d: number
): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function parseIpv6Groups(rawIpv6: string): readonly number[] | null {
  let addr = rawIpv6.trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1);
  }
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr || !addr.includes(':')) return null;

  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  let groupStrings: string[];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groupStrings = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groupStrings = addr.split(':');
    if (groupStrings.length !== 8) return null;
  }

  const groups: number[] = [];
  for (const part of groupStrings) {
    if (!IPV6_HEX_GROUP_RE.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isIpLiteralHost(hostname: string): boolean {
  const trimmed = hostname.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return true;
  if (trimmed.includes(':')) return true;
  return parseIpv4Octets(trimmed) !== null;
}

/**
 * Client-side UX guard for loopback, private, link-local, CGNAT, and internal
 * hostnames so QR URLs pointing to local/internal infrastructure are flagged
 * as unsafe to inspect.
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (!lower) return false;
  const normalized = lower.replace(/\.+$/, '');
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized === 'internal' ||
    normalized.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  const ipv6 = parseIpv6Groups(lower);
  if (ipv6) {
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] =
      ipv6;
    // Unspecified (::), loopback (::1), and IPv4-compatible IPv6 (::a.b.c.d)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      if (g6 === 0 && (g7 === 0 || g7 === 1)) {
        return true;
      }
      return isPrivateIpv4Octets(
        (g6 >> 8) & 0xff,
        g6 & 0xff,
        (g7 >> 8) & 0xff,
        g7 & 0xff
      );
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96) and NAT64 well-known prefix (64:ff9b::/96)
    if (
      (g0 === 0 &&
        g1 === 0 &&
        g2 === 0 &&
        g3 === 0 &&
        g4 === 0 &&
        g5 === 0xffff) ||
      (g0 === 0x0064 &&
        g1 === 0xff9b &&
        g2 === 0 &&
        g3 === 0 &&
        g4 === 0 &&
        g5 === 0)
    ) {
      return isPrivateIpv4Octets(
        (g6 >> 8) & 0xff,
        g6 & 0xff,
        (g7 >> 8) & 0xff,
        g7 & 0xff
      );
    }
    // Unique local address (fc00::/7)
    if ((g0 & 0xfe00) === 0xfc00) {
      return true;
    }
    // Link-local unicast (fe80::/10)
    if ((g0 & 0xffc0) === 0xfe80) {
      return true;
    }
    // Multicast (ff00::/8)
    if ((g0 & 0xff00) === 0xff00) {
      return true;
    }
  }

  return false;
}

/**
 * Classifies a QR payload as either an inspectable `http(s)://` URL or a
 * non-URL payload with safe plain-text preview (XSS-safe, never auto-opened).
 */
export function classifyQrPayload(
  rawInput: string
): QrUrlVerificationResult | QrTextVerificationResult {
  const clean = sanitizeOriginInput(rawInput);

  const unsafeMatch = UNSAFE_SCHEME_RE.exec(clean);
  if (unsafeMatch) {
    const scheme = (unsafeMatch[1] ?? '').toLowerCase();
    return {
      kind: 'qr_text',
      rawInput: clean,
      safePreview: clean.slice(0, MAX_SAFE_PREVIEW_LENGTH),
      subtype: 'unsafe_scheme',
      unsafeScheme: scheme,
    };
  }

  if (HTTP_SCHEME_RE.test(clean)) {
    try {
      const parsed = new URL(clean);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const hostname = parsed.hostname.toLowerCase();
        const isPunycode = hostname
          .split('.')
          .some((label) => label.startsWith('xn--'));
        const isIpHost = isIpLiteralHost(hostname);
        const hasSuspiciousCredentials = Boolean(
          parsed.username || parsed.password
        );
        const isLocalHost = isLocalOrPrivateHost(hostname);
        // Strip embedded credentials from the normalized URL before handoff.
        parsed.username = '';
        parsed.password = '';
        return {
          kind: 'qr_url',
          rawInput: clean,
          normalizedUrl: parsed.toString(),
          hostname,
          protocol: parsed.protocol,
          isHttps: parsed.protocol === 'https:',
          isPunycode,
          isIpHost,
          hasSuspiciousCredentials,
          safeToInspect: Boolean(hostname) && !isLocalHost,
        };
      }
    } catch {
      // Fall through to plain-text classification when malformed URL.
    }
  }

  const upper = clean.toUpperCase();
  let subtype: QrTextSubtype = 'plain_text';
  if (upper.startsWith('WIFI:')) {
    subtype = 'wifi';
  } else if (upper.startsWith('BEGIN:VCARD')) {
    subtype = 'vcard';
  } else if (upper.startsWith('MAILTO:')) {
    subtype = 'email';
  } else if (upper.startsWith('TEL:') || upper.startsWith('SMSTO:')) {
    subtype = 'phone';
  } else if (upper.startsWith('GEO:')) {
    subtype = 'geo';
  }

  return {
    kind: 'qr_text',
    rawInput: clean,
    safePreview: clean.slice(0, MAX_SAFE_PREVIEW_LENGTH),
    subtype,
    unsafeScheme: null,
  };
}

/**
 * Main deterministic verifier for any barcode, IMEI, or QR payload string.
 * Returns `null` for empty input.
 */
export function verifyOriginCode(
  rawInput: string
): OriginVerificationResult | null {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean) return null;

  const barcode = verifyGs1Barcode(clean);
  if (barcode) return barcode;

  const imei = verifyImei(clean);
  if (imei) return imei;

  return classifyQrPayload(clean);
}

/**
 * Returns `true` when raw input looks like a 1D barcode (EAN-8, UPC-A, EAN-13,
 * GTIN-14), 15-digit IMEI, or structured non-URL QR payload (e.g. `WIFI:`,
 * `BEGIN:VCARD`, `javascript:`) so the unified `/inspect` form can
 * auto-dispatch without hijacking normal product name searches or marketplace
 * URLs.
 */
export function isOriginCodeCandidate(rawInput: string): boolean {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean) return false;
  if (isSensitiveSerialOrImei(clean)) return true;
  if (DIGITS_WITH_SEPARATORS_RE.test(clean)) {
    const digits = stripDigitSeparators(clean);
    return (
      digits.length === 8 ||
      digits.length === 12 ||
      digits.length === 13 ||
      digits.length === 14 ||
      digits.length === 15
    );
  }
  if (UNSAFE_SCHEME_RE.test(clean)) return true;
  const upper = clean.toUpperCase();
  return (
    upper.startsWith('WIFI:') ||
    upper.startsWith('BEGIN:VCARD') ||
    upper.startsWith('GEO:')
  );
}

const ISO2_COUNTRY_RE = /^[A-Z]{2}$/;
const REGION_DISPLAY_NAMES_CACHE = new Map<string, Intl.DisplayNames | null>();

function getRegionDisplayNames(locale: string): Intl.DisplayNames | null {
  if (REGION_DISPLAY_NAMES_CACHE.has(locale)) {
    return REGION_DISPLAY_NAMES_CACHE.get(locale) ?? null;
  }
  try {
    const formatter = new Intl.DisplayNames([locale], {
      type: 'region',
      fallback: 'none',
    });
    REGION_DISPLAY_NAMES_CACHE.set(locale, formatter);
    return formatter;
  } catch {
    REGION_DISPLAY_NAMES_CACHE.set(locale, null);
    return null;
  }
}

/**
 * Formats an ISO-2 manufacturing country code for display (e.g. `"JP"` ->
 * `"Nhật Bản (JP)"` in `vi`, `"Japan (JP)"` in `en`). Falls back cleanly to
 * the raw value when `locale` is omitted or the value is not a recognized
 * ISO-2 region code.
 */
export function formatOriginCountryLabel(
  countryCode: string,
  locale?: string | null
): string {
  const cleaned = sanitizeOriginInput(countryCode).slice(0, 64).trim();
  if (!cleaned) return '';
  if (!locale || !ISO2_COUNTRY_RE.test(cleaned) || cleaned === 'ZZ') {
    return cleaned;
  }
  const primaryLocale = locale.trim().toLowerCase().startsWith('en')
    ? 'en'
    : 'vi';
  const formatter = getRegionDisplayNames(primaryLocale);
  if (!formatter) return cleaned;
  try {
    const localized = formatter.of(cleaned);
    if (localized && localized !== cleaned) {
      return `${localized} (${cleaned})`;
    }
  } catch {
    // Fall back to raw ISO-2 code if runtime ICU rejects the region tag.
  }
  return cleaned;
}

/**
 * Returns `true` if the input is a 15-digit IMEI or 16-digit IMEISV candidate
 * (with or without an `IMEI:` / `IMEISV:` prefix). Callers MUST keep IMEIs
 * strictly in browser memory (never push to URL query params, History API,
 * backend inspect/catalog APIs, or telemetry).
 */
export function isSensitiveSerialOrImei(rawInput: string): boolean {
  const clean = sanitizeOriginInput(rawInput);
  if (!clean) return false;
  const candidate = stripOptionalImeiPrefix(clean);
  if (!candidate || !DIGITS_WITH_SEPARATORS_RE.test(candidate)) return false;
  const digits = stripDigitSeparators(candidate);
  return digits.length === 15 || digits.length === 16;
}
