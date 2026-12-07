import {
  DEFAULT_MERCHANT_DIRECTORY_FILTERS,
  type MerchantDirectoryFilters,
  type MerchantRiskTier,
  type MerchantSeedingTier,
  type MerchantSortOption,
} from './merchant-directory';

const MERCHANT_DIRECTORY_URL_PARAM_KEYS = [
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

const VALID_MERCHANT_SORTS: ReadonlySet<string> = new Set<MerchantSortOption>([
  'trust_desc',
  'products_desc',
  'seeding_asc',
  'followers_desc',
]);
const VALID_MERCHANT_RISK_TIERS: ReadonlySet<string> =
  new Set<MerchantRiskTier>(['all', 'safe', 'moderate', 'warning']);
const VALID_MERCHANT_SEEDING_TIERS: ReadonlySet<string> =
  new Set<MerchantSeedingTier>(['all', 'low', 'elevated']);
const SAFE_PLATFORM_FILTER_RE = /^(?=.*[a-z0-9])[a-z0-9_-]{1,40}$/;
const UNSAFE_PLATFORM_SENTINEL_RE =
  /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_VALID_PLATFORMS_SCAN = 1_000;
const MAX_MERCHANT_QUERY_LENGTH = 160;
const MAX_RAW_QUERY_INPUT_LENGTH = 4_096;
const MAX_URL_PART_LEN = 2_048;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  if (proto === Object.prototype || proto === null) {
    return true;
  }
  if (typeof proto === 'object') {
    try {
      return (
        Object.getPrototypeOf(proto) === Object.prototype &&
        !Object.hasOwn(proto, 'constructor')
      );
    } catch {
      return false;
    }
  }
  return false;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readObjectOrHostProp(obj: object, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    let cur: object | null = obj;
    let depth = 0;
    while (cur !== null && cur !== Object.prototype && depth < 16) {
      if (Object.hasOwn(cur, key)) {
        return (obj as Record<string, unknown>)[key];
      }
      cur = Object.getPrototypeOf(cur);
      depth += 1;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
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

function isNativeSet(value: unknown): value is ReadonlySet<unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Set.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function isNativeURLSearchParams(value: unknown): value is URLSearchParams {
  if (value === null || typeof value !== 'object') return false;
  try {
    URLSearchParams.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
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

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function decodeQueryComponent(raw: string): string {
  const spaced = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function sanitizeQueryText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_RAW_QUERY_INPUT_LENGTH
      ? truncateUtf16Safe(raw, MAX_RAW_QUERY_INPUT_LENGTH)
      : raw;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return clipCodePoints(cleaned, MAX_MERCHANT_QUERY_LENGTH);
}

function toFirstParamMap(search: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (search === null || search === undefined) return map;
  if (typeof search === 'string') {
    if (search.length === 0) return map;
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start <= search.length && count < MAX_SEARCH_PARAMS_SCAN) {
      const ampIdx = search.indexOf('&', start);
      const end = ampIdx === -1 ? search.length : ampIdx;
      if (end > start) {
        const segment = search.slice(start, end);
        const eqIdx = segment.indexOf('=');
        const rawKey = eqIdx === -1 ? segment : segment.slice(0, eqIdx);
        const rawVal = eqIdx === -1 ? '' : segment.slice(eqIdx + 1);
        const key = decodeQueryComponent(rawKey);
        if (
          !UNSAFE_KEYS.has(key) &&
          !HAS_LONE_SURROGATE_RE.test(key) &&
          !map.has(key)
        ) {
          const val = decodeQueryComponent(rawVal);
          map.set(key, key === 'q' ? val.replace(LONE_SURROGATE_RE, '') : val);
          count += 1;
        }
      }
      if (ampIdx === -1) break;
      start = ampIdx + 1;
    }
    return map;
  }
  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      URLSearchParams.prototype.forEach.call(search, (value, key) => {
        if (
          count >= MAX_SEARCH_PARAMS_SCAN ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key) ||
          map.has(key)
        ) {
          return;
        }
        map.set(
          key,
          key === 'q' ? value.replace(LONE_SURROGATE_RE, '') : value
        );
        count += 1;
      });
    } catch {
      return new Map<string, string>();
    }
    return map;
  }
  return map;
}

function toSearchParams(search: unknown): URLSearchParams {
  const params = new URLSearchParams();
  if (search === null || search === undefined) return params;
  if (typeof search === 'string') {
    if (search.length === 0) return params;
    let parsed: URLSearchParams;
    try {
      parsed = new URLSearchParams(search);
    } catch {
      return params;
    }
    try {
      let count = 0;
      URLSearchParams.prototype.forEach.call(parsed, (value, key) => {
        if (
          count >= MAX_SEARCH_PARAMS_SCAN ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key)
        ) {
          return;
        }
        URLSearchParams.prototype.append.call(params, key, value);
        count += 1;
      });
    } catch {
      return new URLSearchParams();
    }
    return params;
  }
  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      URLSearchParams.prototype.forEach.call(search, (value, key) => {
        if (
          count >= MAX_SEARCH_PARAMS_SCAN ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key)
        ) {
          return;
        }
        URLSearchParams.prototype.append.call(params, key, value);
        count += 1;
      });
    } catch {
      return new URLSearchParams();
    }
    return params;
  }
  return params;
}

