import type { BusinessType } from '@/lib/business-directory';

export const CANONICAL_BUSINESS_DIRECTORY_PATH = '/businesses';
export const MAX_BUSINESS_DIRECTORY_QUERY_LENGTH = 100;

export type RoleFilterGroupKey =
  | 'all'
  | 'manufacturer_brand'
  | 'seller_distributor'
  | 'service_provider'
  | 'place_operator'
  | 'developer_contractor';

export interface RoleFilterGroup {
  readonly key: RoleFilterGroupKey;
  readonly matches: readonly BusinessType[];
}

export const ROLE_FILTER_GROUPS: readonly RoleFilterGroup[] = Object.freeze([
  Object.freeze({
    key: 'all' as const,
    matches: Object.freeze([] as readonly BusinessType[]),
  }),
  Object.freeze({
    key: 'manufacturer_brand' as const,
    matches: Object.freeze(['manufacturer', 'brand'] as const),
  }),
  Object.freeze({
    key: 'seller_distributor' as const,
    matches: Object.freeze(['seller', 'distributor'] as const),
  }),
  Object.freeze({
    key: 'service_provider' as const,
    matches: Object.freeze(['service_provider'] as const),
  }),
  Object.freeze({
    key: 'place_operator' as const,
    matches: Object.freeze(['place_operator'] as const),
  }),
  Object.freeze({
    key: 'developer_contractor' as const,
    matches: Object.freeze(['developer_contractor'] as const),
  }),
]);

export interface BusinessDirectoryUrlState {
  readonly q: string;
  readonly role: RoleFilterGroupKey;
}

export const DEFAULT_BUSINESS_DIRECTORY_URL_STATE: BusinessDirectoryUrlState =
  Object.freeze({
    q: '',
    role: 'all',
  });

export type BusinessDirectorySearchInput =
  | string
  | URLSearchParams
  | Record<string, string | readonly string[] | undefined>
  | null
  | undefined;

export interface BuildBusinessDirectoryUrlOptions {
  readonly basePath?: string;
  readonly currentSearch?: BusinessDirectorySearchInput;
  readonly hash?: string;
}

export interface BusinessDirectoryLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface BusinessDirectoryHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

const BUSINESS_DIRECTORY_URL_PARAM_KEYS = ['q', 'role', 'roles'] as const;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ROLE_TOKEN_TO_GROUP: ReadonlyMap<string, RoleFilterGroupKey> = new Map([
  ['all', 'all'],
  ['manufacturer_brand', 'manufacturer_brand'],
  ['manufacturer', 'manufacturer_brand'],
  ['brand', 'manufacturer_brand'],
  ['seller_distributor', 'seller_distributor'],
  ['seller', 'seller_distributor'],
  ['distributor', 'seller_distributor'],
  ['service_provider', 'service_provider'],
  ['place_operator', 'place_operator'],
  ['developer_contractor', 'developer_contractor'],
]);

const ROLE_GROUP_MATCHES: ReadonlyMap<
  RoleFilterGroupKey,
  readonly BusinessType[]
> = new Map(ROLE_FILTER_GROUPS.map((group) => [group.key, group.matches]));

const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_RAW_SEARCH_STRING_LENGTH = 16_384;
const MAX_RAW_QUERY_INPUT_LENGTH = 4_096;
const MAX_ROLE_PARAM_VALUES = 32;
const MAX_ROLE_PARAM_LENGTH = 256;
const MAX_ROLE_TOKENS = 16;
const MAX_URL_PART_LEN = 2_048;
const MAX_PRESERVED_PARAM_KEY_LENGTH = 256;
const MAX_PRESERVED_PARAM_VALUE_LENGTH = 2_048;
const MAX_RAW_SEGMENT_KEY_LENGTH = MAX_PRESERVED_PARAM_KEY_LENGTH * 3;
const MAX_RAW_SEGMENT_VALUE_LENGTH = MAX_RAW_QUERY_INPUT_LENGTH * 3;

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const HAS_CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CANONICAL_BUSINESS_DIRECTORY_PATH_RE =
  /^(?:\/(?:vi|en|cs))?\/businesses\/?$/i;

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

