import { HttpUrlSchema } from '@repo/shared-data';
import {
  getRelationTypeDefinition,
  type ForwardItemRelation,
  type ItemRelationsPayload,
  type RelationTypeCode,
} from '@repo/shared-data/rules';
import { formatHref } from './navigation';
import { formatListingPrice, type PlacePriceUnit } from './locale-format';
import { resolveCanonicalItemTarget } from './item-canonical-href';
import { isCanonicalCategorySlug } from './rate-domain-core';
import { formatScoreFixed } from './rating-display';
import {
  sanitizeProductNotesItemList,
  sanitizeVerifiedReviewJsonLdNodes,
  type ProductNotesItemList,
  type VerifiedReviewJsonLdNode,
} from './seo';
import { trimTrailingChars } from './string-trim';

export type PlacePriceTier = '$' | '$$' | '$$$' | '$$$$';

export type PlaceJsonLdType =
  | 'Restaurant'
  | 'CafeOrCoffeeShop'
  | 'Hotel'
  | 'LodgingBusiness'
  | 'Dentist'
  | 'ExerciseGym'
  | 'DaySpa'
  | 'EducationalOrganization'
  | 'Hospital'
  | 'School'
  | 'Residence'
  | 'LocalBusiness';

export interface PlaceDetail {
  readonly master_id: string;
  readonly place_key: string;
  readonly branch_group_key: string;
  readonly geo_lat: number | null;
  readonly geo_lng: number | null;
  readonly geohash7: string | null;
  readonly address: string | null;
  readonly province_code: string;
  readonly district_code: string | null;
  readonly price_min: number | null;
  readonly price_max: number | null;
  readonly price_tier: PlacePriceTier | null;
  readonly price_unit: PlacePriceUnit | null;
  readonly opening_hours: string | null;
  readonly phone: string | null;
  readonly website: string | null;
  readonly cuisine: string | null;
  readonly star_rating: number | null;
  readonly overture_confidence: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PlaceBranchSibling {
  readonly master_id: string;
  readonly slug: string;
  readonly name: string;
  readonly href: string;
  readonly address: string | null;
  readonly province_code: string;
  readonly district_code: string | null;
  readonly price_min: number | null;
  readonly price_max: number | null;
  readonly price_tier: PlacePriceTier | null;
  readonly price_unit: PlacePriceUnit | null;
  readonly rating_score: number | null;
  readonly total_reviews: number;
}

export interface SanitizedPlacePhone {
  readonly display: string;
  readonly href: string;
}

export interface SanitizedPlaceCoordinates {
  readonly lat: number;
  readonly lng: number;
  readonly latText: string;
  readonly lngText: string;
  readonly mapUrl: string;
}

const PLACE_BRANCH_GROUP_KEY_RE = /^[a-z0-9_-]{1,128}$/;
const PLACE_ADMIN_CODE_RE = /^[a-z0-9_-]{1,64}$/;
const PLACE_PHONE_COMPACT_RE = /^\+?[0-9-]{6,20}$/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
]);
const VALID_PRICE_TIERS = new Set<PlacePriceTier>(['$', '$$', '$$$', '$$$$']);
const VALID_PRICE_UNITS = new Set<PlacePriceUnit>([
  'vnd_per_person',
  'vnd_per_night_ref',
]);

const DANGEROUS_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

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

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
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

function cloneOwnProperties(
  obj: Record<string, unknown>
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return copy;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (DANGEROUS_PROP_KEYS.has(key)) continue;
    setOwnProperty(copy, key, safeGetOwn(obj, key));
  }
  return copy;
}

export function sanitizePlaceText(
  value: unknown,
  maxLength = 300
): string | null {
  if (typeof value !== 'string') return null;
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength)
      ? Math.floor(maxLength)
      : 300;
  if (safeMax <= 0) return null;
  const cleaned = value
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > safeMax ? cleaned.slice(0, safeMax) : cleaned;
}

export function sanitizePlaceBranchGroupKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (UNSAFE_KEYS.has(value) || !PLACE_BRANCH_GROUP_KEY_RE.test(value)) {
    return null;
  }
  return value;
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

export function sanitizePlacePriceTier(value: unknown): PlacePriceTier | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim() as PlacePriceTier;
  return VALID_PRICE_TIERS.has(trimmed) ? trimmed : null;
}

export function sanitizePlacePriceUnit(value: unknown): PlacePriceUnit | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase() as PlacePriceUnit;
  return VALID_PRICE_UNITS.has(trimmed) ? trimmed : null;
}

/**
 * Validates external place website URLs: accepts only clean `http:`/`https:` URLs,
 * rejecting scripts, data URIs, embedded credentials, non-standard ports, whitespace,
 * and loopback hosts.
 */
export function sanitizePlaceWebsiteUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || /\s/.test(value)) return null;
  const parsedSchema = HttpUrlSchema.safeParse(value);
  if (!parsedSchema.success) return null;
  try {
    const parsed = new URL(parsedSchema.data);
    const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      bareHost === 'localhost' ||
      bareHost === '127.0.0.1' ||
      bareHost === '0.0.0.0' ||
      bareHost === '::1' ||
      bareHost.endsWith('.local') ||
      bareHost.endsWith('.localhost') ||
      bareHost.endsWith('.internal')
    ) {
      return null;
    }
    if (parsed.port !== '') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Normalizes a place phone string, stripping control characters for display and
 * collapsing whitespace for `/^\+?[0-9-]{6,20}$/` validation so `formatHref`
 * accepts valid spaced numbers such as `"+84 28 3823 6688"`.
 */
export function sanitizePlacePhone(value: unknown): SanitizedPlacePhone | null {
  const display = sanitizePlaceText(value, 32);
  if (!display) return null;
  const compact = display.replace(/\s+/g, '');
  if (!PLACE_PHONE_COMPACT_RE.test(compact)) return null;
  const href = formatHref(`tel:${compact}`);
  if (!href.startsWith('tel:')) return null;
  return { display, href };
}

/**
 * Validates geo coordinates strictly on finite ranges (`[-90, 90]` / `[-180, 180]`),
 * treating `0` as a valid coordinate and formatting `.toFixed(6)` in map URLs.
 */
export function sanitizePlaceCoordinates(
  rawLat: unknown,
  rawLng: unknown
): SanitizedPlaceCoordinates | null {
  if (
    rawLat === null ||
    rawLat === undefined ||
    rawLng === null ||
    rawLng === undefined
  ) {
    return null;
  }
  const lat =
    typeof rawLat === 'number'
      ? rawLat
      : typeof rawLat === 'string' && rawLat.trim() !== ''
        ? Number(rawLat.trim())
        : Number.NaN;
  const lng =
    typeof rawLng === 'number'
      ? rawLng
      : typeof rawLng === 'string' && rawLng.trim() !== ''
        ? Number(rawLng.trim())
        : Number.NaN;
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }
  const safeLat = Object.is(lat, -0) ? 0 : lat;
  const safeLng = Object.is(lng, -0) ? 0 : lng;
  const latText = safeLat.toFixed(6);
  const lngText = safeLng.toFixed(6);
  return {
    lat: safeLat,
    lng: safeLng,
    latText,
    lngText,
    mapUrl: `https://www.openstreetmap.org/?mlat=${latText}&mlon=${lngText}#map=17/${latText}/${lngText}`,
  };
}

