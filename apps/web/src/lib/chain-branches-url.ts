import type {
  ChainBranchSortOption,
  LocationDistrictFacet,
  LocationProvinceFacet,
} from '@repo/shared-data/rules';
import { sanitizePlaceAdminCode } from './place-details';

export const DEFAULT_CHAIN_BRANCH_SORT: ChainBranchSortOption = 'rating_desc';
export const DEFAULT_CHAIN_BRANCH_PAGE_SIZE = 24;

export const CHAIN_BRANCH_SORT_OPTIONS: readonly ChainBranchSortOption[] =
  Object.freeze(['rating_desc', 'reviews_desc', 'expert_desc', 'name_asc']);

const VALID_CHAIN_BRANCH_SORT_SET: ReadonlySet<string> = new Set(
  CHAIN_BRANCH_SORT_OPTIONS
);

const CHAIN_BRANCH_URL_PARAM_KEYS = [
  'province',
  'district',
  'sort',
  'page',
] as const;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_FACET_SCAN = 5_000;
const MAX_URL_PART_LEN = 2_048;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface ChainBranchesUrlState {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly sort: ChainBranchSortOption;
  readonly page: number;
}

export const DEFAULT_CHAIN_BRANCHES_URL_STATE: ChainBranchesUrlState =
  Object.freeze({
    provinceCode: null,
    districtCode: null,
    sort: DEFAULT_CHAIN_BRANCH_SORT,
    page: 1,
  });

export interface ParseChainBranchesUrlOptions {
  readonly provinces: readonly LocationProvinceFacet[];
  readonly districts: readonly LocationDistrictFacet[];
  readonly total?: number;
  readonly pageSize?: number;
}

export interface ChainBranchesLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface ChainBranchesHistoryLike {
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

function isNativeURLSearchParams(value: unknown): value is URLSearchParams {
  if (value === null || typeof value !== 'object') return false;
  try {
    URLSearchParams.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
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

function decodeQueryComponent(raw: string): string {
  const spaced = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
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
          map.set(key, decodeQueryComponent(rawVal));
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
        map.set(key, value);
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

/**
 * Normalizes and validates the chain branches sort key, falling back to
 * `rating_desc` when missing or unrecognized.
 */
export function sanitizeChainBranchSort(raw: unknown): ChainBranchSortOption {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return DEFAULT_CHAIN_BRANCH_SORT;
  }
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) {
    return DEFAULT_CHAIN_BRANCH_SORT;
  }
  return Set.prototype.has.call(VALID_CHAIN_BRANCH_SORT_SET, cleaned)
    ? (cleaned as ChainBranchSortOption)
    : DEFAULT_CHAIN_BRANCH_SORT;
}

function normalizeFacetCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return null;
  const sanitized = sanitizePlaceAdminCode(cleaned);
  if (!sanitized || UNSAFE_KEYS.has(sanitized)) return null;
  return sanitized;
}

function readSafePositiveCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const normalized = normalizeZero(value);
  return normalized > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(normalized))
    : 0;
}

function findMatchingProvinceFacet(
  provinces: unknown,
  provinceCode: string
): { readonly matched: boolean; readonly count: number } {
  if (!safeIsArray(provinces)) return { matched: false, count: 0 };
  const length = safeArrayLength(provinces);
  if (length === 0) return { matched: false, count: 0 };
  let keys: string[];
  try {
    keys = Object.keys(provinces);
  } catch {
    return { matched: false, count: 0 };
  }
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_FACET_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    let entry: unknown;
    try {
      if (!Object.hasOwn(provinces, key)) continue;
      entry = provinces[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const code = ownProp(entry, 'code');
    if (typeof code === 'string' && code === provinceCode) {
      return {
        matched: true,
        count: readSafePositiveCount(ownProp(entry, 'count')),
      };
    }
  }
  return { matched: false, count: 0 };
}

function findMatchingDistrictFacet(
  districts: unknown,
  provinceCode: string,
  districtCode: string
): { readonly matched: boolean; readonly count: number } {
  if (!safeIsArray(districts)) return { matched: false, count: 0 };
  const length = safeArrayLength(districts);
  if (length === 0) return { matched: false, count: 0 };
  let keys: string[];
  try {
    keys = Object.keys(districts);
  } catch {
    return { matched: false, count: 0 };
  }
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_FACET_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    let entry: unknown;
    try {
      if (!Object.hasOwn(districts, key)) continue;
      entry = districts[Number(key)];
    } catch {
      continue;
    }
    if (!isPlainRecord(entry)) continue;
    const pCode = ownProp(entry, 'province_code');
    const dCode = ownProp(entry, 'code');
    if (
      typeof pCode === 'string' &&
      typeof dCode === 'string' &&
      pCode === provinceCode &&
      dCode === districtCode
    ) {
      return {
        matched: true,
        count: readSafePositiveCount(ownProp(entry, 'count')),
      };
    }
  }
  return { matched: false, count: 0 };
}

