import type {
  CanonicalCategorySlug,
  MasterProductFilterParams,
} from './rate-api';
import {
  MAX_TITLE_LENGTH,
  defaultTwitterCard,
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
    'hospitals-clinics',
    'schools',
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj)) return undefined;
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function normalizeParamStrings(rawValue: unknown): {
  count: number;
  nonEmpty: string[];
} {
  if (Array.isArray(rawValue)) {
    const nonEmpty: string[] = [];
    let count = 0;
    for (let i = 0; i < rawValue.length; i++) {
      count += 1;
      let entry: unknown;
      try {
        entry = Object.hasOwn(rawValue, i) ? rawValue[i] : undefined;
      } catch {
        entry = undefined;
      }
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed.length > 0) nonEmpty.push(trimmed);
      }
    }
    return { count, nonEmpty };
  }
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  return {
    count: 1,
    nonEmpty: trimmed.length > 0 ? [trimmed] : [],
  };
}

function resolveAllowedKeysSet(allowedKeys: unknown): Set<string> {
  const keys: string[] = [];
  if (Array.isArray(allowedKeys)) {
    for (let i = 0; i < allowedKeys.length; i++) {
      try {
        if (
          Object.hasOwn(allowedKeys, i) &&
          typeof allowedKeys[i] === 'string'
        ) {
          keys.push(allowedKeys[i] as string);
        }
      } catch {
        // Ignore throwing getter elements.
      }
    }
    return new Set(keys);
  }
  if (
    allowedKeys &&
    typeof allowedKeys === 'object' &&
    typeof (allowedKeys as Iterable<unknown>)[Symbol.iterator] === 'function'
  ) {
    try {
      for (const item of allowedKeys as Iterable<unknown>) {
        if (typeof item === 'string') keys.push(item);
      }
    } catch {
      return new Set();
    }
    return new Set(keys);
  }
  return new Set();
}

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
  if (!isPlainRecord(rawSearch)) {
    return false;
  }
  const allowed = resolveAllowedKeysSet(allowedKeys);
  let keys: string[];
  try {
    keys = Object.keys(rawSearch);
  } catch {
    return false;
  }
  for (const key of keys) {
    const rawValue = safeOwnProp(rawSearch, key);
    if (rawValue === undefined) continue;
    const { count, nonEmpty } = normalizeParamStrings(rawValue);
    if (nonEmpty.length === 0) continue;

    if (!allowed.has(key)) {
      return true;
    }
    if (
      key === 'page' &&
      (count !== 1 ||
        nonEmpty.length !== 1 ||
        !isValidIndexableCatalogPage(nonEmpty[0]!))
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
  if (!isPlainRecord(rawSearch)) {
    return 1;
  }
  if (hasNonIndexableQueryParams(rawSearch, ['page'])) {
    return 1;
  }
  const rawPage = safeOwnProp(rawSearch, 'page');
  if (rawPage === undefined) return 1;
  const { count, nonEmpty } = normalizeParamStrings(rawPage);
  if (count !== 1 || nonEmpty.length !== 1) return 1;
  const parsed = Number(nonEmpty[0]);
  return Number.isSafeInteger(parsed) && parsed >= 2 && parsed <= 500
    ? parsed
    : 1;
}

export interface CatalogRobotsOptions {
  readonly totalItems?: number;
  readonly pageSize?: number;
}

/**
 * Returns `{ index: false, follow: true }` for faceted/filtered/search URLs,
 * out-of-range paginated URLs (`page > maxPage`) and categories with no
 * published item (`totalItems === 0`, DOS/Rate#3166: an empty listing is a
 * soft-404 candidate and turns indexable by itself once it has data), or
 * `undefined` for indexable pages (inheriting layout defaults).
 */
export function catalogRobotsMetadata(
  rawSearch: Record<string, string | readonly string[] | undefined> | undefined,
  allowedKeys: readonly string[] = ['page'],
  options?: CatalogRobotsOptions
): { index: false; follow: true } | undefined {
  if (hasNonIndexableQueryParams(rawSearch, allowedKeys)) {
    return { index: false, follow: true };
  }
  const totalItems = safeOwnProp(options, 'totalItems');
  if (
    typeof totalItems === 'number' &&
    Number.isFinite(totalItems) &&
    totalItems >= 0
  ) {
    if (totalItems === 0) {
      return { index: false, follow: true };
    }
    const cleanPage = getCleanCatalogPageNumber(rawSearch);
    if (cleanPage >= 2) {
      const rawPageSize = safeOwnProp(options, 'pageSize');
      const pageSize =
        typeof rawPageSize === 'number' &&
        Number.isFinite(rawPageSize) &&
        rawPageSize >= 1
          ? Math.floor(rawPageSize)
          : CATALOG_PAGE_SIZE;
      const maxPage = Math.max(1, Math.ceil(totalItems / pageSize));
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
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) {
    return '';
  }
  const safeLocale = locale === 'en' || locale === 'cs' ? locale : 'vi';
  if (safeLocale === 'en') return `Page ${page}`;
  if (safeLocale === 'cs') return `Strana ${page}`;
  return `Trang ${page}`;
}

function stripBrandTitleSuffix(text: string): {
  core: string;
  hasBrandSuffix: boolean;
} {
  const trimmed = text.trimEnd();
  if (!trimmed.toLowerCase().endsWith('rate.vn')) {
    return { core: trimmed, hasBrandSuffix: false };
  }
  const pipeIdx = trimmed.lastIndexOf('|');
  if (pipeIdx < 0) {
    return { core: trimmed, hasBrandSuffix: false };
  }
  if (
    trimmed
      .slice(pipeIdx + 1)
      .trim()
      .toLowerCase() !== 'rate.vn'
  ) {
    return { core: trimmed, hasBrandSuffix: false };
  }
  return {
    core: trimmed.slice(0, pipeIdx).trimEnd(),
    hasBrandSuffix: true,
  };
}

function stripTrailingParen(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(')')) return trimmed;
  const openIdx = trimmed.lastIndexOf('(');
  if (openIdx < 0) return trimmed;
  const inner = trimmed.slice(openIdx + 1, -1);
  if (!inner || inner.includes('(') || inner.includes(')')) {
    return trimmed;
  }
  return trimmed.slice(0, openIdx).trimEnd();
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
  if (
    typeof page !== 'number' ||
    !Number.isSafeInteger(page) ||
    page < 2 ||
    !cleanBase
  ) {
    return cleanBase;
  }

  const pageLabel = formatCatalogPageLabel(page, locale);
  if (!pageLabel) return cleanBase;

  const { core, hasBrandSuffix } = stripBrandTitleSuffix(cleanBase);
  const coreWithoutParen = stripTrailingParen(core);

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
  if (pageSuffix.length >= MAX_TITLE_LENGTH) {
    return fitTitle([pageLabel], MAX_TITLE_LENGTH, locale);
  }
  const headBase = coreWithoutParen || core;
  const headBudget = Math.max(1, MAX_TITLE_LENGTH - pageSuffix.length);
  const fittedHead = fitTitle([headBase], headBudget, locale);
  const result = `${fittedHead}${pageSuffix}`;
  return result.length <= MAX_TITLE_LENGTH
    ? result
    : fitTitle([result], MAX_TITLE_LENGTH, locale);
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
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 2) {
    return cleanDesc;
  }
  const pageLabel = formatCatalogPageLabel(page, locale);
  if (!pageLabel) return cleanDesc;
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
  const rawLocale = safeOwnProp(options, 'locale');
  const locale = typeof rawLocale === 'string' ? rawLocale : 'vi';
  const rawBaseTitle = safeOwnProp(options, 'baseTitle');
  const baseTitle = typeof rawBaseTitle === 'string' ? rawBaseTitle : '';
  const rawBaseDescription = safeOwnProp(options, 'baseDescription');
  const baseDescription =
    typeof rawBaseDescription === 'string' ? rawBaseDescription : '';
  const rawSearchProp = safeOwnProp(options, 'rawSearch');
  const rawSearch = isPlainRecord(rawSearchProp)
    ? (rawSearchProp as Record<string, string | readonly string[] | undefined>)
    : undefined;
  const rawCanonicalUrl = safeOwnProp(options, 'canonicalUrl');
  const canonicalUrl =
    typeof rawCanonicalUrl === 'string'
      ? rawCanonicalUrl.trim() || undefined
      : undefined;
  const rawTotalItems = safeOwnProp(options, 'totalItems');
  const totalItems =
    typeof rawTotalItems === 'number' ? rawTotalItems : undefined;
  const rawPageSize = safeOwnProp(options, 'pageSize');
  const pageSize = typeof rawPageSize === 'number' ? rawPageSize : undefined;

  const page = getCleanCatalogPageNumber(rawSearch);
  const isPaginated = page >= 2;
  const title = isPaginated
    ? formatPaginatedCatalogTitle(baseTitle, page, locale)
    : baseTitle;
  const description = isPaginated
    ? formatPaginatedCatalogDescription(baseDescription, page, locale)
    : baseDescription;
  const robots = catalogRobotsMetadata(rawSearch, ['page'], {
    totalItems,
    pageSize,
  });
  const hasSocialTitle = title.trim().length > 0;
  const hasSocialDescription = description.trim().length > 0;
  const openGraph = canonicalUrl
    ? {
        ...pageOpenGraph(locale, canonicalUrl),
        ...(hasSocialTitle ? { title } : {}),
        ...(hasSocialDescription ? { description } : {}),
      }
    : undefined;
  const twitter = openGraph
    ? {
        ...defaultTwitterCard(openGraph.images[0]),
        ...(hasSocialTitle ? { title } : {}),
        ...(hasSocialDescription ? { description } : {}),
      }
    : undefined;

  return {
    page,
    isPaginated,
    title,
    description,
    ...(openGraph ? { openGraph } : {}),
    ...(twitter ? { twitter } : {}),
    ...(robots ? { robots } : {}),
  };
}
