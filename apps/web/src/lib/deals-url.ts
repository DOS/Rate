import type { SeasonalSaleFilterMode } from './omnibus-price-audit';
import {
  type CanonicalCategorySlug,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from './rate-domain-core';

export const DEALS_PAGE_SIZE = 12;
export const MAX_DEALS_SEARCH_QUERY_LENGTH = 120;
export const MAX_DEALS_URL_PAGE = 100;

export const DEALS_URL_PARAM_KEYS = [
  'cat',
  'persona',
  'saleMode',
  'sort',
  'q',
  'page',
] as const;

export const DEALS_PERSONA_KEYS = [
  'default',
  'value_hunter',
  'photography',
  'gaming',
  'endurance',
] as const;

export type DealsPersonaKey = (typeof DEALS_PERSONA_KEYS)[number];

export const DEALS_SALE_MODES: readonly SeasonalSaleFilterMode[] = [
  'all',
  'genuine_sale_drops',
  'inflated_presale_warnings',
];

export const DEALS_SORT_OPTIONS = [
  'best_value',
  'rating_desc',
  'price_asc',
  'price_desc',
  'spread_desc',
] as const;

export type DealsSortOption = (typeof DEALS_SORT_OPTIONS)[number];

export const DEFAULT_DEALS_CATEGORY: CanonicalCategorySlug | 'all' = 'all';
export const DEFAULT_DEALS_PERSONA: DealsPersonaKey = 'value_hunter';
export const DEFAULT_DEALS_SALE_MODE: SeasonalSaleFilterMode = 'all';
export const DEFAULT_DEALS_SORT: DealsSortOption = 'best_value';

export interface DealsUrlState {
  readonly cat: CanonicalCategorySlug | 'all';
  readonly persona: DealsPersonaKey;
  readonly saleMode: SeasonalSaleFilterMode;
  readonly sort: DealsSortOption;
  readonly q: string;
  readonly page: number;
}

export const DEFAULT_DEALS_URL_STATE: DealsUrlState = Object.freeze({
  cat: DEFAULT_DEALS_CATEGORY,
  persona: DEFAULT_DEALS_PERSONA,
  saleMode: DEFAULT_DEALS_SALE_MODE,
  sort: DEFAULT_DEALS_SORT,
  q: '',
  page: 1,
});

export type DealsSearchInput =
  | string
  | URLSearchParams
  | Record<string, string | string[] | undefined>
  | null
  | undefined;

export interface ParseDealsUrlOptions {
  readonly validCategories?: readonly string[] | ReadonlySet<string>;
  readonly maxPage?: number;
}

export interface BuildDealsUrlOptions extends ParseDealsUrlOptions {
  readonly basePath?: string;
  readonly currentSearch?: DealsSearchInput;
  readonly hash?: string;
}

export interface DealsLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface DealsHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

const VALID_PERSONA_SET: ReadonlySet<string> = new Set(DEALS_PERSONA_KEYS);
const VALID_SALE_MODE_SET: ReadonlySet<string> = new Set(DEALS_SALE_MODES);
const VALID_SORT_SET: ReadonlySet<string> = new Set(DEALS_SORT_OPTIONS);
const UNSAFE_PARAM_VALUES = new Set(['__proto__', 'constructor', 'prototype']);

function toSearchParams(search: DealsSearchInput): URLSearchParams {
  if (!search) return new URLSearchParams();
  if (typeof search === 'string') {
    return new URLSearchParams(search);
  }
  if (search instanceof URLSearchParams) {
    return new URLSearchParams(search.toString());
  }
  const params = new URLSearchParams();
  for (const [key, rawValue] of Object.entries(search)) {
    if (UNSAFE_PARAM_VALUES.has(key)) continue;
    const single = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof single === 'string') {
      params.set(key, single);
    }
  }
  return params;
}

function cleanScalarToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
}

function isAllowedCategory(
  slug: string,
  validCategories: readonly string[] | ReadonlySet<string> | undefined
): boolean {
  if (!validCategories) return true;
  if (validCategories instanceof Set) {
    return validCategories.has(slug);
  }
  return Array.isArray(validCategories) && validCategories.includes(slug);
}

