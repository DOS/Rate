import type { SeasonalSaleFilterMode } from './omnibus-price-audit';
import {
  type CanonicalCategorySlug,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from './rate-domain-shell';

export const DEALS_PAGE_SIZE = 12;
export const MAX_DEALS_SEARCH_QUERY_LENGTH = 120;
export const MAX_DEALS_URL_PAGE = 100;
export const DEALS_MIN_BUDGET_VND = 5_000_000;
export const DEALS_MAX_BUDGET_VND = 65_000_000;
export const DEALS_BUDGET_STEP_VND = 2_500_000;
export const DEFAULT_DEALS_MAX_BUDGET_VND = DEALS_MAX_BUDGET_VND;

const DEALS_URL_PARAM_KEYS = [
  'cat',
  'persona',
  'saleMode',
  'sort',
  'budget',
  'q',
  'page',
] as const;

const DEALS_PERSONA_KEYS = [
  'default',
  'value_hunter',
  'photography',
  'gaming',
  'endurance',
] as const;

export type DealsPersonaKey = (typeof DEALS_PERSONA_KEYS)[number];

const DEALS_SALE_MODES: readonly SeasonalSaleFilterMode[] = [
  'all',
  'genuine_sale_drops',
  'inflated_presale_warnings',
];

const DEALS_SORT_OPTIONS = [
  'best_value',
  'rating_desc',
  'price_asc',
  'price_desc',
  'spread_desc',
] as const;

export type DealsSortOption = (typeof DEALS_SORT_OPTIONS)[number];

const DEFAULT_DEALS_CATEGORY: CanonicalCategorySlug | 'all' = 'all';
const DEFAULT_DEALS_PERSONA: DealsPersonaKey = 'value_hunter';
const DEFAULT_DEALS_SALE_MODE: SeasonalSaleFilterMode = 'all';
const DEFAULT_DEALS_SORT: DealsSortOption = 'best_value';

export interface DealsUrlState {
  readonly cat: CanonicalCategorySlug | 'all';
  readonly persona: DealsPersonaKey;
  readonly saleMode: SeasonalSaleFilterMode;
  readonly sort: DealsSortOption;
  readonly budget: number;
  readonly q: string;
  readonly page: number;
}

export const DEFAULT_DEALS_URL_STATE: DealsUrlState = Object.freeze({
  cat: DEFAULT_DEALS_CATEGORY,
  persona: DEFAULT_DEALS_PERSONA,
  saleMode: DEFAULT_DEALS_SALE_MODE,
  sort: DEFAULT_DEALS_SORT,
  budget: DEFAULT_DEALS_MAX_BUDGET_VND,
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
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MAX_SEARCH_RECORD_KEYS = 512;
const MAX_VALID_CATEGORIES_SCAN = 1_000;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (stateless regex for .test(), /g strictly for .replace()).
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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
  // Allow plain-prototype objects (e.g. Object.create({ ... })); own keys are
  // still read exclusively via ownProp, while Date/Map/Set/class instances are rejected.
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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function readFirstOwnArrayString(arr: readonly unknown[]): string | undefined {
  const length = safeArrayLength(arr);
  if (length === 0) return undefined;
  try {
    if (!Object.hasOwn(arr, '0')) return undefined;
    const first = arr[0];
    return typeof first === 'string' ? first : undefined;
  } catch {
    return undefined;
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

function toFirstParamMap(search: DealsSearchInput): Map<string, string> {
  const map = new Map<string, string>();
  if (search === null || search === undefined) return map;
  if (typeof search === 'string') {
    if (search.length === 0) return map;
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start <= search.length && count < MAX_SEARCH_RECORD_KEYS) {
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
          count >= MAX_SEARCH_RECORD_KEYS ||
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
  if (!isPlainRecord(search)) return map;
  let keys: string[];
  try {
    keys = Object.keys(search);
  } catch {
    return map;
  }
  const limit = Math.min(keys.length, MAX_SEARCH_RECORD_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (
      UNSAFE_KEYS.has(key) ||
      HAS_LONE_SURROGATE_RE.test(key) ||
      map.has(key)
    ) {
      continue;
    }
    const rawValue = ownProp(search, key);
    const single = safeIsArray(rawValue)
      ? readFirstOwnArrayString(rawValue)
      : typeof rawValue === 'string'
        ? rawValue
        : undefined;
    if (typeof single === 'string') {
      map.set(
        key,
        key === 'q' ? single.replace(LONE_SURROGATE_RE, '') : single
      );
    }
  }
  return map;
}

function toSearchParams(search: DealsSearchInput): URLSearchParams {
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
          count >= MAX_SEARCH_RECORD_KEYS ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key)
        ) {
          return;
        }
        URLSearchParams.prototype.append.call(
          params,
          key,
          key === 'q' ? value.replace(LONE_SURROGATE_RE, '') : value
        );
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
          count >= MAX_SEARCH_RECORD_KEYS ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key)
        ) {
          return;
        }
        URLSearchParams.prototype.append.call(
          params,
          key,
          key === 'q' ? value.replace(LONE_SURROGATE_RE, '') : value
        );
        count += 1;
      });
    } catch {
      return new URLSearchParams();
    }
    return params;
  }
  if (!isPlainRecord(search)) return params;
  let keys: string[];
  try {
    keys = Object.keys(search);
  } catch {
    return params;
  }
  const limit = Math.min(keys.length, MAX_SEARCH_RECORD_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key) || HAS_LONE_SURROGATE_RE.test(key)) continue;
    const rawValue = ownProp(search, key);
    const single = safeIsArray(rawValue)
      ? readFirstOwnArrayString(rawValue)
      : typeof rawValue === 'string'
        ? rawValue
        : undefined;
    if (typeof single === 'string') {
      const safeVal =
        key === 'q' ? single.replace(LONE_SURROGATE_RE, '') : single;
      URLSearchParams.prototype.set.call(params, key, safeVal);
    }
  }
  return params;
}

