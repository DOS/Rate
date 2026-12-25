/**
 * Zero-rules client shell domain helpers: canonical category slugs, routing,
 * image URL sanitization/resizing, price limit, listing currency resolution,
 * and basic 5-star numeric normalization.
 *
 * Kept separate from `rate-domain-core.ts` so Home (`/`) and shell client
 * modules never pull `@repo/shared-data/rules` into initial bundles
 * (DOS/Rate#3848).
 */
import type { MasterProduct } from '@repo/shared-data';
import { listingCurrencyForCategory } from './listing-price-currency';
import { roundScore } from './rating-display';
export {
  PRICING_RISK_REASON_CODES,
  extractMerchantPricingRisk,
  formatMerchantPricingRiskReason,
  formatMerchantPricingRiskReasons,
  formatMerchantPricingRiskSummaryText,
  hasPricingRiskHeuristicMarker,
  knownPricingRiskScore,
  resolveMerchantPricingRisk,
  sanitizeMerchantPricingRisk,
  type MerchantPricingRisk,
  type PricingRiskReasonCode,
} from './merchant-pricing-risk';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
} from './client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseArrayItem(
  value: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(value)) return;
  let length: number;
  try {
    length = value.length;
  } catch {
    return;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(value, key)) continue;
      item = value[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

function safeMapGet(map: unknown, key: string): unknown {
  if (!map || typeof map !== 'object' || !key) return undefined;
  try {
    const getFn = (map as ReadonlyMap<string, unknown>).get;
    if (typeof getFn !== 'function') return undefined;
    return getFn.call(map, key);
  } catch {
    return undefined;
  }
}

/** A finite number from a number or a numeric string, else NaN. */
export function parseFiniteNumericSpec(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? normalizeZero(raw) : NaN;
  }
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return NaN;
    const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || RADIX_PREFIX_RE.test(cleaned)) {
      return NaN;
    }
    const num = Number(cleaned.replace(',', '.'));
    return Number.isFinite(num) ? normalizeZero(num) : NaN;
  }
  return NaN;
}

export function normalizeCompareFiveStarRating(
  raw: number | string | null | undefined
): number {
  const num = parseFiniteNumericSpec(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 100) {
    return 0;
  }
  const scaled = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  if (scaled <= 0 || scaled > 5) return 0;
  return normalizeZero(Number(scaled.toFixed(2)));
}

/**
 * The stored Bayesian rating (`rating_score`, DOS/Rate#1545), out of 5 and
 * unrounded: it is stored at 3 decimals so a page rounds once, to 1. Zero
 * when there is none.
 */
export function resolveStoredRatingScore(
  p: Partial<Pick<MasterProduct, 'rating_score'>> | null | undefined
): number {
  if (!isPlainRecord(p)) return 0;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'rating_score'));
  return Number.isFinite(num) && num > 0 && num <= 5 ? normalizeZero(num) : 0;
}

/**
 * The one rating every page shows (design #1531 D3): the stored Bayesian
 * `rating_score`. A product without one falls back to the weighted user
 * rating, then the marketplace average, as before the column existed.
 */
export function resolveCompareEffectiveUserRating(
  p: Pick<MasterProduct, 'user_rating_weighted' | 'average_rating'> &
    Partial<
      Pick<
        MasterProduct,
        'rating_score' | 'total_reviews' | 'authentic_review_count'
      >
    >
): number {
  if (!isPlainRecord(p)) return 0;
  const stored = resolveStoredRatingScore(p);
  if (stored > 0) return stored;
  const weighted = normalizeCompareFiveStarRating(
    safeOwnProp(p, 'user_rating_weighted') as number | string | null | undefined
  );
  if (weighted > 0) return weighted;
  return resolveMarketplaceAverageRating5(p);
}

/**
 * The marketplace star average, out of 5, only when reviews stand behind it.
 * A listing can carry a star with a rating count of 0; the roll-up then
 * stores `average_rating` 5.00 with `total_reviews` 0 and a page would show a
 * star with no review under it (DOS/Rate#2872). A row that does not carry a
 * positive `total_reviews` has no proven review, so it has no star: every
 * surface passes the count along with the average.
 */
export function resolveMarketplaceAverageRating5(
  p: Pick<MasterProduct, 'average_rating'> & {
    readonly total_reviews?: number | string | null;
    readonly authentic_review_count?: number | string | null;
  }
): number {
  if (!isPlainRecord(p)) return 0;
  const count = parseFiniteNumericSpec(safeOwnProp(p, 'total_reviews'));
  if (!Number.isFinite(count) || count <= 0) return 0;
  // A row whose every review was filtered out (authentic count stored as 0)
  // keeps only the marketplace's own unfiltered average, which is not a Rate
  // rating: no star (DOS/Rate#3518). A row without the count is unchanged.
  const authentic = parseFiniteNumericSpec(
    safeOwnProp(p, 'authentic_review_count')
  );
  if (Number.isFinite(authentic) && authentic <= 0) return 0;
  return normalizeCompareFiveStarRating(
    safeOwnProp(p, 'average_rating') as number | string | null | undefined
  );
}

/**
 * Resolves the effective public review count for a product, item, or business
 * listing (DOS/Rate#4727).
 *
 * - When `authentic_review_count` is a finite number (including explicit `0`,
 *   meaning 100% of reviews were filtered out as fake/spam), returns its
 *   non-negative integer count and NEVER falls back to raw `total_reviews`.
 * - Only falls back to `total_reviews` when `authentic_review_count` is
 *   missing (`null`, `undefined`, or non-numeric) for legacy/uncomputed rows.
 */
export function resolveEffectiveReviewCount(
  record:
    | {
        readonly authentic_review_count?: unknown;
        readonly total_reviews?: unknown;
      }
    | null
    | undefined
): number {
  if (!isPlainRecord(record)) return 0;
  const parsedAuthentic = parseFiniteNumericSpec(
    safeOwnProp(record, 'authentic_review_count')
  );
  if (Number.isFinite(parsedAuthentic)) {
    const truncated = Math.trunc(parsedAuthentic);
    return Number.isSafeInteger(truncated) && truncated > 0
      ? normalizeZero(truncated)
      : 0;
  }
  const parsedTotal = parseFiniteNumericSpec(
    safeOwnProp(record, 'total_reviews')
  );
  if (Number.isFinite(parsedTotal)) {
    const truncated = Math.trunc(parsedTotal);
    return Number.isSafeInteger(truncated) && truncated > 0
      ? normalizeZero(truncated)
      : 0;
  }
  return 0;
}

export function resolveCompareExpertRating10(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled10 = num > 10 ? num / 10 : num > 5 ? num : num * 2;
  return Number.isFinite(scaled10) && scaled10 > 0 && scaled10 <= 10
    ? normalizeZero(roundScore(scaled10, 1))
    : null;
}