/**
 * Normalizes and validates the `/deals` `cat` parameter, allowing `'all'` or
 * retail/service canonical category slugs while rejecting place/org slugs.
 */
export function sanitizeDealsCategory(
  raw: unknown,
  options?: Pick<ParseDealsUrlOptions, 'validCategories'>
): CanonicalCategorySlug | 'all' {
  const cleaned = cleanScalarToken(raw);
  if (
    !cleaned ||
    cleaned === DEFAULT_DEALS_CATEGORY ||
    UNSAFE_PARAM_VALUES.has(cleaned)
  ) {
    return DEFAULT_DEALS_CATEGORY;
  }
  if (
    !isCanonicalCategorySlug(cleaned) ||
    isPlaceCategorySlug(cleaned) ||
    isOrganizationCategorySlug(cleaned)
  ) {
    return DEFAULT_DEALS_CATEGORY;
  }
  return isAllowedCategory(cleaned, options?.validCategories)
    ? cleaned
    : DEFAULT_DEALS_CATEGORY;
}

/**
 * Normalizes and validates the `/deals` `persona` parameter, falling back to
 * `'value_hunter'` when missing or unrecognized.
 */
export function sanitizeDealsPersona(raw: unknown): DealsPersonaKey {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_PARAM_VALUES.has(cleaned)) {
    return DEFAULT_DEALS_PERSONA;
  }
  return VALID_PERSONA_SET.has(cleaned)
    ? (cleaned as DealsPersonaKey)
    : DEFAULT_DEALS_PERSONA;
}

/**
 * Normalizes and validates the `/deals` `saleMode` parameter, falling back to
 * `'all'` when missing or unrecognized.
 */
export function sanitizeDealsSaleMode(raw: unknown): SeasonalSaleFilterMode {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_PARAM_VALUES.has(cleaned)) {
    return DEFAULT_DEALS_SALE_MODE;
  }
  return VALID_SALE_MODE_SET.has(cleaned)
    ? (cleaned as SeasonalSaleFilterMode)
    : DEFAULT_DEALS_SALE_MODE;
}

/**
 * Normalizes and validates the `/deals` `sort` parameter, falling back to
 * `'best_value'` when missing or unrecognized.
 */
export function sanitizeDealsSort(raw: unknown): DealsSortOption {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_PARAM_VALUES.has(cleaned)) {
    return DEFAULT_DEALS_SORT;
  }
  return VALID_SORT_SET.has(cleaned)
    ? (cleaned as DealsSortOption)
    : DEFAULT_DEALS_SORT;
}

/**
 * Strips control characters, collapses repeated whitespace, and clamps `/deals`
 * search queries to `MAX_DEALS_SEARCH_QUERY_LENGTH`.
 */
export function sanitizeDealsSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DEALS_SEARCH_QUERY_LENGTH);
}

/**
 * Parses and bounds the 1-based `/deals` `page` number.
 */
export function sanitizeDealsPage(
  raw: unknown,
  maxPage = MAX_DEALS_URL_PAGE
): number {
  const safeMax =
    typeof maxPage === 'number' && Number.isFinite(maxPage) && maxPage >= 1
      ? Math.floor(maxPage)
      : MAX_DEALS_URL_PAGE;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 1) return 1;
    return Math.min(safeMax, Math.floor(raw));
  }
  if (typeof raw !== 'string') return 1;
  const trimmed = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 1) return 1;
  return Math.min(safeMax, parsed);
}

/**
 * Parses and validates `/deals` filter, sort, search, and paging query params,
 * falling back to safe defaults on unrecognized or unsafe inputs.
 */
export function parseDealsUrlParams(
  search: DealsSearchInput,
  options?: ParseDealsUrlOptions
): DealsUrlState {
  const params = toSearchParams(search);
  return {
    cat: sanitizeDealsCategory(params.get('cat'), options),
    persona: sanitizeDealsPersona(params.get('persona')),
    saleMode: sanitizeDealsSaleMode(params.get('saleMode')),
    sort: sanitizeDealsSort(params.get('sort')),
    q: sanitizeDealsSearchQuery(params.get('q')),
    page: sanitizeDealsPage(params.get('page'), options?.maxPage),
  };
}

/**
 * Normalizes a partial or full `/deals` URL state against canonical defaults.
 */