function collectOwnStringArray(
  arr: readonly unknown[],
  maxItems: number
): string[] {
  const out: string[] = [];
  if (maxItems <= 0) return out;
  const len = safeArrayLength(arr);
  if (len === 0) return out;
  const bound = Math.min(len, maxItems);
  for (let i = 0; i < bound; i += 1) {
    const key = String(i);
    try {
      if (!Object.hasOwn(arr, key)) continue;
      const entry = arr[i];
      if (typeof entry === 'string') {
        out.push(entry);
      }
    } catch {
      // Ignore throwing getters on individual slots.
    }
  }
  return out;
}

interface ParsedSearchEntries {
  readonly keysPresent: ReadonlySet<string>;
  readonly firstQ: string | undefined;
  readonly roleValues: readonly string[];
  readonly roleOverflow: boolean;
}

function extractSearchEntries(search: unknown): ParsedSearchEntries {
  const keysPresent = new Set<string>();
  let firstQ: string | undefined;
  const roleValues: string[] = [];
  let roleOverflow = false;

  const pushEntry = (key: string, value: string) => {
    if (UNSAFE_KEYS.has(key) || HAS_LONE_SURROGATE_RE.test(key)) return;
    keysPresent.add(key);
    if (key === 'q' && firstQ === undefined) {
      firstQ = value;
      return;
    }
    if (key === 'role' || key === 'roles') {
      if (value.length > MAX_ROLE_PARAM_LENGTH) {
        roleOverflow = true;
        return;
      }
      if (roleValues.length < MAX_ROLE_PARAM_VALUES) {
        roleValues.push(value);
      } else {
        roleOverflow = true;
      }
    }
  };

  if (search === null || search === undefined) {
    return { keysPresent, firstQ, roleValues, roleOverflow };
  }

  if (typeof search === 'string') {
    if (search.length === 0) {
      return { keysPresent, firstQ, roleValues, roleOverflow };
    }
    const scanEnd = Math.min(search.length, MAX_RAW_SEARCH_STRING_LENGTH);
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start < scanEnd && count < MAX_SEARCH_PARAMS_SCAN) {
      const ampIdx = search.indexOf('&', start);
      const end = ampIdx === -1 || ampIdx > scanEnd ? scanEnd : ampIdx;
      count += 1;
      if (end > start) {
        const eqIdx = search.indexOf('=', start);
        const keyEnd = eqIdx === -1 || eqIdx >= end ? end : eqIdx;
        const rawKeyLen = keyEnd - start;
        if (rawKeyLen > 0 && rawKeyLen <= MAX_RAW_SEGMENT_KEY_LENGTH) {
          const key = decodeQueryComponent(search.slice(start, keyEnd));
          if (!UNSAFE_KEYS.has(key) && !HAS_LONE_SURROGATE_RE.test(key)) {
            const valStart = keyEnd < end ? keyEnd + 1 : end;
            const rawValLen = end - valStart;
            if (key === 'q') {
              if (firstQ === undefined) {
                const boundedValEnd = Math.min(
                  end,
                  valStart + MAX_RAW_SEGMENT_VALUE_LENGTH
                );
                pushEntry(
                  key,
                  decodeQueryComponent(search.slice(valStart, boundedValEnd))
                );
              } else {
                keysPresent.add(key);
              }
            } else if (key === 'role' || key === 'roles') {
              if (rawValLen > MAX_ROLE_PARAM_LENGTH * 3) {
                keysPresent.add(key);
                roleOverflow = true;
              } else {
                pushEntry(
                  key,
                  decodeQueryComponent(search.slice(valStart, end))
                );
              }
            } else {
              keysPresent.add(key);
            }
          }
        }
      }
      if (ampIdx === -1 || ampIdx >= scanEnd) break;
      start = ampIdx + 1;
    }
    return { keysPresent, firstQ, roleValues, roleOverflow };
  }

  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      for (const [key, value] of URLSearchParams.prototype.entries.call(
        search
      )) {
        if (count >= MAX_SEARCH_PARAMS_SCAN) break;
        pushEntry(key, value);
        count += 1;
      }
    } catch {
      return {
        keysPresent: new Set<string>(),
        firstQ: undefined,
        roleValues: [],
        roleOverflow: false,
      };
    }
    return { keysPresent, firstQ, roleValues, roleOverflow };
  }

  if (isPlainRecord(search)) {
    let keys: string[];
    try {
      keys = Object.keys(search);
    } catch {
      return { keysPresent, firstQ, roleValues, roleOverflow };
    }
    const maxKeys = Math.min(keys.length, MAX_SEARCH_PARAMS_SCAN);
    for (let i = 0; i < maxKeys; i += 1) {
      const key = keys[i]!;
      if (UNSAFE_KEYS.has(key) || HAS_LONE_SURROGATE_RE.test(key)) continue;
      const rawVal = ownProp(search, key);
      if (typeof rawVal === 'string') {
        pushEntry(key, rawVal);
      } else if (safeIsArray(rawVal)) {
        const len = safeArrayLength(rawVal);
        if (len === 0) {
          keysPresent.add(key);
        } else if (key === 'role' || key === 'roles') {
          keysPresent.add(key);
          if (len > MAX_ROLE_PARAM_VALUES) {
            roleOverflow = true;
          } else {
            const items = collectOwnStringArray(rawVal, len);
            if (items.length !== len) {
              roleOverflow = true;
            } else {
              for (let j = 0; j < items.length; j += 1) {
                pushEntry(key, items[j]!);
              }
            }
          }
        } else {
          const items = collectOwnStringArray(rawVal, MAX_ROLE_PARAM_VALUES);
          if (items.length === 0) {
            keysPresent.add(key);
          } else {
            for (let j = 0; j < items.length; j += 1) {
              pushEntry(key, items[j]!);
            }
          }
        }
      }
    }
  }

  return { keysPresent, firstQ, roleValues, roleOverflow };
}