export function resolveCompareExpertRating5Shown(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  if (!isPlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(safeOwnProp(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return Number.isFinite(scaled5) && scaled5 > 0 && scaled5 <= 5
    ? normalizeZero(roundScore(scaled5, 1))
    : null;
}

export const MAX_VALID_VND_PRICE = 1_000_000_000;
export const REVIEW_IMAGES_MAX = 6;

export function getCategoryRouteHref(slug: string): string {
  const safeSlug = truncateUtf16Safe(
    safeString(slug).replace(CONTROL_CHARS_RE, '').trim().toLowerCase(),
    128
  );
  if (!safeSlug) {
    return '/smartphones';
  }
  if (isCanonicalCategorySlug(safeSlug)) {
    return `/${safeSlug}`;
  }
  return `/smartphones?category=${encodeURIComponent(safeSlug)}`;
}

export const KNOWN_LOCAL_DEVICE_IMAGES = new Set<string>([
  'apple-airpods-pro-2-usb-c',
  'apple-airpods-pro-3-usb-c',
  'apple-ipad-pro-m4-11-inch-256gb',
  'apple-ipad-pro-m5-11-inch-256gb',
  'apple-iphone-15-128gb',
  'apple-iphone-16-128gb',
  'apple-iphone-16-plus-256gb',
  'apple-iphone-16-pro-256gb',
  'apple-iphone-16-pro-max-256gb',
  'apple-iphone-18-pro-256gb',
  'apple-iphone-18-pro-max-256gb',
  'apple-macbook-air-m3-13-inch-256gb',
  'apple-macbook-air-m4-13-inch-256gb',
  'apple-macbook-pro-m4-pro-14-inch-512gb',
  'apple-watch-series-10-42mm-gps-64gb',
  'apple-watch-series-11-46mm-gps-64gb',
  'apple-watch-ultra-2-64gb',
  'apple-watch-ultra-3-49mm-64gb',
  'asus-zenbook-s-14-1tb',
  'garmin-forerunner-265-8gb',
  'lenovo-thinkpad-x1-carbon-gen-12-512gb',
  'oppo-find-x8-256gb',
  'oppo-find-x9-pro-512gb',
  'samsung-galaxy-a55-256gb',
  'samsung-galaxy-buds3-pro',
  'samsung-galaxy-s24-ultra-256gb',
  'samsung-galaxy-s26-ultra-256gb',
  'samsung-galaxy-tab-s10-ultra-5g-256gb',
  'samsung-galaxy-watch-ultra-32gb',
  'sony-wf-1000xm5',
  'sony-wf-1000xm6',
  'xiaomi-14-ultra-512gb',
  'xiaomi-17-pro-max-512gb',
  'xiaomi-18-pro-max-512gb',
  'xiaomi-pad-6s-pro-256gb',
  'xiaomi-pad-7-pro-256gb',
]);

const SITE_RELATIVE_IMAGE_PATH_RE = /^\/(?!\/)\S+$/;
const ABSOLUTE_OR_PROTOCOL_REL_IMAGE_RE =
  /^(?:https?:)?\/\/[^\s/?#]+(?:[/?#]\S*)?$/i;

/**
 * Whether a stored image entry can be used as an `src`: an absolute
 * http(s) URL, a protocol-relative URL or a site path. Crawled rows can hold
 * other strings, such as "[object Object]" from a stringified image object
 * (DOS/Rate#810).
 */
export function isImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    HAS_WHITESPACE_OR_CONTROL_RE.test(trimmed)
  ) {
    return false;
  }
  if (SITE_RELATIVE_IMAGE_PATH_RE.test(trimmed)) {
    return !trimmed.includes('..') && !trimmed.includes('\\');
  }
  if (!ABSOLUTE_OR_PROTOCOL_REL_IMAGE_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(
      trimmed.startsWith('//') ? `https:${trimmed}` : trimmed
    );
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return false;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The usable images of a stored `images` list, trimmed, in order. */
export function usableImageUrls(
  images: readonly unknown[] | null | undefined
): string[] {
  const out: string[] = [];
  forEachDenseArrayItem(images, (item) => {
    if (isImageUrl(item)) {
      appendItem(out, item.trim());
    }
  });
  return out;
}

/** The first usable image of a stored `images` list, or null. */
export function firstImageUrl(
  images: readonly unknown[] | null | undefined
): string | null {
  let found: string | null = null;
  forEachDenseArrayItem(images, (item) => {
    if (isImageUrl(item)) {
      found = item.trim();
      return false;
    }
  });
  return found;
}

/** A product's thumbnail if usable, else its first usable stored image. */
export function productImageUrl(product: {
  readonly thumbnail?: string | null;
  readonly images?: readonly unknown[] | null;
}): string | null {
  if (!isPlainRecord(product)) {
    return null;
  }
  const thumbnail = safeOwnProp(product, 'thumbnail');
  if (isImageUrl(thumbnail)) {
    return thumbnail.trim();
  }
  return firstImageUrl(
    safeOwnProp(product, 'images') as readonly unknown[] | null | undefined
  );
}

const FPTSHOP_THUMBOR_PATH_RE =
  /^\/unsafe\/(?:-?\d*x-?\d*\/)?(?:filters:[^/]*\/)?(.+)$/;
const FPTSHOP_THUMBOR_OPTION_RE =
  /^(?:(?:adaptive-|full-)?fit-in|smart|trim(?::[^/]*)?|meta|left|right|center|top|middle|bottom|-?\d*x-?\d*|\d+x\d+:\d+x\d+|filters:[^/]*)(?:\/|$)/;
const CELLPHONES_MEDIA_PATH_RE = /^\/(?:\d+x\d*\/|x\/)?(media\/(?!\/).+)$/;
const THUMBOR_FILTERS_SEGMENT_RE = /\/filters:([^/]*)\//;
const THUMBOR_SAFE_FILTER_RE = /^(?:format|quality)\(/i;

/**
 * A store CDN image at about the width it is shown (DOS/Rate#1328). The two
 * CDNs Rate hotlinks resize by URL: FPT Shop's thumbor (`/unsafe/{w}x0/`,
 * WebP via a filter) and CellphoneS (`/{w}x/`). Their originals are
 * 600-800 px PNGs of up to 700 KB, shown in 52 px thumbnails. Any other URL is
 * returned unchanged. `width` is in image pixels (allow for the device pixel
 * ratio), rounded and kept within 32-1024.
 */
export function sizedStoreImageUrl(
  url: string | null | undefined,
  width: number
): string | null {
  if (typeof url !== 'string') return null;
  if (!url) return '';
  const cleanUrl = sanitizeLoneSurrogates(url);
  if (!cleanUrl) return '';
  const safeWidth =
    typeof width === 'number' && Number.isFinite(width) ? width : 0;
  const w = Math.min(1024, Math.max(32, Math.round(safeWidth)));
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return cleanUrl;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.port !== '' && parsed.port !== '443')
  ) {
    return cleanUrl;
  }
  if (parsed.hostname === 'cdn2.fptshop.com.vn') {
    // Only the plain form `/unsafe/[WxH/][filters:.../]image` is rewritten.
    // Other Thumbor options (fit-in, smart, trim, crop, align, meta) would be
    // read as part of the image path, so those URLs are left as they are.
    const m = FPTSHOP_THUMBOR_PATH_RE.exec(parsed.pathname);
    if (!m?.[1]) return cleanUrl;
    if (FPTSHOP_THUMBOR_OPTION_RE.test(m[1])) {
      return cleanUrl;
    }
    parsed.pathname = `/unsafe/${w}x0/filters:format(webp)/${m[1]}`;
    return parsed.toString();
  }
  if (parsed.hostname === 'cdn2.cellphones.com.vn') {
    // `/x/media/catalog/product/<f>` is the full-size path the CDN serves since it moved the files
    // (DOS/Rate#3163); `/x/media//<f>` (the og:image spelling) is dead and is never sized.
    const m = CELLPHONES_MEDIA_PATH_RE.exec(parsed.pathname);
    if (!m) return cleanUrl;
    parsed.pathname = `/${w}x/${m[1]}`;
    return parsed.toString();
  }
  return cleanUrl;
}

/**
 * The widths a store CDN image's `srcSet` names, as the device renditions.
 * CellphoneS never enlarges: a 600 px original asked for at 800 comes back at
 * 600, which an `800w` entry would draw at 3/4 of its size, so its list stops
 * at 600, the size of its usual originals. FPT Shop's thumbor enlarges.
 */
const STORE_IMAGE_SRCSET_WIDTHS = [200, 400, 600, 800] as const;
const CELLPHONES_SRCSET_WIDTHS = [200, 400, 600] as const;

/**
 * A `srcSet` of a store CDN image at the widths a product hero takes, resized
 * by the CDN itself as `sizedStoreImageUrl` does. React's preload hint for the
 * hero, which a prefetch of the page applies too, then fetches one of these
 * rather than the 600-800 px original (DOS/Rate#1417). Null for a URL the CDN
 * cannot resize.
 */
export function storeImageSrcSet(
  url: string | null | undefined
): string | null {
  if (typeof url !== 'string' || !url || HAS_LONE_SURROGATE_RE.test(url)) {
    return null;
  }
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      (parsed.port !== '' && parsed.port !== '443')
    ) {
      return null;
    }
    host = parsed.hostname;
    path = parsed.pathname;
  } catch {
    return null;
  }
  // A thumbor filter other than format or quality (rotate, crop, fill...)
  // changes the picture, and the resize drops it: keep such a URL whole.
  const filters = THUMBOR_FILTERS_SEGMENT_RE.exec(path)?.[1];
  if (filters) {
    const filterParts = filters.split(':');
    for (let i = 0; i < filterParts.length; i += 1) {
      if (!THUMBOR_SAFE_FILTER_RE.test(filterParts[i]!)) {
        return null;
      }
    }
  }
  const widths =
    host === 'cdn2.cellphones.com.vn'
      ? CELLPHONES_SRCSET_WIDTHS
      : STORE_IMAGE_SRCSET_WIDTHS;
  const entries: string[] = [];
  let changed = false;
  for (let i = 0; i < widths.length; i += 1) {
    const w = widths[i]!;
    const sizedUrl: string = sizedStoreImageUrl(url, w) ?? url;
    if (sizedUrl !== url) changed = true;
    appendItem(entries, `${sizedUrl} ${w}w`);
  }
  // A URL the CDN cannot resize comes back unchanged at every width; one
  // already at one of these widths ("/200x/") changes at the others.
  if (!changed) return null;
  return entries.join(', ');
}

export function resolveProductImageUrl(
  slugOrProduct?:
    | string
    | {
        slug?: string | null;
        thumbnail?: string | null;
        images?: string[] | null;
        [key: string]: unknown;
      }
    | null,
  fallbackUrl?: string | null
): string | null {
  const safeFallback = isImageUrl(fallbackUrl) ? fallbackUrl.trim() : null;
  if (isPlainRecord(slugOrProduct)) {
    const slug = safeString(safeOwnProp(slugOrProduct, 'slug'))
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase();
    if (slug && KNOWN_LOCAL_DEVICE_IMAGES.has(slug)) {
      return `/img/devices/${slug}.jpg`;
    }
    // Stored thumbnails and listing images can be junk such as
    // "[object Object]" (DOS/Rate#810).
    const thumb = safeOwnProp(slugOrProduct, 'thumbnail');
    if (isImageUrl(thumb)) return thumb.trim();
    return (
      firstImageUrl(
        safeOwnProp(slugOrProduct, 'images') as
          readonly unknown[] | null | undefined
      ) || safeFallback
    );
  }
  const cleanStringSlug = safeString(slugOrProduct)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  if (cleanStringSlug && KNOWN_LOCAL_DEVICE_IMAGES.has(cleanStringSlug)) {
    return `/img/devices/${cleanStringSlug}.jpg`;
  }
  return safeFallback;
}

export type CanonicalCategorySlug =
  | 'smartphones'
  | 'tablets'
  | 'laptops'
  | 'smartwatches'
  | 'earbuds'
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers'
  | 'bank-savings'
  | 'internet-telecom'
  | 'supplements'
  | 'cosmetics'
  | 'mother-baby'
  | 'restaurants'
  | 'cafes'
  | 'hotels'
  | 'homestays'
  | 'dental-clinics'
  | 'gyms-fitness'
  | 'spas-aesthetics'
  | 'english-centers'
  | 'credit-cards'
  | 'monitors'
  | 'cameras'
  | 'vps-hosting'
  | 'real-estate-projects'
  | 'real-estate-developers'
  | 'real-estate-contractors'
  | 'property-management'
  | 'chains'
  | 'banks'
  | 'bank-branches'
  | 'hosting-providers'
  | 'telecom-providers'
  | 'hospitals-clinics'
  | 'schools';

export const CORE_TECH_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
] as const;

export const WAVE_E1_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
] as const;

export const WAVE_E2_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['bank-savings', 'internet-telecom'] as const;

export const WAVE_E3_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'supplements',
  'cosmetics',
  'mother-baby',
] as const;

export const WAVE_E4_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
] as const;

/** Wave E5 local place categories (DOS/Rate#1937, #1968). */
export const WAVE_E5_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
] as const;

/** Wave E5 Phase 2 service categories (DOS/Rate#1968). */
export const WAVE_E5_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['credit-cards'] as const;

/** Wave E6 hardware product categories (DOS/Rate#1976). */
export const WAVE_E6_PRODUCT_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['monitors', 'cameras'] as const;

/** Wave E6 service categories (DOS/Rate#1976). */
export const WAVE_E6_SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['vps-hosting'] as const;

/** Real Estate place categories (`entity_type = 'place'`, DOS/Rate#2082). */
export const REAL_ESTATE_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['real-estate-projects'] as const;

/** Real Estate organization categories (`entity_type = 'organization'`, DOS/Rate#2082). */
export const REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  [
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
  ] as const;

/** Multi-branch chain brand organization category (`entity_type = 'organization'`, DOS/Rate#2104). */
export const CHAIN_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['chains'] as const;

/** Financial institution organization category (`entity_type = 'organization'`, DOS/Rate#2157). */
export const BANK_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['banks'] as const;

/** Bank branch & transaction office Place category (`entity_type = 'place'`, DOS/Rate#2276). */
export const BANK_BRANCH_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['bank-branches'] as const;

/** Hospitals & Clinics Place category (`entity_type = 'place'`, DOS/Rate#3139). */
export const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['hospitals-clinics'] as const;

/** Schools Place category (`entity_type = 'place'`, DOS/Rate#3139). */
export const SCHOOL_PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'schools',
] as const;

/** Hosting & Cloud provider organization category (`entity_type = 'organization'`, DOS/Rate#2382). */
export const HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['hosting-providers'] as const;

/** Telecom & ISP provider organization category (`entity_type = 'organization'`, DOS/Rate#2382). */
export const TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['telecom-providers'] as const;

export const ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  ...CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_ORGANIZATION_CATEGORY_SLUGS,
  ...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
] as const;

export const REAL_ESTATE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
] as const;

export const ALL_CANONICAL_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...CORE_TECH_CATEGORY_SLUGS,
  ...WAVE_E1_CATEGORY_SLUGS,
  ...WAVE_E2_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E3_CATEGORY_SLUGS,
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  ...WAVE_E6_SERVICE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  ...CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
] as const;

const CANONICAL_CATEGORY_SLUG_SET = new Set<string>(
  ALL_CANONICAL_CATEGORY_SLUGS
);
const CORE_TECH_CATEGORY_SLUG_SET = new Set<string>(CORE_TECH_CATEGORY_SLUGS);
const WAVE_E1_CATEGORY_SLUG_SET = new Set<string>(WAVE_E1_CATEGORY_SLUGS);
const WAVE_E2_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E2_SERVICE_CATEGORY_SLUGS
);
const WAVE_E3_CATEGORY_SLUG_SET = new Set<string>(WAVE_E3_CATEGORY_SLUGS);
const WAVE_E4_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E4_PLACE_CATEGORY_SLUGS
);
const WAVE_E5_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E5_PLACE_CATEGORY_SLUGS
);
const WAVE_E5_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E5_SERVICE_CATEGORY_SLUGS
);
const WAVE_E6_PRODUCT_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_PRODUCT_CATEGORY_SLUGS
);
const WAVE_E6_SERVICE_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_SERVICE_CATEGORY_SLUGS
);
const REAL_ESTATE_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_PLACE_CATEGORY_SLUGS
);
const BANK_BRANCH_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  BANK_BRANCH_PLACE_CATEGORY_SLUGS
);
const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS
);
const SCHOOL_PLACE_CATEGORY_SLUG_SET = new Set<string>(
  SCHOOL_PLACE_CATEGORY_SLUGS
);
const ORGANIZATION_CATEGORY_SLUG_SET = new Set<string>(
  ORGANIZATION_CATEGORY_SLUGS
);
const REAL_ESTATE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_CATEGORY_SLUGS
);

export function isCanonicalCategorySlug(
  value: unknown
): value is CanonicalCategorySlug {
  return typeof value === 'string' && CANONICAL_CATEGORY_SLUG_SET.has(value);
}

export function isCoreTechCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && CORE_TECH_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE1CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E1_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE2ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E2_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE3CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E3_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE4PlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E4_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE5PlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E5_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE5ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E5_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE6ProductCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_PRODUCT_CATEGORY_SLUG_SET.has(value)
  );
}

