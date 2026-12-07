const REVERSE_RELATED_TAB_PARAM = 'tab';
const DEFAULT_REVERSE_RELATED_TAB = 'all';

export interface ReverseRelatedLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface ReverseRelatedHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

const UNSAFE_TAB_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_SEARCH_LENGTH = 32_768;
const MAX_TAB_LENGTH = 256;
const MAX_URL_PART_LENGTH = 4_096;
const MAX_AVAILABLE_SLUGS_SCAN = 1_000;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (stateless regex for .test()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function readObjectOrHostProp(obj: object, key: string): unknown {
  if (Set.prototype.has.call(UNSAFE_TAB_KEYS, key)) return undefined;
  try {
    let cur: object | null = obj;
    while (cur !== null && cur !== Object.prototype) {
      if (Object.hasOwn(cur, key)) {
        return (obj as Record<string, unknown>)[key];
      }
      cur = Object.getPrototypeOf(cur);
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
    if (search.length === 0 || search.length > MAX_SEARCH_LENGTH) return map;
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
          !Set.prototype.has.call(UNSAFE_TAB_KEYS, key) &&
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
          Set.prototype.has.call(UNSAFE_TAB_KEYS, key) ||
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
    if (search.length === 0 || search.length > MAX_SEARCH_LENGTH) return params;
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
          Set.prototype.has.call(UNSAFE_TAB_KEYS, key) ||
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
          Set.prototype.has.call(UNSAFE_TAB_KEYS, key) ||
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
 * Normalizes a `tab` query value into a safe lowercase category slug, returning
 * `null` for empty, `'all'`, or malformed/unsafe values.
 */
export function sanitizeReverseRelatedTab(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_TAB_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return null;
  }
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === DEFAULT_REVERSE_RELATED_TAB) return null;
  if (Set.prototype.has.call(UNSAFE_TAB_KEYS, cleaned)) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(cleaned)) return null;
  return cleaned;
}

function isAllowedCategorySlug(
  candidate: string,
  availableCategorySlugs: unknown
): boolean {
  if (isNativeSet(availableCategorySlugs)) {
    let matched = false;
    let inspected = 0;
    try {
      Set.prototype.forEach.call(availableCategorySlugs, (rawSlug) => {
        if (matched || inspected >= MAX_AVAILABLE_SLUGS_SCAN) return;
        inspected += 1;
        if (sanitizeReverseRelatedTab(rawSlug) === candidate) {
          matched = true;
        }
      });
    } catch {
      return false;
    }
    return matched;
  }
  if (!safeIsArray(availableCategorySlugs)) return false;
  const length = safeArrayLength(availableCategorySlugs);
  if (length === 0) return false;
  let keys: string[];
  try {
    keys = Object.keys(availableCategorySlugs);
  } catch {
    return false;
  }
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_AVAILABLE_SLUGS_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    try {
      if (!Object.hasOwn(availableCategorySlugs, key)) continue;
      if (
        sanitizeReverseRelatedTab(availableCategorySlugs[Number(key)]) ===
        candidate
      ) {
        return true;
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return false;
}

/**
 * Parses and validates `?tab=<category>` against the entity's available tab
 * category slugs, falling back to `null` (default `'all'`) when missing or invalid.
 */
export function parseReverseRelatedTabParam(
  search: string | URLSearchParams,
  availableCategorySlugs: readonly string[]
): string | null {
  const params = toFirstParamMap(search);
  const candidate = sanitizeReverseRelatedTab(
    params.get(REVERSE_RELATED_TAB_PARAM)
  );
  if (!candidate) return null;
  return isAllowedCategorySlug(candidate, availableCategorySlugs)
    ? candidate
    : null;
}

export function hasReverseRelatedTabParam(
  search: string | URLSearchParams
): boolean {
  return toFirstParamMap(search).has(REVERSE_RELATED_TAB_PARAM);
}

/**
 * Merges the active reverse-relation category tab into existing query params,
 * omitting the default `'all'` state (`null`) while preserving unrelated params.
 */
export function mergeReverseRelatedTabSearchParams(
  currentSearch: string | URLSearchParams,
  activeTab: string | null
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  const cleanTab = sanitizeReverseRelatedTab(activeTab);
  if (cleanTab) {
    URLSearchParams.prototype.set.call(
      params,
      REVERSE_RELATED_TAB_PARAM,
      cleanTab
    );
  } else {
    URLSearchParams.prototype.delete.call(params, REVERSE_RELATED_TAB_PARAM);
  }
  return params;
}

/**
 * Builds the next `history.replaceState` URL from a location-like object,
 * preserving pathname, unrelated query parameters, and URL hash.
 */
export function buildReverseRelatedTabHistoryUrl(
  locationLike: ReverseRelatedLocationLike,
  activeTab: string | null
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
    typeof rawPathname === 'string' &&
    rawPathname.length <= MAX_URL_PART_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(rawPathname)
      ? rawPathname.replace(CONTROL_CHAR_RE, '').trim()
      : '';
  const hash =
    typeof rawHash === 'string' &&
    rawHash.length <= MAX_URL_PART_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(rawHash)
      ? rawHash.replace(CONTROL_CHAR_RE, '').trim()
      : '';
  const nextParams = mergeReverseRelatedTabSearchParams(
    typeof rawSearch === 'string' || isNativeURLSearchParams(rawSearch)
      ? rawSearch
      : '',
    activeTab
  );
  const qs = URLSearchParams.prototype.toString.call(nextParams);
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
}

/**
 * Syncs the active product tab to browser history via `replaceState` only when
 * needed, preserving `history.state`, unrelated params, and hash.
 */
export function syncReverseRelatedTabHistory(
  locationLike: ReverseRelatedLocationLike,
  historyLike: ReverseRelatedHistoryLike,
  activeTab: string | null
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
  const cleanTab = sanitizeReverseRelatedTab(activeTab);
  if (!hasReverseRelatedTabParam(search) && cleanTab === null) {
    return false;
  }
  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildReverseRelatedTabHistoryUrl(
    { pathname, search, hash },
    cleanTab
  );
  if (nextHref === currentHref) {
    return false;
  }
  const historyState = readObjectOrHostProp(historyLike, 'state');
  try {
    (replaceState as ReverseRelatedHistoryLike['replaceState']).call(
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