function toPreservedSearchParams(search: unknown): URLSearchParams {
  const params = new URLSearchParams();
  if (search === null || search === undefined) return params;

  const appendSafe = (key: string, value: string) => {
    if (
      key.length === 0 ||
      key.length > MAX_PRESERVED_PARAM_KEY_LENGTH ||
      value.length > MAX_PRESERVED_PARAM_VALUE_LENGTH ||
      UNSAFE_KEYS.has(key) ||
      HAS_LONE_SURROGATE_RE.test(key) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return;
    }
    URLSearchParams.prototype.append.call(params, key, value);
  };

  if (typeof search === 'string') {
    if (search.length === 0) return params;
    const scanEnd = Math.min(search.length, MAX_RAW_SEARCH_STRING_LENGTH);
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start < scanEnd && count < MAX_SEARCH_PARAMS_SCAN) {
      const ampIdx = search.indexOf('&', start);
      const end = ampIdx === -1 || ampIdx > scanEnd ? scanEnd : ampIdx;
      count += 1;
      if (end > start) {
        const eqIdx = search.indexOf('=', start);
        const keyEnd = eqIdx === -1 || eqIdx >= end ? end : eqIdx;
        const rawKeyLen = keyEnd - start;
        const valStart = keyEnd < end ? keyEnd + 1 : end;
        const rawValLen = end - valStart;
        if (
          rawKeyLen > 0 &&
          rawKeyLen <= MAX_RAW_SEGMENT_KEY_LENGTH &&
          rawValLen <= MAX_PRESERVED_PARAM_VALUE_LENGTH * 3
        ) {
          const key = decodeQueryComponent(search.slice(start, keyEnd));
          const value = decodeQueryComponent(search.slice(valStart, end));
          appendSafe(key, value);
        }
      }
      if (ampIdx === -1 || ampIdx >= scanEnd) break;
      start = ampIdx + 1;
    }
    return params;
  }

  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      for (const [key, value] of URLSearchParams.prototype.entries.call(
        search
      )) {
        if (count >= MAX_SEARCH_PARAMS_SCAN) break;
        appendSafe(key, value);
        count += 1;
      }
    } catch {
      return new URLSearchParams();
    }
    return params;
  }

  if (isPlainRecord(search)) {
    let keys: string[];
    try {
      keys = Object.keys(search);
    } catch {
      return params;
    }
    let count = 0;
    for (let i = 0; i < keys.length && count < MAX_SEARCH_PARAMS_SCAN; i += 1) {
      const key = keys[i]!;
      if (
        key.length > MAX_PRESERVED_PARAM_KEY_LENGTH ||
        UNSAFE_KEYS.has(key) ||
        HAS_LONE_SURROGATE_RE.test(key)
      ) {
        continue;
      }
      const rawVal = ownProp(search, key);
      if (typeof rawVal === 'string') {
        appendSafe(key, rawVal);
        count += 1;
      } else if (safeIsArray(rawVal)) {
        const items = collectOwnStringArray(
          rawVal,
          MAX_SEARCH_PARAMS_SCAN - count
        );
        for (
          let j = 0;
          j < items.length && count < MAX_SEARCH_PARAMS_SCAN;
          j += 1
        ) {
          appendSafe(key, items[j]!);
          count += 1;
        }
      }
    }
  }

  return params;
}