export function isWaveE6ServiceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_SERVICE_CATEGORY_SLUG_SET.has(value)
  );
}

/** Wave E2, Wave E5, and Wave E6 services: masters with `entity_type = 'service'`. */
export function isServiceCategorySlug(value: unknown): boolean {
  return (
    isWaveE2ServiceCategorySlug(value) ||
    isWaveE5ServiceCategorySlug(value) ||
    isWaveE6ServiceCategorySlug(value)
  );
}

/** Wave E4, Wave E5, Real Estate project, and bank branch places: masters with `entity_type = 'place'`. */
export function isPlaceCategorySlug(value: unknown): boolean {
  return (
    isWaveE4PlaceCategorySlug(value) ||
    isWaveE5PlaceCategorySlug(value) ||
    isRealEstatePlaceCategorySlug(value) ||
    isBankBranchPlaceCategorySlug(value) ||
    isHospitalClinicPlaceCategorySlug(value) ||
    isSchoolPlaceCategorySlug(value)
  );
}

export function isBankBranchPlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && BANK_BRANCH_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isHospitalClinicPlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    HOSPITAL_CLINIC_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

export function isSchoolPlaceCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && SCHOOL_PLACE_CATEGORY_SLUG_SET.has(value);
}

export function isRealEstatePlaceCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && REAL_ESTATE_PLACE_CATEGORY_SLUG_SET.has(value)
  );
}

/** Organizations (`entity_type = 'organization'`, DOS/Rate#2082). */
export function isOrganizationCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && ORGANIZATION_CATEGORY_SLUG_SET.has(value);
}

/**
 * Non-retail `place` and `organization` entities/categories do not carry
 * retail e-commerce offers, price history, or deal radar pricing.
 */
export function isNonRetailCategoryOrEntity(
  categorySlug: unknown,
  entityType?: unknown
): boolean {
  return (
    entityType === 'place' ||
    entityType === 'organization' ||
    isPlaceCategorySlug(categorySlug) ||
    isOrganizationCategorySlug(categorySlug)
  );
}

export function isRealEstateCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && REAL_ESTATE_CATEGORY_SLUG_SET.has(value);
}

/**
 * Keep the 5 core tech categories, any populated Wave E1/E2 category, or the
 * explicitly opened category visible while hiding unseeded Wave E1/E2 tabs/cards.
 */
export function isCategoryVisibleInDirectory(
  slug: string,
  productCount: number,
  activeSlug?: string | null
): boolean {
  if (
    typeof productCount === 'number' &&
    Number.isFinite(productCount) &&
    productCount > 0
  ) {
    return true;
  }
  if (
    typeof slug === 'string' &&
    typeof activeSlug === 'string' &&
    activeSlug.length > 0 &&
    slug === activeSlug
  ) {
    return true;
  }
  return isCoreTechCategorySlug(slug);
}

export function resolveListingPriceCurrency(options: {
  currency?: string | null;
  categorySlug?: string | null;
  metadata?: unknown;
  master?: {
    slug?: string | null;
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: unknown;
    specifications?: unknown;
  } | null;
  offers?: ReadonlyArray<
    { currency?: string | null } | null | undefined
  > | null;
}): 'VND' | 'PCT' {
  if (!isPlainRecord(options)) {
    return listingCurrencyForCategory(null);
  }
  const ownCurrency = safeString(safeOwnProp(options, 'currency')).trim();
  if (ownCurrency) {
    return ownCurrency.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
  }
  let offerCurrency: 'VND' | 'PCT' | null = null;
  forEachDenseArrayItem(safeOwnProp(options, 'offers'), (offer) => {
    if (!isPlainRecord(offer)) return;
    const cur = safeString(safeOwnProp(offer, 'currency')).trim();
    if (cur) {
      offerCurrency = cur.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
      return false;
    }
  });
  if (offerCurrency) {
    return offerCurrency;
  }
  const rawOwnMeta = safeOwnProp(options, 'metadata');
  const ownMeta = isPlainRecord(rawOwnMeta) ? rawOwnMeta : null;
  const rawMaster = safeOwnProp(options, 'master');
  const safeMaster = isPlainRecord(rawMaster) ? rawMaster : null;
  const rawMasterMeta = safeOwnProp(safeMaster, 'metadata');
  const masterMeta = isPlainRecord(rawMasterMeta) ? rawMasterMeta : null;
  const ownMetaCurrency = safeOwnProp(ownMeta, 'currency');
  const masterMetaCurrency = safeOwnProp(masterMeta, 'currency');
  const metaCurrency = ownMetaCurrency ?? masterMetaCurrency;
  const cleanMetaCurrency = safeString(metaCurrency).trim();
  if (cleanMetaCurrency) {
    return cleanMetaCurrency.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
  }
  const rawCategorySlug = safeOwnProp(options, 'categorySlug');
  const cleanCategorySlug = safeString(rawCategorySlug).trim();
  const rawMasterSpecs = safeOwnProp(safeMaster, 'specifications');
  const masterSpecs = isPlainRecord(rawMasterSpecs) ? rawMasterSpecs : null;
  const resolvedCategorySlug =
    cleanCategorySlug ||
    (safeMaster
      ? getMasterProductCategorySlug({
          slug: safeString(safeOwnProp(safeMaster, 'slug')),
          name: safeString(safeOwnProp(safeMaster, 'name')) || null,
          model: safeString(safeOwnProp(safeMaster, 'model')) || null,
          category_id:
            safeString(safeOwnProp(safeMaster, 'category_id')) || null,
          metadata: masterMeta,
          specifications: masterSpecs,
        })
      : null);
  return listingCurrencyForCategory(resolvedCategorySlug);
}

const WAVE_E6_MONITOR_BUILT_IN_CAMERA_ALLOW_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)(?![\p{L}\d])|(?<![\p{L}\d])(?:apple[\s-]{0,2}(?:studio[\s-]{0,2}display|pro[\s-]{0,2}display[\s-]{0,2}xdr)|ultrasharp|ultragear|thinkvision|zenscreen|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|portable|ips)[\s-]{0,2}monitors?)(?![\p{L}\d])/iu;
const WAVE_E6_MONITOR_NON_BUILT_IN_CAMERA_RE =
  /(?<![\p{L}\d])camera[\s-]{0,2}(?:hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|an[\s-]{0,2}ninh|giám[\s-]{0,2}sát|giam[\s-]{0,2}sat|wifi|wi-fi|ip|quan[\s-]{0,2}sát|quan[\s-]{0,2}sat|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|lùi|lui|ô[\s-]{0,2}tô|o[\s-]{0,2}to|nội[\s-]{0,2}soi|noi[\s-]{0,2}soi|hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao|360)(?![\p{L}\d])/iu;
const WAVE_E6_MONITOR_CABLE_RE =
  /(?<![\p{L}\d])(?:cáp|cap)[\s-]{0,2}(?:hdmi|displayport|vga)(?![\p{L}\d])/giu;
const WAVE_E6_INCLUDED_CABLE_PREFIX_RE =
  /(?:^|[\s([/+,-])(?:có|co|kèm(?:[\s-]{1,2}theo)?|kem(?:[\s-]{1,2}theo)?|tặng|tang|hỗ[\s-]{0,2}trợ|ho[\s-]{0,2}tro|cổng|cong|gồm|gom|kết[\s-]{0,2}nối|ket[\s-]{0,2}noi)[\s-]{1,2}$/iu;
const WAVE_E6_LAPTOP_WORD_RE = /(?<![\p{L}\d])laptop(?![\p{L}\d])/giu;
const WAVE_E6_PORTABLE_MONITOR_CUE_RE =
  /(?<![\p{L}\d])(?:màn[\s-]{0,2}hình[\s-]{0,2}(?:di[\s-]{0,2}động|rời)|man[\s-]{0,2}hinh[\s-]{0,2}(?:di[\s-]{0,2}dong|roi)|portable[\s-]{0,2}monitors?|zenscreen|gram[\s-]{0,2}\+view)(?![\p{L}\d])/iu;
const WAVE_E6_PORTABLE_MONITOR_FOR_PREFIX_RE =
  /(?:^|[\s([/+,-])(?:cho|dành[\s-]{0,2}cho|danh[\s-]{0,2}cho|for|kết[\s-]{0,2}nối|ket[\s-]{0,2}noi|tương[\s-]{0,2}thích|tuong[\s-]{0,2}thich)[\s-]{1,2}(?:(?:pc|mac|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai)[\s/,&-]{1,3}){0,2}$/iu;

const WAVE_E6_CAMERA_BODY_NOUN_OPENER_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|camera[\s-]{0,2}hành[\s-]{0,2}động|camera[\s-]{0,2}hanh[\s-]{0,2}dong|action[\s-]{0,2}cam(?:era)?|máy[\s-]{0,2}quay|may[\s-]{0,2}quay|mirrorless|dslr|gopro[\s-]{0,2}(?:hero|max)|dji[\s-]{0,2}(?:osmo[\s-]{0,2}(?:action|pocket)|action[\s-]{0,2}\d|pocket[\s-]{0,2}\d)|insta360[\s-]{0,2}(?:x\d|ace|go[\s-]{0,2}\d|one))(?![\p{L}\d])/iu;
const WAVE_E6_CAMERA_BODY_LINE_OPENER_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:sony[\s-]{0,2}(?:alpha|a(?!(?:80|90|95)[jklm](?![\p{L}\d]))\d[a-z0-9-]{0,10}|zv-[a-z0-9-]{1,12}|fx\d[a-z0-9-]{0,8}|rx\d[a-z0-9-]{0,8}|ilce-[a-z0-9-]{1,12}|dsc-[a-z0-9-]{1,12})|canon[\s-]{0,2}(?:eos|powershot|ixus)|fujifilm[\s-]{0,2}(?:x(?:-[a-z0-9-]{1,12}|(?![fc]\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm)[a-z]\d{1,3}[a-z0-9-]{0,8}|100[a-z0-9]{0,4})|gfx[\s-]{0,2}\d[a-z0-9-]{0,8}|instax)|nikon[\s-]{0,2}(?:z[\s-]{0,2}(?!(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2})?\d{1,3}(?:[.,]\d)?[\s-]{0,2}mm(?![\p{L}\d]))\d[a-z0-9-]{0,8}|z[\s-]{0,2}fc?|d\d{3}[a-z0-9-]{0,8}|coolpix)|(?:panasonic[\s-]{0,2})?lumix[\s-]{0,2}(?:s|g|gh|gx|tz|lx)\d[a-z0-9-]{0,10}|om[\s-]{0,2}system[\s-]{0,2}om-\d[a-z0-9-]{0,8}|olympus[\s-]{0,2}(?:om-d|pen[\s-]{0,2}e-[a-z0-9-]{1,10}|tg-\d[a-z0-9-]{0,8})|leica[\s-]{0,2}(?:(?:q|m|sl)\d[a-z0-9-]{0,8}|d-lux|sofort)|ricoh[\s-]{0,2}gr[\s-]{0,2}(?:iii|ii|3|2)[a-z0-9-]{0,8})(?![\p{L}\d])/iu;
const WAVE_E6_CAMERA_LENS_WORD_RE =
  /(?<![\p{L}\d])(?:ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|lens)(?![\p{L}\d])/iu;
const WAVE_E6_CAMERA_NON_LENS_ACCESSORY_RE =
  /(?<![\p{L}\d])(?:đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|gimbals?|cage|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|chân[\s-]{0,2}máy(?:[\s-]{0,2}ảnh)?|chan[\s-]{0,2}may(?:[\s-]{0,2}anh)?|tripods?|monopods?|túi[\s-]{0,2}(?:đựng[\s-]{0,2})?máy[\s-]{0,2}ảnh|tui[\s-]{0,2}(?:dung[\s-]{0,2})?may[\s-]{0,2}anh|túi[\s-]{0,2}đựng|tui[\s-]{0,2}dung|ba[\s-]{0,2}lô[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}may[\s-]{0,2}anh|thẻ[\s-]{0,2}nhớ|the[\s-]{0,2}nho|memory[\s-]{0,2}cards?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|filters?|lens[\s-]{0,2}hoods?|hood|loa[\s-]{0,2}che[\s-]{0,2}nắng|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|mount[\s-]{0,2}adapters?|pin[\s-]{0,2}rời|pin[\s-]{0,2}roi|sạc[\s-]{0,2}rời|sac[\s-]{0,2}roi|tủ[\s-]{0,2}chống[\s-]{0,2}ẩm|tu[\s-]{0,2}chong[\s-]{0,2}am)(?![\p{L}\d])/iu;
const WAVE_E6_BARE_FOCAL_LENGTH_RE =
  /(?<![\p{L}\d])(?:(?:xf|xc|gf|fe|rf-?s?|ef-?[sm]?|dx|fx|dg|dc|e|z)[\s-]{0,2})?(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2}\d{1,3}|\d{1,3}(?:[.,]\d)?)[\s-]{0,2}mm(?![\p{L}\d])/iu;
