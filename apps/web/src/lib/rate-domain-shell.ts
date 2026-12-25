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
export { resolveListingPriceCurrency } from './listing-price-currency';
import {
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  isPlaceCategorySlug,
} from './place-category-slugs';
export {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  isBankBranchPlaceCategorySlug,
  isHospitalClinicPlaceCategorySlug,
  isPlaceCategorySlug,
  isRealEstatePlaceCategorySlug,
  isSchoolPlaceCategorySlug,
  isWaveE4PlaceCategorySlug,
  isWaveE5PlaceCategorySlug,
} from './place-category-slugs';
import {
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  isOrganizationCategorySlug,
} from './category-entity-slugs';
export {
  BANK_ORGANIZATION_CATEGORY_SLUGS,
  CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  SERVICE_CATEGORY_SLUGS,
  TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  WAVE_E2_SERVICE_CATEGORY_SLUGS,
  WAVE_E5_SERVICE_CATEGORY_SLUGS,
  WAVE_E6_SERVICE_CATEGORY_SLUGS,
  isOrganizationCategorySlug,
  isServiceCategorySlug,
  isWaveE2ServiceCategorySlug,
  isWaveE5ServiceCategorySlug,
  isWaveE6ServiceCategorySlug,
} from './category-entity-slugs';
import {
  CORE_TECH_CATEGORY_SLUGS,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  normalizeCanonicalCategoryHint,
  type CanonicalCategorySlug,
} from './master-category-slug';
export {
  ALL_CANONICAL_CATEGORY_SLUGS,
  CORE_TECH_CATEGORY_SLUGS,
  WAVE_E1_CATEGORY_SLUGS,
  WAVE_E3_CATEGORY_SLUGS,
  WAVE_E6_PRODUCT_CATEGORY_SLUGS,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from './master-category-slug';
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

export { sizedStoreImageUrl, storeImageSrcSet } from './store-image-url';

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

export const REAL_ESTATE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
] as const;

const CORE_TECH_CATEGORY_SLUG_SET = new Set<string>(CORE_TECH_CATEGORY_SLUGS);
const WAVE_E1_CATEGORY_SLUG_SET = new Set<string>(WAVE_E1_CATEGORY_SLUGS);
const WAVE_E3_CATEGORY_SLUG_SET = new Set<string>(WAVE_E3_CATEGORY_SLUGS);
const WAVE_E6_PRODUCT_CATEGORY_SLUG_SET = new Set<string>(
  WAVE_E6_PRODUCT_CATEGORY_SLUGS
);
const REAL_ESTATE_CATEGORY_SLUG_SET = new Set<string>(
  REAL_ESTATE_CATEGORY_SLUGS
);

export function isCoreTechCategorySlug(value: unknown): boolean {
  return typeof value === 'string' && CORE_TECH_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE1CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E1_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE3CategorySlug(value: unknown): boolean {
  return typeof value === 'string' && WAVE_E3_CATEGORY_SLUG_SET.has(value);
}

export function isWaveE6ProductCategorySlug(value: unknown): boolean {
  return (
    typeof value === 'string' && WAVE_E6_PRODUCT_CATEGORY_SLUG_SET.has(value)
  );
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
