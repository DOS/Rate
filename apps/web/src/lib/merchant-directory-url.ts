import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  merchantDirectoryFilterParams,
  parseMerchantDirectoryFilters,
  type MerchantDirectoryFilters,
} from './merchant-directory';

export const MERCHANT_DIRECTORY_URL_PARAM_KEYS = [
  'q',
  'platform',
  'official',
  'officialOnly',
  'verifiedSafe',
  'verified_safe',
  'verifiedSafeOnly',
  'risk',
  'seeding',
  'sort',
] as const;

export interface MerchantDirectoryUrlState extends MerchantDirectoryFilters {
  readonly verifiedSafeOnly: boolean;
}

export const DEFAULT_MERCHANT_DIRECTORY_URL_STATE: MerchantDirectoryUrlState =
  Object.freeze({
    ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
    verifiedSafeOnly: false,
  });

export interface ParseMerchantDirectoryUrlOptions {
  readonly validPlatforms?: readonly string[] | ReadonlySet<string>;
}

export interface MerchantDirectoryLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface MerchantDirectoryHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return typeof search === 'string'
    ? new URLSearchParams(search)
    : new URLSearchParams(search.toString());
}

function parseBooleanQueryFlag(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return cleaned === 'true' || cleaned === '1';
}

function isAllowedPlatform(
  platform: string,
  validPlatforms: readonly string[] | ReadonlySet<string> | undefined
): boolean {
  if (platform === 'all' || !validPlatforms) return true;
  if (validPlatforms instanceof Set) {
    return validPlatforms.has(platform);
  }
  return Array.isArray(validPlatforms) && validPlatforms.includes(platform);
}

/**
 * Parses and validates `/merchants` directory filters from URL search params,
 * including `verifiedSafeOnly`, clamping query length and falling back to safe
 * defaults on unrecognized values.
 */
export function parseMerchantDirectoryUrlState(
  search: string | URLSearchParams,
  options?: ParseMerchantDirectoryUrlOptions
): MerchantDirectoryUrlState {
  const params = toSearchParams(search);
  const base = parseMerchantDirectoryFilters((key) => params.get(key));
  const platform = isAllowedPlatform(base.platform, options?.validPlatforms)
    ? base.platform
    : 'all';
  const verifiedSafeOnly =
    parseBooleanQueryFlag(params.get('verifiedSafe')) ||
    parseBooleanQueryFlag(params.get('verified_safe')) ||
    parseBooleanQueryFlag(params.get('verifiedSafeOnly'));

  return {
    query: base.query,
    platform,
    officialOnly: base.officialOnly,
    verifiedSafeOnly,
    riskTier: base.riskTier,
    seedingTier: base.seedingTier,
    sortBy: base.sortBy,
  };
}

function normalizeUrlState(
  state: MerchantDirectoryUrlState
): MerchantDirectoryUrlState {
  const baseParams = merchantDirectoryFilterParams(state);
  const base = parseMerchantDirectoryFilters((key) => baseParams.get(key));
  return {
    ...base,
    verifiedSafeOnly: state.verifiedSafeOnly === true,
  };
}

/**
 * Returns `true` when all `/merchants` directory filters match their default
 * values after whitespace trimming and sanitization.
 */
export function isDefaultMerchantDirectoryUrlState(
  state: MerchantDirectoryUrlState
): boolean {
  const clean = normalizeUrlState(state);
  return (
    clean.query === '' &&
    clean.platform === 'all' &&
    !clean.officialOnly &&
    !clean.verifiedSafeOnly &&
    clean.riskTier === 'all' &&
    clean.seedingTier === 'all' &&
    clean.sortBy === DEFAULT_MERCHANT_DIRECTORY_FILTERS.sortBy
  );
}

/**
 * Returns `true` when the URL search string contains any recognized
 * `/merchants` directory filter query parameter (including legacy aliases).
 */
export function hasMerchantDirectoryUrlParams(
  search: string | URLSearchParams
): boolean {
  const params = toSearchParams(search);
  return MERCHANT_DIRECTORY_URL_PARAM_KEYS.some((key) => params.has(key));
}

/**
 * Merges `/merchants` directory filter state into an existing query string
 * while omitting default values, cleaning stale aliases, and preserving
 * unrelated query parameters.
 */
export function mergeMerchantDirectorySearchParams(
  currentSearch: string | URLSearchParams,
  state: MerchantDirectoryUrlState
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  for (const key of MERCHANT_DIRECTORY_URL_PARAM_KEYS) {
    params.delete(key);
  }

  const filterParams = merchantDirectoryFilterParams(state);
  for (const [key, value] of filterParams.entries()) {
    params.set(key, value);
  }
  if (state.verifiedSafeOnly === true) {
    params.set('verifiedSafe', 'true');
  }
  return params;
}

/**
 * Builds the next `history.replaceState` URL from a location-like object,
 * preserving pathname, unrelated query parameters, and URL hash.
 */
export function buildMerchantDirectoryHistoryUrl(
  locationLike: MerchantDirectoryLocationLike,
  state: MerchantDirectoryUrlState
): string {
  const nextParams = mergeMerchantDirectorySearchParams(
    locationLike.search,
    state
  );
  const qs = nextParams.toString();
  return `${locationLike.pathname}${qs ? `?${qs}` : ''}${locationLike.hash}`;
}

/**
 * Syncs `/merchants` filter state to browser history via `replaceState` only
 * when needed, leaving unrelated query strings untouched on clean defaults.
 */
export function syncMerchantDirectoryHistory(
  locationLike: MerchantDirectoryLocationLike,
  historyLike: MerchantDirectoryHistoryLike,
  state: MerchantDirectoryUrlState
): boolean {
  if (
    !hasMerchantDirectoryUrlParams(locationLike.search) &&
    isDefaultMerchantDirectoryUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${locationLike.pathname}${locationLike.search}${locationLike.hash}`;
  const nextHref = buildMerchantDirectoryHistoryUrl(locationLike, state);
  if (nextHref === currentHref) {
    return false;
  }
  historyLike.replaceState(historyLike.state, '', nextHref);
  return true;
}
