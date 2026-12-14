/**
 * Pure client-safe place display and sanitization helpers (DOS/Rate#4010).
 *
 * Kept separate from `place-details.ts` so client components (`ChainBranchesSection`,
 * `list-sidebar-one`, `LeaderboardExplorer`, `CompareWorkspace`) and URL helpers
 * (`chain-branches-url.ts`) never pull `seo.ts`, `rate-domain-core.ts`, or
 * `@repo/shared-data` (Zod) into client chunks.
 */
import { formatListingPrice, type PlacePriceUnit } from './locale-format';

const PLACE_ADMIN_CODE_RE = /^[a-z0-9_-]{1,64}$/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);
const VALID_PRICE_UNITS: ReadonlySet<PlacePriceUnit> = new Set<PlacePriceUnit>([
  'vnd_per_person',
  'vnd_per_night_ref',
]);
const DANGEROUS_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (DANGEROUS_PROP_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function ownOptionalString(
  obj: Record<string, unknown>,
  key: string
): string | null {
  const value = safeGetOwn(obj, key);
  return typeof value === 'string' ? value : null;
}

function ownOptionalFiniteNumber(
  obj: Record<string, unknown>,
  key: string
): number | null {
  const value = safeGetOwn(obj, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function humanizeAdminCode(code: string): string {
  return code
    .replace(/[-_]+/g, ' ')
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export function stripVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function resolvePlaceAdminLocale(
  locale?: string | null
): 'vi' | 'en' | 'cs' {
  const cleaned =
    typeof locale === 'string'
      ? locale.replace(CONTROL_CHARS_RE, '').trim().toLowerCase()
      : '';
  if (cleaned.startsWith('en')) return 'en';
  if (cleaned.startsWith('cs')) return 'cs';
  return 'vi';
}

export const VIETNAM_PROVINCE_LABELS: Readonly<Record<string, string>> =
  Object.freeze({
    'ho-chi-minh': 'TP. Hồ Chí Minh',
    'tp-ho-chi-minh': 'TP. Hồ Chí Minh',
    'tp-hcm': 'TP. Hồ Chí Minh',
    tphcm: 'TP. Hồ Chí Minh',
    hcm: 'TP. Hồ Chí Minh',
    'ha-noi': 'Hà Nội',
    hn: 'Hà Nội',
    'da-nang': 'Đà Nẵng',
    dn: 'Đà Nẵng',
    'hai-phong': 'Hải Phòng',
    'can-tho': 'Cần Thơ',
    hue: 'Huế',
    'thua-thien-hue': 'Thừa Thiên Huế',
    'an-giang': 'An Giang',
    'ba-ria-vung-tau': 'Bà Rịa - Vũng Tàu',
    'bac-giang': 'Bắc Giang',
    'bac-kan': 'Bắc Kạn',
    'bac-lieu': 'Bạc Liêu',
    'bac-ninh': 'Bắc Ninh',
    'ben-tre': 'Bến Tre',
    'binh-dinh': 'Bình Định',
    'binh-duong': 'Bình Dương',
    'binh-phuoc': 'Bình Phước',
    'binh-thuan': 'Bình Thuận',
    'ca-mau': 'Cà Mau',
    'cao-bang': 'Cao Bằng',
    'dak-lak': 'Đắk Lắk',
    'dak-nong': 'Đắk Nông',
    'dien-bien': 'Điện Biên',
    'dong-nai': 'Đồng Nai',
    'dong-thap': 'Đồng Tháp',
    'gia-lai': 'Gia Lai',
    'ha-giang': 'Hà Giang',
    'ha-nam': 'Hà Nam',
    'ha-tinh': 'Hà Tĩnh',
    'hai-duong': 'Hải Dương',
    'hau-giang': 'Hậu Giang',
    'hoa-binh': 'Hòa Bình',
    'hung-yen': 'Hưng Yên',
    'khanh-hoa': 'Khánh Hòa',
    'kien-giang': 'Kiên Giang',
    'kon-tum': 'Kon Tum',
    'lai-chau': 'Lai Châu',
    'lam-dong': 'Lâm Đồng',
    'lang-son': 'Lạng Sơn',
    'lao-cai': 'Lào Cai',
    'long-an': 'Long An',
    'nam-dinh': 'Nam Định',
    'nghe-an': 'Nghệ An',
    'ninh-binh': 'Ninh Bình',
    'ninh-thuan': 'Ninh Thuận',
    'phu-tho': 'Phú Thọ',
    'phu-yen': 'Phú Yên',
    'quang-binh': 'Quảng Bình',
    'quang-nam': 'Quảng Nam',
    'quang-ngai': 'Quảng Ngãi',
    'quang-ninh': 'Quảng Ninh',
    'quang-tri': 'Quảng Trị',
    'soc-trang': 'Sóc Trăng',
    'son-la': 'Sơn La',
    'tay-ninh': 'Tây Ninh',
    'thai-binh': 'Thái Bình',
    'thai-nguyen': 'Thái Nguyên',
    'thanh-hoa': 'Thanh Hóa',
    'tien-giang': 'Tiền Giang',
    'tra-vinh': 'Trà Vinh',
    'tuyen-quang': 'Tuyên Quang',
    'vinh-long': 'Vĩnh Long',
    'vinh-phuc': 'Vĩnh Phúc',
    'yen-bai': 'Yên Bái',
  });

export const VIETNAM_PROVINCE_EN_OVERRIDES: Readonly<Record<string, string>> =
  Object.freeze({
    'ho-chi-minh': 'Ho Chi Minh City',
    'tp-ho-chi-minh': 'Ho Chi Minh City',
    'tp-hcm': 'Ho Chi Minh City',
    tphcm: 'Ho Chi Minh City',
    hcm: 'Ho Chi Minh City',
    'ha-noi': 'Hanoi',
    hn: 'Hanoi',
    'da-nang': 'Da Nang',
    dn: 'Da Nang',
    'can-tho': 'Can Tho',
    'hai-phong': 'Hai Phong',
    hue: 'Hue',
  });

/** Czech exonyms. Any other province falls back to the English name. */
export const VIETNAM_PROVINCE_CS_OVERRIDES: Readonly<Record<string, string>> =
  Object.freeze({
    'ho-chi-minh': 'Ho Či Minovo Město',
    'tp-ho-chi-minh': 'Ho Či Minovo Město',
    'tp-hcm': 'Ho Či Minovo Město',
    tphcm: 'Ho Či Minovo Město',
    hcm: 'Ho Či Minovo Město',
    'ha-noi': 'Hanoj',
    hn: 'Hanoj',
  });

export const VIETNAM_DISTRICT_LABELS: Readonly<Record<string, string>> =
  Object.freeze({
    'thu-duc': 'TP. Thủ Đức',
    'binh-thanh': 'Bình Thạnh',
    'phu-nhuan': 'Phú Nhuận',
    'go-vap': 'Gò Vấp',
    'tan-binh': 'Tân Bình',
    'tan-phu': 'Tân Phú',
    'binh-tan': 'Bình Tân',
    'binh-chanh': 'Bình Chánh',
    'nha-be': 'Nhà Bè',
    'hoc-mon': 'Hóc Môn',
    'cu-chi': 'Củ Chi',
    'can-gio': 'Cần Giờ',
    'hoan-kiem': 'Hoàn Kiếm',
    'ba-dinh': 'Ba Đình',
    'dong-da': 'Đống Đa',
    'cau-giay': 'Cầu Giấy',
    'hai-ba-trung': 'Hai Bà Trưng',
    'tay-ho': 'Tây Hồ',
    'thanh-xuan': 'Thanh Xuân',
    'nam-tu-liem': 'Nam Từ Liêm',
    'bac-tu-liem': 'Bắc Từ Liêm',
    'ha-dong': 'Hà Đông',
    'long-bien': 'Long Biên',
    'van-giang': 'Văn Giang',
    'hoang-mai': 'Hoàng Mai',
    'gia-lam': 'Gia Lâm',
    'dong-anh': 'Đông Anh',
    'thanh-tri': 'Thanh Trì',
    'hoai-duc': 'Hoài Đức',
    'son-tay': 'Sơn Tây',
    'hai-chau': 'Hải Châu',
    'son-tra': 'Sơn Trà',
    'ngu-hanh-son': 'Ngũ Hành Sơn',
    'thanh-khe': 'Thanh Khê',
    'lien-chieu': 'Liên Chiểu',
    'cam-le': 'Cẩm Lệ',
    'hoa-vang': 'Hòa Vang',
    'ninh-kieu': 'Ninh Kiều',
    'cai-rang': 'Cái Răng',
    'binh-thuy': 'Bình Thủy',
    'o-mon': 'Ô Môn',
    'ngo-quyen': 'Ngô Quyền',
    'le-chan': 'Lê Chân',
    'hong-bang': 'Hồng Bàng',
    'hai-an': 'Hải An',
    'kien-an': 'Kiến An',
    'duong-kinh': 'Dương Kinh',
    'do-son': 'Đồ Sơn',
    'thu-dau-mot': 'Thủ Dầu Một',
    'di-an': 'Dĩ An',
    'thuan-an': 'Thuận An',
    'ben-cat': 'Bến Cát',
    'tan-uyen': 'Tân Uyên',
    'bien-hoa': 'Biên Hòa',
    'long-khanh': 'Long Khánh',
    'nhon-trach': 'Nhơn Trạch',
    'long-thanh': 'Long Thành',
    'nha-trang': 'Nha Trang',
    'cam-ranh': 'Cam Ranh',
    'da-lat': 'Đà Lạt',
    'bao-loc': 'Bảo Lộc',
    'vung-tau': 'Vũng Tàu',
    'ba-ria': 'Bà Rịa',
    'hoi-an': 'Hội An',
    'tam-ky': 'Tam Kỳ',
    'phu-quoc': 'Phú Quốc',
    'rach-gia': 'Rạch Giá',
    'ha-long': 'Hạ Long',
    'cam-pha': 'Cẩm Phả',
    'uong-bi': 'Uông Bí',
    'mong-cai': 'Móng Cái',
    'phan-thiet': 'Phan Thiết',
    'quy-nhon': 'Quy Nhơn',
    'buon-ma-thuot': 'Buôn Ma Thuột',
    pleiku: 'Pleiku',
    vinh: 'Vinh',
    'thanh-hoa': 'Thanh Hóa',
    'sam-son': 'Sầm Sơn',
    'bac-ninh': 'Bắc Ninh',
    'tu-son': 'Từ Sơn',
    'thai-nguyen': 'Thái Nguyên',
    'viet-tri': 'Việt Trì',
    'nam-dinh': 'Nam Định',
    'ninh-binh': 'Ninh Bình',
    'my-tho': 'Mỹ Tho',
    'tan-an': 'Tân An',
    'long-xuyen': 'Long Xuyên',
    'chau-doc': 'Châu Đốc',
    'ca-mau': 'Cà Mau',
    'vinh-long': 'Vĩnh Long',
    'ben-tre': 'Bến Tre',
    'dong-hoi': 'Đồng Hới',
    'tuy-hoa': 'Tuy Hòa',
    'sa-pa': 'Sa Pa',
    'lao-cai': 'Lào Cai',
    'phu-ly': 'Phủ Lý',
    'hung-yen': 'Hưng Yên',
    'hai-duong': 'Hải Dương',
    'chi-linh': 'Chí Linh',
  });

const compactAdminKey = (code: string): string => code.replace(/[-_]+/g, '');

let compactProvinceIndex: ReadonlyMap<string, string> | null = null;
let compactDistrictIndex: ReadonlyMap<string, string> | null = null;

function buildCompactIndex(
  labels: Readonly<Record<string, string>>
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const key of Object.keys(labels)) {
    const compact = compactAdminKey(key);
    if (!index.has(compact)) index.set(compact, key);
  }
  return index;
}

/**
 * Importer codes are sometimes written without hyphens (`hanoi`, `danang`,
 * `bariavungtau`). Resolve them to the hyphenated key the label tables use so
 * every place surface prints the same Vietnamese name (DOS/Rate#2195).
 */
function canonicalProvinceCode(clean: string): string {
  if (Object.hasOwn(VIETNAM_PROVINCE_LABELS, clean)) return clean;
  compactProvinceIndex ??= buildCompactIndex(VIETNAM_PROVINCE_LABELS);
  return compactProvinceIndex.get(compactAdminKey(clean)) ?? clean;
}

function canonicalDistrictCode(clean: string): string {
  if (Object.hasOwn(VIETNAM_DISTRICT_LABELS, clean)) return clean;
  compactDistrictIndex ??= buildCompactIndex(VIETNAM_DISTRICT_LABELS);
  return compactDistrictIndex.get(compactAdminKey(clean)) ?? clean;
}

/** `vn` is a country code from the importer, not a province. */
const NON_PROVINCE_CODES: ReadonlySet<string> = new Set(['vn']);

/** The importer stores `Independent` as the brand of a place with no chain. */
const STANDALONE_PLACE_BRAND = 'Independent';

const STANDALONE_PLACE_BRAND_LABELS = {
  vi: 'Độc lập',
  en: 'Independent',
  cs: 'Nezávislé',
} as const;

const NUMBERED_VIETNAM_DISTRICT_RE = /^(?:quan[-_]*|q[-_]*)(\d+)$/;
const MIN_VIETNAM_NUMBERED_DISTRICT = 1;
const MAX_VIETNAM_NUMBERED_DISTRICT = 12;

/**
 * Parse a numbered Vietnam district code (`q1`..`q12`, `quan-1`..`quan-12`).
 * Returns:
 * - `number` (`1..12`) for valid TP.HCM numbered districts,
 * - `null` when the code matches a numbered-district pattern outside `1..12`
 *   (or with leading zeros), such as street-number artifacts like `q43`,
 * - `undefined` when the code is not a numbered-district token.
 */
function parseNumberedVietnamDistrict(
  clean: string
): number | null | undefined {
  const match = NUMBERED_VIETNAM_DISTRICT_RE.exec(clean);
  if (!match) return undefined;
  const digits = match[1]!;
  if (!/^[1-9]\d?$/.test(digits)) return null;
  const num = Number(digits);
  if (
    !Number.isSafeInteger(num) ||
    num < MIN_VIETNAM_NUMBERED_DISTRICT ||
    num > MAX_VIETNAM_NUMBERED_DISTRICT
  ) {
    return null;
  }
  return num;
}

export function sanitizePlaceAdminCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (UNSAFE_KEYS.has(value) || !PLACE_ADMIN_CODE_RE.test(value)) {
    return null;
  }
  if (parseNumberedVietnamDistrict(value) === null) {
    return null;
  }
  return value;
}

export function sanitizePlacePriceUnit(value: unknown): PlacePriceUnit | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase() as PlacePriceUnit;
  return VALID_PRICE_UNITS.has(trimmed) ? trimmed : null;
}

/**
 * Localize the stored brand of a place. `Independent` becomes `Độc lập` (vi) or
 * `Nezávislé` (cs); every other brand is returned unchanged.
 */
export function formatPlaceBrandLabel(
  brand: string | null | undefined,
  locale?: string | null
): string {
  const raw = typeof brand === 'string' ? brand.trim() : '';
  if (raw.toLowerCase() !== STANDALONE_PLACE_BRAND.toLowerCase()) return raw;
  return STANDALONE_PLACE_BRAND_LABELS[resolvePlaceAdminLocale(locale)];
}

export function formatVietnamProvinceLabel(
  provinceCode?: string | null,
  locale?: string | null
): string | null {
  const sanitized = sanitizePlaceAdminCode(provinceCode);
  if (!sanitized || NON_PROVINCE_CODES.has(sanitized)) return null;
  const clean = canonicalProvinceCode(sanitized);
  const lang = resolvePlaceAdminLocale(locale);
  const viLabel = Object.hasOwn(VIETNAM_PROVINCE_LABELS, clean)
    ? VIETNAM_PROVINCE_LABELS[clean]!
    : humanizeAdminCode(clean);
  if (lang === 'vi') return viLabel;
  if (lang === 'cs' && Object.hasOwn(VIETNAM_PROVINCE_CS_OVERRIDES, clean)) {
    return VIETNAM_PROVINCE_CS_OVERRIDES[clean]!;
  }
  if (Object.hasOwn(VIETNAM_PROVINCE_EN_OVERRIDES, clean)) {
    return VIETNAM_PROVINCE_EN_OVERRIDES[clean]!;
  }
  return stripVietnameseDiacritics(viLabel);
}

export function formatVietnamDistrictLabel(
  districtCode?: string | null,
  locale?: string | null
): string | null {
  const sanitized = sanitizePlaceAdminCode(districtCode);
  if (!sanitized) return null;
  const clean = canonicalDistrictCode(sanitized);
  const lang = resolvePlaceAdminLocale(locale);
  const numberedDistrict = parseNumberedVietnamDistrict(clean);
  if (numberedDistrict !== undefined) {
    if (numberedDistrict === null) return null;
    return lang === 'vi'
      ? `Quận ${numberedDistrict}`
      : lang === 'cs'
        ? `Obvod ${numberedDistrict}`
        : `District ${numberedDistrict}`;
  }
  const phuongMatch = /^phuong-(\d{1,3})$/.exec(clean);
  if (phuongMatch) {
    return lang === 'vi'
      ? `Phường ${phuongMatch[1]}`
      : `Ward ${phuongMatch[1]}`;
  }
  const viLabel = Object.hasOwn(VIETNAM_DISTRICT_LABELS, clean)
    ? VIETNAM_DISTRICT_LABELS[clean]!
    : humanizeAdminCode(clean);
  if (lang === 'vi') return viLabel;
  const plain = stripVietnameseDiacritics(viLabel);
  // The Vietnamese `TP.` prefix marks a city under a province (TP. Thủ Đức).
  const cityMatch = /^TP\.\s*(.+)$/.exec(plain);
  if (cityMatch) {
    return lang === 'cs' ? `Město ${cityMatch[1]}` : `${cityMatch[1]} City`;
  }
  // One rule per locale: cs names the unit for every district (`Obvod 1`,
  // `Obvod Ba Dinh`); en shows a bare name for a named district and
  // `District n` for a numbered one, where a bare number says nothing.
  return lang === 'cs' ? `Obvod ${plain}` : plain;
}

export function formatPlaceLocationDisplay(
  districtCode?: string | null,
  provinceCode?: string | null,
  locale?: string | null
): string | null {
  const district = formatVietnamDistrictLabel(districtCode, locale);
  const province = formatVietnamProvinceLabel(provinceCode, locale);
  if (district && province) return `${district}, ${province}`;
  return province ?? district;
}

export function formatPlaceLocationBadge(
  districtCode?: string | null,
  provinceCode?: string | null,
  locale?: string | null
): string | null {
  // With a locale the badge uses the same localized names as the catalog cards.
  if (locale) {
    return formatPlaceLocationDisplay(districtCode, provinceCode, locale);
  }
  const rawDistrict = sanitizePlaceAdminCode(districtCode);
  const cleanDistrict =
    rawDistrict && parseNumberedVietnamDistrict(rawDistrict) === null
      ? null
      : rawDistrict;
  const rawProvince = sanitizePlaceAdminCode(provinceCode);
  const cleanProvince =
    rawProvince && !NON_PROVINCE_CODES.has(rawProvince) ? rawProvince : null;
  if (cleanDistrict && cleanProvince) {
    return `${humanizeAdminCode(cleanDistrict)}, ${humanizeAdminCode(cleanProvince)}`;
  }
  if (cleanProvince) return humanizeAdminCode(cleanProvince);
  if (cleanDistrict) return humanizeAdminCode(cleanDistrict);
  return null;
}

export function formatPlaceReferencePriceRange(options: {
  readonly priceMin: number | null | undefined;
  readonly priceMax: number | null | undefined;
  readonly categorySlug: string;
  readonly priceUnit?: string | null;
  readonly locale?: string | null;
}): string | null {
  if (!isPlainRecord(options)) return null;
  const rawMin = ownOptionalFiniteNumber(options, 'priceMin');
  const rawMax = ownOptionalFiniteNumber(options, 'priceMax');
  const categorySlug = ownOptionalString(options, 'categorySlug') ?? '';
  const priceUnit = ownOptionalString(options, 'priceUnit');
  const locale = ownOptionalString(options, 'locale');
  const min = rawMin !== null && rawMin > 0 ? Math.round(rawMin) : null;
  const max = rawMax !== null && rawMax > 0 ? Math.round(rawMax) : null;
  const unit = sanitizePlacePriceUnit(priceUnit);
  if (min !== null && max !== null && max > min) {
    const minStr = formatListingPrice(min, 'VND', locale, {
      categorySlug,
      priceUnit: unit,
      includeUnitSuffix: false,
    });
    const maxStr = formatListingPrice(max, 'VND', locale, {
      categorySlug,
      priceUnit: unit,
    });
    return `${minStr} - ${maxStr}`;
  }
  const single = min ?? max;
  if (single === null) return null;
  return formatListingPrice(single, 'VND', locale, {
    categorySlug,
    priceUnit: unit,
  });
}