function readSafeStateInput(state: unknown): ChainBranchesUrlState {
  if (!isPlainRecord(state)) {
    return { ...DEFAULT_CHAIN_BRANCHES_URL_STATE };
  }
  const cleanProvince = normalizeFacetCode(ownProp(state, 'provinceCode'));
  const cleanDistrict = cleanProvince
    ? normalizeFacetCode(ownProp(state, 'districtCode'))
    : null;
  const cleanSort = sanitizeChainBranchSort(ownProp(state, 'sort'));
  const rawPage = ownProp(state, 'page');
  const cleanPage =
    typeof rawPage === 'number' && Number.isFinite(rawPage)
      ? Math.min(
          Number.MAX_SAFE_INTEGER,
          Math.max(1, Math.floor(normalizeZero(rawPage)))
        )
      : 1;
  return {
    provinceCode: cleanProvince,
    districtCode: cleanDistrict,
    sort: cleanSort,
    page: cleanPage,
  };
}

/**
 * Computes the maximum 1-based page number for the active branch filter from
 * available facet counts and page size, always returning at least `1`.
 */
export function resolveChainBranchesMaxPage(options: {
  readonly provinceCode: string | null;
  readonly districtCode: string | null;
  readonly provinces: readonly LocationProvinceFacet[];
  readonly districts: readonly LocationDistrictFacet[];
  readonly total: number;
  readonly pageSize?: number;
}): number {
  if (!isPlainRecord(options)) return 1;
  const rawPageSize = ownProp(options, 'pageSize');
  const flooredPageSize =
    typeof rawPageSize === 'number' && Number.isFinite(rawPageSize)
      ? Math.min(
          Number.MAX_SAFE_INTEGER,
          Math.floor(normalizeZero(rawPageSize))
        )
      : 0;
  const safePageSize =
    flooredPageSize >= 1 ? flooredPageSize : DEFAULT_CHAIN_BRANCH_PAGE_SIZE;

  let itemCount = readSafePositiveCount(ownProp(options, 'total'));
  const provinceCode = normalizeFacetCode(ownProp(options, 'provinceCode'));
  if (provinceCode) {
    const districtCode = normalizeFacetCode(ownProp(options, 'districtCode'));
    if (districtCode) {
      const dist = findMatchingDistrictFacet(
        ownProp(options, 'districts'),
        provinceCode,
        districtCode
      );
      itemCount = dist.matched ? dist.count : 0;
    } else {
      const prov = findMatchingProvinceFacet(
        ownProp(options, 'provinces'),
        provinceCode
      );
      itemCount = prov.matched ? prov.count : 0;
    }
  }
  const pages = Math.ceil(itemCount / safePageSize);
  return Number.isFinite(pages) && pages >= 1 ? normalizeZero(pages) : 1;
}

function parseBoundedPageNumber(
  rawPage: string | null | undefined,
  maxPage: number | null
): number {
  if (typeof rawPage !== 'string' || HAS_LONE_SURROGATE_RE.test(rawPage)) {
    return 1;
  }
  const trimmed = rawPage.replace(CONTROL_CHAR_RE, '').trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return 1;
  if (trimmed.startsWith('-')) return 1;
  if (trimmed.length > 20) {
    return maxPage ?? 1;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed <= 1) return 1;
  if (!Number.isSafeInteger(parsed)) {
    return maxPage ?? 1;
  }
  return maxPage != null ? Math.min(maxPage, parsed) : parsed;
}

/**
 * Parses and validates `province`, `district`, `sort`, and `page` query params
 * against available chain location facets and valid page bounds.
 */