const WAVE_E6_BARE_LENS_APERTURE_OR_MOUNT_RE =
  /(?<![\p{L}\d])(?:(?:f[\s/:-]{0,2}\d(?:[.,]\d{1,2})?|fujinon|nikkor|sigma|tamron|viltrox|samyang|tokina|laowa|ttartisan|7artisans|zeiss|voigtlander|sirui|meike)(?![\p{L}\d])|(?:sony[\s-]{0,2}(?:fe|e)|canon[\s-]{0,2}(?:rf-?s?|ef-?[sm]?)|nikon[\s-]{0,2}(?:z|nikkor|af-?[sp])|fujifilm[\s-]{0,2}(?:xf|xc|gf))(?:(?![\p{L}\d])|(?=\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm(?![\p{L}\d]))))/iu;
const WAVE_E6_CAMERA_LEADING_PROMO_BRACKET_RE =
  /^\s{0,4}(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}/u;
const WAVE_E6_CAMERA_LEADING_RETAIL_PREFIX_RE =
  /^(?:(?:hàng|hang)[\s-]{1,2}(?:chính[\s-]{1,2}hãng|chinh[\s-]{1,2}hang|nhập[\s-]{1,2}khẩu|nhap[\s-]{1,2}khau|mới|moi|công[\s-]{1,2}ty|cong[\s-]{1,2}ty)|chính[\s-]{1,2}hãng|chinh[\s-]{1,2}hang|nhập[\s-]{1,2}khẩu|nhap[\s-]{1,2}khau|combo|bộ|bo|full[\s-]{0,2}box|new|mới|moi)(?![\p{L}\d])[\s:!|/-]{0,4}/iu;

function stripWebCameraLeadingRetailPrefix(text: string): string {
  let rest = text.trimStart();
  for (let i = 0; i < 4; i++) {
    const before = rest;
    rest = rest.replace(WAVE_E6_CAMERA_LEADING_PROMO_BRACKET_RE, '');
    rest = rest
      .replace(WAVE_E6_CAMERA_LEADING_RETAIL_PREFIX_RE, '')
      .trimStart();
    if (rest === before) break;
  }
  return rest;
}

const WAVE_E6_CAMERA_WORD_RE = /(?<![\p{L}\d])camera(?![\p{L}\d])/iu;

function hasWebNonMonitorCameraMention(text: string): boolean {
  if (!WAVE_E6_CAMERA_WORD_RE.test(text)) return false;
  if (WAVE_E6_MONITOR_NON_BUILT_IN_CAMERA_RE.test(text)) return true;
  return !WAVE_E6_MONITOR_BUILT_IN_CAMERA_ALLOW_RE.test(text);
}

function hasWebStandaloneMonitorCable(text: string): boolean {
  WAVE_E6_MONITOR_CABLE_RE.lastIndex = 0;
  try {
    let match: RegExpExecArray | null;
    while ((match = WAVE_E6_MONITOR_CABLE_RE.exec(text)) !== null) {
      const prefix = text.slice(Math.max(0, match.index - 24), match.index);
      if (!WAVE_E6_INCLUDED_CABLE_PREFIX_RE.test(prefix)) {
        return true;
      }
    }
    return false;
  } finally {
    WAVE_E6_MONITOR_CABLE_RE.lastIndex = 0;
  }
}

function hasWebUnqualifiedLaptopToken(text: string): boolean {
  WAVE_E6_LAPTOP_WORD_RE.lastIndex = 0;
  try {
    let match = WAVE_E6_LAPTOP_WORD_RE.exec(text);
    if (!match) return false;
    if (!WAVE_E6_PORTABLE_MONITOR_CUE_RE.test(text)) return true;
    while (match !== null) {
      const prefix = text.slice(Math.max(0, match.index - 32), match.index);
      if (!WAVE_E6_PORTABLE_MONITOR_FOR_PREFIX_RE.test(prefix)) {
        return true;
      }
      match = WAVE_E6_LAPTOP_WORD_RE.exec(text);
    }
    return false;
  } finally {
    WAVE_E6_LAPTOP_WORD_RE.lastIndex = 0;
  }
}

function hasWebNonMonitorLaptopMention(
  nameText: string,
  modelText: string,
  slugText: string
): boolean {
  const titleText = `${nameText} ${modelText}`.trim();
  if (titleText) {
    if (hasWebUnqualifiedLaptopToken(titleText)) return true;
    if (WAVE_E6_PORTABLE_MONITOR_CUE_RE.test(titleText)) return false;
  }
  return hasWebUnqualifiedLaptopToken(slugText);
}

function isWebBareStandaloneLens(
  text: string,
  opensWithCameraBody: boolean
): boolean {
  return (
    !opensWithCameraBody &&
    WAVE_E6_BARE_FOCAL_LENGTH_RE.test(text) &&
    WAVE_E6_BARE_LENS_APERTURE_OR_MOUNT_RE.test(text)
  );
}

function normalizeCanonicalCategoryHint(
  hint: unknown
): CanonicalCategorySlug | null {
  if (typeof hint !== 'string') return null;
  const cleaned = truncateUtf16Safe(
    sanitizeLoneSurrogates(hint)
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase(),
    64
  );
  return isCanonicalCategorySlug(cleaned) ? cleaned : null;
}

