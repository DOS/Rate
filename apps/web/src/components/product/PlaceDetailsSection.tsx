import { getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { formatDecimal } from '@/lib/locale-format';
import { formatScoreFixed } from '@/lib/rating-display';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import PhoneCollapsible from '@/components/product/PhoneCollapsible';
import {
  extractPlaceDisplayFacts,
  formatPlaceLocationBadge,
  type PlaceBranchSibling,
  type PlaceDetail,
} from '@/lib/place-details';
import styles from './SpecsSection.module.css';
import { isPlainOrDelegatedRecord, safeIsArray } from '@/lib/client-guards';

export interface PlaceAmenityItem {
  readonly key: string;
  readonly label: string;
  readonly available: boolean;
}

export interface SafePlaceOpeningHoursRow {
  readonly day: string;
  readonly hours: string;
  readonly isClosed: boolean;
}

export interface PlaceDetailsSectionProps {
  readonly locale: string;
  readonly categorySlug: string;
  readonly placeDetail: PlaceDetail | null;
  readonly branches: readonly PlaceBranchSibling[];
  readonly fallbackPriceMin?: number | null;
  readonly fallbackPriceMax?: number | null;
  readonly amenities?: readonly PlaceAmenityItem[];
}

export interface SafePlacePhone {
  readonly display: string;
  readonly href: string;
}

export interface SafePlaceCoordinates {
  readonly lat: number;
  readonly lng: number;
  readonly latText: string;
  readonly lngText: string;
  readonly mapUrl: string;
}

export interface SafePlaceBranchEntry {
  readonly master_id: string;
  readonly slug: string;
  readonly name: string;
  readonly href: string;
  readonly locationBadge: string | null;
  readonly address: string | null;
  readonly scoreText: string | null;
}

const MAX_PLACE_BRANCHES = 100;
const MAX_PLACE_URL_LENGTH = 2048;
const MAX_BRANCH_SLUG_LENGTH = 200;
const MAX_BRANCH_HREF_LENGTH = 512;
const CANONICAL_RATE_ORIGIN = 'https://rate.vn';

const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_RE = /\s/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CATEGORY_SLUG_RE = /^[a-z0-9-]{1,64}$/;
const PHONE_COMPACT_RE = /^\+?[0-9-]{6,20}$/;
const ENCODED_BACKSLASH_RE = /%5c/i;
const DANGEROUS_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PLACE_DETAIL_FALLBACK_COPY: Readonly<Record<string, string>> = {
  heading: 'Place details',
  starRatingBadge: '{stars} stars',
  referencePriceLabel: 'Reference price',
  openingHoursLabel: 'Opening hours',
  dailyLabel: 'Daily',
  addressLabel: 'Address',
  viewOnMap: 'Directions ↗',
  viewOnMapAriaLabel: 'Open directions on map (opens in new tab)',
  phoneAriaLabel: 'Call {phone}',
  websiteLabel: 'Website',
  websiteAriaLabel: 'Visit website {host} (opens in new tab)',
  otherBranchesHeading: 'Other branches',
  amenitiesHeading: 'Amenities & attributes',
  amenitiesShowAll: 'Show all {count} amenities',
  amenitiesShowLess: 'Show fewer amenities',
  amenityAvailable: 'Yes',
  amenityUnavailable: 'No',
};

const MAX_PLACE_AMENITIES = 100;
const HOURS_CLOSED_RE = /^(?:closed|đóng cửa|zavřeno|off)$/i;
const HOURS_DAY_COLON_RE = /^([^:]{2,28}):\s+(.+)$/;
const HOURS_OSM_DAY_RE =
  /^((?:Mo|Tu|We|Th|Fr|Sa|Su|Mon|Tue|Wed|Thu|Fri|Sat|Sun|T[2-7]|CN|Thứ\s*[2-7]|Chủ\s*nhật|Daily|Hàng\s*ngày|Po|Út|St|Čt|Pá|So|Ne)(?:\s*[-,]\s*(?:Mo|Tu|We|Th|Fr|Sa|Su|Mon|Tue|Wed|Thu|Fri|Sat|Sun|T[2-7]|CN|Thứ\s*[2-7]|Chủ\s*nhật|Po|Út|St|Čt|Pá|So|Ne))*)\s+(.+)$/i;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      result += value.charAt(i);
    }
  }
  return result;
}

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const cut = value.slice(0, maxLength);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return cut.slice(0, -1);
  }
  return cut;
}

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (DANGEROUS_PROP_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < length;
}