/**
 * Sanitizes and bounds a `/businesses` search query, stripping lone UTF-16
 * surrogates, control characters, and BiDi/zero-width formatting characters.
 */
export function sanitizeBusinessDirectoryQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_RAW_QUERY_INPUT_LENGTH
      ? truncateUtf16Safe(raw, MAX_RAW_QUERY_INPUT_LENGTH)
      : raw;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return clipCodePoints(cleaned, MAX_BUSINESS_DIRECTORY_QUERY_LENGTH).trim();
}

function parseRoleValuesToGroup(
  values: readonly string[],
  overflow = false
): RoleFilterGroupKey {
  if (
    overflow ||
    values.length === 0 ||
    values.length > MAX_ROLE_PARAM_VALUES
  ) {
    return 'all';
  }

  let resolvedGroup: RoleFilterGroupKey | null = null;
  let tokenCount = 0;

  for (let i = 0; i < values.length; i += 1) {
    const raw = values[i];
    if (
      typeof raw !== 'string' ||
      raw.length > MAX_ROLE_PARAM_LENGTH ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return 'all';
    }
    const cleaned = raw
      .replace(BIDI_AND_FORMAT_RE, '')
      .replace(CONTROL_CHAR_RE, '')
      .trim()
      .toLowerCase();
    if (!cleaned) continue;

    const segments = cleaned.split(',');
    for (let j = 0; j < segments.length; j += 1) {
      const token = segments[j]!.trim();
      tokenCount += 1;
      if (tokenCount > MAX_ROLE_TOKENS || !token || UNSAFE_KEYS.has(token)) {
        return 'all';
      }
      const mapped = Map.prototype.get.call(ROLE_TOKEN_TO_GROUP, token) as
        RoleFilterGroupKey | undefined;
      if (!mapped) {
        return 'all';
      }
      if (resolvedGroup === null) {
        resolvedGroup = mapped;
      } else if (resolvedGroup !== mapped) {
        return 'all';
      }
    }
  }

  return resolvedGroup ?? 'all';
}

/**
 * Resolves a role group key or raw `BusinessType` alias (single, repeated, or
 * comma-separated) to its canonical `RoleFilterGroupKey`, failing closed to `'all'`.
 */
export function sanitizeBusinessDirectoryRoleGroup(
  raw: unknown
): RoleFilterGroupKey {
  if (typeof raw === 'string') {
    return parseRoleValuesToGroup([raw]);
  }
  if (safeIsArray(raw)) {
    const len = safeArrayLength(raw);
    if (len === 0) return 'all';
    if (len > MAX_ROLE_PARAM_VALUES) return 'all';
    const items = collectOwnStringArray(raw, MAX_ROLE_PARAM_VALUES + 1);
    if (items.length !== len) return 'all';
    return parseRoleValuesToGroup(items);
  }
  return 'all';
}

/**
 * Returns the backend `BusinessType[]` filter list for a role group key,
 * returning an empty frozen array for `'all'` or invalid inputs.
 */
export function resolveRoleFilterGroupBusinessTypes(
  group: unknown
): readonly BusinessType[] {
  const safeGroup = sanitizeBusinessDirectoryRoleGroup(group);
  return (
    (Map.prototype.get.call(ROLE_GROUP_MATCHES, safeGroup) as
      readonly BusinessType[] | undefined) ?? ROLE_FILTER_GROUPS[0]!.matches
  );
}

/**
 * Parses and validates `/businesses` URL query parameters (`q`, `role`, `roles`)
 * from a query string, `URLSearchParams`, or Next.js `searchParams` object.
 */