export function normalizeDealsUrlState(
  state: Partial<DealsUrlState> | null | undefined,
  options?: ParseDealsUrlOptions
): DealsUrlState {
  return {
    cat: sanitizeDealsCategory(state?.cat, options),
    persona: sanitizeDealsPersona(state?.persona),
    saleMode: sanitizeDealsSaleMode(state?.saleMode),
    sort: sanitizeDealsSort(state?.sort),
    q: sanitizeDealsSearchQuery(state?.q),
    page: sanitizeDealsPage(state?.page, options?.maxPage),
  };
}

/**
 * Returns `true` when all `/deals` URL params match their defaults after
 * whitespace trimming and sanitization.
 */
export function isDefaultDealsUrlState(
  state: Partial<DealsUrlState> | null | undefined
): boolean {
  const clean = normalizeDealsUrlState(state);
  return (
    clean.cat === DEFAULT_DEALS_CATEGORY &&
    clean.persona === DEFAULT_DEALS_PERSONA &&
    clean.saleMode === DEFAULT_DEALS_SALE_MODE &&
    clean.sort === DEFAULT_DEALS_SORT &&
    clean.q === '' &&
    clean.page <= 1
  );
}

/**
 * Returns `true` when the search string or object contains any recognized
 * `/deals` filter parameter.
 */
export function hasDealsUrlParams(search: DealsSearchInput): boolean {
  const params = toSearchParams(search);
  return DEALS_URL_PARAM_KEYS.some((key) => params.has(key));
}

/**
 * Merges `/deals` state into an existing query string while omitting default
 * values and preserving unrelated query parameters.
 */
export function mergeDealsSearchParams(
  currentSearch: DealsSearchInput,
  state: Partial<DealsUrlState>,
  options?: ParseDealsUrlOptions
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  for (const key of DEALS_URL_PARAM_KEYS) {
    params.delete(key);
  }
  const clean = normalizeDealsUrlState(state, options);
  if (clean.cat !== DEFAULT_DEALS_CATEGORY) {
    params.set('cat', clean.cat);
  }
  if (clean.persona !== DEFAULT_DEALS_PERSONA) {
    params.set('persona', clean.persona);
  }
  if (clean.saleMode !== DEFAULT_DEALS_SALE_MODE) {
    params.set('saleMode', clean.saleMode);
  }
  if (clean.sort !== DEFAULT_DEALS_SORT) {
    params.set('sort', clean.sort);
  }
  if (clean.q) {
    params.set('q', clean.q);
  }
  if (clean.page > 1) {
    params.set('page', String(clean.page));
  }
  return params;
}

/**
 * Builds the canonical `/deals` href from filter state, returning `/deals` when
 * defaults apply (or preserving unrelated query parameters and hash).
 */
export function buildDealsUrlHref(
  state: Partial<DealsUrlState>,
  options?: BuildDealsUrlOptions
): string {
  const basePath =
    typeof options?.basePath === 'string' && options.basePath
      ? options.basePath
      : '/deals';
  const hash = typeof options?.hash === 'string' ? options.hash : '';
  const nextParams = mergeDealsSearchParams(
    options?.currentSearch,
    state,
    options
  );
  const qs = nextParams.toString();
  return `${basePath}${qs ? `?${qs}` : ''}${hash}`;
}

/**
 * Syncs `/deals` filter state to browser history via `replaceState` only when
 * needed, avoiding scroll jumps and leaving clean default URLs untouched.
 */
export function syncDealsHistory(
  locationLike: DealsLocationLike,
  historyLike: DealsHistoryLike,
  state: Partial<DealsUrlState>,
  options?: ParseDealsUrlOptions
): boolean {
  if (
    !hasDealsUrlParams(locationLike.search) &&
    isDefaultDealsUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${locationLike.pathname}${locationLike.search}${locationLike.hash}`;
  const nextHref = buildDealsUrlHref(state, {
    basePath: locationLike.pathname,
    currentSearch: locationLike.search,
    hash: locationLike.hash,
    ...options,
  });
  if (nextHref === currentHref) {
    return false;
  }
  historyLike.replaceState(historyLike.state, '', nextHref);
  return true;
}
