import { HttpUrlSchema } from '@repo/shared-data';
import {
  getRelationTypeDefinition,
  type ForwardItemRelation,
  type ItemRelationsPayload,
  type RelationTypeCode,
} from '@repo/shared-data/rules';
import { formatHref } from './navigation';
import type { PlacePriceUnit } from './locale-format';
import { resolveCanonicalItemTarget } from './item-canonical-href';
import {
  formatPlaceBrandLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatPlaceReferencePriceRange,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  resolvePlaceAdminLocale,
  sanitizePlaceAdminCode,
  sanitizePlacePriceUnit,
  stripVietnameseDiacritics,
} from './place-display';
import { isCanonicalCategorySlug } from './rate-domain-shell';
import { formatScoreFixed } from './rating-display';
import {
  sanitizeProductNotesItemList,
  sanitizeVerifiedReviewJsonLdNodes,
  type ProductNotesItemList,
  type VerifiedReviewJsonLdNode,
} from './seo';
import { trimTrailingChars } from './string-trim';

export {
  formatPlaceBrandLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatPlaceReferencePriceRange,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  sanitizePlaceAdminCode,
  sanitizePlacePriceUnit,
};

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

export function sanitizePlacePriceTier(value: unknown): PlacePriceTier | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim() as PlacePriceTier;
  return VALID_PRICE_TIERS.has(trimmed) ? trimmed : null;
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

const PLACE_HOUSE_NUMBER_ONLY_RE = /^\d+[a-z]?(?:\s*[-/]\s*\d+[a-z]?)*$/iu;
const PLACE_STREET_PREFIX_AFTER_NUM_RE =
  /^(\d+[a-z]?(?:\s*[-/]\s*\d+[a-z]?)*\s+)(?:đường|phố)\s+/iu;
