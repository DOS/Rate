import type {
  ReviewerExpertScoreItem,
  ReviewerMemberReviewItem,
} from './reviewer-profiles-shared';

export const REVIEWER_REVIEW_FILTERS = ['all', 'verified'] as const;
export type ReviewerReviewFilter = (typeof REVIEWER_REVIEW_FILTERS)[number];

export const REVIEWER_REVIEW_SORTS = [
  'newest',
  'rating_desc',
  'helpful',
] as const;
export type ReviewerReviewSort = (typeof REVIEWER_REVIEW_SORTS)[number];

export const DEFAULT_REVIEWER_REVIEW_FILTER: ReviewerReviewFilter = 'all';
export const DEFAULT_REVIEWER_REVIEW_SORT: ReviewerReviewSort = 'newest';
export const MAX_REVIEWER_SEARCH_QUERY_LENGTH = 120;

const REVIEWER_URL_PARAM_KEYS = ['filter', 'sort', 'q'] as const;
const VALID_FILTER_SET: ReadonlySet<string> = new Set(REVIEWER_REVIEW_FILTERS);
const VALID_SORT_SET: ReadonlySet<string> = new Set(REVIEWER_REVIEW_SORTS);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_SEARCH_RECORD_KEYS = 512;
const MAX_SEARCH_INPUT_LEN = 16_384;
const MAX_URL_PART_LEN = 2_048;
const MAX_REVIEWER_SLUG_LEN = 80;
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
const REVIEWER_PATH_RE =
  /^(?:\/(?:vi|en|cs))?\/reviewers\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/i;

export interface ReviewerProfileUrlState {
  readonly filter: ReviewerReviewFilter;
  readonly sort: ReviewerReviewSort;
  readonly q: string;
}

export const DEFAULT_REVIEWER_PROFILE_URL_STATE: ReviewerProfileUrlState =
  Object.freeze({
    filter: DEFAULT_REVIEWER_REVIEW_FILTER,
    sort: DEFAULT_REVIEWER_REVIEW_SORT,
    q: '',
  });

export type ReviewerProfileSearchInput =
  | string
  | URLSearchParams
  | Record<string, string | string[] | undefined>
  | null
  | undefined;

export interface BuildReviewerProfileUrlOptions {
  readonly basePath?: string;
  readonly currentSearch?: ReviewerProfileSearchInput;
  readonly hash?: string;
}

export interface ReviewerProfileLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface ReviewerProfileHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