function parseBooleanQueryFlag(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return false;
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
  return cleaned === 'true' || cleaned === '1';
}

function isAllowedPlatform(platform: string, validPlatforms: unknown): boolean {
  if (platform === 'all' || validPlatforms === undefined) return true;
  if (isNativeSet(validPlatforms)) {
    try {
      return Set.prototype.has.call(validPlatforms, platform);
    } catch {
      return false;
    }
  }
  if (!safeIsArray(validPlatforms)) return false;
  const length = safeArrayLength(validPlatforms);
  if (length === 0) return false;
  let keys: string[];
  try {
    keys = Object.keys(validPlatforms);
  } catch {
    return false;
  }
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_VALID_PLATFORMS_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    try {
      if (!Object.hasOwn(validPlatforms, key)) continue;
      if (validPlatforms[Number(key)] === platform) {
        return true;
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return false;
}

function cleanToken(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  return raw.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
}

function sanitizePlatform(raw: unknown): string {
  const cleaned = cleanToken(raw);
  if (
    !cleaned ||
    cleaned === 'all' ||
    !SAFE_PLATFORM_FILTER_RE.test(cleaned) ||
    UNSAFE_PLATFORM_SENTINEL_RE.test(cleaned)
  ) {
    return 'all';
  }
  return cleaned;
}

function sanitizeRiskTier(raw: unknown): MerchantRiskTier {
  const cleaned = cleanToken(raw);
  return Set.prototype.has.call(VALID_MERCHANT_RISK_TIERS, cleaned)
    ? (cleaned as MerchantRiskTier)
    : 'all';
}

function sanitizeSeedingTier(raw: unknown): MerchantSeedingTier {
  const cleaned = cleanToken(raw);
  return Set.prototype.has.call(VALID_MERCHANT_SEEDING_TIERS, cleaned)
    ? (cleaned as MerchantSeedingTier)
    : 'all';
}

function sanitizeSortBy(raw: unknown): MerchantSortOption {
  const cleaned = cleanToken(raw);
  return Set.prototype.has.call(VALID_MERCHANT_SORTS, cleaned)
    ? (cleaned as MerchantSortOption)
    : DEFAULT_MERCHANT_DIRECTORY_FILTERS.sortBy;
}

function readSafeStateInput(state: unknown): MerchantDirectoryUrlState {
  if (!isPlainRecord(state)) {
    return { ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE };
  }
  const rawQuery = ownProp(state, 'query');
  const rawPlatform = ownProp(state, 'platform');
  const rawOfficialOnly = ownProp(state, 'officialOnly');
  const rawVerifiedSafeOnly = ownProp(state, 'verifiedSafeOnly');
  const rawRiskTier = ownProp(state, 'riskTier');
  const rawSeedingTier = ownProp(state, 'seedingTier');
  const rawSortBy = ownProp(state, 'sortBy');

  return {
    query: sanitizeQueryText(rawQuery),
    platform: sanitizePlatform(rawPlatform),
    officialOnly: rawOfficialOnly === true,
    verifiedSafeOnly: rawVerifiedSafeOnly === true,
    riskTier: sanitizeRiskTier(rawRiskTier),
    seedingTier: sanitizeSeedingTier(rawSeedingTier),
    sortBy: sanitizeSortBy(rawSortBy),
  };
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
  const params = toFirstParamMap(search);
  const validPlatforms = isPlainRecord(options)
    ? ownProp(options, 'validPlatforms')
    : undefined;
  const rawPlatform = sanitizePlatform(params.get('platform'));
  const platform = isAllowedPlatform(rawPlatform, validPlatforms)
    ? rawPlatform
    : 'all';
  const officialOnly =
    parseBooleanQueryFlag(params.get('official')) ||
    parseBooleanQueryFlag(params.get('officialOnly'));
  const verifiedSafeOnly =
    parseBooleanQueryFlag(params.get('verifiedSafe')) ||
    parseBooleanQueryFlag(params.get('verified_safe')) ||
    parseBooleanQueryFlag(params.get('verifiedSafeOnly'));

  return {
    query: sanitizeQueryText(params.get('q')),
    platform,
    officialOnly,
    verifiedSafeOnly,
    riskTier: sanitizeRiskTier(params.get('risk')),
    seedingTier: sanitizeSeedingTier(params.get('seeding')),
    sortBy: sanitizeSortBy(params.get('sort')),
  };
}

/**
 * Returns `true` when all `/merchants` directory filters match their default
 * values after whitespace trimming and sanitization.
 */
export function isDefaultMerchantDirectoryUrlState(
  state: MerchantDirectoryUrlState
): boolean {
  const clean = readSafeStateInput(state);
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
  const params = toFirstParamMap(search);
  for (let i = 0; i < MERCHANT_DIRECTORY_URL_PARAM_KEYS.length; i += 1) {
    if (params.has(MERCHANT_DIRECTORY_URL_PARAM_KEYS[i]!)) {
      return true;
    }
  }
  return false;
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
  for (let i = 0; i < MERCHANT_DIRECTORY_URL_PARAM_KEYS.length; i += 1) {
    URLSearchParams.prototype.delete.call(
      params,
      MERCHANT_DIRECTORY_URL_PARAM_KEYS[i]!
    );
  }

  const clean = readSafeStateInput(state);
  if (clean.query) {
    URLSearchParams.prototype.set.call(params, 'q', clean.query);
  }
  if (clean.platform !== 'all') {
    URLSearchParams.prototype.set.call(params, 'platform', clean.platform);
  }
  if (clean.officialOnly === true) {
    URLSearchParams.prototype.set.call(params, 'official', 'true');
  }
  if (clean.riskTier !== 'all') {
    URLSearchParams.prototype.set.call(params, 'risk', clean.riskTier);
  }
  if (clean.seedingTier !== 'all') {
    URLSearchParams.prototype.set.call(params, 'seeding', clean.seedingTier);
  }
  if (clean.sortBy !== DEFAULT_MERCHANT_DIRECTORY_FILTERS.sortBy) {
    URLSearchParams.prototype.set.call(params, 'sort', clean.sortBy);
  }
  if (clean.verifiedSafeOnly === true) {
    URLSearchParams.prototype.set.call(params, 'verifiedSafe', 'true');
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
  const isObjectLike =
    locationLike !== null &&
    typeof locationLike === 'object' &&
    !safeIsArray(locationLike);
  const rawPathname = isObjectLike
    ? readObjectOrHostProp(locationLike, 'pathname')
    : undefined;
  const rawSearch = isObjectLike
    ? readObjectOrHostProp(locationLike, 'search')
    : undefined;
  const rawHash = isObjectLike
    ? readObjectOrHostProp(locationLike, 'hash')
    : undefined;

  const cleanPathname =
    typeof rawPathname === 'string' && !HAS_LONE_SURROGATE_RE.test(rawPathname)
      ? truncateUtf16Safe(
          rawPathname.replace(CONTROL_CHAR_RE, '').trim(),
          MAX_URL_PART_LEN
        )
      : '';
  const pathname = cleanPathname || '/merchants';
  const hash =
    typeof rawHash === 'string' && !HAS_LONE_SURROGATE_RE.test(rawHash)
      ? truncateUtf16Safe(
          rawHash.replace(CONTROL_CHAR_RE, '').trim(),
          MAX_URL_PART_LEN
        )
      : '';
  const nextParams = mergeMerchantDirectorySearchParams(
    typeof rawSearch === 'string' || isNativeURLSearchParams(rawSearch)
      ? rawSearch
      : '',
    state
  );
  const qs = URLSearchParams.prototype.toString.call(nextParams);
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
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
    locationLike === null ||
    typeof locationLike !== 'object' ||
    safeIsArray(locationLike) ||
    historyLike === null ||
    typeof historyLike !== 'object' ||
    safeIsArray(historyLike)
  ) {
    return false;
  }
  const pathname = readObjectOrHostProp(locationLike, 'pathname');
  const search = readObjectOrHostProp(locationLike, 'search');
  const hash = readObjectOrHostProp(locationLike, 'hash');
  if (
    typeof pathname !== 'string' ||
    typeof search !== 'string' ||
    typeof hash !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(pathname) ||
    HAS_LONE_SURROGATE_RE.test(hash)
  ) {
    return false;
  }
  const replaceState = readObjectOrHostProp(historyLike, 'replaceState');
  if (typeof replaceState !== 'function') {
    return false;
  }
  if (
    !hasMerchantDirectoryUrlParams(search) &&
    isDefaultMerchantDirectoryUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildMerchantDirectoryHistoryUrl(
    { pathname, search, hash },
    state
  );
  if (nextHref === currentHref) {
    return false;
  }
  const historyState = readObjectOrHostProp(historyLike, 'state');
  try {
    (replaceState as MerchantDirectoryHistoryLike['replaceState']).call(
      historyLike,
      historyState,
      '',
      nextHref
    );
    return true;
  } catch {
    return false;
  }
}