export function getMasterProductCategorySlug(
  rawProduct: Pick<MasterProduct, 'slug'> & {
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?:
      { category_slug?: string | null } | Record<string, unknown> | null;
  },
  categorySlugById?: ReadonlyMap<string, string>
): CanonicalCategorySlug {
  const product = isPlainRecord(rawProduct) ? rawProduct : null;
  const rawCategoryId = safeOwnProp(product, 'category_id');
  const catSlugFromMap =
    typeof rawCategoryId === 'string' && rawCategoryId.length > 0
      ? safeMapGet(categorySlugById, rawCategoryId)
      : undefined;
  const rawMeta = safeOwnProp(product, 'metadata');
  const catSlugFromMeta = safeOwnProp(rawMeta, 'category_slug');
  const rawSpecs = safeOwnProp(product, 'specifications');
  const catSlugFromSpecs = safeOwnProp(rawSpecs, 'category_slug');
  // Each hint trimmed and lower-cased, and the first canonical one wins, so
  // links, the sitemap and the category-path redirect agree (DOS/Rate#1366).
  const resolvedCat =
    normalizeCanonicalCategoryHint(catSlugFromMap) ??
    normalizeCanonicalCategoryHint(catSlugFromMeta) ??
    normalizeCanonicalCategoryHint(catSlugFromSpecs);

  if (resolvedCat) {
    return resolvedCat;
  }

  const nameText = safeString(safeOwnProp(product, 'name'))
    .normalize('NFC')
    .toLowerCase();
  const modelText = safeString(safeOwnProp(product, 'model'))
    .normalize('NFC')
    .toLowerCase();
  const slugText = safeString(safeOwnProp(product, 'slug'))
    .normalize('NFC')
    .toLowerCase();
  const haystack = `${nameText} ${modelText} ${slugText}`;
  const isNonCreditCardItem =
    /(?<![\p{L}\d])(?:thẻ\s*(?:quà\s*tặng|nhớ|sim|cào|điện\s*thoại|nạp|game|garena|zing|học|tên|nhân\s*viên|từ|thang\s*máy|giữ\s*xe|bảo\s*hành|thành\s*viên|hội\s*viên|tập|bài|đồ\s*chơi)|the\s*(?:qua\s*tang|nho|sim|cao|dien\s*thoai|nap|game|hoc|ten|nhan\s*vien|tu|bao\s*hanh|thanh\s*vien|hoi\s*vien|tap|bai)|gift\s*cards?|memory\s*cards?|micro\s*sd|sd(?:xc|hc)?\s*cards?|tf\s*cards?|cfexpress|sim\s*cards?|card\s*readers?|đầu\s*đọc\s*thẻ|dau\s*doc\s*the|ví\s*(?:đựng\s*thẻ|da|nam|nữ|card)|vi\s*(?:dung\s*the|da|nam|nu|card)|(?:bao|hộp|túi|ngăn|kẹp|dây\s*đeo)\s*(?:đựng\s*|bảo\s*vệ\s*|da\s*đựng\s*)?thẻ|(?:bao|hop|tui|kep|day\s*deo)\s*(?:dung\s*|bao\s*ve\s*)?the|ốp\s*lưng|op\s*lung|bóp|bop|miếng\s*dán|mieng\s*dan|sticker|skin\s*dán|máy\s*quẹt\s*thẻ|may\s*quet\s*the|card\s*holders?|rfid\s*(?:wallet|sleeve|blocker|holder)|chống\s*rfid|flash\s*cards?|bộ\s*thẻ|bo\s*the|(?:trả\s*góp|tra\s*gop|thanh\s*toán|thanh\s*toan|giảm\s*giá|giam\s*gia)\s*(?:\d+%\s*)?(?:(?:qua|bằng|bang|với|voi)\s+)?(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung)|iphone|ipad|macbook|galaxy[\s-]*(?:s\d|z[\s-]*|a\d|m\d|tab|watch|buds)|điện[\s-]*thoại|laptop|máy[\s-]*tính|màn[\s-]*hình|man[\s-]*hinh|máy[\s-]*ảnh|may[\s-]*anh|camera|vps|hosting|tivi|tủ\s*lạnh|máy\s*giặt|điều\s*hòa|điều\s*hoà|máy\s*lạnh|máy\s*lọc\s*(?:không\s*)?khí|tai\s*nghe|airpods|apple\s*watch|smartwatch|đồng\s*hồ|smart\s*tv|oled\s*tv|qled\s*tv|xiaomi|redmi|poco|oppo|vivo|realme)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isNonCreditCardItem &&
    /(?<![\p{L}\d])(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung|credit\s*cards?|thẻ\s*(?:visa|mastercard|jcb|amex)\s*tín\s*dụng|mở\s*thẻ\s*(?:tín\s*dụng|visa|mastercard|jcb))(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'credit-cards';
  }
  if (
    /(?<![\p{L}\d])(?:gửi tiết kiệm|tiết kiệm trực tuyến|tiết kiệm online|lãi suất tiết kiệm|bank savings?|term deposit|vietcombank|acb)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'bank-savings';
  }
  if (
    /(?<![\p{L}\d])(?:gói cước internet|cáp quang|lắp mạng|home net|internet giga|vnpt|fpt telecom|fpttelecom)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'internet-telecom';
  }
  const isNonVpsHostingItem =
    /(?<![\p{L}\d])(?:chứng[\s-]{0,2}khoán|chung[\s-]{0,2}khoan|cổ[\s-]{0,2}phiếu|co[\s-]{0,2}phieu|securities|smartone|smartpro|tài[\s-]{0,2}khoản[\s-]{0,2}giao[\s-]{0,2}dịch|tai[\s-]{0,2}khoan[\s-]{0,2}giao[\s-]{0,2}dich|nha[\s-]{0,2}khoa|khách[\s-]{0,2}sạn|khach[\s-]{0,2}san|homestay|nhà[\s-]{0,2}hàng|nha[\s-]{0,2}hang|quán[\s-]{0,2}cà[\s-]{0,2}phê|quan[\s-]{0,2}ca[\s-]{0,2}phe|spa|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|laptop|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|tablet|tivi|smart[\s-]{0,2}tv|màn[\s-]{0,2}hình|man[\s-]{0,2}hinh|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|camera|tai[\s-]{0,2}nghe|airpods|smartwatch|đồng[\s-]{0,2}hồ|tủ[\s-]{0,2}lạnh|máy[\s-]{0,2}giặt|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|máy[\s-]{0,2}lạnh|máy[\s-]{0,2}lọc|router|switch|cáp[\s-]{0,2}mạng|ổ[\s-]{0,2}cứng[\s-]{0,2}di[\s-]{0,2}động|box[\s-]{0,2}ssd|ốp[\s-]{0,2}lưng|túi[\s-]{0,2}đựng|sách|khóa[\s-]{0,2}học|khoa[\s-]{0,2}hoc)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isNonVpsHostingItem &&
    /(?<![\p{L}\d])(?:cloud[\s-]{0,2}vps|vps[\s-]{0,2}(?:hosting|kvm|nvme|ssd|cloud|giá[\s-]{0,2}rẻ|gia[\s-]{0,2}re|việt[\s-]{0,2}nam|viet[\s-]{0,2}nam|vn|pro|tier|plan|gói|goi|vm\d{1,3}|linux|windows|cao[\s-]{0,2}cấp|cao[\s-]{0,2}cap|chuyên[\s-]{0,2}nghiệp|chuyen[\s-]{0,2}nghiep|starter|basic|standard|business|enterprise|gpu|storage|nhanhoa|nh[aâ]n[\s-]{0,2}h[oò]a|pavietnam|p\.?[\s-]{0,2}a\.?[\s-]{0,2}vi[eệ]t[\s-]{0,2}nam|hostvn|bkns|longvan|long[\s-]{0,2}v[aâ]n|vinahost|\d{1,3}(?:[\s-]{0,2}(?:vcpu|core|gb))?)|thuê[\s-]{0,2}vps|thue[\s-]{0,2}vps|gói[\s-]{0,2}vps|goi[\s-]{0,2}vps|máy[\s-]{0,2}chủ[\s-]{0,2}ảo|may[\s-]{0,2}chu[\s-]{0,2}ao|cloud[\s-]{0,2}server|thuê[\s-]{0,2}máy[\s-]{0,2}chủ|thue[\s-]{0,2}may[\s-]{0,2}chu|dedicated[\s-]{0,2}server|(?:web|wordpress|ssd|nvme|cloud|business|reseller|linux|windows|seo|email)[\s-]{0,2}hosting|thuê[\s-]{0,2}hosting|thue[\s-]{0,2}hosting|gói[\s-]{0,2}hosting|goi[\s-]{0,2}hosting|chỗ[\s-]{0,2}đặt[\s-]{0,2}máy[\s-]{0,2}chủ|cho[\s-]{0,2}dat[\s-]{0,2}may[\s-]{0,2}chu|colocation)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'vps-hosting';
  }
  if (
    /(?<![\p{L}\d])(?:máy lọc không khí|air purifier|lọc không khí)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'air-purifiers';
  }
  if (
    /(?<![\p{L}\d])(?:máy giặt|washing machine|washer)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'washing-machines';
  }
  if (
    /(?<![\p{L}\d])(?:tủ lạnh|refrigerator|fridge)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'refrigerators';
  }
  if (
    /(?<![\p{L}\d])(?:điều hòa|điều hoà|máy lạnh|air conditioner)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'air-conditioners';
  }
  if (
    (/(?<![\p{L}\d])tivi(?![\p{L}\d])/iu.test(haystack) ||
      /(?<![\p{L}\d])(?:smart|google|android|qled|oled|mini led)\s*tv(?![\p{L}\d])/iu.test(
        haystack
      )) &&
    !/(?<![\p{L}\d])(?:apple tv|tv box)(?![\p{L}\d])/iu.test(haystack)
  ) {
    return 'tvs';
  }
  if (
    /apple watch|galaxy watch|garmin|coros|suunto|fitbit|xiaomi watch|redmi watch|huawei watch|watch gt|watch fit|watch d|amazfit|miband|smart band|smartwatch|đồng hồ thông minh/i.test(
      haystack
    )
  ) {
    return 'smartwatches';
  }
  if (
    /\b(?:airpods|galaxy\s*buds|redmi[\s-]{0,2}buds|wf-1000xm|wh-1000xm|linkbuds|quietcomfort|momentum[\s-]{0,2}true[\s-]{0,2}wireless|tour[\s-]{0,2}pro|live[\s-]{0,2}(?:beam|pro|buds)|tune[\s-]{0,2}(?:beam|buds|flex)|wave[\s-]{0,2}(?:beam|buds|flex)|liberty \d|space a40|soundcore|sound\s{0,2}peats|bowie[\s-]{0,2}(?:m|e|wm|ma|ez)\d|freebuds|nothing ear|pixel[\s-]{0,2}buds|beats[\s-]{0,2}(?:fit|studio[\s-]{0,2}buds|solo[\s-]{0,2}buds)|powerbeats|enco[\s-]{0,2}(?:air|buds|free|w\d|x\d)|neobuds|openrun|openfit|openswim|earbuds|tai nghe)/i.test(
      haystack
    )
  ) {
    return 'earbuds';
  }
  if (
    /ipad|galaxy tab|xiaomi pad|matepad|redmi pad|tab s\d|tab a\d|tab p\d|tab m\d|oneplus pad|oppo pad|vivo pad|honor pad|surface pro|tablet|máy tính bảng/i.test(
      haystack
    )
  ) {
    return 'tablets';
  }
  // Wave E6 monitors run after appliances/watches/earbuds/tablets and before laptops so
  // monitor lines (TUF Gaming VG, ROG Strix XG, Legion R27, HP OMEN 27q) are not shadowed.
  // All repetitions are strictly bounded to prevent polynomial ReDoS (CodeQL).
  const isNonMonitorItem =
    /(?<![\p{L}\d])(?:điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|may[\s-]{0,2}tinh[\s-]{0,2}(?:xach[\s-]{0,2}tay|bang)|ultrabook|tablet|rog[\s-]{0,2}(?:zephyrus|flow|strix(?![\s-]{0,2}(?:(?:oled|qd[\s-]{0,2}oled)[\s-]{0,2})?xg))|tuf[\s-]{0,2}(?:gaming[\s-]{0,2}(?:a\d{2}|f\d{2}|dash)|dash[\s-]{0,2}f\d{2})|legion[\s-]{0,2}(?:[579]i?|pro|slim|go|s\d{1,2}i?|[ry][79]\d{3}[a-z]?)|predator[\s-]{0,2}(?:helios|triton)|nitro[\s-]{0,2}(?:5|16|17|v(?![a-z])(?:[\s-]{0,2}\d{1,2})?)|xps[\s-]{0,2}\d{2}|(?<!rog[\s-])swift[\s-]{0,2}(?:go|edge|x[\s-]{0,2}1[46]|(?:1|3|5|7|14|16)(?![\p{L}\d]|"|''))|proart[\s-]{0,2}(?:p\d{2}|px\d{2}|pz\d{2}|studiobook)|omen[\s-]{0,2}1[4-7][a-z]?|zenbook|vivo[\s-]{0,2}book|thinkpad|ideapad|inspiron|latitude|vostro|pavilion|envy|elitebook|probook|victus|katana|cyborg|stealth|raider|razer[\s-]{0,2}blade|lg[\s-]{0,2}gram(?![\s-]{0,2}\+view)|surface[\s-]{0,2}(?:laptop|pro|book|go)|ryzen[\s-]{0,2}ai|core[\s-]{0,2}i[3579]|core[\s-]{0,2}ultra|geforce[\s-]{0,2}rtx|rtx[\s-]{0,2}\d{4}|máy[\s-]{0,2}lọc[\s-]{0,2}(?:không[\s-]{0,2})?khí|may[\s-]{0,2}loc[\s-]{0,2}(?:khong[\s-]{0,2})?khi|air[\s-]{0,2}purifier|máy[\s-]{0,2}giặt|may[\s-]{0,2}giat|tủ[\s-]{0,2}lạnh|tu[\s-]{0,2}lanh|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|dieu[\s-]{0,2}hoa|máy[\s-]{0,2}lạnh|may[\s-]{0,2}lanh|tivi|smart[\s-]{0,2}tv|google[\s-]{0,2}tv|android[\s-]{0,2}tv|4k[\s-]{0,2}tv|8k[\s-]{0,2}tv|uhd[\s-]{0,2}tv|mini[\s-]{0,2}led[\s-]{0,2}tv|oled[\s-]{0,2}tv|qled[\s-]{0,2}tv|bravia|galaxy[\s-]{0,2}(?:s\d{1,3}|z[\s-]{0,2}fold|z[\s-]{0,2}flip|z[\s-]{0,2}\d|a\d{1,3}|m\d{1,3}|tab|watch|buds)|xiaomi[\s-]{0,2}1\d[a-z]?(?![\s-]{0,2}(?:inch|in(?![\p{L}\d])|"|''|″))|redmi|poco|oneplus|pixel[\s-]{0,2}\d|honor[\s-]{0,2}magic|oppo|vivo(?![\s-]{0,2}(?:view|display))|realme|matepad|xiaomi[\s-]{0,2}pad|redmi[\s-]{0,2}pad|garmin|apple[\s-]{0,2}watch|galaxy[\s-]{0,2}watch|amazfit|jbl[\s-]{0,2}tour|smartwatch|đồng[\s-]{0,2}hồ|tai[\s-]{0,2}nghe|airpods|earbuds?|sạc[\s-]{0,2}dự[\s-]{0,2}phòng|sac[\s-]{0,2}du[\s-]{0,2}phong|pin[\s-]{0,2}dự[\s-]{0,2}phòng|pin[\s-]{0,2}du[\s-]{0,2}phong|power[\s-]{0,2}bank|màn[\s-]{0,2}hình[\s-]{0,2}android|man[\s-]{0,2}hinh[\s-]{0,2}android|dvd[\s-]{0,2}android|carplay|zestech|gotech|oledpro|bravigo|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|ô[\s-]{0,2}tô|o[\s-]{0,2}to|xe[\s-]{0,2}hơi|xe[\s-]{0,2}hoi|android[\s-]{0,2}box|thay[\s-]{0,2}màn[\s-]{0,2}hình|thay[\s-]{0,2}man[\s-]{0,2}hinh|màn[\s-]{0,2}hình[\s-]{0,2}(?:thay[\s-]{0,2}thế|thay[\s-]{0,2}the|zin|bóc[\s-]{0,2}máy|boc[\s-]{0,2}may|linh[\s-]{0,2}kiện|linh[\s-]{0,2}kien|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|laptop|iphone|ipad)|man[\s-]{0,2}hinh[\s-]{0,2}(?:thay[\s-]{0,2}the|zin|boc[\s-]{0,2}may|linh[\s-]{0,2}kien|dien[\s-]{0,2}thoai|laptop|iphone|ipad)|ép[\s-]{0,2}kính|ep[\s-]{0,2}kinh|giá[\s-]{0,2}treo|gia[\s-]{0,2}treo|tay[\s-]{0,2}(?:đỡ|do|nâng|nang)|arm[\s-]{0,2}màn[\s-]{0,2}hình|arm[\s-]{0,2}man[\s-]{0,2}hinh|chân[\s-]{0,2}đế[\s-]{0,2}rời|chan[\s-]{0,2}de[\s-]{0,2}roi|dán[\s-]{0,2}màn[\s-]{0,2}hình|dan[\s-]{0,2}man[\s-]{0,2}hinh|kính[\s-]{0,2}cường[\s-]{0,2}lực|kinh[\s-]{0,2}cuong[\s-]{0,2}luc|miếng[\s-]{0,2}dán|mieng[\s-]{0,2}dan|tấm[\s-]{0,2}bảo[\s-]{0,2}vệ|tam[\s-]{0,2}bao[\s-]{0,2}ve|đèn[\s-]{0,2}treo[\s-]{0,2}màn[\s-]{0,2}hình|den[\s-]{0,2}treo[\s-]{0,2}man[\s-]{0,2}hinh|monitor[\s-]{0,2}(?:arm|mount|stand|light[\s-]{0,2}bar|riser|hood|protector|cable)|screen[\s-]{0,2}protectors?|baby[\s-]{0,2}monitor|blood[\s-]{0,2}pressure[\s-]{0,2}monitor|heart[\s-]{0,2}rate[\s-]{0,2}monitor|máy[\s-]{0,2}đo[\s-]{0,2}huyết[\s-]{0,2}áp|may[\s-]{0,2}do[\s-]{0,2}huyet[\s-]{0,2}ap)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
    hasWebNonMonitorCameraMention(haystack) ||
    hasWebStandaloneMonitorCable(haystack) ||
    hasWebNonMonitorLaptopMention(nameText, modelText, slugText);
  if (
    !isNonMonitorItem &&
    (/(?<![\p{L}\d])(?:màn[\s-]{0,2}hình[\s-]{0,2}(?:máy[\s-]{0,2}tính|pc|gaming|đồ[\s-]{0,2}họa|đồ[\s-]{0,2}hoạ|chuyên[\s-]{0,2}đồ[\s-]{0,2}họa|văn[\s-]{0,2}phòng|rời|di[\s-]{0,2}động|chơi[\s-]{0,2}game|ultrawide|tương[\s-]{0,2}tác)|man[\s-]{0,2}hinh[\s-]{0,2}(?:may[\s-]{0,2}tinh|pc|gaming|do[\s-]{0,2}hoa|chuyen[\s-]{0,2}do[\s-]{0,2}hoa|van[\s-]{0,2}phong|roi|di[\s-]{0,2}dong|choi[\s-]{0,2}game|ultrawide|tuong[\s-]{0,2}tac)|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|portable|ips)[\s-]{0,2}monitors?|apple[\s-]{0,2}(?:studio[\s-]{0,2}display|pro[\s-]{0,2}display[\s-]{0,2}xdr)|ultrasharp|zenscreen|odyssey[\s-]{0,2}(?:g\d[a-z0-9-]{0,12}|neo|oled|ark)|proart(?:[\s-]{0,2}display|[\s-]{0,2}pa(?:2[2-9]|3[0-9])[a-z0-9-]{1,13})|tuf[\s-]{0,2}gaming[\s-]{0,2}vg\d[a-z0-9-]{0,12}|rog[\s-]{0,2}(?:strix|swift)[\s-]{0,2}(?:(?:oled|qd[\s-]{0,2}oled)[\s-]{0,2})?(?:xg|pg)\d[a-z0-9-]{0,12}|ultragear|benq[\s-]{0,2}(?:mobiuz|(?:pd|sw|gw|ex)\d[a-z0-9-]{0,12}|zowie[\s-]{0,2}xl\d[a-z0-9-]{0,12})|zowie[\s-]{0,2}xl\d[a-z0-9-]{0,12}|viewsonic[\s-]{0,2}(?:vx|vg|va|vp|xg|omni)\d[a-z0-9-]{0,12}|aoc[\s-]{0,2}(?:(?:24g|27g|q27g|cu34|c24g|c27g|ag|24b|27b)[a-z0-9-]{0,12}|agon)|msi[\s-]{0,2}(?:optix|modern[\s-]{0,2}md\d[a-z0-9-]{0,12}|pro[\s-]{0,2}mp\d[a-z0-9-]{0,12}|g(?:2[4-9]|3[0-9])\d{0,2}[a-z][a-z0-9-]{0,12}|(?:mpg|mag)[\s-]{0,2}(?:(?:2[4-9]|3[0-9]|4[0-9])\d[a-z0-9-]{0,12}|artymis|qd[\s-]{0,2}oled|qr[a-z0-9-]{0,10}|cq[a-z0-9-]{0,10}|curv[a-z0-9-]{0,10}))|gigabyte[\s-]{0,2}(?:m27|m28|m32|g24|g27|g32|gs27|gs32|fo\d|fi\d|aorus[\s-]{0,2}(?:fo|fi|fv|co))[a-z0-9-]{0,12}|dell[\s-]{0,2}(?:ultrasharp|u|p|s|e|g|se|aw)(?:19|2[0-9]|3[0-9]|4[0-9])\d{2}[a-z0-9-]{0,12}|alienware[\s-]{0,2}aw\d{4}[a-z0-9-]{0,12}|lg[\s-]{0,2}(?:(?:2[2-9]|3[0-8])(?:up|uk|ul|un|uq)[a-z0-9-]{0,12}|(?:2[2-9]|3[0-9]|4[0-9])(?:gp|gn|gr|gs|gq|gl|gx|mr|mp|mn|ba|bp|bq|wq|wn|wp|sr|bn)[a-z0-9-]{0,12}|dualup|ergo)|philips[\s-]{0,2}(?:evnia|(?:2[2-9]|3[0-9]|4[0-9])[a-z]\d[a-z0-9-]{0,12})|hkc[\s-]{0,2}(?:mg|mb|ant|gs|g\d)[a-z0-9-]{0,12}|ktc[\s-]{0,2}(?:h|m|g)\d{2}[a-z0-9-]{0,12}|acer[\s-]{0,2}(?:nitro[\s-]{0,2}(?:vg|xv|kg|ed|qg|xf)|predator[\s-]{0,2}(?:xb|x(?:2[4-9]|3[0-9]|4[0-9])|cg)|(?:ka|ek|sa)\d{3})[a-z0-9-]{0,12}|lenovo[\s-]{0,2}(?:thinkvision|legion[\s-]{0,2}(?:r|y|g)(?:2[4-9]|3[0-9]|4[0-9])[a-z][a-z0-9-]{0,12})|hp[\s-]{0,2}(?:omen[\s-]{0,2}(?:2[4-9]|3[0-9])[a-z][a-z0-9-]{0,12}|(?:e|m|z)(?:2[2-9]|3[0-9])[a-z0-9-]{0,10})|xiaomi[\s-]{0,2}(?:mi[\s-]{0,2})?(?:desktop[\s-]{0,2}monitor|gaming[\s-]{0,2}monitor|curved[\s-]{0,2}gaming[\s-]{0,2}monitor|(?:g24|g27|a24|a27|p27)[a-z0-9-]{0,12}))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)(?![\p{L}\d])/iu.test(
        haystack
      ))
  ) {
    return 'monitors';
  }
  if (
    /macbook|thinkpad|zenbook|vivobook|inspiron|xps|latitude|legion|ideapad|lenovo\s+yoga|yoga\s+(?:slim|pro|book|duet|c?\d)|loq|rog|tuf|omen|victus|pavilion|spectre|envy|elitebook|probook|zbook|swift|aspire|predator|nitro|prestige|stealth|raider|katana|cyborg|modern \d|matebook|gram|surface laptop|ultrabook|laptop|máy tính xách tay/i.test(
      haystack
    )
  ) {
    return 'laptops';
  }
  const compatTargetMatch =
    /(?<![\p{L}\d])(?:cho|for|dành[\s-]{0,2}cho|danh[\s-]{0,2}cho)[\s-]{1,2}(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|mirrorless|dslr|sony|canon|nikon|fujifilm|gopro|dji|insta360)(?![\p{L}\d])/iu.exec(
      haystack
    );
  const hasCameraAccessoryCompat =
    compatTargetMatch !== null &&
    /(?<![\p{L}\d])(?:lens|ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|tripods?|chân[\s-]{0,2}máy|chan[\s-]{0,2}may|túi|tui|ba[\s-]{0,2}lô|balo|filters?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|flash|gimbals?|cage|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|pin|sạc|sac|hoods?|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|micro|mic)(?![\p{L}\d])/iu.test(
      haystack.slice(0, compatTargetMatch.index)
    );
  const cameraOpenerText = stripWebCameraLeadingRetailPrefix(haystack);
  const opensWithCameraNoun =
    WAVE_E6_CAMERA_BODY_NOUN_OPENER_RE.test(cameraOpenerText);
  const opensWithCameraBody =
    opensWithCameraNoun ||
    WAVE_E6_CAMERA_BODY_LINE_OPENER_RE.test(cameraOpenerText);
  const isNonCameraItem =
    /(?<![\p{L}\d])(?:điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|laptop|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|tablet|galaxy[\s-]{0,2}(?:s\d{1,3}|z[\s-]{0,2}fold|z[\s-]{0,2}flip|z[\s-]{0,2}\d|a\d{1,3}|m\d{1,3}|tab|watch|buds)|redmi|poco|oppo|vivo|realme|smartwatch|đồng[\s-]{0,2}hồ|tai[\s-]{0,2}nghe|airpods|tivi|bravia|qd[\s-]{0,2}oled|smart[\s-]{0,2}tv|oled[\s-]{0,2}tv|qled[\s-]{0,2}tv|4k[\s-]{0,2}tv|8k[\s-]{0,2}tv|uhd[\s-]{0,2}tv|google[\s-]{0,2}tv|android[\s-]{0,2}tv|mini[\s-]{0,2}led[\s-]{0,2}tv|(?:4[0-9]|5[0-9]|6[0-9]|7[0-9]|8[0-9]|9[0-9])[\s-]{0,2}(?:inch|in(?![\p{L}\d])|"|'')|màn[\s-]{0,2}hình[\s-]{0,2}(?:máy[\s-]{0,2}tính|pc|gaming|cong)|man[\s-]{0,2}hinh[\s-]{0,2}(?:may[\s-]{0,2}tinh|pc|gaming|cong)|camera[\s-]{0,2}(?:hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|an[\s-]{0,2}ninh|giám[\s-]{0,2}sát|giam[\s-]{0,2}sat|wifi|wi-fi|ip|quan[\s-]{0,2}sát|quan[\s-]{0,2}sat|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|lùi|lui|ô[\s-]{0,2}tô|o[\s-]{0,2}to|xe[\s-]{0,2}hơi|xe[\s-]{0,2}hoi|xe[\s-]{0,2}máy|xe[\s-]{0,2}may|nội[\s-]{0,2}soi|noi[\s-]{0,2}soi|cửa|chuông[\s-]{0,2}cửa|360[\s-]{0,2}(?:wifi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|ezviz|imou|tapo|xiaomi|yoosee))|dash[\s-]{0,2}cam|dashcam|cctv|security[\s-]{0,2}camera|ip[\s-]{0,2}camera|ezviz|imou|tapo[\s-]{0,2}c\d|yoosee|hikvision|dahua|kbvision|webcam|web[\s-]{0,2}cam|flycam|drone|mavic|đồ[\s-]{0,2}chơi|do[\s-]{0,2}choi|trẻ[\s-]{0,2}em|tre[\s-]{0,2}em|cho[\s-]{0,2}bé|cho[\s-]{0,2}be)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
    hasCameraAccessoryCompat ||
    /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|lens|chân[\s-]{0,2}máy|chan[\s-]{0,2}may|tripods?|monopods?|gimbals?|túi[\s-]{0,2}(?:đựng[\s-]{0,2})?máy[\s-]{0,2}ảnh|tui[\s-]{0,2}(?:dung[\s-]{0,2})?may[\s-]{0,2}anh|ba[\s-]{0,2}lô[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}may[\s-]{0,2}anh|thẻ[\s-]{0,2}nhớ|the[\s-]{0,2}nho|memory[\s-]{0,2}cards?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|filters?|lens[\s-]{0,2}hoods?|hood|loa[\s-]{0,2}che[\s-]{0,2}nắng|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|mount[\s-]{0,2}adapters?|pin[\s-]{0,2}(?:rời|roi|sạc|sac|dự[\s-]{0,2}phòng|du[\s-]{0,2}phong|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh)|sạc[\s-]{0,2}rời|sac[\s-]{0,2}roi|đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|tủ[\s-]{0,2}chống[\s-]{0,2}ẩm|tu[\s-]{0,2}chong[\s-]{0,2}am|nắp[\s-]{0,2}(?:ống[\s-]{0,2}kính|lens|body)|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|cage|ốp|miếng[\s-]{0,2}dán|dây[\s-]{0,2}đeo)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
    (!opensWithCameraNoun &&
      WAVE_E6_CAMERA_NON_LENS_ACCESSORY_RE.test(haystack)) ||
    (!opensWithCameraBody &&
      (WAVE_E6_CAMERA_LENS_WORD_RE.test(haystack) ||
        isWebBareStandaloneLens(haystack, opensWithCameraBody)));
  if (
    !isNonCameraItem &&
    /(?<![\p{L}\d])(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|mirrorless|dslr|action[\s-]{0,2}cam(?:era)?|camera[\s-]{0,2}(?:hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao)|máy[\s-]{0,2}quay[\s-]{0,2}(?:phim|vlog|cầm[\s-]{0,2}tay|hành[\s-]{0,2}động|360)|gopro[\s-]{0,2}(?:hero(?:[\s-]{0,2}(?:\d[a-z0-9-]{0,8}|max|mini|black))?|max)|dji[\s-]{0,2}(?:osmo[\s-]{0,2}(?:action|pocket)|action[\s-]{0,2}\d[a-z0-9-]{0,8}|pocket[\s-]{0,2}\d[a-z0-9-]{0,8})|insta360[\s-]{0,2}(?:x\d[a-z0-9-]{0,8}|ace|go[\s-]{0,2}\d[a-z0-9-]{0,8}|one[\s-]{0,2}(?:rs|r|x))|sony[\s-]{0,2}(?:alpha|a(?!(?:80|90|95)[jklm](?![\p{L}\d]))\d[a-z0-9-]{0,10}|zv-[a-z0-9-]{1,12}|fx\d[a-z0-9-]{0,8}|rx\d[a-z0-9-]{0,8}|ilce-[a-z0-9-]{1,12}|dsc-[a-z0-9-]{1,12})|canon[\s-]{0,2}(?:eos|powershot|ixus)|fujifilm[\s-]{0,2}(?:x(?:-[a-z0-9-]{1,12}|(?![fc]\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm)[a-z]\d{1,3}[a-z0-9-]{0,8}|100[a-z0-9]{0,4})|gfx[\s-]{0,2}\d[a-z0-9-]{0,8}|instax)|nikon[\s-]{0,2}(?:z[\s-]{0,2}(?!(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2})?\d{1,3}(?:[.,]\d)?[\s-]{0,2}mm(?![\p{L}\d]))\d[a-z0-9-]{0,8}|z[\s-]{0,2}fc?|d\d{3}[a-z0-9-]{0,8}|coolpix)|(?:panasonic[\s-]{0,2})?lumix[\s-]{0,2}(?:s|g|gh|gx|tz|lx)\d[a-z0-9-]{0,10}|om[\s-]{0,2}system[\s-]{0,2}om-\d[a-z0-9-]{0,8}|olympus[\s-]{0,2}(?:om-d|pen[\s-]{0,2}e-[a-z0-9-]{1,10}|tg-\d[a-z0-9-]{0,8})|leica[\s-]{0,2}(?:(?:q|m|sl)\d[a-z0-9-]{0,8}|d-lux|sofort)|ricoh[\s-]{0,2}gr[\s-]{0,2}(?:iii|ii|3|2)[a-z0-9-]{0,8})(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'cameras';
  }
  if (
    /(?<![\p{L}\d])(?:mỹ phẩm|kem chống nắng|sữa rửa mặt|nước tẩy trang|kem dưỡng|son môi|tinh chất|serum|toner|retinol|niacinamide|miếng dán (?:mụn|lột mụn|trắng răng)|cosmetics?|skincare(?![\s-]*(?:spa|clinic|salon)(?![\p{L}\d]))|la roche-posay|bioderma|cerave)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'cosmetics';
  }
  if (
    /(?<![\p{L}\d])(?:thực phẩm chức năng|tpcn|viên uống|collagen|omega[\s-]?3|vitamin[\s-]?[a-z0-9]+|glucosamine|men vi sinh|bổ sung dinh dưỡng|whey\s*protein|creatine|supplements?|blackmores|doppelherz)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'supplements';
  }
  if (
    /(?<![\p{L}\d])(?:mẹ và bé|mẹ & bé|mother[- ]?baby|tã dán|tã quần|bỉm|sữa bột|sữa công thức|bình sữa|xe đẩy em bé|xe đẩy trẻ em|huggies|pampers|merries|moony|enfamil|similac|aptamil)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'mother-baby';
  }
  if (
    /(?<![\p{L}\d])(?:homestays?|home stay|farmstay|villa nghỉ dưỡng|bungalow|căn hộ nghỉ dưỡng)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'homestays';
  }
  if (
    /(?<![\p{L}\d])(?:khách sạn|khu nghỉ dưỡng|hotels?|resorts?|intercontinental|marriott|hilton|sheraton|melia|vinpearl|novotel|pullman)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'hotels';
  }
  if (
    /(?<![\p{L}\d])(?:quán cà phê|tiệm cà phê|tiệm trà|trà sữa|coffee shop|coffee house|highlands coffee|phúc long|starbucks|katinat|cộng cà phê|cong caphe|cafes?|café|espresso bar|roastery)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'cafes';
  }
  if (
    /(?<![\p{L}\d])(?:nhà hàng|quán ăn|quán nhậu|restaurants?|bistro|buffet|lẩu|nướng bbq|quán phở|bún chả|cơm tấm|haidilao|manwah|gogi house|kichi kichi|pizza 4p)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'restaurants';
  }
  // Wave E5 places run after Wave E3 retail checks and reject retail product nouns
  // (e.g. gym bags/mats/gloves/shakers/supplements, oral-care devices/consumables,
  // exercise machines, spa skincare/beauty devices, English textbooks/flashcards/pens/toys)
  // while keeping Vietnamese district names like Tan Binh / Binh Thanh unblocked
  // (DOS/Rate#1937, DOS/Rate#1943, DOS/Rate#1968).
  const hasRetailEssentialOil =
    /(?<![\p{L}\d])(?:tinh\s*dầu|tinh\s*dau)(?![\p{L}\d])/iu.test(haystack) &&
    (/(?<![\p{L}\d])(?:chai|lọ|(?:\d+\s*)?(?:ml|lít|lit)|máy\s*xông|may\s*xong|đèn\s*xông|den\s*xong)(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      !/(?<![\p{L}\d])(?:spa|massage|mát\s*xa|thẩm\s*mỹ|tham\s*my|clinic)(?![\p{L}\d])/iu.test(
        haystack
      ));
  const isWaveE5RetailProduct =
    hasRetailEssentialOil ||
    /(?<![\p{L}\d])(?:túi|thảm|găng|bình\s*(?:lắc|nước|giữ\s*nhiệt|thể\s*thao|uống|xịt|đựng|tập)|shaker|dây|whey|creatine|protein|bcaa|bàn\s*chải|máy\s*tăm|tăm\s*nước|miếng\s*dán|kem|gel|nước\s*súc\s*miệng|chỉ\s*nha\s*khoa|tăm\s*chỉ|sáp\s*(?:nha\s*khoa|wax)|xịt\s*(?:thơm\s*miệng|khoáng)|xit\s*khoang|bột\s*(?:tẩy\s*trắng|trắng\s*răng|đánh\s*răng|protein|whey)|máng\s*(?:tẩy\s*trắng|chống\s*nghiến)|tạ\s*(?:tay|đơn|đòn|ấm|bánh|chân|tập)|đai\s*(?:lưng|tập|kháng\s*lực|quấn)|khăn\s*(?:tập|gym|lau)|(?:quần|áo|giày)\s*(?:tập|gym|yoga|thể\s*thao)|bóng\s*(?:tập|yoga)|gạch\s*yoga|xà\s*đơn|máy\s*(?:chạy\s*bộ|tập|massage|mát\s*xa|triệt\s*lông|rửa\s*mặt|xông\s*(?:mặt|hơi)|hút\s*mụn|nâng\s*cơ|đẩy\s*tinh\s*chất|làm\s*đẹp|chăm\s*sóc\s*da|cạo\s*râu|sấy\s*tóc|uốn\s*tóc|phiên\s*dịch|học\s*tiếng\s*anh|đọc\s*sách|nghe\s*tiếng\s*anh)|may\s*(?:chay\s*bo|tap|massage|mat\s*xa|triet\s*long|rua\s*mat|xong\s*(?:mat|hoi)|hut\s*mun|nang\s*co|lam\s*dep|phien\s*dich|hoc\s*tieng\s*anh)|giàn\s*(?:tạ|tập)|(?<!khong\s)(?<!thoi\s)(?<!không\s)(?<!thời\s)gian\s*(?:ta|tap)|xe\s*đạp\s*tập|xe\s*dap\s*tap|ghế\s*(?:tập|đẩy\s*tạ|massage)|ghe\s*(?:tap|day\s*ta|massage)|giường\s*(?:spa|massage|gội)|giuong\s*(?:spa|massage|goi)|serum|lotion|toner|essence|ampoule|dầu\s*(?:massage|gội|xả|dưỡng)|dau\s*(?:massage|goi|xa|duong)|mặt\s*nạ|mat\s*na|sữa\s*(?:dưỡng|tắm|rửa\s*mặt)|sua\s*(?:duong|tam|rua\s*mat)|tẩy\s*tế\s*bào\s*chết|tay\s*te\s*bao\s*chet|nước\s*hoa|nuoc\s*hoa|(?:kem|bột|bot|sữa|sua|set|hũ|hu|tuýp|tuyp|chai)\s*(?:ủ\s*trắng|u\s*trang)|tắm\s*trắng\s*(?:tại\s*nhà|body)|đèn\s*(?:led\s*spa|chiếu\s*sinh\s*học|xông\s*tinh\s*dầu)|bồn\s*(?:ngâm\s*chân|tắm\s*spa)|(?:cây|thanh)\s*lăn|miếng\s*lột|wax\s*lông|bộ\s*dụng\s*cụ\s*(?:nặn\s*mụn|spa|làm\s*đẹp)|nến\s*thơm|muối\s*tắm|đá\s*massage|facial\s*(?:steamer|device|roller|brush|mask)|(?:eye|sheet|face)\s*mask|massage\s*(?:gun|chair|oil|machine)|epilator|ipl\s*device|sách|sach|(?:sách|sach|bộ|bo|cuốn|cuon|tập|tap|combo)\s*(?:giáo\s*trình|giao\s*trinh)|^\s*(?:giáo\s*trình|giao\s*trinh)|tài\s*liệu\s*(?:luyện\s*thi|ôn\s*thi|học|tiếng\s*anh|ielts|toeic)|tai\s*lieu\s*(?:luyen\s*thi|on\s*thi|hoc|tieng\s*anh|ielts|toeic)|từ\s*điển|tu\s*dien|flash\s*cards?|thẻ\s*(?:học|từ\s*vựng|flashcard)|the\s*(?:hoc|tu\s*vung)|bút\s*(?:chấm\s*đọc|thông\s*minh|dịch|scan|từ\s*điển)|but\s*(?:cham\s*doc|thong\s*minh|dich|scan)|bảng\s*(?:chữ\s*cái|học\s*tiếng\s*anh)|đồ\s*chơi|do\s*choi|truyện\s*(?:song\s*ngữ|tiếng\s*anh|tranh)|truyen\s*(?:song\s*ngu|tieng\s*anh)|vở\s*(?:tập\s*viết|bài\s*tập|ghi\s*chép)|vo\s*(?:tap\s*viet|bai\s*tap)|bộ\s*(?:sách|đề\s*thi|thẻ\s*học|tài\s*liệu)|bo\s*(?:sach|de\s*thi|the\s*hoc)|textbooks?|workbooks?|dictionar(?:y|ies)|(?:talking|speaking)\s*pen|learning\s*toys?|toothbrush|flosser|mouthwash|toothpaste|gym\s*bag|yoga\s*mat)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isWaveE5RetailProduct &&
    (/(?<![\p{L}\d])(?:phòng\s*khám\s*(?:nha|răng)|trung\s*tâm\s*nha\s*khoa|bệnh\s*viện\s*răng\s*hàm\s*mặt|hệ\s*thống\s*nha\s*khoa|he\s*thong\s*nha\s*khoa|nha\s*khoa\s*(?:quốc\s*tế|thẩm\s*mỹ)|dental\s*(?:clinic|center|centre|hospital))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s*nha\s*khoa(?![\p{L}\d])/iu.test(haystack))
  ) {
    return 'dental-clinics';
  }
  if (
    !isWaveE5RetailProduct &&
    /(?<![\p{L}\d])(?:phòng\s*(?:tập\s*)?(?:gym|thể\s*hình|fitness)|trung\s*tâm\s*(?:thể\s*hình|fitness|gym)|(?:fitness|gym)\s*(?:center|centre|club)|california\s*fitness|citi\s*gym|elite\s*fitness|get\s*fit\s*gym|the\s*new\s*gym|swequity)(?![\p{L}\d])/iu.test(
      haystack
    )
  ) {
    return 'gyms-fitness';
  }
  if (
    !isWaveE5RetailProduct &&
    (/(?<![\p{L}\d])(?:thẩm\s*mỹ\s*viện|tham\s*my\s*vien|viện\s*thẩm\s*mỹ|vien\s*tham\s*my|bệnh\s*viện\s*thẩm\s*mỹ|benh\s*vien\s*tham\s*my|trung\s*tâm\s*thẩm\s*mỹ|trung\s*tam\s*tham\s*my|hệ\s*thống\s*(?:thẩm\s*mỹ|spa)|he\s*thong\s*(?:tham\s*my|spa)|phòng\s*khám\s*(?:da\s*liễu\s*thẩm\s*mỹ|thẩm\s*mỹ)|tmv\s*(?:thu\s*c[uú]c|kangnam|ng[oọ]c\s*dung|mailisa)|spa\s*(?:chăm\s*sóc\s*da|làm\s*đẹp|trị\s*mụn|massage|thư\s*giãn|dưỡng\s*sinh|thẩm\s*mỹ|clinic)|(?:beauty|aesthetic|skincare|day)[\s-]*(?:spa|clinic|salon)|thu\s*c[uú]c\s*(?:clinic|spa|thẩm\s*mỹ)|thẩm\s*mỹ\s*(?:thu\s*c[uú]c|kangnam|ng[oọ]c\s*dung|mailisa)|ng[oọ]c\s*dung\s*(?:clinic|spa|beauty)|seoul\s*center|g[aà]\s*spa|hasaki\s*clinic(?:\s*(?:&|and|và)\s*spa)?|hasaki\s*spa|shynh\s*house|menard\s*(?:facial\s*salon|spa|beauty)|(?:(?:thẩm\s*mỹ|tham\s*my|viện|vien|spa|clinic)\s*mailisa|mailisa\s*(?:thẩm\s*mỹ|tham\s*my|spa|clinic|viện|vien))|kangnam\s*(?:clinic|spa|hospital|thẩm\s*mỹ))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s*(?:spa|thẩm\s*mỹ\s*viện|viện\s*thẩm\s*mỹ)(?![\p{L}\d])/iu.test(
        haystack
      ))
  ) {
    return 'spas-aesthetics';
  }
  const isNonEnglishLanguageCenter =
    /(?<![\p{L}\d])(?:tiếng\s*(?:nhật|hàn|trung|pháp|đức|nga)|tieng\s*(?:nhat|han|trung|phap|duc|nga)|nhật\s*ngữ|nhat\s*ngu|hàn\s*ngữ|han\s*ngu|hoa\s*ngữ|hoa\s*ngu|jlpt|topik|hsk|tin\s*học|tin\s*hoc|japanese|korean|chinese|french|german)(?![\p{L}\d])/iu.test(
      haystack
    ) &&
    !/(?<![\p{L}\d])(?:tiếng\s*anh|tieng\s*anh|anh\s*ngữ|anh\s*ngu|anh\s*văn|anh\s*van|english|ielts|toeic|toefl)(?![\p{L}\d])/iu.test(
      haystack
    );
  if (
    !isWaveE5RetailProduct &&
    !isNonEnglishLanguageCenter &&
    (/(?<![\p{L}\d])(?:trung\s*tâm\s*(?:tiếng\s*anh|anh\s*ngữ|luyện\s*thi\s*(?:ielts|toeic))|trung\s*tam\s*(?:tieng\s*anh|anh\s*ngu|luyen\s*thi\s*(?:ielts|toeic))|hệ\s*thống\s*(?:anh\s*ngữ|tiếng\s*anh)|he\s*thong\s*(?:anh\s*ngu|tieng\s*anh)|học\s*viện\s*(?:anh\s*ngữ|tiếng\s*anh|ielts)|anh\s*ngữ\s*(?:quốc\s*tế|hội\s*việt\s*mỹ|ila|vus|yola|zim|acet|ames|ms\.?\s*hoa|apollo|apax)|anh\s*văn\s*hội\s*việt\s*mỹ|english\s*(?:center|centre|academy|school|institute)|vus|apollo\s*english|british\s*council|wall\s*street\s*english|yola|ielts\s*fighter|dol\s*english|zim\s*(?:academy|english|ielts)|apax\s*(?:english|leaders?)|language\s*link|ames\s*english|(?:anh\s*ngữ|anh\s*ngu)\s*ms\.?\s*hoa|ms\.?\s*hoa\s*(?:toeic|giao\s*tiếp|giao\s*tiep|junior|english|ielts)|ila\s*(?:vietnam|việt\s*nam|english|anh\s*ngữ)|acet\s*(?:vietnam|việt\s*nam|english|ielts|anh\s*ngữ))(?![\p{L}\d])/iu.test(
      haystack
    ) ||
      /^\s*(?:anh\s*ngữ|ila|acet)(?![\p{L}\d])/iu.test(haystack) ||
      /^\s*zim\s*(?:academy|english|ielts|quận|q\.?\s*\d|tp\.?\s*hcm|hà\s*nội|ha\s*noi|đà\s*nẵng|da\s*nang|cơ\s*sở|chi\s*nhánh)(?![\p{L}\d])/iu.test(
        haystack
      ))
  ) {
    return 'english-centers';
  }
  return 'smartphones';
}