export function parseBusinessDirectoryUrlState(
  search: BusinessDirectorySearchInput
): BusinessDirectoryUrlState {
  const entries = extractSearchEntries(search);
  return {
    q: sanitizeBusinessDirectoryQuery(entries.firstQ),
    role: parseRoleValuesToGroup(entries.roleValues, entries.roleOverflow),
  };
}

export interface BusinessesDirectoryServerQuery {
  readonly initialUrlState: BusinessDirectoryUrlState;
  readonly q: string | null;
  readonly roles: readonly BusinessType[] | null;
  readonly limit: number;
  readonly offset: number;
}

/**
 * Resolves Next.js `searchParams` into the SSR state and `listPublicBusinesses`
 * query arguments shared by `/businesses` SSR and unit tests.
 */
export function buildBusinessesDirectoryServerQuery(
  search: BusinessDirectorySearchInput,
  limit = 36
): BusinessesDirectoryServerQuery {
  const initialUrlState = parseBusinessDirectoryUrlState(search);
  const initialRoles = resolveRoleFilterGroupBusinessTypes(
    initialUrlState.role
  );
  return {
    initialUrlState,
    q: initialUrlState.q || null,
    roles: initialRoles.length > 0 ? initialRoles : null,
    limit,
    offset: 0,
  };
}

/**
 * Normalizes a partial or untrusted state object into a canonical
 * `BusinessDirectoryUrlState`.
 */
export function normalizeBusinessDirectoryUrlState(
  state: Partial<BusinessDirectoryUrlState> | null | undefined
): BusinessDirectoryUrlState {
  if (!isPlainRecord(state)) {
    return { ...DEFAULT_BUSINESS_DIRECTORY_URL_STATE };
  }
  return {
    q: sanitizeBusinessDirectoryQuery(ownProp(state, 'q')),
    role: sanitizeBusinessDirectoryRoleGroup(ownProp(state, 'role')),
  };
}

/**
 * Returns `true` when the state represents the default unfiltered `/businesses` view.
 */
export function isDefaultBusinessDirectoryUrlState(
  state: Partial<BusinessDirectoryUrlState> | null | undefined
): boolean {
  const clean = normalizeBusinessDirectoryUrlState(state);
  return clean.q === '' && clean.role === 'all';
}

/**
 * Returns `true` when the search input carries any recognized `/businesses`
 * filter parameter (`q`, `role`, or `roles`).
 */