function humanizeAdminCode(code: string): string {
  return code
    .replace(/[-_]+/g, ' ')
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function stripVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function resolvePlaceAdminLocale(locale?: string | null): 'vi' | 'en' | 'cs' {
  const cleaned =
    typeof locale === 'string'
      ? locale.replace(CONTROL_CHARS_RE, '').trim().toLowerCase()
      : '';
  if (cleaned.startsWith('en')) return 'en';
  if (cleaned.startsWith('cs')) return 'cs';
  return 'vi';
}

const VIETNAM_PROVINCE_LABELS: Readonly<Record<string, string>> = {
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
};

const VIETNAM_PROVINCE_EN_OVERRIDES: Readonly<Record<string, string>> = {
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
};

/** Czech exonyms. Any other province falls back to the English name. */
const VIETNAM_PROVINCE_CS_OVERRIDES: Readonly<Record<string, string>> = {
  'ho-chi-minh': 'Ho Či Minovo Město',
  'tp-ho-chi-minh': 'Ho Či Minovo Město',
  'tp-hcm': 'Ho Či Minovo Město',
  tphcm: 'Ho Či Minovo Město',
  hcm: 'Ho Či Minovo Město',
  'ha-noi': 'Hanoj',
  hn: 'Hanoj',
};

const VIETNAM_DISTRICT_LABELS: Readonly<Record<string, string>> = {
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
};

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

type PlaceLocale = 'vi' | 'en' | 'cs';

/** What one place of a category is called, for titles and descriptions. */
const PLACE_KIND_LABELS: Readonly<
  Record<string, Readonly<Record<PlaceLocale, string>>>
> = {
  restaurants: { vi: 'nhà hàng', en: 'restaurant', cs: 'restaurace' },
  cafes: { vi: 'quán cà phê', en: 'cafe', cs: 'kavárna' },
  hotels: { vi: 'khách sạn', en: 'hotel', cs: 'hotel' },
  homestays: { vi: 'homestay', en: 'homestay', cs: 'homestay' },
  'dental-clinics': {
    vi: 'phòng khám nha khoa',
    en: 'dental clinic',
    cs: 'zubní klinika',
  },
  'gyms-fitness': { vi: 'phòng tập', en: 'gym', cs: 'posilovna' },
  'spas-aesthetics': {
    vi: 'spa và thẩm mỹ viện',
    en: 'spa and clinic',
    cs: 'spa a klinika',
  },
  'english-centers': {
    vi: 'trung tâm tiếng Anh',
    en: 'English center',
    cs: 'jazyková škola',
  },
  'real-estate-projects': {
    vi: 'dự án bất động sản',
    en: 'real estate project',
    cs: 'realitní projekt',
  },
  'bank-branches': {
    vi: 'chi nhánh ngân hàng',
    en: 'bank branch',
    cs: 'pobočka banky',
  },
  'hospitals-clinics': {
    vi: 'bệnh viện và phòng khám',
    en: 'hospital or clinic',
    cs: 'nemocnice a klinika',
  },
  schools: {
    vi: 'trường học',
    en: 'school',
    cs: 'škola',
  },
};

/** A place title stays within 60 characters, as a search result shows it (DOS/Rate#2253). */
export const PLACE_TITLE_MAX_LENGTH = 60;

/** The singular noun of a place category, or null for any other category. */
export function formatPlaceKindLabel(
  categorySlug: string | null | undefined,
  locale?: string | null
): string | null {
  if (typeof categorySlug !== 'string') return null;
  if (!Object.hasOwn(PLACE_KIND_LABELS, categorySlug)) return null;
  return PLACE_KIND_LABELS[categorySlug]![resolvePlaceAdminLocale(locale)];
}

/**
 * Title candidates for a place page, longest first, for `fitTitle`:
 * `<name> - <kind> <district>, <city> | Rate.vn`, then shorter forms, ending
 * with the bare name (DOS/Rate#2253). A name too long for the kind keeps its
 * location: `<name> - <district>, <city> | Rate.vn`, then `<name> - <city>`
 * (DOS/Rate#3636). The kind and the place names follow the locale; a place with
 * no kind or location keeps `<name> | Rate.vn`.
 */
export function buildPlaceTitleCandidates(options: {
  readonly name: string;
  readonly categorySlug: string | null | undefined;
  readonly districtCode?: string | null;
  readonly provinceCode?: string | null;
  readonly locale?: string | null;
}): string[] {
  if (!isPlainRecord(options)) return [];
  const name = ownOptionalString(options, 'name');
  if (name === null) return [];
  const lang = resolvePlaceAdminLocale(ownOptionalString(options, 'locale'));
  const kind = formatPlaceKindLabel(
    ownOptionalString(options, 'categorySlug'),
    lang
  );
  const district = formatVietnamDistrictLabel(
    ownOptionalString(options, 'districtCode'),
    lang
  );
  const province = formatVietnamProvinceLabel(
    ownOptionalString(options, 'provinceCode'),
    lang
  );
  const location = [district, province].filter(Boolean).join(', ');
  const joiner = lang === 'en' ? ' in ' : lang === 'cs' ? ', ' : ' ';
  const tail = (place: string) =>
    kind ? `${name} - ${kind}${place ? joiner + place : ''}` : null;
  const candidates = [
    tail(location),
    province && district ? tail(province) : null,
    tail(''),
  ];
  const out: string[] = [];
  for (const full of candidates) {
    if (full) out.push(`${full} | Rate.vn`);
  }
  // A long name leaves no room for the kind, but the place still says where it is, so two
  // branches of one name in two cities never share a bare-name title (DOS/Rate#3636).
  // Only for a place with a kind: a place with no kind keeps its bare-name title.
  if (kind && location) out.push(`${name} - ${location} | Rate.vn`);
  if (kind && province && province !== location) {
    out.push(`${name} - ${province} | Rate.vn`);
  }
  out.push(`${name} | Rate.vn`, name);
  return out.filter((c, i) => out.indexOf(c) === i);
}

const PLACE_STARS_WORD: Readonly<Record<PlaceLocale, string>> = {
  vi: 'sao',
  en: 'stars',
  cs: 'hvězdiček',
};

/**
 * The meta and JSON-LD description of a place page: what it is and where,
 * its star rating when it has reviews, and the review promise. No price or
 * store wording, and the stored `Independent` brand is never printed
 * (DOS/Rate#2249).
 */
export function buildPlaceDescription(options: {
  readonly name: string;
  readonly categorySlug: string | null | undefined;
  readonly districtCode?: string | null;
  readonly provinceCode?: string | null;
  readonly ratingStars?: number | null;
  readonly ratingCount?: number | null;
  readonly locale?: string | null;
}): string {
  if (!isPlainRecord(options)) return '';
  const name = ownOptionalString(options, 'name');
  if (name === null) return '';
  const lang = resolvePlaceAdminLocale(ownOptionalString(options, 'locale'));
  const kind = formatPlaceKindLabel(
    ownOptionalString(options, 'categorySlug'),
    lang
  );
  const location = formatPlaceLocationDisplay(
    ownOptionalString(options, 'districtCode'),
    ownOptionalString(options, 'provinceCode'),
    lang
  );
  const rawRatingStars = ownOptionalFiniteNumber(options, 'ratingStars');
  const rawRatingCount = ownOptionalFiniteNumber(options, 'ratingCount');
  const stars =
    rawRatingStars !== null &&
    rawRatingStars > 0 &&
    rawRatingCount !== null &&
    rawRatingCount > 0
      ? formatScoreFixed(Math.min(5, rawRatingStars), 1)
      : null;
  const shownStars = stars && lang !== 'en' ? stars.replace('.', ',') : stars;
  const what =
    kind && location
      ? lang === 'vi'
        ? `${name}: ${kind} tại ${location}.`
        : lang === 'en'
          ? `${name}: ${kind} in ${location}.`
          : `${name}: ${kind}, ${location}.`
      : kind
        ? `${name}: ${kind}.`
        : `${name}.`;
  const second =
    lang === 'vi'
      ? shownStars
        ? `Đạt ${shownStars}/5 ${PLACE_STARS_WORD.vi} từ đánh giá thật, đã lọc đánh giá ảo, trên Rate.vn.`
        : 'Xem địa chỉ và thông tin chi tiết trên Rate.vn.'
      : lang === 'en'
        ? shownStars
          ? `Rated ${shownStars}/5 ${PLACE_STARS_WORD.en} from real reviews with fake ones filtered out, on Rate.vn.`
          : 'See the address and details on Rate.vn.'
        : shownStars
          ? `Hodnocení ${shownStars}/5 ${PLACE_STARS_WORD.cs} ze skutečných recenzí bez falešných, na Rate.vn.`
          : 'Podívejte se na adresu a podrobnosti na Rate.vn.';
  return `${what} ${second}`;
}

/** Drop trailing district, city and country parts of a street address. */
function stripAddressTail(
  address: string,
  tails: readonly (string | null)[]
): string {
  const norm = (v: string) =>
    stripVietnameseDiacritics(v)
      .toLowerCase()
      .replace(/\b(thanh pho|tp\.?|tinh|quan|huyen|thi xa|q\.?)\s+/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const drop = new Set(
    [...tails, 'Việt Nam', 'Vietnam', 'VN']
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .map(norm)
  );
  const parts = address.split(',').map((part) => part.trim());
  while (parts.length > 1 && drop.has(norm(parts[parts.length - 1]!))) {
    parts.pop();
  }
  return parts.join(', ');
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

export function resolvePlaceJsonLdType(
  categorySlug: string | null | undefined
): PlaceJsonLdType {
  switch (categorySlug) {
    case 'restaurants':
      return 'Restaurant';
    case 'cafes':
      return 'CafeOrCoffeeShop';
    case 'hotels':
      return 'Hotel';
    case 'homestays':
      return 'LodgingBusiness';
    case 'dental-clinics':
      return 'Dentist';
    case 'gyms-fitness':
      return 'ExerciseGym';
    case 'spas-aesthetics':
      return 'DaySpa';
    case 'english-centers':
      return 'EducationalOrganization';
    case 'hospitals-clinics':
      return 'Hospital';
    case 'schools':
      return 'School';
    case 'real-estate-projects':
      return 'Residence';
    default:
      return 'LocalBusiness';
  }
}

export type OrganizationJsonLdType =
  'Organization' | 'EducationalOrganization' | 'BankOrCreditUnion';

export type ItemRelationsJsonLdInput =
  ItemRelationsPayload | readonly ForwardItemRelation[] | null | undefined;

interface SchemaOrganizationRef {
  readonly '@type': 'Organization';
  readonly name: string;
  readonly url?: string;
}

interface SchemaPropertyValueRef {
  readonly '@type': 'PropertyValue';
  readonly propertyID: RelationTypeCode;
  readonly name: string;
  readonly value: string;
  readonly url?: string;
}

const DEFAULT_RATE_BASE_URL = 'https://rate.vn';
const MAX_JSONLD_RELATIONS = 6;
const SAFE_RELATION_TARGET_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

const LOCAL_BUSINESS_JSONLD_TYPES: ReadonlySet<string> = new Set([
  'LocalBusiness',
  'Restaurant',
  'CafeOrCoffeeShop',
  'Hotel',
  'LodgingBusiness',
  'Dentist',
  'ExerciseGym',
  'DaySpa',
]);

const ORGANIZATION_JSONLD_TYPES: ReadonlySet<string> = new Set([
  'Organization',
  'EducationalOrganization',
  'BankOrCreditUnion',
]);

const PLACE_JSONLD_TYPES: ReadonlySet<string> = new Set([
  ...LOCAL_BUSINESS_JSONLD_TYPES,
  'Residence',
  'Place',
  'ApartmentComplex',
]);

const RELATION_DEFAULT_TARGET_CATEGORIES: Readonly<
  Partial<Record<RelationTypeCode, string>>
> = {
  part_of_chain: 'chains',
  developed_by: 'real-estate-developers',
  built_by: 'real-estate-contractors',
  managed_by: 'property-management',
};

/**
 * Serializes JSON-LD safely for inline `<script type="application/ld+json">`,
 * escaping HTML tag delimiters, ampersands, and Unicode line separators to prevent XSS.
 */
export function serializeSafeJsonLd(value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return 'null';
  }
  return (serialized ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function resolveSafeBaseUrl(baseUrl?: string | null): string {
  const safe = sanitizePlaceWebsiteUrl(baseUrl);
  if (!safe) return DEFAULT_RATE_BASE_URL;
  return trimTrailingChars(safe, '/');
}

function sanitizeRelationTargetSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (
    !SAFE_RELATION_TARGET_SLUG_RE.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.') ||
    UNSAFE_KEYS.has(cleaned.toLowerCase())
  ) {
    return null;
  }
  return cleaned;
}

function fallbackRelationTargetCategory(
  relationType: RelationTypeCode,
  sourceCategorySlug?: string | null
): string | undefined {
  if (relationType === 'provided_by') {
    const cleanSource =
      typeof sourceCategorySlug === 'string'
        ? sourceCategorySlug.replace(CONTROL_CHARS_RE, '').trim().toLowerCase()
        : '';
    return cleanSource === 'internet-telecom'
      ? 'telecom-providers'
      : 'hosting-providers';
  }
  return Object.hasOwn(RELATION_DEFAULT_TARGET_CATEGORIES, relationType)
    ? RELATION_DEFAULT_TARGET_CATEGORIES[relationType]
    : undefined;
}

function buildRelationTargetUrl(
  rel: Record<string, unknown>,
  item: Record<string, unknown>,
  cleanBaseUrl: string,
  sourceCategorySlug?: string | null
): string | null {
  const safeSlug = sanitizeRelationTargetSlug(safeGetOwn(item, 'slug'));
  if (!safeSlug) return null;
  const rawCategoryField = ownOptionalString(item, 'category_slug');
  const rawCategory = rawCategoryField
    ? rawCategoryField.replace(CONTROL_CHARS_RE, '').trim().toLowerCase()
    : '';
  const relationType = ownOptionalString(
    rel,
    'relation_type'
  ) as RelationTypeCode | null;
  const targetCategory = isCanonicalCategorySlug(rawCategory)
    ? rawCategory
    : relationType
      ? fallbackRelationTargetCategory(relationType, sourceCategorySlug)
      : undefined;
  if (!targetCategory) return null;
  return sanitizePlaceWebsiteUrl(
    `${cleanBaseUrl}/${targetCategory}/${encodeURIComponent(safeSlug)}`
  );
}

function extractForwardRelations(
  input: ItemRelationsJsonLdInput
): readonly unknown[] {
  if (!input) return [];
  if (safeIsArray(input)) return input;
  if (!isPlainRecord(input)) return [];
  const forward = safeGetOwn(input, 'forward');
  return safeIsArray(forward) ? forward : [];
}

function toSingleOrArray<T>(items: readonly T[]): T | T[] | undefined {
  if (items.length === 0) return undefined;
  return items.length === 1 ? items[0] : [...items];
}

function cloneOrgRefs(
  refs: readonly SchemaOrganizationRef[]
): SchemaOrganizationRef[] {
  const cloned: SchemaOrganizationRef[] = [];
  for (const ref of refs) {
    if (!isPlainRecord(ref)) continue;
    const type = safeGetOwn(ref, '@type');
    const name = ownOptionalString(ref, 'name');
    const url = ownOptionalString(ref, 'url');
    if (type !== 'Organization' || name === null) continue;
    appendItem(cloned, {
      '@type': 'Organization',
      name,
      ...(url !== null ? { url } : {}),
    });
  }
  return cloned;
}

function buildPlaceAggregateRating(
  rawRatingValue?: number | null,
  rawRatingCount?: number | null
): Record<string, unknown> | null {
  const ratingCount =
    typeof rawRatingCount === 'number' &&
    Number.isFinite(rawRatingCount) &&
    rawRatingCount > 0
      ? Math.round(rawRatingCount)
      : 0;
  const ratingValue =
    typeof rawRatingValue === 'number' &&
    Number.isFinite(rawRatingValue) &&
    rawRatingValue > 0
      ? Number(formatScoreFixed(rawRatingValue, 1))
      : 0;
  if (ratingCount <= 0 || ratingValue <= 0) return null;
  return {
    '@type': 'AggregateRating',
    ratingValue,
    ratingCount,
    bestRating: 5,
    worstRating: 1,
  };
}

function normalizeSelfUrlForComparison(rawUrl?: string | null): string | null {
  const safe = sanitizePlaceWebsiteUrl(rawUrl);
  if (!safe) return null;
  return trimTrailingChars(safe, '/').toLowerCase();
}

function extractTrailingSlugFromUrl(
  normalizedUrl: string | null
): string | null {
  if (!normalizedUrl) return null;
  try {
    const pathname = trimTrailingChars(new URL(normalizedUrl).pathname, '/');
    const segment = pathname.split('/').pop();
    if (!segment) return null;
    return (
      sanitizeRelationTargetSlug(decodeURIComponent(segment))?.toLowerCase() ??
      null
    );
  } catch {
    return null;
  }
}

/**
 * Builds Schema.org-valid relation properties from `itemRelations` for a given
 * `@type` node (`LocalBusiness`, `Organization`, `BankOrCreditUnion`,
 * `EducationalOrganization`, `Residence`, `Service`, `Product`, `ProductGroup`).
 * Invalid property placements (e.g. `branchOf` on `Organization`, or `brand`/
 * `parentOrganization` on `Residence`) are never emitted, self-references are
 * excluded, and outputs are deduplicated per emitted property and bounded for
 * SSR HTML budgets.
 */
export function buildItemRelationStructuredDataLinks(options: {
  readonly schemaType: string;
  readonly itemRelations?: ItemRelationsJsonLdInput;
  readonly baseUrl?: string | null;
  readonly selfUrl?: string | null;
  readonly selfSlug?: string | null;
  readonly sourceCategorySlug?: string | null;
}): Record<string, unknown> {
  if (!isPlainRecord(options)) return {};
  const rawItemRelations = safeGetOwn(
    options,
    'itemRelations'
  ) as ItemRelationsJsonLdInput;
  const forward = extractForwardRelations(rawItemRelations);
  if (safeArrayLength(forward) === 0) return {};

  const schemaType = sanitizePlaceText(safeGetOwn(options, 'schemaType'), 64);
  if (!schemaType) return {};

  const sourceCategorySlug = ownOptionalString(options, 'sourceCategorySlug');
  const cleanBaseUrl = resolveSafeBaseUrl(
    ownOptionalString(options, 'baseUrl')
  );
  const normalizedSelfUrl = normalizeSelfUrlForComparison(
    ownOptionalString(options, 'selfUrl')
  );
  const normalizedSelfSlug =
    sanitizeRelationTargetSlug(
      safeGetOwn(options, 'selfSlug')
    )?.toLowerCase() ?? extractTrailingSlugFromUrl(normalizedSelfUrl);

  const isLocalBusiness = LOCAL_BUSINESS_JSONLD_TYPES.has(schemaType);
  const isOrganizationType = ORGANIZATION_JSONLD_TYPES.has(schemaType);
  const isPlaceType = PLACE_JSONLD_TYPES.has(schemaType);
  const isServiceType = schemaType === 'Service';
  const isProductType =
    schemaType === 'Product' || schemaType === 'ProductGroup';

  const chainOrgRefs: SchemaOrganizationRef[] = [];
  const providerOrgRefs: SchemaOrganizationRef[] = [];
  const manufacturerOrgRefs: SchemaOrganizationRef[] = [];
  const placeProperties: SchemaPropertyValueRef[] = [];

  const seenChainTargets = new Set<string>();
  const seenProviderTargets = new Set<string>();
  const seenManufacturerTargets = new Set<string>();
  const seenPlaceProperties = new Set<string>();
  let totalAccepted = 0;

  forEachOwnArrayItem(forward, (rel) => {
    if (totalAccepted >= MAX_JSONLD_RELATIONS) return false;
    if (!isPlainRecord(rel)) return;
    const rawItem = safeGetOwn(rel, 'item');
    if (!isPlainRecord(rawItem)) return;
    const targetName = sanitizePlaceText(safeGetOwn(rawItem, 'name'), 200);
    if (!targetName) return;
    const rawRelationType = ownOptionalString(rel, 'relation_type');
    if (!rawRelationType) return;
    const relationType = rawRelationType as RelationTypeCode;

    const targetSlug =
      sanitizeRelationTargetSlug(safeGetOwn(rawItem, 'slug')) ?? '';
    const targetUrl = buildRelationTargetUrl(
      rel,
      rawItem,
      cleanBaseUrl,
      sourceCategorySlug
    );
    const normalizedTargetUrl = targetUrl
      ? trimTrailingChars(targetUrl, '/').toLowerCase()
      : null;

    if (
      (normalizedSelfUrl &&
        normalizedTargetUrl &&
        normalizedTargetUrl === normalizedSelfUrl) ||
      (!normalizedTargetUrl &&
        normalizedSelfSlug &&
        targetSlug &&
        targetSlug.toLowerCase() === normalizedSelfSlug)
    ) {
      return;
    }

    const targetIdentityKey = normalizedTargetUrl
      ? `url:${normalizedTargetUrl}`
      : targetSlug
        ? `slug:${targetSlug.toLowerCase()}`
        : `name:${targetName.toLowerCase()}`;

    const orgRef: SchemaOrganizationRef = {
      '@type': 'Organization',
      name: targetName,
      ...(targetUrl ? { url: targetUrl } : {}),
    };

    if (relationType === 'part_of_chain') {
      if (!isLocalBusiness && !isOrganizationType) return;
      if (seenChainTargets.has(targetIdentityKey)) return;
      seenChainTargets.add(targetIdentityKey);
      totalAccepted += 1;
      appendItem(chainOrgRefs, orgRef);
      return;
    }

    if (
      relationType === 'developed_by' ||
      relationType === 'built_by' ||
      relationType === 'managed_by'
    ) {
      if (isPlaceType) {
        const propertyDedupKey = `${relationType}:${targetIdentityKey}`;
        if (seenPlaceProperties.has(propertyDedupKey)) return;
        const def = getRelationTypeDefinition(relationType);
        const rawForwardLabel = isPlainRecord(def)
          ? safeGetOwn(def, 'forwardLabel')
          : undefined;
        const propName =
          sanitizePlaceText(
            isPlainRecord(rawForwardLabel)
              ? safeGetOwn(rawForwardLabel, 'en')
              : undefined,
            80
          ) ??
          sanitizePlaceText(safeGetOwn(rel, 'forward_label_en'), 80) ??
          relationType;
        seenPlaceProperties.add(propertyDedupKey);
        totalAccepted += 1;
        appendItem(placeProperties, {
          '@type': 'PropertyValue',
          propertyID: relationType,
          name: propName,
          value: targetName,
          ...(targetUrl ? { url: targetUrl } : {}),
        });
      } else if (isServiceType) {
        if (seenProviderTargets.has(targetIdentityKey)) return;
        seenProviderTargets.add(targetIdentityKey);
        totalAccepted += 1;
        appendItem(providerOrgRefs, orgRef);
      } else if (
        isProductType &&
        (relationType === 'developed_by' || relationType === 'built_by')
      ) {
        if (seenManufacturerTargets.has(targetIdentityKey)) return;
        seenManufacturerTargets.add(targetIdentityKey);
        totalAccepted += 1;
        appendItem(manufacturerOrgRefs, orgRef);
      }
      return;
    }

    if (relationType === 'issued_by' || relationType === 'provided_by') {
      if (!isServiceType) return;
      if (seenProviderTargets.has(targetIdentityKey)) return;
      seenProviderTargets.add(targetIdentityKey);
      totalAccepted += 1;
      appendItem(providerOrgRefs, orgRef);
      return;
    }

    if (relationType === 'made_by') {
      if (!isProductType) return;
      if (seenManufacturerTargets.has(targetIdentityKey)) return;
      seenManufacturerTargets.add(targetIdentityKey);
      totalAccepted += 1;
      appendItem(manufacturerOrgRefs, orgRef);
    }
  });

  const out: Record<string, unknown> = {};
  if (chainOrgRefs.length > 0) {
    if (isLocalBusiness) {
      out.branchOf = toSingleOrArray(cloneOrgRefs(chainOrgRefs));
      out.parentOrganization = toSingleOrArray(cloneOrgRefs(chainOrgRefs));
    } else if (isOrganizationType) {
      out.parentOrganization = toSingleOrArray(cloneOrgRefs(chainOrgRefs));
    }
  }
  if (placeProperties.length > 0 && isPlaceType) {
    out.additionalProperty = placeProperties;
  }
  if (providerOrgRefs.length > 0 && isServiceType) {
    out.provider = toSingleOrArray(cloneOrgRefs(providerOrgRefs));
  }
  if (manufacturerOrgRefs.length > 0 && isProductType) {
    out.manufacturer = toSingleOrArray(cloneOrgRefs(manufacturerOrgRefs));
  }
  return out;
}

/**
 * Merges Schema.org-valid `itemRelations` links onto an existing JSON-LD node
 * (`Service`, `Product`, `ProductGroup`, `Place`, `Organization`) without
 * mutating the input node.
 */
export function applyItemRelationsToStructuredDataNode(
  node: Record<string, unknown>,
  itemRelations?: ItemRelationsJsonLdInput,
  baseUrl?: string | null,
  selfUrl?: string | null,
  sourceCategorySlug?: string | null
): Record<string, unknown> {
  if (!isPlainRecord(node)) return {};
  const schemaType = ownOptionalString(node, '@type') ?? '';
  if (!schemaType) {
    return Object.getPrototypeOf(node) === null
      ? cloneOwnProperties(node)
      : node;
  }
  const resolvedSelfUrl = selfUrl ?? ownOptionalString(node, 'url');
  const links = buildItemRelationStructuredDataLinks({
    schemaType,
    itemRelations,
    baseUrl,
    selfUrl: resolvedSelfUrl,
    sourceCategorySlug,
  });
  if (Object.keys(links).length === 0) {
    return Object.getPrototypeOf(node) === null
      ? cloneOwnProperties(node)
      : node;
  }
  return {
    ...cloneOwnProperties(node),
    ...cloneOwnProperties(links),
  };
}

export function buildOrganizationStructuredData(params: {
  readonly name: string;
  readonly canonicalUrl: string;
  readonly schemaType?: OrganizationJsonLdType;
  readonly imageUrl?: string | null;
  readonly description?: string | null;
  readonly officialWebsite?: string | null;
  readonly telephone?: string | null;
  readonly foundingYear?: number | null;
  readonly headquarters?: string | null;
  readonly ratingValue?: number | null;
  readonly ratingCount?: number | null;
  readonly itemRelations?: ItemRelationsJsonLdInput;
  readonly baseUrl?: string | null;
  readonly positiveNotes?: ProductNotesItemList | null;
  readonly negativeNotes?: ProductNotesItemList | null;
  readonly review?: readonly VerifiedReviewJsonLdNode[] | null;
}): Record<string, unknown> {
  if (!isPlainRecord(params)) return {};
  const rawName = ownOptionalString(params, 'name');
  const canonicalUrl = ownOptionalString(params, 'canonicalUrl');
  if (rawName === null || canonicalUrl === null) return {};
  const rawSchemaType = ownOptionalString(params, 'schemaType');
  const schemaType: OrganizationJsonLdType =
    rawSchemaType && ORGANIZATION_JSONLD_TYPES.has(rawSchemaType)
      ? (rawSchemaType as OrganizationJsonLdType)
      : 'Organization';
  const cleanName = sanitizePlaceText(rawName, 300) ?? rawName;
  const imageUrl = ownOptionalString(params, 'imageUrl');
  const cleanDescription = sanitizePlaceText(
    safeGetOwn(params, 'description'),
    1000
  );
  const safeWebsite = sanitizePlaceWebsiteUrl(
    safeGetOwn(params, 'officialWebsite')
  );
  const rawTelephone = safeGetOwn(params, 'telephone');
  const safePhone = rawTelephone ? sanitizePlacePhone(rawTelephone) : null;
  const cleanHq = sanitizePlaceText(safeGetOwn(params, 'headquarters'), 200);
  const rawFoundingYear = ownOptionalFiniteNumber(params, 'foundingYear');
  const foundingYear =
    rawFoundingYear !== null &&
    Number.isInteger(rawFoundingYear) &&
    rawFoundingYear >= 1800 &&
    rawFoundingYear <= 2100
      ? String(rawFoundingYear)
      : null;
  const aggregateRating = buildPlaceAggregateRating(
    ownOptionalFiniteNumber(params, 'ratingValue'),
    ownOptionalFiniteNumber(params, 'ratingCount')
  );
  const positiveNotes = sanitizeProductNotesItemList(
    safeGetOwn(params, 'positiveNotes')
  );
  const negativeNotes = sanitizeProductNotesItemList(
    safeGetOwn(params, 'negativeNotes')
  );
  const verifiedReviews = sanitizeVerifiedReviewJsonLdNodes(
    safeGetOwn(params, 'review'),
    3
  );
  const relationLinks = buildItemRelationStructuredDataLinks({
    schemaType,
    itemRelations: safeGetOwn(
      params,
      'itemRelations'
    ) as ItemRelationsJsonLdInput,
    baseUrl: ownOptionalString(params, 'baseUrl'),
    selfUrl: canonicalUrl,
  });

  return {
    '@type': schemaType,
    name: cleanName,
    url: canonicalUrl,
    ...(imageUrl ? { logo: imageUrl } : {}),
    ...(cleanDescription ? { description: cleanDescription } : {}),
    ...(foundingYear ? { foundingDate: foundingYear } : {}),
    ...(cleanHq
      ? {
          address: {
            '@type': 'PostalAddress',
            // A free-text headquarters line is a street address; it is not
            // a locality (DOS/Rate#2250).
            streetAddress: cleanHq,
            addressCountry: 'VN',
          },
        }
      : {}),
    ...(safePhone ? { telephone: safePhone.display } : {}),
    ...(safeWebsite ? { sameAs: safeWebsite } : {}),
    ...(aggregateRating ? { aggregateRating } : {}),
    ...(positiveNotes ? { positiveNotes } : {}),
    ...(negativeNotes ? { negativeNotes } : {}),
    ...(verifiedReviews.length > 0 ? { review: verifiedReviews } : {}),
    ...relationLinks,
  };
}

export function buildPlaceStructuredData(params: {
  readonly name: string;
  readonly categorySlug: string;
  readonly canonicalUrl: string;
  readonly imageUrl?: string | null;
  readonly description?: string | null;
  readonly placeDetail?: PlaceDetail | null;
  readonly ratingValue?: number | null;
  readonly ratingCount?: number | null;
  readonly itemRelations?: ItemRelationsJsonLdInput;
  readonly baseUrl?: string | null;
  readonly positiveNotes?: ProductNotesItemList | null;
  readonly negativeNotes?: ProductNotesItemList | null;
  readonly review?: readonly VerifiedReviewJsonLdNode[] | null;
}): Record<string, unknown> {
  if (!isPlainRecord(params)) return {};
  const rawName = ownOptionalString(params, 'name');
  const canonicalUrl = ownOptionalString(params, 'canonicalUrl');
  if (rawName === null || canonicalUrl === null) return {};
  const categorySlug = ownOptionalString(params, 'categorySlug') ?? '';
  const imageUrl = ownOptionalString(params, 'imageUrl');
  const rawDetail = safeGetOwn(params, 'placeDetail');
  const detail = isPlainRecord(rawDetail) ? rawDetail : null;
  const schemaType = resolvePlaceJsonLdType(categorySlug);
  const cleanName = sanitizePlaceText(rawName, 300) ?? rawName;
  const cleanDescription = sanitizePlaceText(
    safeGetOwn(params, 'description'),
    1000
  );
  // The names the page shows, not the importer codes (DOS/Rate#2250).
  // Structured data stays in Vietnamese, the canonical language of the page.
  const cleanDistrict = formatVietnamDistrictLabel(
    detail ? ownOptionalString(detail, 'district_code') : null,
    'vi'
  );
  const cleanProvince = formatVietnamProvinceLabel(
    detail ? ownOptionalString(detail, 'province_code') : null,
    'vi'
  );
  const rawAddress = sanitizePlaceText(
    detail ? safeGetOwn(detail, 'address') : null,
    400
  );
  const cleanAddress = rawAddress
    ? stripAddressTail(rawAddress, [cleanDistrict, cleanProvince])
    : null;
  const coords = detail
    ? sanitizePlaceCoordinates(
        safeGetOwn(detail, 'geo_lat'),
        safeGetOwn(detail, 'geo_lng')
      )
    : null;
  const safePhone = detail
    ? sanitizePlacePhone(safeGetOwn(detail, 'phone'))
    : null;
  const safeWebsite = detail
    ? sanitizePlaceWebsiteUrl(safeGetOwn(detail, 'website'))
    : null;
  const safeTier = detail
    ? sanitizePlacePriceTier(safeGetOwn(detail, 'price_tier'))
    : null;
  const cleanCuisine = sanitizePlaceText(
    detail ? safeGetOwn(detail, 'cuisine') : null,
    160
  );
  const cleanOpeningHours = detail
    ? sanitizePlaceText(safeGetOwn(detail, 'opening_hours'), 200)
    : null;
  const aggregateRating = buildPlaceAggregateRating(
    ownOptionalFiniteNumber(params, 'ratingValue'),
    ownOptionalFiniteNumber(params, 'ratingCount')
  );
  const positiveNotes = sanitizeProductNotesItemList(
    safeGetOwn(params, 'positiveNotes')
  );
  const negativeNotes = sanitizeProductNotesItemList(
    safeGetOwn(params, 'negativeNotes')
  );
  const verifiedReviews = sanitizeVerifiedReviewJsonLdNodes(
    safeGetOwn(params, 'review'),
    3
  );
  const relationLinks = buildItemRelationStructuredDataLinks({
    schemaType,
    itemRelations: safeGetOwn(
      params,
      'itemRelations'
    ) as ItemRelationsJsonLdInput,
    baseUrl: ownOptionalString(params, 'baseUrl'),
    selfUrl: canonicalUrl,
    sourceCategorySlug: categorySlug,
  });

  return {
    '@type': schemaType,
    name: cleanName,
    url: canonicalUrl,
    ...(imageUrl ? { image: imageUrl } : {}),
    ...(cleanDescription ? { description: cleanDescription } : {}),
    ...(cleanAddress || cleanProvince || cleanDistrict
      ? {
          address: {
            '@type': 'PostalAddress',
            ...(cleanAddress ? { streetAddress: cleanAddress } : {}),
            ...(cleanDistrict ? { addressLocality: cleanDistrict } : {}),
            ...(cleanProvince ? { addressRegion: cleanProvince } : {}),
            addressCountry: 'VN',
          },
        }
      : {}),
    ...(coords
      ? {
          geo: {
            '@type': 'GeoCoordinates',
            latitude: coords.lat,
            longitude: coords.lng,
          },
        }
      : {}),
    ...(safePhone ? { telephone: safePhone.display } : {}),
    ...(cleanOpeningHours && LOCAL_BUSINESS_JSONLD_TYPES.has(schemaType)
      ? { openingHours: cleanOpeningHours }
      : {}),
    ...(safeTier ? { priceRange: safeTier } : {}),
    ...(categorySlug === 'restaurants' && cleanCuisine
      ? { servesCuisine: cleanCuisine }
      : {}),
    ...(safeWebsite ? { sameAs: safeWebsite } : {}),
    ...(aggregateRating ? { aggregateRating } : {}),
    ...(positiveNotes ? { positiveNotes } : {}),
    ...(negativeNotes ? { negativeNotes } : {}),
    ...(verifiedReviews.length > 0 ? { review: verifiedReviews } : {}),
    ...relationLinks,
  };
}

export interface PlaceDisplayFacts {
  readonly locationBadge: string | null;
  readonly cleanAddress: string | null;
  readonly cleanCuisine: string | null;
  readonly cleanOpeningHours: string | null;
  readonly safePhone: SanitizedPlacePhone | null;
  readonly safeWebsite: string | null;
  readonly coords: SanitizedPlaceCoordinates | null;
  readonly safeTier: PlacePriceTier | null;
  readonly safeStarRating: number | null;
  readonly formattedPriceRange: string | null;
  readonly safeWebsiteHost: string | null;
  readonly hasPlaceFacts: boolean;
}

export function extractPlaceDisplayFacts(options: {
  readonly placeDetail: PlaceDetail | null;
  readonly branches: readonly PlaceBranchSibling[];
  readonly categorySlug: string;
  readonly locale?: string | null;
  readonly fallbackPriceMin?: number | null;
  readonly fallbackPriceMax?: number | null;
}): PlaceDisplayFacts {
  if (!isPlainRecord(options)) {
    return {
      locationBadge: null,
      cleanAddress: null,
      cleanCuisine: null,
      cleanOpeningHours: null,
      safePhone: null,
      safeWebsite: null,
      coords: null,
      safeTier: null,
      safeStarRating: null,
      formattedPriceRange: null,
      safeWebsiteHost: null,
      hasPlaceFacts: false,
    };
  }
  const rawPlaceDetail = safeGetOwn(options, 'placeDetail');
  const placeDetail = isPlainRecord(rawPlaceDetail) ? rawPlaceDetail : null;
  const rawBranches = safeGetOwn(options, 'branches');
  let hasBranch = false;
  forEachOwnArrayItem(rawBranches, (b) => {
    if (isPlainRecord(b)) {
      hasBranch = true;
      return false;
    }
  });
  const categorySlug = ownOptionalString(options, 'categorySlug') ?? '';
  const locale = ownOptionalString(options, 'locale');

  const locationBadge = placeDetail
    ? formatPlaceLocationBadge(
        ownOptionalString(placeDetail, 'district_code'),
        ownOptionalString(placeDetail, 'province_code'),
        locale
      )
    : null;
  const cleanAddress = sanitizePlaceText(
    placeDetail ? safeGetOwn(placeDetail, 'address') : null,
    400
  );
  const cleanCuisine = sanitizePlaceText(
    placeDetail ? safeGetOwn(placeDetail, 'cuisine') : null,
    160
  );
  const cleanOpeningHours = sanitizePlaceText(
    placeDetail ? safeGetOwn(placeDetail, 'opening_hours') : null,
    400
  );
  const safePhone = placeDetail
    ? sanitizePlacePhone(safeGetOwn(placeDetail, 'phone'))
    : null;
  const safeWebsite = placeDetail
    ? sanitizePlaceWebsiteUrl(safeGetOwn(placeDetail, 'website'))
    : null;
  const coords = placeDetail
    ? sanitizePlaceCoordinates(
        safeGetOwn(placeDetail, 'geo_lat'),
        safeGetOwn(placeDetail, 'geo_lng')
      )
    : null;
  const safeTier = placeDetail
    ? sanitizePlacePriceTier(safeGetOwn(placeDetail, 'price_tier'))
    : null;
  const rawStarRating = placeDetail
    ? ownOptionalFiniteNumber(placeDetail, 'star_rating')
    : null;
  const safeStarRating =
    rawStarRating !== null && rawStarRating >= 1 && rawStarRating <= 5
      ? rawStarRating
      : null;

  const formattedPriceRange = formatPlaceReferencePriceRange({
    priceMin:
      (placeDetail
        ? ownOptionalFiniteNumber(placeDetail, 'price_min')
        : null) ?? ownOptionalFiniteNumber(options, 'fallbackPriceMin'),
    priceMax:
      (placeDetail
        ? ownOptionalFiniteNumber(placeDetail, 'price_max')
        : null) ?? ownOptionalFiniteNumber(options, 'fallbackPriceMax'),
    categorySlug,
    priceUnit: placeDetail
      ? ownOptionalString(placeDetail, 'price_unit')
      : null,
    locale,
  });

  const safeWebsiteHost = safeWebsite
    ? (() => {
        try {
          return new URL(safeWebsite).hostname.replace(/^www\./, '');
        } catch {
          return safeWebsite;
        }
      })()
    : null;

  const hasPlaceFacts = Boolean(
    locationBadge ||
    cleanAddress ||
    cleanCuisine ||
    cleanOpeningHours ||
    safePhone ||
    safeWebsite ||
    coords ||
    safeTier ||
    safeStarRating !== null ||
    formattedPriceRange ||
    hasBranch
  );

  return {
    locationBadge,
    cleanAddress,
    cleanCuisine,
    cleanOpeningHours,
    safePhone,
    safeWebsite,
    coords,
    safeTier,
    safeStarRating,
    formattedPriceRange,
    safeWebsiteHost,
    hasPlaceFacts,
  };
}

export interface CardPricePairResult {
  readonly minPrice: number;
  readonly maxPrice: number;
  readonly fromPlace: boolean;
}

/**
 * Picks both displayed card endpoints from one source so a master min_price
 * is never paired with a place summary max_price (or vice versa), while
 * preserving place reference pricing when master min_price is zero.
 */
export function resolveCardPricePair(options: {
  readonly masterMinPrice: number | null | undefined;
  readonly masterMaxPrice: number | null | undefined;
  readonly placeSummary?: {
    readonly price_min: number | null;
    readonly price_max: number | null;
  } | null;
}): CardPricePairResult {
  if (!isPlainRecord(options)) {
    return {
      minPrice: 0,
      maxPrice: 0,
      fromPlace: false,
    };
  }
  const rawMMin = ownOptionalFiniteNumber(options, 'masterMinPrice') ?? 0;
  const rawMMax = ownOptionalFiniteNumber(options, 'masterMaxPrice') ?? 0;
  const mMin = rawMMin > 0 ? rawMMin : 0;
  const mMax = rawMMax > 0 ? rawMMax : 0;

  const rawPlaceSummary = safeGetOwn(options, 'placeSummary');
  const placeSummary = isPlainRecord(rawPlaceSummary) ? rawPlaceSummary : null;
  const rawPMin = placeSummary
    ? (ownOptionalFiniteNumber(placeSummary, 'price_min') ?? 0)
    : 0;
  const rawPMax = placeSummary
    ? (ownOptionalFiniteNumber(placeSummary, 'price_max') ?? 0)
    : 0;
  const pMin = rawPMin > 0 ? rawPMin : 0;
  const pMax = rawPMax > 0 ? rawPMax : 0;
  const hasPlacePricing = pMin > 0 || pMax > 0;

  if (mMin > 0 && (mMax > 0 || !hasPlacePricing)) {
    return {
      minPrice: mMin,
      maxPrice: mMax,
      fromPlace: false,
    };
  }
  if (hasPlacePricing) {
    return {
      minPrice: pMin,
      maxPrice: pMax,
      fromPlace: true,
    };
  }
  return {
    minPrice: 0,
    maxPrice: mMax,
    fromPlace: false,
  };
}

/** The slice of a master's Item link that a branch href needs. */
export interface BranchItemLink {
  readonly item: { readonly slug: string };
  readonly variants: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly variant_key: string | null;
  }>;
}

/**
 * Points each branch link at the branch's Item (`/{category}/{item-slug}`,
 * plus `?v=` for a multi-variant Item) instead of its master slug, which the
 * site answers with a permanent redirect (DOS/Rate#2380). A branch without an
 * Item link keeps its href.
 */
export function canonicalizeBranchSiblingHrefs<T extends PlaceBranchSibling>(
  siblings: readonly T[],
  links: ReadonlyMap<string, BranchItemLink>
): T[] {
  if (!safeIsArray(siblings)) return [];
  const hasMapLinks = links instanceof Map;
  const out: T[] = [];
  forEachOwnArrayItem(siblings, (branchRecord) => {
    if (!isPlainRecord(branchRecord)) return;
    const branch = branchRecord as unknown as T;
    if (!hasMapLinks) {
      appendItem(out, branch);
      return;
    }
    const masterId = ownOptionalString(branchRecord, 'master_id');
    const branchHref = ownOptionalString(branchRecord, 'href');
    const branchSlug = ownOptionalString(branchRecord, 'slug');
    if (!masterId || branchHref === null || !branchSlug) {
      appendItem(out, branch);
      return;
    }
    let link: unknown;
    try {
      link = links.get(masterId);
    } catch {
      appendItem(out, branch);
      return;
    }
    // The category comes from the branch href's first segment
    // (`/{category}/{slug}`). An href of any other shape (no leading slash,
    // a single segment) gives no category, so the branch keeps its href.
    const category = /^\/([^/?#]+)\//.exec(branchHref)?.[1] ?? null;
    if (!isPlainRecord(link) || !category) {
      appendItem(out, branch);
      return;
    }
    const rawLinkItem = safeGetOwn(link, 'item');
    const itemSlug = isPlainRecord(rawLinkItem)
      ? ownOptionalString(rawLinkItem, 'slug')
      : null;
    const rawVariants = safeGetOwn(link, 'variants');
    if (!itemSlug || !safeIsArray(rawVariants)) {
      appendItem(out, branch);
      return;
    }
    const validVariants: Record<string, unknown>[] = [];
    forEachOwnArrayItem(rawVariants, (v) => {
      if (isPlainRecord(v)) appendItem(validVariants, v);
    });
    const matchedVariant =
      validVariants.find((v) => ownOptionalString(v, 'id') === masterId) ??
      validVariants.find((v) => ownOptionalString(v, 'slug') === branchSlug) ??
      null;
    const target = resolveCanonicalItemTarget({
      slug: branchSlug,
      categorySlug: category,
      itemSlug,
      variantKey: matchedVariant
        ? ownOptionalString(matchedVariant, 'variant_key')
        : null,
      variantCount: validVariants.length,
    });
    if (target.href === branchHref) {
      appendItem(out, branch);
    } else {
      const next = cloneOwnProperties(branchRecord);
      setOwnProperty(next, 'href', target.href);
      appendItem(out, next as unknown as T);
    }
  });
  return out;
}