function cleanScalarToken(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  return raw.replace(CONTROL_CHAR_RE, '').trim().toLowerCase();
}

function isAllowedCategory(slug: string, validCategories: unknown): boolean {
  if (validCategories === undefined) return true;
  if (isNativeSet(validCategories)) {
    try {
      return Set.prototype.has.call(validCategories, slug);
    } catch {
      return false;
    }
  }
  if (!safeIsArray(validCategories)) return false;
  const length = safeArrayLength(validCategories);
  if (length === 0) return false;
  let keys: string[];
  try {
    keys = Object.keys(validCategories);
  } catch {
    return false;
  }
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    if (inspected >= MAX_VALID_CATEGORIES_SCAN) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    inspected += 1;
    try {
      if (!Object.hasOwn(validCategories, key)) continue;
      if (validCategories[Number(key)] === slug) {
        return true;
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return false;
}

/**
 * Normalizes and validates the `/deals` `cat` parameter, allowing `'all'` or
 * retail/service canonical category slugs while rejecting place/org slugs.
 */
function sanitizeDealsCategory(
  raw: unknown,
  validCategories?: unknown
): CanonicalCategorySlug | 'all' {
  const cleaned = cleanScalarToken(raw);
  if (
    !cleaned ||
    cleaned === DEFAULT_DEALS_CATEGORY ||
    UNSAFE_KEYS.has(cleaned)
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
  return isAllowedCategory(cleaned, validCategories)
    ? cleaned
    : DEFAULT_DEALS_CATEGORY;
}

/**
 * Normalizes and validates the `/deals` `persona` parameter, falling back to
 * `'value_hunter'` when missing or unrecognized.
 */
function sanitizeDealsPersona(raw: unknown): DealsPersonaKey {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) {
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
function sanitizeDealsSaleMode(raw: unknown): SeasonalSaleFilterMode {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) {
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
function sanitizeDealsSort(raw: unknown): DealsSortOption {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) {
    return DEFAULT_DEALS_SORT;
  }
  return VALID_SORT_SET.has(cleaned)
    ? (cleaned as DealsSortOption)
    : DEFAULT_DEALS_SORT;
}

/**
 * Strips control characters, lone UTF-16 surrogates, collapses repeated
 * whitespace, and clamps `/deals` search queries to `MAX_DEALS_SEARCH_QUERY_LENGTH`.
 */
function sanitizeDealsSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return clipCodePoints(cleaned, MAX_DEALS_SEARCH_QUERY_LENGTH);
}

/**
 * Parses, validates, clamps, and snaps the `/deals` `budget` ceiling (VND)
 * to slider bounds (`DEALS_MIN_BUDGET_VND`..`DEALS_MAX_BUDGET_VND`, step
 * `DEALS_BUDGET_STEP_VND`), falling back to `DEFAULT_DEALS_MAX_BUDGET_VND`
 * on missing, non-positive, non-integer, or malformed inputs.
 */
export function sanitizeDealsBudget(raw: unknown): number {
  let numericValue: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return DEFAULT_DEALS_MAX_BUDGET_VND;
    const normalized = normalizeZero(raw);
    if (!Number.isSafeInteger(normalized) || normalized <= 0) {
      return DEFAULT_DEALS_MAX_BUDGET_VND;
    }
    numericValue = normalized;
  } else if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) {
      return DEFAULT_DEALS_MAX_BUDGET_VND;
    }
    const trimmed = raw.replace(CONTROL_CHAR_RE, '').trim();
    if (!trimmed || trimmed.length > 20 || !/^\d+$/.test(trimmed)) {
      return DEFAULT_DEALS_MAX_BUDGET_VND;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return DEFAULT_DEALS_MAX_BUDGET_VND;
    }
    numericValue = parsed;
  } else {
    return DEFAULT_DEALS_MAX_BUDGET_VND;
  }

  if (numericValue <= DEALS_MIN_BUDGET_VND) {
    return DEALS_MIN_BUDGET_VND;
  }
  if (numericValue >= DEALS_MAX_BUDGET_VND) {
    return DEALS_MAX_BUDGET_VND;
  }
  const stepsFromMin = Math.round(
    (numericValue - DEALS_MIN_BUDGET_VND) / DEALS_BUDGET_STEP_VND
  );
  const snapped = DEALS_MIN_BUDGET_VND + stepsFromMin * DEALS_BUDGET_STEP_VND;
  return Math.min(
    DEALS_MAX_BUDGET_VND,
    Math.max(DEALS_MIN_BUDGET_VND, snapped)
  );
}