export function hasBusinessDirectoryUrlParams(
  search: BusinessDirectorySearchInput
): boolean {
  const { keysPresent } = extractSearchEntries(search);
  for (let i = 0; i < BUSINESS_DIRECTORY_URL_PARAM_KEYS.length; i += 1) {
    if (
      Set.prototype.has.call(keysPresent, BUSINESS_DIRECTORY_URL_PARAM_KEYS[i]!)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a pathname points to the `/businesses` directory route
 * (rejecting open redirects, traversal, or other routes like `/businesses/[slug]`).
 */
export function isBusinessDirectoryPathname(rawPathname: unknown): boolean {
  if (
    typeof rawPathname !== 'string' ||
    rawPathname.length === 0 ||
    rawPathname.length > MAX_URL_PART_LEN ||
    HAS_LONE_SURROGATE_RE.test(rawPathname) ||
    HAS_CONTROL_OR_BIDI_RE.test(rawPathname) ||
    rawPathname.includes('\\') ||
    rawPathname.includes('?') ||
    rawPathname.includes('#')
  ) {
    return false;
  }
  return CANONICAL_BUSINESS_DIRECTORY_PATH_RE.test(rawPathname.trim());
}

/**
 * Enforces the cookie-only canonical `/businesses` relative pathname,
 * preventing locale-prefixed URLs and open-redirect path manipulation.
 */
export function sanitizeBusinessDirectoryPathname(
  _rawPathname?: unknown
): string {
  void _rawPathname;
  return CANONICAL_BUSINESS_DIRECTORY_PATH;
}

function sanitizeUrlHash(rawHash: unknown): string {
  if (
    typeof rawHash !== 'string' ||
    rawHash.length === 0 ||
    HAS_LONE_SURROGATE_RE.test(rawHash)
  ) {
    return '';
  }
  const cleaned = truncateUtf16Safe(
    rawHash.replace(BIDI_AND_FORMAT_RE, '').replace(CONTROL_CHAR_RE, '').trim(),
    MAX_URL_PART_LEN
  );
  return cleaned.startsWith('#') ? cleaned : '';
}

/**
 * Merges `/businesses` directory filter state into an existing query string
 * while omitting empty defaults, removing legacy `roles` aliases, and preserving
 * unrelated parameters such as `utm_*` tracking params.
 */
export function mergeBusinessDirectorySearchParams(
  currentSearch: BusinessDirectorySearchInput,
  state: Partial<BusinessDirectoryUrlState> | null | undefined
): URLSearchParams {
  const params = toPreservedSearchParams(currentSearch);
  for (let i = 0; i < BUSINESS_DIRECTORY_URL_PARAM_KEYS.length; i += 1) {
    URLSearchParams.prototype.delete.call(
      params,
      BUSINESS_DIRECTORY_URL_PARAM_KEYS[i]!
    );
  }
  const clean = normalizeBusinessDirectoryUrlState(state);
  if (clean.q) {
    URLSearchParams.prototype.set.call(params, 'q', clean.q);
  }
  if (clean.role !== 'all') {
    URLSearchParams.prototype.set.call(params, 'role', clean.role);
  }
  return params;
}

/**
 * Formats `/businesses` filter state into a query string (with leading `?`, or
 * `''` when defaults apply and no unrelated query params are preserved).
 */
export function formatBusinessDirectoryUrlSearch(
  state: Partial<BusinessDirectoryUrlState> | null | undefined,
  options?: Pick<BuildBusinessDirectoryUrlOptions, 'currentSearch'>
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const currentSearch = safeOptions
    ? (ownProp(safeOptions, 'currentSearch') as BusinessDirectorySearchInput)
    : undefined;
  const nextParams = mergeBusinessDirectorySearchParams(currentSearch, state);
  const qs = URLSearchParams.prototype.toString.call(nextParams);
  return qs ? `?${qs}` : '';
}

/**
 * Builds the cookie-only canonical `/businesses` href from filter state,
 * returning `/businesses` when defaults apply while preserving unrelated
 * query parameters and hash fragments.
 */
export function buildBusinessDirectoryHref(
  state: Partial<BusinessDirectoryUrlState> | null | undefined,
  options?: BuildBusinessDirectoryUrlOptions
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const basePath = sanitizeBusinessDirectoryPathname(
    safeOptions ? ownProp(safeOptions, 'basePath') : undefined
  );
  const hash = sanitizeUrlHash(
    safeOptions ? ownProp(safeOptions, 'hash') : undefined
  );
  const search = formatBusinessDirectoryUrlSearch(
    state,
    safeOptions
      ? {
          currentSearch: ownProp(
            safeOptions,
            'currentSearch'
          ) as BusinessDirectorySearchInput,
        }
      : undefined
  );
  return `${basePath}${search}${hash}`;
}

/**
 * Syncs `/businesses` filter state to browser history via `history.replaceState`
 * only when needed, preserving unrelated query strings, hash fragments, and
 * back/forward history without triggering redundant server navigations.
 */
export function syncBusinessDirectoryHistory(
  locationLike: BusinessDirectoryLocationLike,
  historyLike: BusinessDirectoryHistoryLike,
  state: Partial<BusinessDirectoryUrlState> | null | undefined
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
    !isBusinessDirectoryPathname(pathname) ||
    HAS_LONE_SURROGATE_RE.test(hash)
  ) {
    return false;
  }
  const replaceState = readObjectOrHostProp(historyLike, 'replaceState');
  if (typeof replaceState !== 'function') {
    return false;
  }
  const canonicalPathname = sanitizeBusinessDirectoryPathname(pathname);
  if (
    pathname === canonicalPathname &&
    !hasBusinessDirectoryUrlParams(search) &&
    isDefaultBusinessDirectoryUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildBusinessDirectoryHref(state, {
    basePath: canonicalPathname,
    currentSearch: search,
    hash,
  });
  if (nextHref === currentHref) {
    return false;
  }
  const historyState = readObjectOrHostProp(historyLike, 'state');
  try {
    (replaceState as BusinessDirectoryHistoryLike['replaceState']).call(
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
