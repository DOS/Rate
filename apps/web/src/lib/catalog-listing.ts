import type {
  CanonicalCategorySlug,
  MasterProductFilterParams,
} from './rate-api';
import {
  MAX_TITLE_LENGTH,
  fitDescription,
  fitTitle,
  pageOpenGraph,
} from './seo';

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

// Products per catalogue page (DOS/Rate#466).
export const CATALOG_PAGE_SIZE = 200;

const INDEXABLE_CATALOG_PAGE_RE = /^[1-9]\d*$/;
const BRAND_TITLE_SUFFIX_RE = /\s*\|\s*Rate\.vn\s*$/i;
const TRAILING_COUNT_PAREN_RE = /\s*\([^()]+\)\s*$/;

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
 * Returns the clean unfiltered page number (`2..500`) when `rawSearch` has no
 * non-indexable query parameters, or `1` otherwise (DOS/Rate#2995).
 */
export function getCleanCatalogPageNumber(
  rawSearch: Record<string, string | readonly string[] | undefined> | undefined
): number {
  if (!rawSearch || typeof rawSearch !== 'object' || Array.isArray(rawSearch)) {
    return 1;
  }
  if (hasNonIndexableQueryParams(rawSearch, ['page'])) {
    return 1;
  }
  const rawPage = rawSearch.page;
  const rawValues = Array.isArray(rawPage) ? rawPage : [rawPage];
  const nonEmptyValues = rawValues
    .map((val) => (typeof val === 'string' ? val.trim() : ''))
    .filter((val) => val.length > 0);
  if (nonEmptyValues.length !== 1) return 1;
  const parsed = Number(nonEmptyValues[0]);
  return Number.isSafeInteger(parsed) && parsed >= 2 && parsed <= 500
    ? parsed
    : 1;
}

export interface CatalogRobotsOptions {
  readonly totalItems?: number;
  readonly pageSize?: number;
}

/**
 * Returns `{ index: false, follow: true }` for faceted/filtered/search URLs
 * and out-of-range paginated URLs (`page > maxPage`), or `undefined` for
 * indexable pages (inheriting layout defaults).
 */
export function catalogRobotsMetadata(
  rawSearch: Record<string, string | readonly string[] | undefined> | undefined,
  allowedKeys: readonly string[] = ['page'],
  options?: CatalogRobotsOptions
): { index: false; follow: true } | undefined {
  if (hasNonIndexableQueryParams(rawSearch, allowedKeys)) {
    return { index: false, follow: true };
  }
  const totalItems = options?.totalItems;
  if (
    typeof totalItems === 'number' &&
    Number.isFinite(totalItems) &&
    totalItems >= 0
  ) {
    const cleanPage = getCleanCatalogPageNumber(rawSearch);
    if (cleanPage >= 2) {
      const pageSize =
        typeof options?.pageSize === 'number' &&
        Number.isFinite(options.pageSize) &&
        options.pageSize >= 1
          ? Math.floor(options.pageSize)
          : CATALOG_PAGE_SIZE;
      const maxPage =
        totalItems > 0 ? Math.max(1, Math.ceil(totalItems / pageSize)) : 1;
      if (cleanPage > maxPage) {
        return { index: false, follow: true };
      }
    }
  }
  return undefined;
}

/** Localized page label (`Trang N` / `Page N` / `Strana N`) for paginated catalog pages. */
export function formatCatalogPageLabel(
  page: number,
  locale?: string | null
): string {
  const safeLocale = locale === 'en' || locale === 'cs' ? locale : 'vi';
  if (safeLocale === 'en') return `Page ${page}`;
  if (safeLocale === 'cs') return `Strana ${page}`;
  return `Trang ${page}`;
}

/**
 * Formats a paginated category `<title>` (`<= MAX_TITLE_LENGTH`) without ever
 * truncating the localized page number suffix (`Trang N` / `Page N` / `Strana N`).
 */
export function formatPaginatedCatalogTitle(
  baseTitle: string,
  page: number,
  locale?: string | null
): string {
  const cleanBase = fitTitle([baseTitle], 500, locale);
  if (page < 2 || !cleanBase) return cleanBase;

  const pageLabel = formatCatalogPageLabel(page, locale);
  const hasBrandSuffix = BRAND_TITLE_SUFFIX_RE.test(cleanBase);
  const core = hasBrandSuffix
    ? cleanBase.replace(BRAND_TITLE_SUFFIX_RE, '').trim()
    : cleanBase;
  const coreWithoutParen = core.replace(TRAILING_COUNT_PAREN_RE, '').trim();

  const candidates = [
    `${core} - ${pageLabel}${hasBrandSuffix ? ' | Rate.vn' : ''}`,
    ...(hasBrandSuffix ? [`${core} - ${pageLabel}`] : []),
    ...(coreWithoutParen && coreWithoutParen !== core
      ? [
          `${coreWithoutParen} - ${pageLabel}${hasBrandSuffix ? ' | Rate.vn' : ''}`,
          ...(hasBrandSuffix ? [`${coreWithoutParen} - ${pageLabel}`] : []),
        ]
      : []),
  ];

  for (const candidate of candidates) {
    if (candidate.length <= MAX_TITLE_LENGTH) {
      return candidate;
    }
  }

  const pageSuffix = ` - ${pageLabel}`;
  const headBase = coreWithoutParen || core;
  const headBudget = Math.max(1, MAX_TITLE_LENGTH - pageSuffix.length);
  const fittedHead = fitTitle([headBase], headBudget, locale);
  return `${fittedHead}${pageSuffix}`;
}

/**
 * Formats a paginated category `<meta description>` (`<= MAX_DESCRIPTION_LENGTH`)
 * with the localized page prefix preserved at the front.
 */
export function formatPaginatedCatalogDescription(
  baseDescription: string,
  page: number,
  locale?: string | null
): string {
  const cleanDesc =
    typeof baseDescription === 'string'
      ? baseDescription
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  if (page < 2) return cleanDesc;
  const pageLabel = formatCatalogPageLabel(page, locale);
  const candidate = cleanDesc ? `${pageLabel}: ${cleanDesc}` : pageLabel;
  return fitDescription(candidate, locale);
}

/**
 * Computes distinct paginated title/description/OpenGraph metadata for clean
 * unfiltered category pages (`page >= 2`) and evaluates robots `noindex, follow`
 * for filtered or out-of-range pages (DOS/Rate#2995).
 */
export function catalogPaginatedMetadata(options: {
  readonly locale: string;
  readonly baseTitle: string;
  readonly baseDescription: string;
  readonly rawSearch:
    Record<string, string | readonly string[] | undefined> | undefined;
  readonly canonicalUrl?: string;
  readonly totalItems?: number;
  readonly pageSize?: number;
}) {
  const page = getCleanCatalogPageNumber(options.rawSearch);
  const isPaginated = page >= 2;
  const title = isPaginated
    ? formatPaginatedCatalogTitle(options.baseTitle, page, options.locale)
    : options.baseTitle;
  const description = isPaginated
    ? formatPaginatedCatalogDescription(
        options.baseDescription,
        page,
        options.locale
      )
    : options.baseDescription;
  const robots = catalogRobotsMetadata(options.rawSearch, ['page'], {
    totalItems: options.totalItems,
    pageSize: options.pageSize,
  });
  const openGraph = options.canonicalUrl
    ? {
        ...pageOpenGraph(options.locale, options.canonicalUrl),
        ...(isPaginated ? { title, description } : {}),
      }
    : undefined;

  return {
    page,
    isPaginated,
    title,
    description,
    ...(openGraph ? { openGraph } : {}),
    ...(robots ? { robots } : {}),
  };
}
