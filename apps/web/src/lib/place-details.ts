import { HttpUrlSchema } from '@repo/shared-data';
import { formatHref } from './navigation';
import { formatListingPrice, type PlacePriceUnit } from './locale-format';
import { formatScoreFixed } from './rating-display';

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

export const PLACE_BRANCH_GROUP_KEY_RE = /^[a-z0-9_-]{1,128}$/;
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

export function sanitizePlaceText(
  value: unknown,
  maxLength = 300
): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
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
      bareHost === '::1' ||
      bareHost.endsWith('.local')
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
  const latText = lat.toFixed(6);
  const lngText = lng.toFixed(6);
  return {
    lat,
    lng,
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

export const VIETNAM_PROVINCE_LABELS: Readonly<Record<string, string>> = {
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

export const VIETNAM_DISTRICT_LABELS: Readonly<Record<string, string>> = {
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

export function formatVietnamProvinceLabel(
  provinceCode?: string | null,
  locale?: string | null
): string | null {
  const clean = sanitizePlaceAdminCode(provinceCode);
  if (!clean) return null;
  const lang = resolvePlaceAdminLocale(locale);
  const viLabel = Object.hasOwn(VIETNAM_PROVINCE_LABELS, clean)
    ? VIETNAM_PROVINCE_LABELS[clean]!
    : humanizeAdminCode(clean);
  if (lang === 'vi') return viLabel;
  if (Object.hasOwn(VIETNAM_PROVINCE_EN_OVERRIDES, clean)) {
    const override = VIETNAM_PROVINCE_EN_OVERRIDES[clean]!;
    if (lang === 'cs' && clean === 'ha-noi') return 'Hanoj';
    return override;
  }
  return stripVietnameseDiacritics(viLabel);
}

export function formatVietnamDistrictLabel(
  districtCode?: string | null,
  locale?: string | null
): string | null {
  const clean = sanitizePlaceAdminCode(districtCode);
  if (!clean) return null;
  const lang = resolvePlaceAdminLocale(locale);
  const quanMatch = /^quan-(\d{1,2})$/.exec(clean);
  if (quanMatch) {
    return lang === 'vi'
      ? `Quận ${quanMatch[1]}`
      : lang === 'cs'
        ? `Obvod ${quanMatch[1]}`
        : `District ${quanMatch[1]}`;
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
  return lang === 'vi' ? viLabel : stripVietnameseDiacritics(viLabel);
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
  provinceCode?: string | null
): string | null {
  const cleanDistrict = sanitizePlaceAdminCode(districtCode);
  const cleanProvince = sanitizePlaceAdminCode(provinceCode);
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
  const min =
    typeof options.priceMin === 'number' &&
    Number.isFinite(options.priceMin) &&
    options.priceMin > 0
      ? Math.round(options.priceMin)
      : null;
  const max =
    typeof options.priceMax === 'number' &&
    Number.isFinite(options.priceMax) &&
    options.priceMax > 0
      ? Math.round(options.priceMax)
      : null;
  const unit = sanitizePlacePriceUnit(options.priceUnit);
  if (min !== null && max !== null && max > min) {
    const minStr = formatListingPrice(min, 'VND', options.locale, {
      categorySlug: options.categorySlug,
      priceUnit: unit,
      includeUnitSuffix: false,
    });
    const maxStr = formatListingPrice(max, 'VND', options.locale, {
      categorySlug: options.categorySlug,
      priceUnit: unit,
    });
    return `${minStr} - ${maxStr}`;
  }
  const single = min ?? max;
  if (single === null) return null;
  return formatListingPrice(single, 'VND', options.locale, {
    categorySlug: options.categorySlug,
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
    case 'real-estate-projects':
      return 'Residence';
    default:
      return 'LocalBusiness';
  }
}

export function buildOrganizationStructuredData(params: {
  readonly name: string;
  readonly canonicalUrl: string;
  readonly schemaType?: 'Organization' | 'BankOrCreditUnion';
  readonly imageUrl?: string | null;
  readonly description?: string | null;
  readonly officialWebsite?: string | null;
  readonly telephone?: string | null;
  readonly foundingYear?: number | null;
  readonly headquarters?: string | null;
  readonly ratingValue?: number | null;
  readonly ratingCount?: number | null;
}): Record<string, unknown> {
  const safeWebsite = sanitizePlaceWebsiteUrl(params.officialWebsite);
  const safePhone = params.telephone
    ? sanitizePlacePhone(params.telephone)
    : null;
  const cleanHq = sanitizePlaceText(params.headquarters, 200);
  const foundingYear =
    typeof params.foundingYear === 'number' &&
    Number.isInteger(params.foundingYear) &&
    params.foundingYear >= 1800 &&
    params.foundingYear <= 2100
      ? String(params.foundingYear)
      : null;
  const ratingCount =
    typeof params.ratingCount === 'number' &&
    Number.isFinite(params.ratingCount) &&
    params.ratingCount > 0
      ? Math.round(params.ratingCount)
      : 0;
  const ratingValue =
    typeof params.ratingValue === 'number' &&
    Number.isFinite(params.ratingValue) &&
    params.ratingValue > 0
      ? Number(formatScoreFixed(params.ratingValue, 1))
      : 0;

  return {
    '@type':
      params.schemaType === 'BankOrCreditUnion'
        ? 'BankOrCreditUnion'
        : 'Organization',
    name: params.name,
    url: params.canonicalUrl,
    ...(params.imageUrl ? { logo: params.imageUrl } : {}),
    ...(params.description ? { description: params.description } : {}),
    ...(foundingYear ? { foundingDate: foundingYear } : {}),
    ...(cleanHq
      ? {
          address: {
            '@type': 'PostalAddress',
            addressLocality: cleanHq,
            addressCountry: 'VN',
          },
        }
      : {}),
    ...(safePhone ? { telephone: safePhone.display } : {}),
    ...(safeWebsite ? { sameAs: safeWebsite } : {}),
    ...(ratingCount > 0 && ratingValue > 0
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue,
            ratingCount,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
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
}): Record<string, unknown> {
  const detail = params.placeDetail ?? null;
  const schemaType = resolvePlaceJsonLdType(params.categorySlug);
  const cleanAddress = sanitizePlaceText(detail?.address, 400);
  const cleanDistrict = sanitizePlaceAdminCode(detail?.district_code);
  const cleanProvince = sanitizePlaceAdminCode(detail?.province_code);
  const coords = detail
    ? sanitizePlaceCoordinates(detail.geo_lat, detail.geo_lng)
    : null;
  const safePhone = detail ? sanitizePlacePhone(detail.phone) : null;
  const safeWebsite = detail ? sanitizePlaceWebsiteUrl(detail.website) : null;
  const safeTier = detail ? sanitizePlacePriceTier(detail.price_tier) : null;
  const cleanCuisine = sanitizePlaceText(detail?.cuisine, 160);
  const ratingCount =
    typeof params.ratingCount === 'number' &&
    Number.isFinite(params.ratingCount) &&
    params.ratingCount > 0
      ? Math.round(params.ratingCount)
      : 0;
  const ratingValue =
    typeof params.ratingValue === 'number' &&
    Number.isFinite(params.ratingValue) &&
    params.ratingValue > 0
      ? Number(formatScoreFixed(params.ratingValue, 1))
      : 0;

  return {
    '@type': schemaType,
    name: params.name,
    url: params.canonicalUrl,
    ...(params.imageUrl ? { image: params.imageUrl } : {}),
    ...(params.description ? { description: params.description } : {}),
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
    ...(safeTier ? { priceRange: safeTier } : {}),
    ...(params.categorySlug === 'restaurants' && cleanCuisine
      ? { servesCuisine: cleanCuisine }
      : {}),
    ...(safeWebsite ? { sameAs: safeWebsite } : {}),
    ...(ratingCount > 0 && ratingValue > 0
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue,
            ratingCount,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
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
  const { placeDetail } = options;
  const locationBadge = placeDetail
    ? formatPlaceLocationBadge(
        placeDetail.district_code,
        placeDetail.province_code
      )
    : null;
  const cleanAddress = sanitizePlaceText(placeDetail?.address, 400);
  const cleanCuisine = sanitizePlaceText(placeDetail?.cuisine, 160);
  const cleanOpeningHours = sanitizePlaceText(placeDetail?.opening_hours, 400);
  const safePhone = placeDetail ? sanitizePlacePhone(placeDetail.phone) : null;
  const safeWebsite = placeDetail
    ? sanitizePlaceWebsiteUrl(placeDetail.website)
    : null;
  const coords = placeDetail
    ? sanitizePlaceCoordinates(placeDetail.geo_lat, placeDetail.geo_lng)
    : null;
  const safeTier = placeDetail
    ? sanitizePlacePriceTier(placeDetail.price_tier)
    : null;
  const safeStarRating =
    placeDetail &&
    typeof placeDetail.star_rating === 'number' &&
    Number.isFinite(placeDetail.star_rating) &&
    placeDetail.star_rating >= 1 &&
    placeDetail.star_rating <= 5
      ? placeDetail.star_rating
      : null;

  const formattedPriceRange = formatPlaceReferencePriceRange({
    priceMin: placeDetail?.price_min ?? options.fallbackPriceMin ?? null,
    priceMax: placeDetail?.price_max ?? options.fallbackPriceMax ?? null,
    categorySlug: options.categorySlug,
    priceUnit: placeDetail?.price_unit ?? null,
    locale: options.locale,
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
    options.branches.length > 0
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
  const rawMMin = Number(options.masterMinPrice || 0);
  const rawMMax = Number(options.masterMaxPrice || 0);
  const mMin = Number.isFinite(rawMMin) && rawMMin > 0 ? rawMMin : 0;
  const mMax = Number.isFinite(rawMMax) && rawMMax > 0 ? rawMMax : 0;

  const rawPMin = Number(options.placeSummary?.price_min || 0);
  const rawPMax = Number(options.placeSummary?.price_max || 0);
  const pMin = Number.isFinite(rawPMin) && rawPMin > 0 ? rawPMin : 0;
  const pMax = Number.isFinite(rawPMax) && rawPMax > 0 ? rawPMax : 0;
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