export interface SyncReviewerProfileHistoryOptions {
  readonly expectedSlug?: string;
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

function isNativeURLSearchParams(value: unknown): value is URLSearchParams {
  if (value === null || typeof value !== 'object') return false;
  try {
    URLSearchParams.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function clipCodePoints(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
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

function cleanScalarToken(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  return raw
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
}

function toFirstParamMap(
  search: ReviewerProfileSearchInput
): Map<string, string> {
  const map = new Map<string, string>();
  if (search === null || search === undefined) return map;
  if (typeof search === 'string') {
    if (search.length === 0) return map;
    const bounded = truncateUtf16Safe(search, MAX_SEARCH_INPUT_LEN);
    let start = bounded.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start <= bounded.length && count < MAX_SEARCH_RECORD_KEYS) {
      const ampIdx = bounded.indexOf('&', start);
      const end = ampIdx === -1 ? bounded.length : ampIdx;
      if (end > start) {
        const segment = bounded.slice(start, end);
        const eqIdx = segment.indexOf('=');
        const rawKey = eqIdx === -1 ? segment : segment.slice(0, eqIdx);
        const rawVal = eqIdx === -1 ? '' : segment.slice(eqIdx + 1);
        const key = decodeQueryComponent(rawKey);
        if (
          key.length > 0 &&
          key.length <= 256 &&
          !UNSAFE_KEYS.has(key) &&
          !HAS_LONE_SURROGATE_RE.test(key) &&
          !map.has(key)
        ) {
          const val = truncateUtf16Safe(
            decodeQueryComponent(rawVal),
            MAX_URL_PART_LEN
          );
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
          key.length === 0 ||
          key.length > 256 ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key) ||
          map.has(key)
        ) {
          return;
        }
        const boundedValue = truncateUtf16Safe(value, MAX_URL_PART_LEN);
        map.set(
          key,
          key === 'q'
            ? boundedValue.replace(LONE_SURROGATE_RE, '')
            : boundedValue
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
      key.length === 0 ||
      key.length > 256 ||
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
      const boundedSingle = truncateUtf16Safe(single, MAX_URL_PART_LEN);
      map.set(
        key,
        key === 'q'
          ? boundedSingle.replace(LONE_SURROGATE_RE, '')
          : boundedSingle
      );
    }
  }
  return map;
}

function toSearchParams(search: ReviewerProfileSearchInput): URLSearchParams {
  const params = new URLSearchParams();
  if (search === null || search === undefined) return params;
  if (typeof search === 'string') {
    if (search.length === 0) return params;
    const bounded = truncateUtf16Safe(search, MAX_SEARCH_INPUT_LEN);
    let parsed: URLSearchParams;
    try {
      parsed = new URLSearchParams(
        bounded.startsWith('?') ? bounded.slice(1) : bounded
      );
    } catch {
      return params;
    }
    try {
      let count = 0;
      URLSearchParams.prototype.forEach.call(parsed, (value, key) => {
        if (
          count >= MAX_SEARCH_RECORD_KEYS ||
          key.length === 0 ||
          key.length > 256 ||
          value.length > MAX_URL_PART_LEN ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key) ||
          (key !== 'q' && HAS_LONE_SURROGATE_RE.test(value))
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
          key.length === 0 ||
          key.length > 256 ||
          value.length > MAX_URL_PART_LEN ||
          UNSAFE_KEYS.has(key) ||
          HAS_LONE_SURROGATE_RE.test(key) ||
          (key !== 'q' && HAS_LONE_SURROGATE_RE.test(value))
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
    if (
      key.length === 0 ||
      key.length > 256 ||
      UNSAFE_KEYS.has(key) ||
      HAS_LONE_SURROGATE_RE.test(key)
    ) {
      continue;
    }
    const rawValue = ownProp(search, key);
    const single = safeIsArray(rawValue)
      ? readFirstOwnArrayString(rawValue)
      : typeof rawValue === 'string'
        ? rawValue
        : undefined;
    if (
      typeof single === 'string' &&
      single.length <= MAX_URL_PART_LEN &&
      (key === 'q' || !HAS_LONE_SURROGATE_RE.test(single))
    ) {
      const safeVal =
        key === 'q' ? single.replace(LONE_SURROGATE_RE, '') : single;
      URLSearchParams.prototype.set.call(params, key, safeVal);
    }
  }
  return params;
}

/**
 * Normalizes and validates the `/reviewers/[slug]` `filter` query parameter,
 * falling back to `'all'` on missing or unrecognized inputs.
 */
export function sanitizeReviewerReviewFilter(
  raw: unknown
): ReviewerReviewFilter {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) {
    return DEFAULT_REVIEWER_REVIEW_FILTER;
  }
  return VALID_FILTER_SET.has(cleaned)
    ? (cleaned as ReviewerReviewFilter)
    : DEFAULT_REVIEWER_REVIEW_FILTER;
}

/**
 * Normalizes and validates the `/reviewers/[slug]` `sort` query parameter,
 * falling back to `'newest'` on missing or unrecognized inputs.
 */
export function sanitizeReviewerReviewSort(raw: unknown): ReviewerReviewSort {
  const cleaned = cleanScalarToken(raw);
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) {
    return DEFAULT_REVIEWER_REVIEW_SORT;
  }
  return VALID_SORT_SET.has(cleaned)
    ? (cleaned as ReviewerReviewSort)
    : DEFAULT_REVIEWER_REVIEW_SORT;
}

/**
 * Strips lone UTF-16 surrogates, bidi/format chars, control characters,
 * collapses whitespace, and clamps search queries to `MAX_REVIEWER_SEARCH_QUERY_LENGTH`.
 */
export function sanitizeReviewerSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = truncateUtf16Safe(raw, MAX_URL_PART_LEN)
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return clipCodePoints(cleaned, MAX_REVIEWER_SEARCH_QUERY_LENGTH);
}

/**
 * Verifies that a pathname belongs to `/reviewers/<slug>` (optionally prefixed
 * with `/vi`, `/en`, or `/cs`) and optionally matches `expectedSlug`.
 */
export function isReviewerProfilePathname(
  rawPathname: unknown,
  expectedSlug?: string
): boolean {
  if (
    typeof rawPathname !== 'string' ||
    rawPathname.length === 0 ||
    rawPathname.length > MAX_URL_PART_LEN ||
    rawPathname !== rawPathname.trim() ||
    HAS_LONE_SURROGATE_RE.test(rawPathname) ||
    HAS_CONTROL_OR_BIDI_RE.test(rawPathname) ||
    rawPathname.includes('\\') ||
    rawPathname.includes('?') ||
    rawPathname.includes('#') ||
    rawPathname.includes('//')
  ) {
    return false;
  }
  const match = REVIEWER_PATH_RE.exec(rawPathname);
  if (!match) return false;
  const slugSegment = match[1]!.toLowerCase();
  if (slugSegment.length > MAX_REVIEWER_SLUG_LEN) return false;
  if (typeof expectedSlug === 'string' && expectedSlug.trim().length > 0) {
    return slugSegment === expectedSlug.trim().toLowerCase();
  }
  return true;
}

/**
 * Parses and validates `?filter=`, `?sort=`, and `?q=` query params for
 * `/reviewers/[slug]`, falling back to canonical defaults on invalid inputs.
 */
export function parseReviewerProfileUrlState(
  search: ReviewerProfileSearchInput
): ReviewerProfileUrlState {
  const params = toFirstParamMap(search);
  return {
    filter: sanitizeReviewerReviewFilter(params.get('filter')),
    sort: sanitizeReviewerReviewSort(params.get('sort')),
    q: sanitizeReviewerSearchQuery(params.get('q')),
  };
}

/**
 * Normalizes a partial or untrusted reviewer profile URL state object.
 */
export function normalizeReviewerProfileUrlState(
  state: Partial<ReviewerProfileUrlState> | null | undefined
): ReviewerProfileUrlState {
  const safeState = isPlainRecord(state) ? state : null;
  return {
    filter: sanitizeReviewerReviewFilter(
      safeState ? ownProp(safeState, 'filter') : undefined
    ),
    sort: sanitizeReviewerReviewSort(
      safeState ? ownProp(safeState, 'sort') : undefined
    ),
    q: sanitizeReviewerSearchQuery(
      safeState ? ownProp(safeState, 'q') : undefined
    ),
  };
}

/**
 * Coerces a normalized reviewer URL state to the controls supported by the
 * active profile mode (`member` supports all params; `expert` omits member-only
 * `verified` filter and `helpful` sort).
 */
export function normalizeReviewerProfileUrlStateForMode(
  state: Partial<ReviewerProfileUrlState> | null | undefined,
  mode: 'member' | 'expert'
): ReviewerProfileUrlState {
  const clean = normalizeReviewerProfileUrlState(state);
  if (mode === 'expert') {
    return {
      filter: DEFAULT_REVIEWER_REVIEW_FILTER,
      sort:
        clean.sort === 'rating_desc'
          ? 'rating_desc'
          : DEFAULT_REVIEWER_REVIEW_SORT,
      q: clean.q,
    };
  }
  return clean;
}

/**
 * Returns `true` when all reviewer review filter/sort/search fields are at defaults.
 */
export function isDefaultReviewerProfileUrlState(
  state: Partial<ReviewerProfileUrlState> | null | undefined
): boolean {
  const clean = normalizeReviewerProfileUrlState(state);
  return (
    clean.filter === DEFAULT_REVIEWER_REVIEW_FILTER &&
    clean.sort === DEFAULT_REVIEWER_REVIEW_SORT &&
    clean.q === ''
  );
}

/**
 * Returns `true` when `search` contains any managed reviewer profile query param.
 */
export function hasReviewerProfileUrlParams(
  search: ReviewerProfileSearchInput
): boolean {
  const params = toFirstParamMap(search);
  for (let i = 0; i < REVIEWER_URL_PARAM_KEYS.length; i += 1) {
    if (params.has(REVIEWER_URL_PARAM_KEYS[i]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Merges reviewer filter/sort/search state into an existing query string while
 * omitting defaults and preserving unrelated query parameters (e.g. `utm_*`).
 */
export function mergeReviewerProfileSearchParams(
  currentSearch: ReviewerProfileSearchInput,
  state: Partial<ReviewerProfileUrlState> | null | undefined
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  for (let i = 0; i < REVIEWER_URL_PARAM_KEYS.length; i += 1) {
    URLSearchParams.prototype.delete.call(params, REVIEWER_URL_PARAM_KEYS[i]!);
  }
  const clean = normalizeReviewerProfileUrlState(state);
  if (clean.filter !== DEFAULT_REVIEWER_REVIEW_FILTER) {
    URLSearchParams.prototype.set.call(params, 'filter', clean.filter);
  }
  if (clean.sort !== DEFAULT_REVIEWER_REVIEW_SORT) {
    URLSearchParams.prototype.set.call(params, 'sort', clean.sort);
  }
  if (clean.q) {
    URLSearchParams.prototype.set.call(params, 'q', clean.q);
  }
  return params;
}

/**
 * Formats reviewer profile URL state into a query string (`?filter=...` or `''`).
 */
export function formatReviewerProfileUrlSearch(
  state: Partial<ReviewerProfileUrlState> | null | undefined,
  currentSearch?: ReviewerProfileSearchInput
): string {
  const nextParams = mergeReviewerProfileSearchParams(currentSearch, state);
  const qs = URLSearchParams.prototype.toString.call(nextParams);
  return qs ? `?${qs}` : '';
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

function sanitizeBasePath(rawBasePath: unknown): string {
  if (
    typeof rawBasePath !== 'string' ||
    rawBasePath.length === 0 ||
    HAS_LONE_SURROGATE_RE.test(rawBasePath)
  ) {
    return '/reviewers';
  }
  const cleaned = truncateUtf16Safe(
    rawBasePath
      .replace(BIDI_AND_FORMAT_RE, '')
      .replace(CONTROL_CHAR_RE, '')
      .trim(),
    MAX_URL_PART_LEN
  );
  if (
    !cleaned ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.includes('\\') ||
    cleaned.includes('?') ||
    cleaned.includes('#')
  ) {
    return '/reviewers';
  }
  return cleaned;
}

/**
 * Builds the next relative URL (`pathname + search + hash`) for `/reviewers/[slug]`,
 * omitting default params while preserving unrelated query parameters and hash.
 */
export function buildReviewerProfileUrlHref(
  state: Partial<ReviewerProfileUrlState> | null | undefined,
  options?: BuildReviewerProfileUrlOptions
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const basePath = sanitizeBasePath(
    safeOptions ? ownProp(safeOptions, 'basePath') : undefined
  );
  const currentSearch = safeOptions
    ? (ownProp(safeOptions, 'currentSearch') as ReviewerProfileSearchInput)
    : undefined;
  const hash = sanitizeUrlHash(
    safeOptions ? ownProp(safeOptions, 'hash') : undefined
  );
  const search = formatReviewerProfileUrlSearch(state, currentSearch);
  return `${basePath}${search}${hash}`;
}

/**
 * Syncs reviewer filter/sort/search state to browser history via `replaceState`
 * while preserving `history.state`, unrelated query params, and hash.
 * Safely returns `false` on non-reviewer pathnames, no-op updates, or sandboxed
 * `SecurityError` environments.
 */
export function syncReviewerProfileHistory(
  locationLike: ReviewerProfileLocationLike,
  historyLike: ReviewerProfileHistoryLike,
  state: Partial<ReviewerProfileUrlState> | null | undefined,
  options?: SyncReviewerProfileHistoryOptions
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
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawExpectedSlug = safeOptions
    ? ownProp(safeOptions, 'expectedSlug')
    : undefined;
  const expectedSlug =
    typeof rawExpectedSlug === 'string' ? rawExpectedSlug : undefined;

  if (
    typeof pathname !== 'string' ||
    typeof search !== 'string' ||
    typeof hash !== 'string' ||
    !isReviewerProfilePathname(pathname, expectedSlug) ||
    HAS_LONE_SURROGATE_RE.test(hash)
  ) {
    return false;
  }
  const replaceState = readObjectOrHostProp(historyLike, 'replaceState');
  if (typeof replaceState !== 'function') {
    return false;
  }
  if (
    !hasReviewerProfileUrlParams(search) &&
    isDefaultReviewerProfileUrlState(state)
  ) {
    return false;
  }
  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildReviewerProfileUrlHref(state, {
    basePath: pathname,
    currentSearch: search,
    hash,
  });
  if (nextHref === currentHref) {
    return false;
  }
  const historyState = readObjectOrHostProp(historyLike, 'state');
  try {
    (replaceState as ReviewerProfileHistoryLike['replaceState']).call(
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

function foldSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function parseTimestamp(iso: string | null | undefined): number {
  if (typeof iso !== 'string' || iso.length === 0) return -Infinity;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function compareDescFinite(a: number, b: number): number {
  const safeA = Number.isFinite(a) ? a : -Infinity;
  const safeB = Number.isFinite(b) ? b : -Infinity;
  if (safeB !== safeA) return safeB > safeA ? 1 : -1;
  return 0;
}

/**
 * Pure filter + sort pipeline for member reviews on `/reviewers/[slug]`.
 */
export function filterAndSortMemberReviews(
  reviews: readonly ReviewerMemberReviewItem[],
  state: Partial<ReviewerProfileUrlState> | null | undefined
): readonly ReviewerMemberReviewItem[] {
  const clean = normalizeReviewerProfileUrlState(state);
  const foldedQuery = clean.q ? foldSearchText(clean.q) : '';

  const indexed: Array<{
    readonly item: ReviewerMemberReviewItem;
    readonly index: number;
  }> = [];

  for (let i = 0; i < reviews.length; i += 1) {
    const item = reviews[i]!;
    if (clean.filter === 'verified' && !item.verifiedPurchase) {
      continue;
    }
    if (foldedQuery) {
      const haystack = foldSearchText(
        [
          item.targetTitle,
          item.body,
          item.verifiedLabel ?? '',
          ...item.pros,
          ...item.cons,
        ].join(' ')
      );
      if (!haystack.includes(foldedQuery)) {
        continue;
      }
    }
    indexed.push({ item, index: i });
  }

  indexed.sort((a, b) => {
    if (clean.sort === 'rating_desc') {
      const diff = compareDescFinite(a.item.rating5, b.item.rating5);
      if (diff !== 0) return diff;
    } else if (clean.sort === 'helpful') {
      const diff = compareDescFinite(a.item.helpfulCount, b.item.helpfulCount);
      if (diff !== 0) return diff;
      const superDiff = compareDescFinite(
        a.item.superUpvoteCount,
        b.item.superUpvoteCount
      );
      if (superDiff !== 0) return superDiff;
    }
    const timeDiff = compareDescFinite(
      parseTimestamp(a.item.createdAt),
      parseTimestamp(b.item.createdAt)
    );
    if (timeDiff !== 0) return timeDiff;
    return a.index - b.index;
  });

  return indexed.map((entry) => entry.item);
}

/**
 * Pure filter + sort pipeline for expert citation scores on `/reviewers/[slug]`.
 */
export function filterAndSortExpertScores(
  scores: readonly ReviewerExpertScoreItem[],
  state: Partial<ReviewerProfileUrlState> | null | undefined
): readonly ReviewerExpertScoreItem[] {
  const clean = normalizeReviewerProfileUrlStateForMode(state, 'expert');
  const foldedQuery = clean.q ? foldSearchText(clean.q) : '';

  const indexed: Array<{
    readonly item: ReviewerExpertScoreItem;
    readonly index: number;
  }> = [];

  for (let i = 0; i < scores.length; i += 1) {
    const item = scores[i]!;
    if (foldedQuery) {
      const haystack = foldSearchText(
        [
          item.targetTitle,
          item.sourceDomain ?? '',
          item.testedVariantNote ?? '',
        ].join(' ')
      );
      if (!haystack.includes(foldedQuery)) {
        continue;
      }
    }
    indexed.push({ item, index: i });
  }

  indexed.sort((a, b) => {
    if (clean.sort === 'rating_desc') {
      const diff = compareDescFinite(a.item.score10, b.item.score10);
      if (diff !== 0) return diff;
    }
    const timeDiff = compareDescFinite(
      parseTimestamp(a.item.publishedAt),
      parseTimestamp(b.item.publishedAt)
    );
    if (timeDiff !== 0) return timeDiff;
    return a.index - b.index;
  });

  return indexed.map((entry) => entry.item);
}
