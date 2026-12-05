import type {
  CanonicalCategorySlug,
  MasterProductFilterParams,
} from './rate-api';

const PLAIN_LISTING_KEYS = new Set(['categorySlug', 'sort', 'limit', 'offset']);

const VALID_PLAIN_LISTING_SORTS: ReadonlySet<string> = new Set([
  'default',
  'price_asc',
  'price_desc',
  'rating_desc',
  'merchants_desc',
  'newest',
]);

const CANONICAL_CATEGORY_SLUGS: ReadonlySet<string> =
  new Set<CanonicalCategorySlug>([
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'bank-savings',
    'internet-telecom',
    'supplements',
    'cosmetics',
    'mother-baby',
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
    'dental-clinics',
    'gyms-fitness',
    'spas-aesthetics',
    'english-centers',
    'credit-cards',
    'monitors',
    'cameras',
    'vps-hosting',
    'real-estate-projects',
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
    'chains',
    'banks',
    'bank-branches',
    'hosting-providers',
    'telecom-providers',
  ]);

/**
 * True when a catalogue read sets no filter: only one of the five canonical
 * categories (the `?category=` value is user input), the sort and the page
 * window. Those reads share the data cache; a filter added later is treated
 * as free-form and stays uncached until listed here (DOS/Rate#495).
 */
const MAX_PLAIN_LISTING_LIMIT = 500;
const MAX_PLAIN_LISTING_OFFSET = 100_000;

export function isPlainListing(params: MasterProductFilterParams): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return false;
  }
  if (
    params.sort !== undefined &&
    (typeof params.sort !== 'string' ||
      !VALID_PLAIN_LISTING_SORTS.has(params.sort))
  ) {
    return false;
  }
  if (
    params.limit !== undefined &&
    (typeof params.limit !== 'number' ||
      !Number.isSafeInteger(params.limit) ||
      params.limit < 1 ||
      params.limit > MAX_PLAIN_LISTING_LIMIT)
  ) {
    return false;
  }
  if (
    params.offset !== undefined &&
    (typeof params.offset !== 'number' ||
      !Number.isSafeInteger(params.offset) ||
      params.offset < 0 ||
      params.offset > MAX_PLAIN_LISTING_OFFSET)
  ) {
    return false;
  }
  return (
    typeof params.categorySlug === 'string' &&
    CANONICAL_CATEGORY_SLUGS.has(params.categorySlug) &&
    Object.entries(params).every(
      ([key, value]) => value === undefined || PLAIN_LISTING_KEYS.has(key)
    )
  );
}

const INDEXABLE_CATALOG_PAGE_RE = /^[1-9]\d*$/;

function isValidIndexableCatalogPage(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!INDEXABLE_CATALOG_PAGE_RE.test(trimmed)) return false;
  const page = Number(trimmed);
  return Number.isSafeInteger(page) && page >= 2 && page <= 500;
}

/**
 * True when search params carry any non-empty filter, sort, search, or
 * non-canonical query parameter that should render `noindex, follow` (DOS/Rate#2690).
 * Empty values (e.g. `?q=`) are ignored, and `allowedKeys` (defaulting to
 * `'page'` for paginated pages `2..500`) remain indexable.
 */
export function hasNonIndexableQueryParams(
  rawSearch: Record<string, string | readonly string[] | undefined> | undefined,
  allowedKeys: readonly string[] = ['page']
): boolean {
  if (!rawSearch || typeof rawSearch !== 'object' || Array.isArray(rawSearch)) {
    return false;
  }
  const allowed = new Set(allowedKeys);
  for (const [key, rawValue] of Object.entries(rawSearch)) {
    if (rawValue === undefined) continue;
    const rawValues = Array.isArray(rawValue) ? rawValue : [rawValue];
    const nonEmptyValues = rawValues
      .map((val) => (typeof val === 'string' ? val.trim() : ''))
      .filter((val) => val.length > 0);
    if (nonEmptyValues.length === 0) continue;

    if (!allowed.has(key)) {
      return true;
    }
    if (
      key === 'page' &&
      (rawValues.length !== 1 ||
        nonEmptyValues.length !== 1 ||
        !isValidIndexableCatalogPage(nonEmptyValues[0]!))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `{ index: false, follow: true }` for faceted/filtered/search URLs
 * so search engines consolidate signals onto clean canonical pages, or
 * `undefined` for indexable pages (inheriting layout defaults).
 */
export function catalogRobotsMetadata(
  rawSearch: Record<string, string | readonly string[] | undefined> | undefined,
  allowedKeys: readonly string[] = ['page']
): { index: false; follow: true } | undefined {
  return hasNonIndexableQueryParams(rawSearch, allowedKeys)
    ? { index: false, follow: true }
    : undefined;
}