export function sanitizePlaceLocale(rawLocale: unknown): 'vi' | 'en' {
  if (typeof rawLocale !== 'string') return 'vi';
  const cleaned = stripLoneSurrogates(rawLocale)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim()
    .toLowerCase();
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en';
  return 'vi';
}

export function sanitizePlaceCategorySlug(rawSlug: unknown): string {
  if (typeof rawSlug !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawSlug)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim()
    .toLowerCase();
  if (DANGEROUS_PROP_KEYS.has(cleaned) || !CATEGORY_SLUG_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function sanitizePlaceSectionText(
  value: unknown,
  maxLength = 300
): string | null {
  if (typeof value !== 'string') return null;
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength)
      ? Math.floor(maxLength)
      : 300;
  if (safeMax <= 0) return null;
  const cleaned = stripLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return sliceUtf16Safe(cleaned, safeMax);
}

export function sanitizePlaceBranchSlug(rawSlug: unknown): string | null {
  if (typeof rawSlug !== 'string') return null;
  if (
    rawSlug.length === 0 ||
    rawSlug.length > MAX_BRANCH_SLUG_LENGTH ||
    hasLoneSurrogate(rawSlug) ||
    CONTROL_CHARS_RE.test(rawSlug) ||
    WHITESPACE_RE.test(rawSlug) ||
    DANGEROUS_PROP_KEYS.has(rawSlug) ||
    rawSlug.includes('/') ||
    rawSlug.includes('\\') ||
    rawSlug.includes('..') ||
    rawSlug.includes('?') ||
    rawSlug.includes('#')
  ) {
    return null;
  }
  return rawSlug;
}

export function sanitizePlaceBranchHref(rawHref: unknown): string | null {
  if (typeof rawHref !== 'string') return null;
  if (rawHref.length === 0 || rawHref.length > MAX_BRANCH_HREF_LENGTH) {
    return null;
  }
  const cleaned = stripLoneSurrogates(rawHref)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (
    !cleaned ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.includes('\\') ||
    cleaned.includes('..') ||
    WHITESPACE_RE.test(cleaned) ||
    ENCODED_BACKSLASH_RE.test(cleaned)
  ) {
    return null;
  }
  try {
    const parsed = new URL(cleaned, CANONICAL_RATE_ORIGIN);
    if (
      parsed.origin !== CANONICAL_RATE_ORIGIN ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('\\') ||
      parsed.pathname.includes('..') ||
      ENCODED_BACKSLASH_RE.test(parsed.pathname)
    ) {
      return null;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function sanitizePlaceSectionWebsiteUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (
    value.length === 0 ||
    value.length > MAX_PLACE_URL_LENGTH ||
    hasLoneSurrogate(value) ||
    CONTROL_CHARS_RE.test(value) ||
    WHITESPACE_RE.test(value)
  ) {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (parsed.port !== '') {
      return null;
    }
    const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !bareHost ||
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
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizePlaceSectionPhone(
  value: unknown
): SafePlacePhone | null {
  let rawDisplay: unknown = value;
  if (isPlainOrDelegatedRecord(value)) {
    rawDisplay = safeGetOwn(value, 'display');
  }
  const display = sanitizePlaceSectionText(rawDisplay, 32);
  if (!display) return null;
  const compact = display.replace(/\s+/g, '');
  if (!PHONE_COMPACT_RE.test(compact)) return null;
  return {
    display,
    href: `tel:${compact}`,
  };
}

function parseFiniteCoord(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    if (hasLoneSurrogate(raw) || CONTROL_CHARS_RE.test(raw)) {
      return Number.NaN;
    }
    const trimmed = raw.trim();
    if (!trimmed) return Number.NaN;
    return Number(trimmed);
  }
  return Number.NaN;
}

export function sanitizePlaceSectionCoordinates(
  rawLat: unknown,
  rawLng: unknown
): SafePlaceCoordinates | null {
  if (
    rawLat === null ||
    rawLat === undefined ||
    rawLng === null ||
    rawLng === undefined
  ) {
    return null;
  }
  const lat = parseFiniteCoord(rawLat);
  const lng = parseFiniteCoord(rawLng);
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

export function sanitizePlaceBranches(
  rawBranches: unknown,
  locale: unknown
): readonly SafePlaceBranchEntry[] {
  if (!safeIsArray(rawBranches)) return [];
  let length = 0;
  try {
    const rawLen = rawBranches.length;
    length =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen >= 0
        ? rawLen
        : 0;
  } catch {
    return [];
  }
  if (length === 0) return [];

  let keys: string[];
  try {
    keys = Object.keys(rawBranches);
  } catch {
    return [];
  }

  const safeLocale = sanitizePlaceLocale(locale);
  const out: SafePlaceBranchEntry[] = [];

  for (let i = 0; i < keys.length && out.length < MAX_PLACE_BRANCHES; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let candidate: unknown;
    try {
      if (!Object.hasOwn(rawBranches, key)) continue;
      candidate = rawBranches[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainOrDelegatedRecord(candidate)) continue;

    const masterId = sanitizePlaceSectionText(
      safeGetOwn(candidate, 'master_id'),
      128
    );
    const name = sanitizePlaceSectionText(safeGetOwn(candidate, 'name'), 200);
    const slug = sanitizePlaceBranchSlug(safeGetOwn(candidate, 'slug'));
    const href = sanitizePlaceBranchHref(safeGetOwn(candidate, 'href'));
    if (!masterId || !name || !slug || !href) continue;

    const rawDistrict = safeGetOwn(candidate, 'district_code');
    const rawProvince = safeGetOwn(candidate, 'province_code');
    let locationBadge: string | null = null;
    try {
      locationBadge = sanitizePlaceSectionText(
        formatPlaceLocationBadge(
          typeof rawDistrict === 'string' ? rawDistrict : null,
          typeof rawProvince === 'string' ? rawProvince : null,
          safeLocale
        ),
        140
      );
    } catch {
      locationBadge = null;
    }

    const address = sanitizePlaceSectionText(
      safeGetOwn(candidate, 'address'),
      140
    );

    const rawScore = safeGetOwn(candidate, 'rating_score');
    const normalizedScore =
      typeof rawScore === 'number' && Number.isFinite(rawScore)
        ? Object.is(rawScore, -0)
          ? 0
          : rawScore
        : null;
    const scoreText =
      normalizedScore !== null && normalizedScore > 0 && normalizedScore <= 5
        ? formatScoreFixed(normalizedScore, 1)
        : null;

    out.push({
      master_id: masterId,
      slug,
      name,
      href,
      locationBadge,
      address,
      scoreText,
    });
  }

  return out;
}

export function sanitizePlaceAmenities(
  rawAmenities: unknown
): readonly PlaceAmenityItem[] {
  if (!safeIsArray(rawAmenities)) return [];
  let length = 0;
  try {
    const rawLen = rawAmenities.length;
    length =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen >= 0
        ? rawLen
        : 0;
  } catch {
    return [];
  }
  if (length === 0) return [];

  let keys: string[];
  try {
    keys = Object.keys(rawAmenities);
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const out: PlaceAmenityItem[] = [];
  for (let i = 0; i < keys.length && out.length < MAX_PLACE_AMENITIES; i += 1) {
    const idxKey = keys[i]!;
    if (!isArrayIndexKey(idxKey, length)) continue;
    let candidate: unknown;
    try {
      if (!Object.hasOwn(rawAmenities, idxKey)) continue;
      candidate = rawAmenities[Number(idxKey)];
    } catch {
      continue;
    }
    if (!isPlainOrDelegatedRecord(candidate)) continue;
    const key = sanitizePlaceSectionText(safeGetOwn(candidate, 'key'), 80);
    const label = sanitizePlaceSectionText(safeGetOwn(candidate, 'label'), 120);
    const available = safeGetOwn(candidate, 'available');
    if (!key || !label || typeof available !== 'boolean' || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ key, label, available });
  }
  return out;
}

export function parsePlaceOpeningHoursRows(
  rawHours: string | null,
  dailyLabel: string
): readonly SafePlaceOpeningHoursRow[] {
  if (typeof rawHours !== 'string' || !rawHours) return [];
  const parts = rawHours
    .split(/[;|\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];

  const rows: SafePlaceOpeningHoursRow[] = [];
  for (const part of parts.slice(0, 14)) {
    const osmMatch = HOURS_OSM_DAY_RE.exec(part);
    if (osmMatch) {
      const day = osmMatch[1]!.trim();
      const hours = osmMatch[2]!.trim();
      rows.push({
        day,
        hours,
        isClosed: HOURS_CLOSED_RE.test(hours),
      });
      continue;
    }
    const colonMatch = HOURS_DAY_COLON_RE.exec(part);
    if (colonMatch && !/^\d{1,2}$/.test(colonMatch[1]!.trim())) {
      const day = colonMatch[1]!.trim();
      const hours = colonMatch[2]!.trim();
      rows.push({
        day,
        hours,
        isClosed: HOURS_CLOSED_RE.test(hours),
      });
      continue;
    }
    rows.push({
      day: dailyLabel,
      hours: part,
      isClosed: HOURS_CLOSED_RE.test(part),
    });
  }
  return rows;
}

function createSafePlaceTranslator(
  rawT:
    ((key: string, values?: Record<string, string | number>) => string) | null
): (key: string, values?: Record<string, string | number>) => string {
  return (key, values) => {
    if (rawT) {
      try {
        const translated = values ? rawT(key, values) : rawT(key);
        const cleaned = sanitizePlaceSectionText(translated, 200);
        if (cleaned) return cleaned;
      } catch {
        // Fall back to static English copy below.
      }
    }
    let fallback = Object.hasOwn(PLACE_DETAIL_FALLBACK_COPY, key)
      ? PLACE_DETAIL_FALLBACK_COPY[key]!
      : key;
    if (values) {
      if (Object.hasOwn(values, 'stars')) {
        fallback = fallback.replace('{stars}', String(values.stars));
      }
      if (Object.hasOwn(values, 'count')) {
        fallback = fallback.replace('{count}', String(values.count));
      }
      if (Object.hasOwn(values, 'phone')) {
        fallback = fallback.replace('{phone}', String(values.phone));
      }
      if (Object.hasOwn(values, 'host')) {
        fallback = fallback.replace('{host}', String(values.host));
      }
    }
    return fallback;
  };
}

export default async function PlaceDetailsSection({
  locale,
  categorySlug,
  placeDetail,
  branches,
  fallbackPriceMin,
  fallbackPriceMax,
  amenities,
}: PlaceDetailsSectionProps) {
  const safeLocale = sanitizePlaceLocale(locale);
  const safeCategorySlug = sanitizePlaceCategorySlug(categorySlug);

  let rawT:
    ((key: string, values?: Record<string, string | number>) => string) | null =
    null;
  try {
    const resolved = await getTranslations({
      locale: safeLocale,
      namespace: 'placeDetail',
    });
    rawT = (key, values) => (values ? resolved(key, values) : resolved(key));
  } catch {
    rawT = null;
  }
  const t = createSafePlaceTranslator(rawT);

  const safeBranches = sanitizePlaceBranches(branches, safeLocale);
  const safeAmenities = sanitizePlaceAmenities(amenities);

  let rawFacts: ReturnType<typeof extractPlaceDisplayFacts> | null = null;
  try {
    rawFacts = extractPlaceDisplayFacts({
      placeDetail,
      branches: [],
      categorySlug: safeCategorySlug,
      locale: safeLocale,
      fallbackPriceMin,
      fallbackPriceMax,
    });
  } catch {
    rawFacts = null;
  }

  const locationBadge = sanitizePlaceSectionText(rawFacts?.locationBadge, 160);
  const cleanAddress = sanitizePlaceSectionText(rawFacts?.cleanAddress, 400);
  const cleanCuisine = sanitizePlaceSectionText(rawFacts?.cleanCuisine, 160);
  const cleanOpeningHours = sanitizePlaceSectionText(
    rawFacts?.cleanOpeningHours,
    400
  );
  const safePhone = sanitizePlaceSectionPhone(rawFacts?.safePhone);
  const safeWebsite = sanitizePlaceSectionWebsiteUrl(rawFacts?.safeWebsite);
  const coords = rawFacts?.coords
    ? sanitizePlaceSectionCoordinates(rawFacts.coords.lat, rawFacts.coords.lng)
    : null;
  const safeTier = sanitizePlaceSectionText(rawFacts?.safeTier, 16);
  const rawStar = rawFacts?.safeStarRating;
  const safeStarRating =
    typeof rawStar === 'number' &&
    Number.isFinite(rawStar) &&
    rawStar >= 1 &&
    rawStar <= 5
      ? rawStar
      : null;
  const formattedPriceRange = sanitizePlaceSectionText(
    rawFacts?.formattedPriceRange,
    120
  );
  const safeWebsiteHost = safeWebsite
    ? sanitizePlaceSectionText(rawFacts?.safeWebsiteHost, 200)
    : null;

  const hoursRows = parsePlaceOpeningHoursRows(
    cleanOpeningHours,
    t('dailyLabel')
  );
  const hasLocationColumn = Boolean(
    cleanAddress || coords || safePhone || safeWebsite
  );
  const hasHoursOrPriceColumn = Boolean(
    hoursRows.length > 0 || formattedPriceRange
  );

  const hasPlaceFacts = Boolean(
    locationBadge ||
    hasLocationColumn ||
    hasHoursOrPriceColumn ||
    cleanCuisine ||
    safeTier ||
    safeStarRating !== null ||
    safeAmenities.length > 0 ||
    safeBranches.length > 0
  );

  if (!hasPlaceFacts) {
    return null;
  }

  return (
    <section
      id="place-details-section"
      className="mb-[24px] py-[0px]!"
      data-testid="place-details-section"
    >
      <Card>
        <CardContent className="p-[20px] sm:p-[24px]">
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <h2 className="mb-[0px]! flex items-center gap-[8px] text-[1.125rem]! leading-[1.35]! font-bold! text-fg-primary!">
              <ProductUiIcon
                name="shopWindow"
                className="shrink-0 text-ink-primary"
                aria-hidden="true"
              />
              <span>{t('heading')}</span>
            </h2>

            <div className="flex flex-wrap items-center gap-[8px]">
              {locationBadge && (
                <Badge variant="default" data-testid="place-location-badge">
                  <ProductUiIcon
                    name="geoAlt"
                    className="shrink-0 text-ink-primary"
                    aria-hidden="true"
                  />
                  <span>{locationBadge}</span>
                </Badge>
              )}
              {cleanCuisine && (
                <Badge variant="secondary" data-testid="place-cuisine-badge">
                  {cleanCuisine}
                </Badge>
              )}
              {safeStarRating !== null && (
                <Badge variant="warning" data-testid="place-star-rating-badge">
                  <ProductUiIcon
                    name="starFill"
                    className="shrink-0 text-ink-warning"
                    aria-hidden="true"
                  />
                  <span>
                    {t('starRatingBadge', {
                      stars: formatDecimal(safeStarRating, safeLocale, 1),
                    })}
                  </span>
                </Badge>
              )}
              {safeTier && (
                <Badge variant="success" data-testid="place-price-tier-badge">
                  {safeTier}
                </Badge>
              )}
            </div>
          </div>

          {(hasLocationColumn || hasHoursOrPriceColumn) && (
            <div
              className={styles.plg}
              data-testid="place-location-hours-block"
            >
              {hasLocationColumn && (
                <div className="min-w-0 max-w-full">
                  {(cleanAddress || coords) && (
                    <div
                      className={`relative mb-[10px] flex h-[116px] items-center justify-center overflow-hidden rounded-[10px] border-[1px] border-solid border-border-subtle ${styles.mc}`}
                      aria-hidden="true"
                    >
                      <svg
                        viewBox="0 0 290 116"
                        width="100%"
                        height="116"
                        aria-hidden="true"
                      >
                        <rect width="290" height="116" fill="transparent" />
                        <path
                          d="M0 32 L290 50 M0 82 L290 66 M68 0 L52 116 M162 0 L180 116 M244 0 L232 116"
                          stroke="rgba(148,163,184,0.28)"
                          strokeWidth="5"
                        />
                        <path
                          d="M18 106 L278 16"
                          stroke="rgba(255,46,41,0.28)"
                          strokeWidth="2.5"
                          strokeDasharray="4 4"
                        />
                        <circle
                          cx="145"
                          cy="54"
                          r="16"
                          fill="rgba(255,46,41,0.18)"
                        />
                        <path
                          d="M145 36 C137 36 131 42 131 50 C131 60 145 73 145 73 C145 73 159 60 159 50 C159 42 153 36 145 36 Z"
                          fill="#ff2e29"
                        />
                        <circle cx="145" cy="50" r="5" fill="#ffffff" />
                      </svg>
                    </div>
                  )}

                  {cleanAddress ? (
                    <div
                      className="mb-[8px] min-w-0 break-words text-[14px] leading-[1.45] font-semibold text-fg-primary"
                      data-testid="place-address"
                    >
                      {cleanAddress}
                    </div>
                  ) : coords ? (
                    <div className="rate-tabular mb-[8px] text-[13px] text-fg-secondary">
                      {coords.latText}, {coords.lngText}
                    </div>
                  ) : null}

                  {(coords || safePhone || safeWebsite) && (
                    <div className="flex flex-wrap items-center gap-[8px]">
                      {coords && (
                        <Button
                          variant="outline-primary"
                          size="sm"
                          wrap
                          className="min-h-[44px] sm:min-h-9"
                          asChild
                        >
                          <a
                            href={coords.mapUrl}
                            target="_blank"
                            rel="noopener noreferrer nofollow ugc"
                            aria-label={t('viewOnMapAriaLabel')}
                            data-testid="place-map-link"
                          >
                            <ProductUiIcon name="map" aria-hidden="true" />
                            <span>{t('viewOnMap')}</span>
                          </a>
                        </Button>
                      )}
                      {safePhone && (
                        <Button
                          variant="outline"
                          size="sm"
                          wrap
                          className="min-h-[44px] sm:min-h-9"
                          asChild
                        >
                          <a
                            href={safePhone.href}
                            aria-label={t('phoneAriaLabel', {
                              phone: safePhone.display,
                            })}
                            data-testid="place-phone-link"
                          >
                            <ProductUiIcon
                              name="telephone"
                              aria-hidden="true"
                            />
                            <span className="rate-tabular">
                              {safePhone.display}
                            </span>
                          </a>
                        </Button>
                      )}
                      {safeWebsite && (
                        <Button
                          variant="outline"
                          size="sm"
                          wrap
                          className="min-h-[44px] sm:min-h-9"
                          asChild
                        >
                          <a
                            href={safeWebsite}
                            target="_blank"
                            rel="noopener noreferrer nofollow ugc"
                            aria-label={t('websiteAriaLabel', {
                              host: safeWebsiteHost ?? t('websiteLabel'),
                            })}
                            data-testid="place-website-link"
                          >
                            <ProductUiIcon name="globe" aria-hidden="true" />
                            <span className="break-all">
                              {safeWebsiteHost ?? t('websiteLabel')}
                            </span>
                          </a>
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {hasHoursOrPriceColumn && (
                <div className="min-w-0 max-w-full">
                  {hoursRows.length > 0 && (
                    <div className={formattedPriceRange ? 'mb-[12px]' : ''}>
                      <div className="mb-[6px] flex items-center gap-[6px] text-[13px] font-bold text-fg-primary">
                        <ProductUiIcon
                          name="clock"
                          className="shrink-0 text-fg-secondary"
                          aria-hidden="true"
                        />
                        <span>{t('openingHoursLabel')}</span>
                      </div>
                      <table
                        className={`w-full border-collapse text-[13px] leading-[1.45] ${styles.ht}`}
                        data-testid="place-hours"
                      >
                        <caption className="sr-only">
                          {t('openingHoursLabel')}
                        </caption>
                        <tbody>
                          {hoursRows.map((entry, idx) => (
                            <tr key={`${entry.day}-${idx}`}>
                              <th scope="row" className={styles.htd}>
                                {entry.day}
                              </th>
                              <td
                                className={
                                  entry.isClosed
                                    ? 'break-words font-semibold text-ink-danger'
                                    : 'break-words font-medium text-fg-primary'
                                }
                              >
                                {entry.hours}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {formattedPriceRange && (
                    <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px]">
                      <div className="mb-[4px] text-[13px] text-fg-secondary">
                        {t('referencePriceLabel')}
                      </div>
                      <div
                        className="rate-tabular text-[15px] font-bold text-ink-primary"
                        data-testid="place-price-range"
                      >
                        {formattedPriceRange}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {safeAmenities.length > 0 && (
            <div
              className="mt-[16px] min-w-0 max-w-full border-t-[1px] border-solid border-border-subtle pt-[16px]"
              data-testid="place-amenities-section"
            >
              <h3 className="mt-[0px]! mb-[10px]! text-[14px]! leading-[1.4]! font-bold! text-fg-primary!">
                {t('amenitiesHeading')}
              </h3>
              <PhoneCollapsible
                mode="fade"
                fadeSize="compact"
                collapsible={safeAmenities.length > 6}
                showMoreLabel={t('amenitiesShowAll', {
                  count: safeAmenities.length,
                })}
                showLessLabel={t('amenitiesShowLess')}
              >
                <div className="grid min-w-0 max-w-full grid-cols-1 gap-x-[18px] gap-y-[12px] text-[13px] leading-[1.45] sm:grid-cols-2">
                  {safeAmenities.map((item) => (
                    <div
                      key={item.key}
                      className={
                        item.available
                          ? 'flex min-w-0 items-center gap-[8px] text-fg-primary'
                          : 'flex min-w-0 items-center gap-[8px] text-fg-secondary'
                      }
                      data-amenity-available={item.available ? 'true' : 'false'}
                    >
                      <span
                        className={
                          item.available
                            ? 'w-[16px] shrink-0 text-center font-bold text-ink-success'
                            : 'w-[16px] shrink-0 text-center font-bold text-fg-secondary'
                        }
                        aria-hidden="true"
                      >
                        {item.available ? '✓' : '✕'}
                      </span>
                      <span className="sr-only">
                        {item.available
                          ? t('amenityAvailable')
                          : t('amenityUnavailable')}
                      </span>
                      <span className="min-w-0 break-words">{item.label}</span>
                    </div>
                  ))}
                </div>
              </PhoneCollapsible>
            </div>
          )}

          {safeBranches.length > 0 && (
            <div
              className="mt-[20px] border-t-[1px] border-solid border-border-subtle pt-[16px]"
              data-testid="place-branches-section"
            >
              <h3 className="mb-[10px]! flex items-center gap-[8px] text-[15px]! leading-[1.4]! font-bold! text-fg-primary!">
                <ProductUiIcon
                  name="building"
                  className="shrink-0 text-fg-secondary"
                  aria-hidden="true"
                />
                <span>{t('otherBranchesHeading')}</span>
              </h3>
              <div className="grid grid-cols-1 gap-[10px] md:grid-cols-2">
                {safeBranches.map((branch) => (
                  <div key={branch.master_id}>
                    <IntentLink
                      href={branch.href}
                      data-slot="link"
                      className="block h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px] text-fg-primary no-underline transition-colors hover:border-border-strong hover:bg-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    >
                      <div className="flex items-start justify-between gap-[8px]">
                        <span className="min-w-0 break-words text-[14px] font-semibold text-fg-primary">
                          {branch.name}
                        </span>
                        {branch.scoreText && (
                          <Badge
                            variant="warning"
                            className="rate-tabular shrink-0"
                          >
                            <ProductUiIcon
                              name="starFill"
                              className="shrink-0 text-ink-warning"
                              aria-hidden="true"
                            />
                            <span>{branch.scoreText}</span>
                          </Badge>
                        )}
                      </div>
                      {(branch.address || branch.locationBadge) && (
                        <div className="mt-[4px] truncate text-[13px] text-fg-secondary">
                          {branch.address ?? branch.locationBadge}
                        </div>
                      )}
                    </IntentLink>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