/** Trims leading and trailing `/` characters in linear time without regex backtracking. */
function trimOuterSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

const VALID_MASTER_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const RESERVED_SLUG_LITERAL_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i;
const FOREIGN_CATEGORY_HREF_RE = /^\/[a-z-]+\/[^/]+$/;

/**
 * Resolve the canonical product detail route (`/smartphones/[slug]`, `/tablets/[slug]`, `/laptops/[slug]`, `/smartwatches/[slug]`, or `/earbuds/[slug]`)
 * for a MasterProduct across all categories.
 */
export function getMasterProductHref(
  product: Pick<MasterProduct, 'slug'> & {
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?:
      { category_slug?: string | null } | Record<string, unknown> | null;
  },
  categorySlugById?: ReadonlyMap<string, string>
): string {
  const safeProduct = isPlainRecord(product) ? product : null;
  const catSlug = getMasterProductCategorySlug(
    (safeProduct ?? { slug: '' }) as Parameters<
      typeof getMasterProductCategorySlug
    >[0],
    categorySlugById
  );
  const rawSlug = truncateUtf16Safe(
    trimOuterSlashes(
      safeString(safeOwnProp(safeProduct, 'slug'))
        .replace(CONTROL_CHARS_RE, '')
        .trim()
    ),
    256
  );
  const safeSlug =
    VALID_MASTER_SLUG_RE.test(rawSlug) &&
    !rawSlug.endsWith('.') &&
    !rawSlug.includes('..') &&
    !RESERVED_SLUG_LITERAL_RE.test(rawSlug)
      ? rawSlug
      : '';
  return safeSlug
    ? `/${catSlug}/${encodeURIComponent(safeSlug)}`
    : `/${catSlug}`;
}