const PLACE_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizePlaceTokenForCompare(value: string): string {
  return stripVietnameseDiacritics(value)
    .toLowerCase()
    .replace(/\b(thanh pho|tp\.?|tinh|quan|huyen|thi xa|q\.?)\s+/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractPlaceStreetDisambiguator(
  rawAddress: string | null,
  name: string,
  district: string | null,
  province: string | null,
  districtCode: string | null,
  provinceCode: string | null
): string | null {
  const cleanAddress = sanitizePlaceText(rawAddress, 300);
  if (!cleanAddress) return null;
  const safeAddress = cleanAddress
    .replace(PLACE_LONE_SURROGATE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!safeAddress) return null;

  const stripped = stripAddressTail(safeAddress, [
    district,
    province,
    formatVietnamDistrictLabel(districtCode, 'vi'),
    formatVietnamProvinceLabel(provinceCode, 'vi'),
  ]);
  const rawSegments = stripped.split(',');
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!.trim();
    if (seg) appendItem(segments, seg);
  }
  if (segments.length === 0) return null;

  let street = segments[0]!;
  if (segments.length > 1 && PLACE_HOUSE_NUMBER_ONLY_RE.test(street)) {
    street = `${street}, ${segments[1]!}`;
  }
  const normStreet = normalizePlaceTokenForCompare(street);
  if (!normStreet) return null;
  if (district && normStreet === normalizePlaceTokenForCompare(district)) {
    return null;
  }
  if (province && normStreet === normalizePlaceTokenForCompare(province)) {
    return null;
  }
  if (name.toLowerCase().includes(street.toLowerCase())) {
    return null;
  }
  return street;
}

function shortenPlaceStreetDisambiguator(
  street: string,
  maxLen: number
): string | null {
  if (!Number.isFinite(maxLen) || maxLen < 8) return null;
  const budget = Math.floor(maxLen);
  if (street.length <= budget) return street;
  const compacted = street.replace(PLACE_STREET_PREFIX_AFTER_NUM_RE, '$1');
  if (compacted.length <= budget) return compacted;

  let cut = '';
  for (const ch of compacted) {
    if (cut.length + ch.length > budget - 1) break;
    cut += ch;
  }
  const space = cut.lastIndexOf(' ');
  const kept = (space >= 4 ? cut.slice(0, space) : cut)
    .replace(/[,;:\s-]+$/u, '')
    .trimEnd();
  return kept ? `${kept}…` : null;
}

/**
 * Title candidates for a place page, longest first, for `fitTitle`:
 * `<name> - <kind> <district>, <city> | Rate.vn`, then shorter forms, ending
 * with the bare name (DOS/Rate#2253). When `address` or `districtCode` is
 * present, street- and district-disambiguated candidates keep same-city and
 * same-district branches distinct within 60 characters (DOS/Rate#3636). The
 * kind and the place names follow the locale; a place with no kind or location
 * keeps `<name> | Rate.vn`.
 */
export function buildPlaceTitleCandidates(options: {
  readonly name: string;
  readonly categorySlug: string | null | undefined;
  readonly districtCode?: string | null;
  readonly provinceCode?: string | null;
  readonly address?: string | null;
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
  const rawDistrictCode = ownOptionalString(options, 'districtCode');
  const rawProvinceCode = ownOptionalString(options, 'provinceCode');
  const district = formatVietnamDistrictLabel(rawDistrictCode, lang);
  const province = formatVietnamProvinceLabel(rawProvinceCode, lang);
  const street = kind
    ? extractPlaceStreetDisambiguator(
        ownOptionalString(options, 'address'),
        name,
        district,
        province,
        rawDistrictCode,
        rawProvinceCode
      )
    : null;
  const location = [district, province].filter(Boolean).join(', ');
  const joiner = lang === 'en' ? ' in ' : lang === 'cs' ? ', ' : ' ';
  const tail = (place: string) =>
    kind ? `${name} - ${kind}${place ? joiner + place : ''}` : null;
  const districtInName = Boolean(
    district && name.toLowerCase().includes(district.toLowerCase())
  );

  const rawCandidates: Array<string | null> = [];
  if (kind && street) {
    const streetPrefix = `${name} (${street})`;
    appendItem(
      rawCandidates,
      `${streetPrefix} - ${kind}${location ? joiner + location : ''} | Rate.vn`
    );
    if (district && province) {
      appendItem(
        rawCandidates,
        `${streetPrefix} - ${kind}${joiner}${district} | Rate.vn`
      );
      appendItem(
        rawCandidates,
        `${streetPrefix} - ${kind}${joiner}${province} | Rate.vn`
      );
    }
    appendItem(rawCandidates, `${streetPrefix} - ${kind} | Rate.vn`);
    if (location) {
      appendItem(rawCandidates, `${streetPrefix} - ${location} | Rate.vn`);
    }
    if (district && district !== location) {
      appendItem(rawCandidates, `${streetPrefix} - ${district} | Rate.vn`);
    }
    if (province && province !== location) {
      appendItem(rawCandidates, `${streetPrefix} - ${province} | Rate.vn`);
    }
    appendItem(rawCandidates, `${streetPrefix} | Rate.vn`);

    if (!districtInName) {
      const streetBudget = PLACE_TITLE_MAX_LENGTH - name.length - 13;
      const shortStreet = shortenPlaceStreetDisambiguator(street, streetBudget);
      if (shortStreet && shortStreet !== street) {
        appendItem(rawCandidates, `${name} (${shortStreet}) | Rate.vn`);
      }
    }
  }

  const tailLocation = tail(location);
  if (tailLocation) appendItem(rawCandidates, `${tailLocation} | Rate.vn`);
  if (province && district) {
    if (districtInName || street !== null) {
      const tailDistrict = tail(district);
      const tailProvince = tail(province);
      if (tailDistrict) appendItem(rawCandidates, `${tailDistrict} | Rate.vn`);
      if (tailProvince) appendItem(rawCandidates, `${tailProvince} | Rate.vn`);
    } else {
      const tailProvince = tail(province);
      const tailDistrict = tail(district);
      if (tailProvince) appendItem(rawCandidates, `${tailProvince} | Rate.vn`);
      if (tailDistrict) appendItem(rawCandidates, `${tailDistrict} | Rate.vn`);
    }
  }
  if (kind && district && districtInName) {
    appendItem(rawCandidates, `${name} - ${district} | Rate.vn`);
  }
  const tailKindOnly = tail('');
  if (tailKindOnly) appendItem(rawCandidates, `${tailKindOnly} | Rate.vn`);

  // A long name leaves no room for the kind, but the place still says where it is, so two
  // branches of one name in two cities or districts never share a bare-name title (DOS/Rate#3636).
  // Only for a place with a kind: a place with no kind keeps its bare-name title.
  if (kind && location) {
    appendItem(rawCandidates, `${name} - ${location} | Rate.vn`);
  }
  if (kind && district && district !== location && street !== null) {
    appendItem(rawCandidates, `${name} - ${district} | Rate.vn`);
  }
  if (kind && province && province !== location) {
    appendItem(rawCandidates, `${name} - ${province} | Rate.vn`);
  }
  if (kind && district && district !== location) {
    appendItem(rawCandidates, `${name} - ${district} | Rate.vn`);
  }
  appendItem(rawCandidates, `${name} | Rate.vn`);
  appendItem(rawCandidates, name);

  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawCandidates.length; i += 1) {
    const candidate = rawCandidates[i];
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      appendItem(out, candidate);
    }
  }
  return out;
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