/**
 * Parses and bounds the 1-based `/deals` `page` number.
 */
function sanitizeDealsPage(raw: unknown, maxPage?: unknown): number {
  const safeMax =
    typeof maxPage === 'number' && Number.isFinite(maxPage) && maxPage >= 1
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(normalizeZero(maxPage)))
      : MAX_DEALS_URL_PAGE;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 1;
    const normalized = normalizeZero(raw);
    if (normalized <= 1) return 1;
    return Math.min(safeMax, Math.floor(normalized));
  }
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return 1;
  const trimmed = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!trimmed || trimmed.length > 20 || !/^-?\d+$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 1) return 1;
  return Math.min(safeMax, parsed);
}

function readParseOptions(options?: ParseDealsUrlOptions): {
  readonly validCategories: unknown;
  readonly maxPage: unknown;
} {
  if (!isPlainRecord(options)) {
    return { validCategories: undefined, maxPage: undefined };
  }
  return {
    validCategories: ownProp(options, 'validCategories'),
    maxPage: ownProp(options, 'maxPage'),
  };
}

/**
 * Parses and validates `/deals` filter, sort, search, and paging query params,
 * falling back to safe defaults on unrecognized or unsafe inputs.
 */
export function parseDealsUrlParams(
  search: DealsSearchInput,
  options?: ParseDealsUrlOptions
): DealsUrlState {
  const params = toFirstParamMap(search);
  const { validCategories, maxPage } = readParseOptions(options);
  return {
    cat: sanitizeDealsCategory(params.get('cat'), validCategories),
    persona: sanitizeDealsPersona(params.get('persona')),
    saleMode: sanitizeDealsSaleMode(params.get('saleMode')),
    sort: sanitizeDealsSort(params.get('sort')),
    budget: sanitizeDealsBudget(params.get('budget')),
    q: sanitizeDealsSearchQuery(params.get('q')),
    page: sanitizeDealsPage(params.get('page'), maxPage),
  };
}

/**
 * Normalizes a partial or full `/deals` URL state against canonical defaults.
 */
export function normalizeDealsUrlState(
  state: Partial<DealsUrlState> | null | undefined,
  options?: ParseDealsUrlOptions
): DealsUrlState {
  const safeState = isPlainRecord(state) ? state : null;
  const { validCategories, maxPage } = readParseOptions(options);
  return {
    cat: sanitizeDealsCategory(
      safeState ? ownProp(safeState, 'cat') : undefined,
      validCategories
    ),
    persona: sanitizeDealsPersona(
      safeState ? ownProp(safeState, 'persona') : undefined
    ),
    saleMode: sanitizeDealsSaleMode(
      safeState ? ownProp(safeState, 'saleMode') : undefined
    ),
    sort: sanitizeDealsSort(safeState ? ownProp(safeState, 'sort') : undefined),
    budget: sanitizeDealsBudget(
      safeState ? ownProp(safeState, 'budget') : undefined
    ),
    q: sanitizeDealsSearchQuery(
      safeState ? ownProp(safeState, 'q') : undefined
    ),
    page: sanitizeDealsPage(
      safeState ? ownProp(safeState, 'page') : undefined,
      maxPage
    ),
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
    clean.budget === DEFAULT_DEALS_MAX_BUDGET_VND &&
    clean.q === '' &&
    clean.page <= 1
  );
}