/**
 * A product's `metadata` or `specifications` reduced to its category hint,
 * trimmed, lower-case and canonical only (null otherwise), the way
 * `getMasterProductCategorySlug` reads hints (DOS/Rate#1366).
 */
export const categorySlugOnly = (
  value: Record<string, unknown> | null | undefined
): { category_slug: string } | null => {
  if (!isPlainRecord(value)) return null;
  const slug = normalizeCanonicalCategoryHint(
    safeOwnProp(value, 'category_slug')
  );
  return slug ? { category_slug: slug } : null;
};

/**
 * The product's own URL when it is asked for under another category's path
 * (`/laptops/<phone>`), else null. Built with `getMasterProductHref`, the way
 * the site links products and lists them in the sitemap, so a redirect lands
 * on the listed URL (DOS/Rate#1366). Null too when no product URL can be
 * built: the page then renders as asked.
 */
export function foreignCategoryProductHref(
  product: Parameters<typeof getMasterProductHref>[0],
  categoryBasePath: string,
  categorySlugById: ReadonlyMap<string, string>
): string | null {
  const href = getMasterProductHref(product, categorySlugById);
  if (!FOREIGN_CATEGORY_HREF_RE.test(href)) return null;
  if (typeof categoryBasePath !== 'string') return href;
  const cleanBase = sanitizeLoneSurrogates(categoryBasePath);
  return href.startsWith(`${cleanBase}/`) ? null : href;
}