export function parseChainBranchesUrlState(
  search: string | URLSearchParams,
  options: ParseChainBranchesUrlOptions
): ChainBranchesUrlState {
  const params = toFirstParamMap(search);
  const safeOptions = isPlainRecord(options) ? options : null;
  const provinces = safeOptions ? ownProp(safeOptions, 'provinces') : undefined;
  const districts = safeOptions ? ownProp(safeOptions, 'districts') : undefined;
  const rawTotal = safeOptions ? ownProp(safeOptions, 'total') : undefined;
  const rawPageSize = safeOptions
    ? ownProp(safeOptions, 'pageSize')
    : undefined;

  const candidateProvince = normalizeFacetCode(params.get('province'));
  const provinceCode =
    candidateProvince &&
    findMatchingProvinceFacet(provinces, candidateProvince).matched
      ? candidateProvince
      : null;

  const candidateDistrict = provinceCode
    ? normalizeFacetCode(params.get('district'))
    : null;
  const districtCode =
    provinceCode &&
    candidateDistrict &&
    findMatchingDistrictFacet(districts, provinceCode, candidateDistrict)
      .matched
      ? candidateDistrict
      : null;

  const sort = sanitizeChainBranchSort(params.get('sort'));

  const maxPage =
    typeof rawTotal === 'number' && Number.isFinite(rawTotal)
      ? resolveChainBranchesMaxPage({
          provinceCode,
          districtCode,
          provinces: (safeIsArray(provinces)
            ? provinces
            : []) as readonly LocationProvinceFacet[],
          districts: (safeIsArray(districts)
            ? districts
            : []) as readonly LocationDistrictFacet[],
          total: rawTotal,
          pageSize: typeof rawPageSize === 'number' ? rawPageSize : undefined,
        })
      : null;

  const page = parseBoundedPageNumber(params.get('page'), maxPage);

  return {
    provinceCode,
    districtCode,
    sort,
    page,
  };
}

export function isDefaultChainBranchesUrlState(
  state: ChainBranchesUrlState
): boolean {
  const clean = readSafeStateInput(state);
  return (
    clean.provinceCode === null &&
    clean.districtCode === null &&
    clean.sort === DEFAULT_CHAIN_BRANCH_SORT &&
    clean.page <= 1
  );
}

export function hasChainBranchUrlParams(
  search: string | URLSearchParams
): boolean {
  const params = toFirstParamMap(search);
  for (let i = 0; i < CHAIN_BRANCH_URL_PARAM_KEYS.length; i += 1) {
    if (params.has(CHAIN_BRANCH_URL_PARAM_KEYS[i]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Merges chain branch filter/sort/page state into an existing query string
 * while omitting default values and preserving unrelated query parameters.
 */
export function mergeChainBranchesSearchParams(
  currentSearch: string | URLSearchParams,
  state: ChainBranchesUrlState
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  for (let i = 0; i < CHAIN_BRANCH_URL_PARAM_KEYS.length; i += 1) {
    URLSearchParams.prototype.delete.call(
      params,
      CHAIN_BRANCH_URL_PARAM_KEYS[i]!
    );
  }

  const clean = readSafeStateInput(state);

  if (clean.provinceCode) {
    URLSearchParams.prototype.set.call(params, 'province', clean.provinceCode);
    if (clean.districtCode) {
      URLSearchParams.prototype.set.call(
        params,
        'district',
        clean.districtCode
      );
    }
  }

  if (clean.sort !== DEFAULT_CHAIN_BRANCH_SORT) {
    URLSearchParams.prototype.set.call(params, 'sort', clean.sort);
  }

  if (clean.page > 1) {
    URLSearchParams.prototype.set.call(params, 'page', String(clean.page));
  }

  return params;
}

/**
 * Builds the next `history.replaceState` URL from a location-like object,
 * preserving pathname, unrelated query parameters, and URL hash.
 */
export function buildChainBranchesHistoryUrl(
  locationLike: ChainBranchesLocationLike,
  state: ChainBranchesUrlState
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

  const pathname =
    typeof rawPathname === 'string' && !HAS_LONE_SURROGATE_RE.test(rawPathname)
      ? truncateUtf16Safe(
          rawPathname.replace(CONTROL_CHAR_RE, '').trim(),
          MAX_URL_PART_LEN
        )
      : '';
  const hash =
    typeof rawHash === 'string' && !HAS_LONE_SURROGATE_RE.test(rawHash)
      ? truncateUtf16Safe(
          rawHash.replace(CONTROL_CHAR_RE, '').trim(),
          MAX_URL_PART_LEN
        )
      : '';
  const nextParams = mergeChainBranchesSearchParams(
    typeof rawSearch === 'string' || isNativeURLSearchParams(rawSearch)
      ? rawSearch
      : '',
    state
  );
  const qs = URLSearchParams.prototype.toString.call(nextParams);
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
}

/**
 * Syncs chain branch state to browser history via `replaceState` only when
 * needed, leaving unrelated query strings untouched when no branch params exist.
 */
export function syncChainBranchesHistory(
  locationLike: ChainBranchesLocationLike,
  historyLike: ChainBranchesHistoryLike,
  state: ChainBranchesUrlState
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
    !hasChainBranchUrlParams(search) &&
    isDefaultChainBranchesUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildChainBranchesHistoryUrl(
    { pathname, search, hash },
    state
  );
  if (nextHref === currentHref) {
    return false;
  }
  const historyState = readObjectOrHostProp(historyLike, 'state');
  try {
    (replaceState as ChainBranchesHistoryLike['replaceState']).call(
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