/**
 * Returns `true` when the search string or object contains any recognized
 * `/deals` filter parameter.
 */
export function hasDealsUrlParams(search: DealsSearchInput): boolean {
  const params = toFirstParamMap(search);
  for (let i = 0; i < DEALS_URL_PARAM_KEYS.length; i += 1) {
    if (params.has(DEALS_URL_PARAM_KEYS[i]!)) {
      return true;
    }
  }
  return false;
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
  for (let i = 0; i < DEALS_URL_PARAM_KEYS.length; i += 1) {
    URLSearchParams.prototype.delete.call(params, DEALS_URL_PARAM_KEYS[i]!);
  }
  const clean = normalizeDealsUrlState(state, options);
  if (clean.cat !== DEFAULT_DEALS_CATEGORY) {
    URLSearchParams.prototype.set.call(params, 'cat', clean.cat);
  }
  if (clean.persona !== DEFAULT_DEALS_PERSONA) {
    URLSearchParams.prototype.set.call(params, 'persona', clean.persona);
  }
  if (clean.saleMode !== DEFAULT_DEALS_SALE_MODE) {
    URLSearchParams.prototype.set.call(params, 'saleMode', clean.saleMode);
  }
  if (clean.sort !== DEFAULT_DEALS_SORT) {
    URLSearchParams.prototype.set.call(params, 'sort', clean.sort);
  }
  if (clean.budget !== DEFAULT_DEALS_MAX_BUDGET_VND) {
    URLSearchParams.prototype.set.call(params, 'budget', String(clean.budget));
  }
  if (clean.q) {
    URLSearchParams.prototype.set.call(params, 'q', clean.q);
  }
  if (clean.page > 1) {
    URLSearchParams.prototype.set.call(params, 'page', String(clean.page));
  }
  return params;
}

/**
 * Formats `/deals` filter state into a query string (with leading `?`, or `''`
 * when defaults apply and no unrelated query params are preserved).
 */
export function formatDealsUrlSearch(
  state: Partial<DealsUrlState>,
  options?: Omit<BuildDealsUrlOptions, 'basePath' | 'hash'>
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const currentSearch = safeOptions
    ? (ownProp(safeOptions, 'currentSearch') as DealsSearchInput)
    : undefined;
  const nextParams = mergeDealsSearchParams(currentSearch, state, options);
  const qs = URLSearchParams.prototype.toString.call(nextParams);
  return qs ? `?${qs}` : '';
}

/**
 * Builds the canonical `/deals` href from filter state, returning `/deals` when
 * defaults apply (or preserving unrelated query parameters and hash).
 */
export function buildDealsUrlHref(
  state: Partial<DealsUrlState>,
  options?: BuildDealsUrlOptions
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawBasePath = safeOptions
    ? ownProp(safeOptions, 'basePath')
    : undefined;
  const cleanBasePath =
    typeof rawBasePath === 'string' && !HAS_LONE_SURROGATE_RE.test(rawBasePath)
      ? rawBasePath.replace(CONTROL_CHAR_RE, '').trim()
      : '';
  const basePath = cleanBasePath || '/deals';
  const rawHash = safeOptions ? ownProp(safeOptions, 'hash') : undefined;
  const hash =
    typeof rawHash === 'string' && !HAS_LONE_SURROGATE_RE.test(rawHash)
      ? rawHash.replace(CONTROL_CHAR_RE, '').trim()
      : '';
  const search = formatDealsUrlSearch(state, options);
  return `${basePath}${search}${hash}`;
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
    typeof hash !== 'string'
  ) {
    return false;
  }
  const replaceState = readObjectOrHostProp(historyLike, 'replaceState');
  if (typeof replaceState !== 'function') {
    return false;
  }
  if (!hasDealsUrlParams(search) && isDefaultDealsUrlState(state)) {
    return false;
  }
  const currentHref = `${pathname}${search}${hash}`;
  const { validCategories, maxPage } = readParseOptions(options);
  const nextHref = buildDealsUrlHref(state, {
    basePath: pathname,
    currentSearch: search,
    hash,
    validCategories: validCategories as ParseDealsUrlOptions['validCategories'],
    maxPage: maxPage as ParseDealsUrlOptions['maxPage'],
  });
  if (nextHref === currentHref) {
    return false;
  }
  const historyState = readObjectOrHostProp(historyLike, 'state');
  try {
    (replaceState as DealsHistoryLike['replaceState']).call(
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