const MAX_CATALOG_ROW_SLUG_LEN = 2_048;

/** The link target of a catalogue row: its Item when it has one. */
export function catalogRowSlug(row: {
  slug: string;
  item_slug?: string;
}): string {
  if (!isPlainRecord(row)) return '';
  return (
    truncateUtf16Safe(
      safeString(safeOwnProp(row, 'item_slug')),
      MAX_CATALOG_ROW_SLUG_LEN
    ) ||
    truncateUtf16Safe(
      safeString(safeOwnProp(row, 'slug')),
      MAX_CATALOG_ROW_SLUG_LEN
    )
  );
}

/**
 * Whether a merchant's review risk score may be shown as a measurement. A
 * breakdown that counts no analysed review (0, or a malformed count) means
 * the score is only a platform baseline: it is shown as "not enough data",
 * and is neither a low-risk filter match nor sorted as the lowest risk
 * (DOS/Rate#1249). A missing breakdown or count says nothing either way, so
 * a stored score stays (an offer's seller often carries no breakdown).
 */
export function hasReviewRiskEvidence(
  breakdown: { total_reviews?: unknown } | null | undefined
): boolean {
  if (!isPlainRecord(breakdown)) return true;
  const rawTotal = safeOwnProp(breakdown, 'total_reviews');
  if (rawTotal == null) return true;
  const total = parseFiniteNumericSpec(rawTotal);
  return Number.isFinite(total) && total > 0;
}

/**
 * The DOSafe risk score a merchant card may show, or null when none is known:
 * a public payload's null, or a server-side summary flagged unknown (the
 * column's default 0). The same seller then reads alike before and after a
 * client fetch, and never as 0, the lowest risk (DOS/Rate#1465).
 */
export function knownDosafeRiskScore(merchant: {
  dosafe_risk_score?: number | string | null;
  dosafe_risk_known?: boolean;
}): number | null {
  if (!isPlainRecord(merchant)) return null;
  if (safeOwnProp(merchant, 'dosafe_risk_known') === false) return null;
  const raw = safeOwnProp(merchant, 'dosafe_risk_score');
  if (raw == null || raw === '') return null;
  const score = parseFiniteNumericSpec(raw);
  return Number.isFinite(score)
    ? normalizeZero(Math.min(100, Math.max(0, score)))
    : null;
}

/**
 * The review risk score a public payload carries: null when the store has no
 * analysed review to score (DOS/Rate#1258), else the score clamped to 0-100.
 */
export function reviewRiskScoreOrNull(merchant: {
  review_risk_score?: number | string | null;
  review_risk_breakdown?: { total_reviews?: unknown } | null;
}): number | null {
  if (!isPlainRecord(merchant)) return null;
  if (
    !hasReviewRiskEvidence(
      safeOwnProp(merchant, 'review_risk_breakdown') as
        { total_reviews?: unknown } | null | undefined
    )
  ) {
    return null;
  }
  const raw = safeOwnProp(merchant, 'review_risk_score');
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  const score = parseFiniteNumericSpec(raw);
  if (!Number.isFinite(score)) return null;
  return normalizeZero(Math.max(0, Math.min(100, Math.round(score))));
}
