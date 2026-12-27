'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import {
  HAS_CONTROL_CHAR_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  setSafeOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  formatDate,
  toFormatLocale,
  type FormatLocale,
} from '@/lib/locale-format';
import { isCanonicalCategorySlug } from '@/lib/canonical-category-slugs';
import {
  normalizeRequestSort,
  parseRequestSourceUrl,
  type PublicReviewerProfileSummary,
  type ReviewRequestItem,
  type ReviewRequestSort,
  type ReviewRequestStatus,
} from '@/lib/review-requests-shared';
import styles from './ReviewRequests.module.css';

const BOUNTY_PRESETS = [0, 20, 50, 100] as const;
const DEMO_REQUEST_URL =
  'https://shopee.vn/May-pha-ca-phe-Breville-Barista-Express-BES870-i.123456.789012';
const REQUESTS_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const MAX_URL_SEARCH_LEN = 16_384;
const MAX_URL_PART_LEN = 2_048;
const MAX_CATEGORY_SLUG_LEN = 64;
const MAX_JSON_CONTENT_TYPE_LENGTH = 256;
const MAX_SERVER_ERROR_MESSAGE_LEN = 240;

export const MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES = 512 * 1024;
export const MAX_REVIEW_REQUESTS_MUTATION_RESPONSE_BYTES = 65_536;
export const MAX_REVIEW_REQUESTS_WATCH_SYNC_RESPONSE_BYTES = 65_536;
export const MAX_REVIEW_REQUESTS_FEED_ITEMS = 200;
export const MAX_REVIEW_REQUESTS_WATCHED_IDS = 200;
export const REVIEW_REQUESTS_SUBMIT_TIMEOUT_MS = 15_000;
export const REVIEW_REQUESTS_WATCH_TIMEOUT_MS = 10_000;
export const REVIEW_REQUESTS_FEED_TIMEOUT_MS = 10_000;
export const REVIEW_REQUESTS_WATCH_SYNC_TIMEOUT_MS = 10_000;

const MAX_REVIEW_REQUESTS_TIMEOUT_MS = 60_000;
const MAX_WATCHED_REQUEST_ID_LEN = 128;

export const CANONICAL_REQUESTS_PATH = '/requests';

const JSON_SUFFIX_MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*\+json$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ALLOWED_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'basic',
  'cors',
  'default',
]);
const VALID_REVIEW_REQUEST_STATUSES: ReadonlySet<string> = new Set([
  'open',
  'fulfilled',
  'closed',
]);
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const ABORTED_OR_TIMED_OUT = Symbol('review_requests_aborted_or_timed_out');
const TIMEOUT_ABORT_REASON = Symbol('review_requests_timeout_abort');

function noop(): void {}

const CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CANONICAL_REQUESTS_PATH_RE = /^(?:\/(?:vi|en|cs))?\/requests\/?$/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const HAS_CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const ALL_CATEGORY_LABEL_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Tất cả',
  en: 'All',
};

const CATEGORY_FILTER_ARIA_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Danh mục',
  en: 'Categories',
};

const HOME_LABEL_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Trang chủ',
  en: 'Home',
};

const BREADCRUMB_ARIA_BY_LOCALE: Readonly<Record<FormatLocale, string>> = {
  vi: 'Đường dẫn',
  en: 'Breadcrumb',
};

export interface ReviewRequestsUrlState {
  readonly sort: ReviewRequestSort;
  readonly category: string | null;
}

export const DEFAULT_REVIEW_REQUESTS_URL_STATE: ReviewRequestsUrlState =
  Object.freeze({
    sort: 'hot',
    category: null,
  });

export interface ReviewRequestsLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface ReviewRequestsHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

export interface ReviewRequestCategoryOption {
  readonly slug: string;
  readonly label: string;
  readonly count: number;
}

export interface ReviewRequestsFeedFetchResult {
  readonly ok: true;
  readonly requests: readonly ReviewRequestItem[];
  readonly totalOpenCount?: number;
}

export interface FetchReviewRequestsCallbacks {
  readonly isCurrent: () => boolean;
  readonly onStart?: () => void;
  readonly onSuccess: (result: ReviewRequestsFeedFetchResult) => void;
  readonly onFinish?: () => void;
}

export interface ReviewRequestsClientProps {
  readonly initialRequests: readonly ReviewRequestItem[];
  readonly initialTotalOpenCount: number;
  readonly initialTopRespondents: readonly PublicReviewerProfileSummary[];
  readonly initialSort?: ReviewRequestSort;
  readonly schemaReady?: boolean;
  readonly writesEnabled?: boolean;
  readonly bountyEnabled?: boolean;
  readonly locale?: string;
  readonly categoryLabels?: Readonly<Record<string, string>>;
  readonly allCategoryLabel?: string;
  readonly categoryFilterAriaLabel?: string;
  readonly homeLabel?: string;
  readonly initialPendingWatchRequestId?: string | null;
}

export function normalizeRequestCategorySlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .slice(0, MAX_CATEGORY_SLUG_LEN * 2)
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
  if (
    !cleaned ||
    cleaned === 'all' ||
    cleaned.length > MAX_CATEGORY_SLUG_LEN ||
    UNSAFE_OBJECT_KEYS.has(cleaned) ||
    !CATEGORY_SLUG_RE.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export function isRequestsPathname(rawPathname: unknown): boolean {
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
  return CANONICAL_REQUESTS_PATH_RE.test(rawPathname.trim());
}

function toBoundedSearchParams(
  search: string | URLSearchParams | null | undefined
): URLSearchParams {
  if (!search) return new URLSearchParams();
  let source: URLSearchParams;
  if (search instanceof URLSearchParams) {
    source = search;
  } else if (typeof search === 'string') {
    const trimmed =
      search.length > MAX_URL_SEARCH_LEN
        ? search.slice(0, MAX_URL_SEARCH_LEN)
        : search;
    source = new URLSearchParams(
      trimmed.startsWith('?') ? trimmed.slice(1) : trimmed
    );
  } else {
    return new URLSearchParams();
  }
  const copy = new URLSearchParams();
  let count = 0;
  for (const [k, v] of source.entries()) {
    if (count >= 128) break;
    if (
      k.length > 0 &&
      k.length <= 256 &&
      v.length <= MAX_URL_PART_LEN &&
      !UNSAFE_OBJECT_KEYS.has(k) &&
      !HAS_LONE_SURROGATE_RE.test(k) &&
      !HAS_LONE_SURROGATE_RE.test(v)
    ) {
      copy.append(k, v);
      count += 1;
    }
  }
  return copy;
}

export function parseReviewRequestsUrlState(
  search: string | URLSearchParams | null | undefined
): ReviewRequestsUrlState {
  const params = toBoundedSearchParams(search);
  return {
    sort: normalizeRequestSort(params.get('sort')),
    category: normalizeRequestCategorySlug(params.get('category')),
  };
}

function sanitizeUrlHash(rawHash: unknown): string {
  if (
    typeof rawHash !== 'string' ||
    rawHash.length === 0 ||
    HAS_LONE_SURROGATE_RE.test(rawHash)
  ) {
    return '';
  }
  const cleaned = rawHash
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .slice(0, MAX_URL_PART_LEN);
  return cleaned.startsWith('#') ? cleaned : '';
}

export function buildReviewRequestsHref(
  state: Partial<ReviewRequestsUrlState> | null | undefined,
  options?: {
    readonly currentSearch?: string | URLSearchParams | null;
    readonly hash?: string;
  }
): string {
  const params = toBoundedSearchParams(options?.currentSearch);
  params.delete('sort');
  params.delete('category');

  const sort = normalizeRequestSort(state?.sort);
  const category = normalizeRequestCategorySlug(state?.category);

  if (sort !== 'hot') {
    params.set('sort', sort);
  }
  if (category) {
    params.set('category', category);
  }

  const qs = params.toString();
  const hash = sanitizeUrlHash(options?.hash);
  return `${CANONICAL_REQUESTS_PATH}${qs ? `?${qs}` : ''}${hash}`;
}

export function syncReviewRequestsHistory(
  locationLike: ReviewRequestsLocationLike,
  historyLike: ReviewRequestsHistoryLike,
  state: Partial<ReviewRequestsUrlState> | null | undefined
): boolean {
  if (!locationLike || !historyLike) return false;
  const { pathname, search, hash } = locationLike;
  if (
    typeof pathname !== 'string' ||
    typeof search !== 'string' ||
    typeof hash !== 'string' ||
    !isRequestsPathname(pathname) ||
    HAS_LONE_SURROGATE_RE.test(hash) ||
    typeof historyLike.replaceState !== 'function'
  ) {
    return false;
  }

  const cleanState: ReviewRequestsUrlState = {
    sort: normalizeRequestSort(state?.sort),
    category: normalizeRequestCategorySlug(state?.category),
  };

  const currentParams = toBoundedSearchParams(search);
  const hasManagedParams =
    currentParams.has('sort') || currentParams.has('category');

  if (
    pathname === CANONICAL_REQUESTS_PATH &&
    !hasManagedParams &&
    cleanState.sort === 'hot' &&
    cleanState.category === null
  ) {
    return false;
  }

  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildReviewRequestsHref(cleanState, {
    currentSearch: search,
    hash,
  });
  if (nextHref === currentHref) {
    return false;
  }

  try {
    historyLike.replaceState(historyLike.state, '', nextHref);
    return true;
  } catch {
    return false;
  }
}

export function resolveRequestCategoryLabel(
  slug: string | null | undefined,
  categoryLabels?: Readonly<Record<string, string>> | null,
  fallbackLookup?: (normalizedSlug: string) => string | null
): string | null {
  const normalized = normalizeRequestCategorySlug(slug);
  if (!normalized) return null;

  if (categoryLabels && Object.hasOwn(categoryLabels, normalized)) {
    const mapped = categoryLabels[normalized];
    if (typeof mapped === 'string' && mapped.trim().length > 0) {
      return mapped.trim();
    }
  }

  if (fallbackLookup) {
    const resolved = fallbackLookup(normalized);
    if (typeof resolved === 'string' && resolved.trim().length > 0) {
      return resolved.trim();
    }
  }

  return normalized
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function formatRequestDate(iso: string, locale?: string | null): string {
  if (typeof iso !== 'string' || iso.trim().length === 0) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const formatted = formatDate(parsed, locale, {
    timeZone: REQUESTS_TIME_ZONE,
  });
  return formatted === 'Invalid Date' ? '' : formatted;
}

export function deriveRequestCategoryOptions(
  requests: readonly ReviewRequestItem[],
  activeCategory: string | null,
  categoryLabels?: Readonly<Record<string, string>> | null,
  fallbackLookup?: (normalizedSlug: string) => string | null
): ReviewRequestCategoryOption[] {
  const counts = new Map<string, number>();
  for (const req of requests) {
    const slug = normalizeRequestCategorySlug(req.category_slug);
    if (!slug) continue;
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  const normalizedActive = normalizeRequestCategorySlug(activeCategory);
  if (normalizedActive && !counts.has(normalizedActive)) {
    counts.set(normalizedActive, 0);
  }
  const options: ReviewRequestCategoryOption[] = [];
  for (const [slug, count] of counts.entries()) {
    const label = resolveRequestCategoryLabel(
      slug,
      categoryLabels,
      fallbackLookup
    );
    if (!label) continue;
    options.push({ slug, label, count });
  }
  return options;
}

export function filterRequestsByCategory(
  requests: readonly ReviewRequestItem[],
  activeCategory: string | null
): readonly ReviewRequestItem[] {
  const normalized = normalizeRequestCategorySlug(activeCategory);
  if (!normalized) return requests;
  return requests.filter(
    (req) => normalizeRequestCategorySlug(req.category_slug) === normalized
  );
}

export interface ReviewRequestsResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly type?: ResponseType | string;
  readonly headers?: { get?: (name: string) => string | null } | null;
  readonly body?: {
    cancel?: () => unknown;
    getReader?: () => unknown;
  } | null;
  readonly text?: () => Promise<string>;
  readonly json?: () => Promise<unknown>;
}

export type ParseReviewRequestsJsonResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly reason:
        | 'aborted'
        | 'empty_status'
        | 'invalid_response'
        | 'non_json'
        | 'too_large'
        | 'invalid_json'
        | 'non_plain';
    };

export interface CreateReviewRequestPayload {
  readonly source_url?: string;
  readonly requested_title: string;
  readonly question_note?: string;
  readonly bounty_rate: number;
}

export type SubmitReviewRequestErrorKey =
  | 'errorSignInRequired'
  | 'errorRateLimited'
  | 'errorMigrationPending'
  | 'errorSubmitFailed';

export type SubmitReviewRequestOutcome =
  | {
      readonly kind: 'success';
      readonly request: ReviewRequestItem;
      readonly watching: boolean;
    }
  | {
      readonly kind: 'error';
      readonly errorKey: SubmitReviewRequestErrorKey;
      readonly serverMessage?: string;
    }
  | { readonly kind: 'locked' }
  | { readonly kind: 'aborted' };

export interface SubmitReviewRequestCallbacks {
  readonly onStart?: () => void;
  readonly onSuccess?: (result: {
    readonly request: ReviewRequestItem;
    readonly watching: boolean;
  }) => void;
  readonly onError?: (error: {
    readonly errorKey: SubmitReviewRequestErrorKey;
    readonly serverMessage?: string;
  }) => void;
  readonly onFinish?: () => void;
}

export type ToggleReviewRequestWatchErrorKey =
  | 'errorSignInRequired'
  | 'errorRateLimited'
  | 'errorMigrationPending'
  | 'errorWatchFailed';

export type ToggleReviewRequestWatchOutcome =
  | {
      readonly kind: 'success';
      readonly requestId: string;
      readonly watching: boolean;
      readonly watcherCount: number | undefined;
    }
  | {
      readonly kind: 'error';
      readonly errorKey: ToggleReviewRequestWatchErrorKey;
      readonly clearWatched?: boolean;
      readonly serverMessage?: string;
    }
  | { readonly kind: 'locked' }
  | { readonly kind: 'aborted' };

export interface ToggleReviewRequestWatchCallbacks {
  readonly onStart?: (requestId: string) => void;
  readonly onSuccess?: (result: {
    readonly requestId: string;
    readonly watching: boolean;
    readonly watcherCount: number | undefined;
  }) => void;
  readonly onError?: (error: {
    readonly errorKey: ToggleReviewRequestWatchErrorKey;
    readonly clearWatched?: boolean;
    readonly serverMessage?: string;
  }) => void;
  readonly onFinish?: () => void;
}

interface ReviewRequestsResponseMeta {
  readonly ok: boolean;
  readonly status: number;
  readonly type: string;
}

interface ReviewRequestsTimeoutGuard {
  readonly fetchSignal?: AbortSignal;
  readonly bodySignal?: AbortSignal;
  readonly racePromise: Promise<typeof ABORTED_OR_TIMED_OUT>;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function isCurrentSafe(isCurrent: () => boolean): boolean {
  try {
    return Boolean(isCurrent());
  } catch {
    return false;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined,
  reason?: unknown
): void {
  if (!controller) return;
  try {
    if (reason !== undefined) {
      controller.abort(reason);
    } else {
      controller.abort();
    }
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

function resolveReviewRequestsTimeoutMs(
  rawTimeoutMs: number | undefined,
  fallbackMs: number
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_REVIEW_REQUESTS_TIMEOUT_MS);
  }
  return fallbackMs;
}

function createReviewRequestsTimeoutGuard(options: {
  readonly externalSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly defaultTimeoutMs: number;
}): ReviewRequestsTimeoutGuard {
  const resolvedTimeoutMs = resolveReviewRequestsTimeoutMs(
    options.timeoutMs,
    options.defaultTimeoutMs
  );
  const linkedController =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let cleanedUp = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let resolveRace!: (value: typeof ABORTED_OR_TIMED_OUT) => void;
  const racePromise = new Promise<typeof ABORTED_OR_TIMED_OUT>((resolve) => {
    resolveRace = resolve;
  });

  const clearTimer = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const onExternalAbort = (): void => {
    clearTimer();
    abortControllerBestEffort(linkedController);
    resolveRace(ABORTED_OR_TIMED_OUT);
  };

  if (isSignalAbortedSafe(options.externalSignal)) {
    abortControllerBestEffort(linkedController);
    resolveRace(ABORTED_OR_TIMED_OUT);
  } else {
    if (options.externalSignal) {
      try {
        options.externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      } catch {
        // Ignore non-standard AbortSignal implementations.
      }
    }
    timerId = setTimeout(() => {
      timerId = null;
      if (cleanedUp || isSignalAbortedSafe(options.externalSignal)) {
        return;
      }
      timedOut = true;
      abortControllerBestEffort(linkedController, TIMEOUT_ABORT_REASON);
      resolveRace(ABORTED_OR_TIMED_OUT);
    }, resolvedTimeoutMs);
  }

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimer();
    if (options.externalSignal) {
      try {
        options.externalSignal.removeEventListener('abort', onExternalAbort);
      } catch {
        // Ignore non-standard AbortSignal implementations.
      }
    }
  };

  return {
    fetchSignal: linkedController?.signal,
    bodySignal: linkedController?.signal,
    racePromise,
    didTimeout: () => timedOut,
    cleanup,
  };
}

/**
 * Snapshots `res.ok`, `res.status`, and `res.type` once inside `try/catch`,
 * rejecting throwing getters, non-integer/out-of-range statuses, and opaque or
 * error response types.
 */
function readReviewRequestsResponseMeta(
  res: ReviewRequestsResponseLike | null | undefined
): ReviewRequestsResponseMeta | null {
  if (res === null || res === undefined || typeof res !== 'object') {
    return null;
  }
  let ok: unknown;
  let status: unknown;
  let type: unknown;
  try {
    ok = res.ok;
    status = res.status;
    type = res.type;
  } catch {
    return null;
  }
  if (
    typeof ok !== 'boolean' ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    ok !== (status >= 200 && status <= 299)
  ) {
    return null;
  }
  let normalizedType = '';
  if (type !== undefined) {
    if (
      typeof type !== 'string' ||
      HAS_CONTROL_CHAR_RE.test(type) ||
      HAS_LONE_SURROGATE_RE.test(type)
    ) {
      return null;
    }
    normalizedType = type.trim().toLowerCase();
    if (!ALLOWED_RESPONSE_TYPES.has(normalizedType)) {
      return null;
    }
  }
  return { ok, status, type: normalizedType };
}

function isSuccessJsonStatus(meta: ReviewRequestsResponseMeta): boolean {
  return (
    meta.ok &&
    meta.status >= 200 &&
    meta.status <= 299 &&
    meta.status !== 204 &&
    meta.status !== 205
  );
}

function isBoundedContentLengthAllowed(
  res: ReviewRequestsResponseLike,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = res.headers;
    if (headers === null || headers === undefined) return true;
    if (typeof headers.get !== 'function') return false;
    raw = headers.get('content-length');
  } catch {
    return false;
  }
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

function createEmptyWatchedMap(): Record<string, boolean> {
  return Object.create(null) as Record<string, boolean>;
}

function withWatchedEntry(
  prev: Readonly<Record<string, boolean>>,
  requestId: string,
  watching: boolean
): Record<string, boolean> {
  const next = createEmptyWatchedMap();
  for (const key of Object.keys(prev)) {
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) continue;
    setSafeOwnProperty(next, key, Boolean(prev[key]));
  }
  setSafeOwnProperty(next, requestId, watching);
  return next;
}

/**
 * Returns true when `res` declares a JSON `content-type` (`application/json`
 * or `<type>/<subtype>+json`, case-insensitive, stripping parameters). Fails
 * closed on empty, overlong, comma-joined, control-char, lone-surrogate,
 * missing, malformed, or throwing `headers`.
 */
export function isJsonResponseContentType(
  res: Pick<ReviewRequestsResponseLike, 'headers'> | null | undefined
): boolean {
  if (res === null || res === undefined || typeof res !== 'object') {
    return false;
  }
  let raw: unknown;
  try {
    const headers = res.headers;
    if (
      headers === null ||
      headers === undefined ||
      typeof headers.get !== 'function'
    ) {
      return false;
    }
    raw = headers.get('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_JSON_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mime === 'application/json' || JSON_SUFFIX_MIME_RE.test(mime);
}

/**
 * Sanitizes and bounds a server-supplied error message by stripping lone
 * surrogates, bidi/format characters, and control characters before capping
 * length. Returns null when empty or non-string so callers fall back to
 * localized UI copy.
 */
export function sanitizeReviewRequestErrorMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = sliceUtf16Safe(raw, MAX_SERVER_ERROR_MESSAGE_LEN * 4);
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const capped = sliceUtf16Safe(cleaned, MAX_SERVER_ERROR_MESSAGE_LEN).trim();
  return capped.length > 0 ? capped : null;
}

function readOptionalStringProp(
  record: Record<string, unknown>,
  key: string
): string | null {
  const val = readSafeOwnProp(record, key);
  return typeof val === 'string' ? val : null;
}

function parsePublicReviewerSummary(
  raw: unknown
): PublicReviewerProfileSummary | null {
  if (!isPlainRecord(raw)) return null;
  const id = readSafeOwnProp(raw, 'id');
  const slug = readSafeOwnProp(raw, 'slug');
  const displayName = readSafeOwnProp(raw, 'display_name');
  const rankTier = readSafeOwnProp(raw, 'rank_tier');
  const level = readSafeOwnProp(raw, 'level');
  const identityLevel = readSafeOwnProp(raw, 'identity_level');
  if (
    typeof id !== 'string' ||
    id.trim().length === 0 ||
    typeof slug !== 'string' ||
    slug.trim().length === 0 ||
    typeof displayName !== 'string' ||
    typeof rankTier !== 'string' ||
    typeof level !== 'number' ||
    !Number.isFinite(level) ||
    typeof identityLevel !== 'string'
  ) {
    return null;
  }
  return {
    id,
    slug,
    display_name: displayName,
    rank_tier: rankTier,
    level: level === 0 ? 0 : level,
    identity_level: identityLevel,
  };
}

/**
 * Strictly validates a review request record from API JSON using
 * prototype-safe own-property reads. Requires non-empty string `id`, non-empty
 * string `requested_title`, finite non-negative integer `watcher_count`, and
 * valid `status`.
 */
export function parseReviewRequestItem(raw: unknown): ReviewRequestItem | null {
  if (!isPlainRecord(raw)) return null;

  const rawId = readSafeOwnProp(raw, 'id');
  if (
    typeof rawId !== 'string' ||
    rawId.trim().length === 0 ||
    UNSAFE_OBJECT_KEYS.has(rawId.trim().toLowerCase())
  ) {
    return null;
  }

  const rawTitle = readSafeOwnProp(raw, 'requested_title');
  if (typeof rawTitle !== 'string' || rawTitle.trim().length === 0) {
    return null;
  }

  const rawWatcherCount = readSafeOwnProp(raw, 'watcher_count');
  if (
    typeof rawWatcherCount !== 'number' ||
    !Number.isInteger(rawWatcherCount) ||
    rawWatcherCount < 0
  ) {
    return null;
  }

  const rawStatus = readSafeOwnProp(raw, 'status');
  if (
    typeof rawStatus !== 'string' ||
    !VALID_REVIEW_REQUEST_STATUSES.has(rawStatus)
  ) {
    return null;
  }

  const rawBounty = readSafeOwnProp(raw, 'bounty_rate');
  const bountyRate =
    typeof rawBounty === 'number' &&
    Number.isInteger(rawBounty) &&
    rawBounty >= 0
      ? rawBounty === 0
        ? 0
        : rawBounty
      : 0;

  const rawFulfilledRating = readSafeOwnProp(raw, 'fulfilled_rating_5');
  const fulfilledRating5 =
    typeof rawFulfilledRating === 'number' &&
    Number.isFinite(rawFulfilledRating) &&
    rawFulfilledRating > 0 &&
    rawFulfilledRating <= 5
      ? rawFulfilledRating
      : null;

  const rawCreatedAt = readSafeOwnProp(raw, 'created_at');
  const createdAt = typeof rawCreatedAt === 'string' ? rawCreatedAt : '';

  return {
    id: rawId,
    requester_profile_id: readOptionalStringProp(raw, 'requester_profile_id'),
    item_id: readOptionalStringProp(raw, 'item_id'),
    requested_title: rawTitle,
    source_url: readOptionalStringProp(raw, 'source_url'),
    source_hostname: readOptionalStringProp(raw, 'source_hostname'),
    category_slug: readOptionalStringProp(raw, 'category_slug'),
    question_note: readOptionalStringProp(raw, 'question_note'),
    bounty_rate: bountyRate,
    watcher_count: rawWatcherCount === 0 ? 0 : rawWatcherCount,
    status: rawStatus as ReviewRequestStatus,
    fulfilled_review_id: readOptionalStringProp(raw, 'fulfilled_review_id'),
    fulfilled_rating_5: fulfilledRating5,
    created_at: createdAt,
    requester: parsePublicReviewerSummary(readSafeOwnProp(raw, 'requester')),
  };
}

async function raceFallbackJsonRead(
  res: ReviewRequestsResponseLike,
  jsonFn: (this: unknown) => Promise<unknown>,
  signal?: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'aborted' | 'invalid_json' }
> {
  let cancelled = false;
  const cancelOnce = (): void => {
    if (cancelled) return;
    cancelled = true;
    cancelUnreadResponseBody(res);
  };

  if (isSignalAbortedSafe(signal)) {
    cancelOnce();
    return { ok: false, reason: 'aborted' };
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          cancelOnce();
          resolve(ABORTED_JSON_READ);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // Ignore non-standard AbortSignal implementations.
        }
      })
    : null;

  try {
    const jsonPromise = Promise.resolve(jsonFn.call(res));
    if (abortPromise) {
      jsonPromise.then(noop, noop);
    }
    const raced = abortPromise
      ? await Promise.race([jsonPromise, abortPromise])
      : await jsonPromise;
    if (raced === ABORTED_JSON_READ || isSignalAbortedSafe(signal)) {
      cancelOnce();
      return { ok: false, reason: 'aborted' };
    }
    return { ok: true, value: raced };
  } catch {
    cancelOnce();
    if (isSignalAbortedSafe(signal)) {
      return { ok: false, reason: 'aborted' };
    }
    return { ok: false, reason: 'invalid_json' };
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore non-standard AbortSignal implementations.
      }
    }
  }
}

async function parseReviewRequestsJsonResponseWithMeta(
  res: ReviewRequestsResponseLike,
  meta: ReviewRequestsResponseMeta,
  signal?: AbortSignal,
  maxBytes: number = MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES
): Promise<ParseReviewRequestsJsonResult> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'aborted' };
  }
  if (meta.status === 204 || meta.status === 205) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'empty_status' };
  }
  if (!isJsonResponseContentType(res)) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'non_json' };
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'too_large' };
  }
  const effectiveMaxBytes = Math.min(
    Math.floor(maxBytes),
    MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES
  );
  if (!isBoundedContentLengthAllowed(res, effectiveMaxBytes)) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'too_large' };
  }

  let hasStreamBody = false;
  try {
    const body = res.body;
    const bodyIsNullish = body == null;
    const rawGetReader = bodyIsNullish ? undefined : body?.getReader;
    if (
      !bodyIsNullish &&
      rawGetReader !== undefined &&
      typeof rawGetReader !== 'function'
    ) {
      cancelUnreadResponseBody(res);
      return { ok: false, reason: 'invalid_json' };
    }
    hasStreamBody = !bodyIsNullish && typeof rawGetReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'invalid_json' };
  }

  let hasTextMethod = false;
  try {
    hasTextMethod = typeof res.text === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'invalid_json' };
  }

  let payload: unknown;
  if (hasStreamBody || hasTextMethod) {
    const bounded = await readBoundedJsonResponse(
      res as unknown as Response,
      effectiveMaxBytes,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      if (
        bounded.reason === 'aborted' ||
        bounded.aborted ||
        isSignalAbortedSafe(signal)
      ) {
        return { ok: false, reason: 'aborted' };
      }
      if (bounded.reason === 'too_large') {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: false, reason: 'invalid_json' };
    }
    payload = bounded.value;
  } else {
    let jsonFn: unknown;
    try {
      jsonFn = res.json;
    } catch {
      cancelUnreadResponseBody(res);
      return { ok: false, reason: 'invalid_json' };
    }
    if (typeof jsonFn !== 'function') {
      cancelUnreadResponseBody(res);
      return { ok: false, reason: 'invalid_json' };
    }
    const fallback = await raceFallbackJsonRead(
      res,
      jsonFn as (this: unknown) => Promise<unknown>,
      signal
    );
    if (!fallback.ok) {
      return { ok: false, reason: fallback.reason };
    }
    payload = fallback.value;
  }

  if (isSignalAbortedSafe(signal)) {
    return { ok: false, reason: 'aborted' };
  }
  if (!isPlainRecord(payload)) {
    return { ok: false, reason: 'non_plain' };
  }
  return { ok: true, data: payload };
}

/**
 * Shared response-parsing helper for ReviewRequestsClient fetch flows.
 * Snapshots response metadata safely, rejects opaque responses, HTTP 204/205,
 * non-JSON content types, oversized UTF-8 payloads, malformed JSON, and
 * non-plain JSON values while forwarding AbortSignal and canceling unread,
 * rejected, or aborted response bodies.
 */
export async function parseReviewRequestsJsonResponse(
  res: ReviewRequestsResponseLike,
  signal?: AbortSignal,
  maxBytes: number = MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES
): Promise<ParseReviewRequestsJsonResult> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'aborted' };
  }
  if (!res) {
    return { ok: false, reason: 'invalid_json' };
  }
  const meta = readReviewRequestsResponseMeta(res);
  if (!meta) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'invalid_response' };
  }
  return parseReviewRequestsJsonResponseWithMeta(res, meta, signal, maxBytes);
}

export async function submitReviewRequestWithAbort(
  payload: CreateReviewRequestPayload,
  refs: {
    readonly isSubmittingRef: { current: boolean };
    readonly submitAbortRef: { current: AbortController | null };
    readonly mountedRef: { current: boolean };
  },
  callbacks: SubmitReviewRequestCallbacks = {},
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REVIEW_REQUESTS_SUBMIT_TIMEOUT_MS
): Promise<SubmitReviewRequestOutcome> {
  if (refs.isSubmittingRef.current || !refs.mountedRef.current) {
    return { kind: 'locked' };
  }
  refs.isSubmittingRef.current = true;

  abortControllerBestEffort(refs.submitAbortRef.current);
  const callerController =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  refs.submitAbortRef.current = callerController;

  const isCallerAbortedOrUnmounted = () =>
    isSignalAbortedSafe(callerController?.signal) || !refs.mountedRef.current;

  callbacks.onStart?.();

  const guard = createReviewRequestsTimeoutGuard({
    externalSignal: callerController?.signal,
    timeoutMs,
    defaultTimeoutMs: REVIEW_REQUESTS_SUBMIT_TIMEOUT_MS,
  });

  try {
    let lateResponse: Response | null = null;
    let responseHandled = false;
    let raceEnded = false;

    const fetchPromise = Promise.resolve(
      fetchImpl('/api/v1/rate/requests', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        ...(guard.fetchSignal ? { signal: guard.fetchSignal } : {}),
      })
    );
    fetchPromise.then((lateRes) => {
      if (responseHandled) return;
      if (raceEnded) {
        responseHandled = true;
        cancelUnreadResponseBody(lateRes);
      } else {
        lateResponse = lateRes;
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (lateResponse !== null && !responseHandled) {
        responseHandled = true;
        cancelUnreadResponseBody(lateResponse);
      }
      if (isCallerAbortedOrUnmounted()) {
        return { kind: 'aborted' };
      }
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    responseHandled = true;
    const res = raced;

    if (isCallerAbortedOrUnmounted()) {
      cancelUnreadResponseBody(res);
      return { kind: 'aborted' };
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const meta = readReviewRequestsResponseMeta(res);
    if (!meta) {
      cancelUnreadResponseBody(res);
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    if (meta.status === 401 && !meta.ok) {
      cancelUnreadResponseBody(res);
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSignInRequired',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (meta.status === 429 && !meta.ok) {
      cancelUnreadResponseBody(res);
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorRateLimited',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (meta.status === 503 && !meta.ok) {
      cancelUnreadResponseBody(res);
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorMigrationPending',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (
      meta.status === 204 ||
      meta.status === 205 ||
      (meta.ok && !isSuccessJsonStatus(meta))
    ) {
      cancelUnreadResponseBody(res);
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const parsed = await parseReviewRequestsJsonResponseWithMeta(
      res,
      meta,
      guard.bodySignal,
      MAX_REVIEW_REQUESTS_MUTATION_RESPONSE_BYTES
    );

    if (isCallerAbortedOrUnmounted()) {
      return { kind: 'aborted' };
    }
    if (guard.didTimeout()) {
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (!parsed.ok && parsed.reason === 'aborted') {
      return { kind: 'aborted' };
    }

    const body = parsed.ok ? parsed.data : null;
    const rawCode = body ? readSafeOwnProp(body, 'code') : undefined;
    if (
      meta.status === 403 &&
      !meta.ok &&
      rawCode === 'ANONYMOUS_NOT_ALLOWED'
    ) {
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSignInRequired',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    if (
      !isSuccessJsonStatus(meta) ||
      !parsed.ok ||
      readSafeOwnProp(parsed.data, 'ok') !== true
    ) {
      const serverMessage = body
        ? (sanitizeReviewRequestErrorMessage(readSafeOwnProp(body, 'error')) ??
          undefined)
        : undefined;
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
        ...(serverMessage ? { serverMessage } : {}),
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const validatedRequest = parseReviewRequestItem(
      readSafeOwnProp(parsed.data, 'request')
    );
    if (!validatedRequest) {
      const outcome: SubmitReviewRequestOutcome = {
        kind: 'error',
        errorKey: 'errorSubmitFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const watching = readSafeOwnProp(parsed.data, 'watching') === true;
    const outcome: SubmitReviewRequestOutcome = {
      kind: 'success',
      request: validatedRequest,
      watching,
    };
    callbacks.onSuccess?.({ request: validatedRequest, watching });
    return outcome;
  } catch {
    if (isCallerAbortedOrUnmounted()) {
      return { kind: 'aborted' };
    }
    const outcome: SubmitReviewRequestOutcome = {
      kind: 'error',
      errorKey: 'errorSubmitFailed',
    };
    callbacks.onError?.(outcome);
    return outcome;
  } finally {
    guard.cleanup();
    if (refs.submitAbortRef.current === callerController) {
      refs.submitAbortRef.current = null;
      refs.isSubmittingRef.current = false;
      if (refs.mountedRef.current) {
        callbacks.onFinish?.();
      }
    }
  }
}

export async function toggleReviewRequestWatchWithAbort(
  requestId: string,
  desiredWatch: boolean,
  refs: {
    readonly watchingBusyRef: { current: string | null };
    readonly watchAbortRef: { current: AbortController | null };
    readonly mountedRef: { current: boolean };
  },
  callbacks: ToggleReviewRequestWatchCallbacks = {},
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REVIEW_REQUESTS_WATCH_TIMEOUT_MS
): Promise<ToggleReviewRequestWatchOutcome> {
  if (refs.watchingBusyRef.current !== null || !refs.mountedRef.current) {
    return { kind: 'locked' };
  }
  refs.watchingBusyRef.current = requestId;

  abortControllerBestEffort(refs.watchAbortRef.current);
  const callerController =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  refs.watchAbortRef.current = callerController;

  const isCallerAbortedOrUnmounted = () =>
    isSignalAbortedSafe(callerController?.signal) || !refs.mountedRef.current;

  callbacks.onStart?.(requestId);

  const guard = createReviewRequestsTimeoutGuard({
    externalSignal: callerController?.signal,
    timeoutMs,
    defaultTimeoutMs: REVIEW_REQUESTS_WATCH_TIMEOUT_MS,
  });

  try {
    let lateResponse: Response | null = null;
    let responseHandled = false;
    let raceEnded = false;

    const fetchPromise = Promise.resolve(
      fetchImpl(
        `/api/v1/rate/requests/${encodeURIComponent(requestId)}/watch`,
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ watch: desiredWatch }),
          redirect: 'error',
          ...(guard.fetchSignal ? { signal: guard.fetchSignal } : {}),
        }
      )
    );
    fetchPromise.then((lateRes) => {
      if (responseHandled) return;
      if (raceEnded) {
        responseHandled = true;
        cancelUnreadResponseBody(lateRes);
      } else {
        lateResponse = lateRes;
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (lateResponse !== null && !responseHandled) {
        responseHandled = true;
        cancelUnreadResponseBody(lateResponse);
      }
      if (isCallerAbortedOrUnmounted()) {
        return { kind: 'aborted' };
      }
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    responseHandled = true;
    const res = raced;

    if (isCallerAbortedOrUnmounted()) {
      cancelUnreadResponseBody(res);
      return { kind: 'aborted' };
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const meta = readReviewRequestsResponseMeta(res);
    if (!meta) {
      cancelUnreadResponseBody(res);
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    if (meta.status === 401 && !meta.ok) {
      cancelUnreadResponseBody(res);
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorSignInRequired',
        clearWatched: true,
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (meta.status === 429 && !meta.ok) {
      cancelUnreadResponseBody(res);
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorRateLimited',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (meta.status === 503 && !meta.ok) {
      cancelUnreadResponseBody(res);
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorMigrationPending',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (
      meta.status === 204 ||
      meta.status === 205 ||
      (meta.ok && !isSuccessJsonStatus(meta))
    ) {
      cancelUnreadResponseBody(res);
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const parsed = await parseReviewRequestsJsonResponseWithMeta(
      res,
      meta,
      guard.bodySignal,
      MAX_REVIEW_REQUESTS_MUTATION_RESPONSE_BYTES
    );

    if (isCallerAbortedOrUnmounted()) {
      return { kind: 'aborted' };
    }
    if (guard.didTimeout()) {
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }
    if (!parsed.ok && parsed.reason === 'aborted') {
      return { kind: 'aborted' };
    }

    const body = parsed.ok ? parsed.data : null;
    const rawCode = body ? readSafeOwnProp(body, 'code') : undefined;
    if (
      meta.status === 403 &&
      !meta.ok &&
      rawCode === 'ANONYMOUS_NOT_ALLOWED'
    ) {
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorSignInRequired',
        clearWatched: true,
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    if (
      !isSuccessJsonStatus(meta) ||
      !parsed.ok ||
      readSafeOwnProp(parsed.data, 'ok') !== true
    ) {
      const serverMessage = body
        ? (sanitizeReviewRequestErrorMessage(readSafeOwnProp(body, 'error')) ??
          undefined)
        : undefined;
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
        ...(serverMessage ? { serverMessage } : {}),
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const rawWatching = readSafeOwnProp(parsed.data, 'watching');
    if (typeof rawWatching !== 'boolean') {
      const outcome: ToggleReviewRequestWatchOutcome = {
        kind: 'error',
        errorKey: 'errorWatchFailed',
      };
      callbacks.onError?.(outcome);
      return outcome;
    }

    const rawCount = readSafeOwnProp(parsed.data, 'watcher_count');
    const watcherCount =
      typeof rawCount === 'number' &&
      Number.isInteger(rawCount) &&
      rawCount >= 0
        ? rawCount === 0
          ? 0
          : rawCount
        : undefined;

    const outcome: ToggleReviewRequestWatchOutcome = {
      kind: 'success',
      requestId,
      watching: rawWatching,
      watcherCount,
    };
    callbacks.onSuccess?.({
      requestId,
      watching: rawWatching,
      watcherCount,
    });
    return outcome;
  } catch {
    if (isCallerAbortedOrUnmounted()) {
      return { kind: 'aborted' };
    }
    const outcome: ToggleReviewRequestWatchOutcome = {
      kind: 'error',
      errorKey: 'errorWatchFailed',
    };
    callbacks.onError?.(outcome);
    return outcome;
  } finally {
    guard.cleanup();
    if (refs.watchAbortRef.current === callerController) {
      refs.watchAbortRef.current = null;
      refs.watchingBusyRef.current = null;
      if (refs.mountedRef.current) {
        callbacks.onFinish?.();
      }
    }
  }
}

export async function fetchReviewRequestsWithAbort(
  sort: ReviewRequestSort,
  abortRef: { current: AbortController | null },
  callbacks: FetchReviewRequestsCallbacks,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REVIEW_REQUESTS_FEED_TIMEOUT_MS
): Promise<'applied' | 'aborted' | 'stale' | 'error'> {
  abortControllerBestEffort(abortRef.current);
  const callerController =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  abortRef.current = callerController;

  callbacks.onStart?.();

  const guard = createReviewRequestsTimeoutGuard({
    externalSignal: callerController?.signal,
    timeoutMs,
    defaultTimeoutMs: REVIEW_REQUESTS_FEED_TIMEOUT_MS,
  });

  try {
    let lateResponse: Response | null = null;
    let responseHandled = false;
    let raceEnded = false;

    const fetchPromise = Promise.resolve(
      fetchImpl(`/api/v1/rate/requests?sort=${encodeURIComponent(sort)}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        ...(guard.fetchSignal ? { signal: guard.fetchSignal } : {}),
      })
    );
    fetchPromise.then((lateRes) => {
      if (responseHandled) return;
      if (raceEnded) {
        responseHandled = true;
        cancelUnreadResponseBody(lateRes);
      } else {
        lateResponse = lateRes;
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (lateResponse !== null && !responseHandled) {
        responseHandled = true;
        cancelUnreadResponseBody(lateResponse);
      }
      if (
        isSignalAbortedSafe(callerController?.signal) ||
        !isCurrentSafe(callbacks.isCurrent)
      ) {
        return isSignalAbortedSafe(callerController?.signal)
          ? 'aborted'
          : 'stale';
      }
      return 'error';
    }

    responseHandled = true;
    const res = raced;

    if (
      isSignalAbortedSafe(callerController?.signal) ||
      !isCurrentSafe(callbacks.isCurrent)
    ) {
      cancelUnreadResponseBody(res);
      return isSignalAbortedSafe(callerController?.signal)
        ? 'aborted'
        : 'stale';
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      return 'error';
    }

    const meta = readReviewRequestsResponseMeta(res);
    if (!meta || !isSuccessJsonStatus(meta)) {
      cancelUnreadResponseBody(res);
      return 'error';
    }

    const parsed = await parseReviewRequestsJsonResponseWithMeta(
      res,
      meta,
      guard.bodySignal,
      MAX_REVIEW_REQUESTS_FEED_RESPONSE_BYTES
    );

    if (
      isSignalAbortedSafe(callerController?.signal) ||
      !isCurrentSafe(callbacks.isCurrent)
    ) {
      return isSignalAbortedSafe(callerController?.signal)
        ? 'aborted'
        : 'stale';
    }
    if (guard.didTimeout()) {
      return 'error';
    }
    if (!parsed.ok) {
      return parsed.reason === 'aborted' ? 'aborted' : 'error';
    }

    const payload = parsed.data;
    if (readSafeOwnProp(payload, 'ok') !== true) {
      return 'error';
    }

    const rawRequests = readSafeOwnProp(payload, 'requests');
    if (!safeIsArray(rawRequests)) {
      return 'error';
    }

    let rawRequestsLength: number;
    try {
      const len = rawRequests.length;
      if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
        return 'error';
      }
      rawRequestsLength = len;
    } catch {
      return 'error';
    }

    if (rawRequestsLength > MAX_REVIEW_REQUESTS_FEED_ITEMS) {
      return 'error';
    }

    const validRequests: ReviewRequestItem[] = [];
    for (let i = 0; i < rawRequestsLength; i += 1) {
      let hasOwn = false;
      try {
        hasOwn = Object.hasOwn(rawRequests, i);
      } catch {
        return 'error';
      }
      if (!hasOwn) {
        return 'error';
      }
      let entry: unknown;
      try {
        entry = rawRequests[i];
      } catch {
        return 'error';
      }
      const validated = parseReviewRequestItem(entry);
      if (!validated) {
        return 'error';
      }
      appendItem(validRequests, validated);
    }

    const rawTotal = readSafeOwnProp(payload, 'total_open_count');
    const totalOpenCount =
      typeof rawTotal === 'number' &&
      Number.isInteger(rawTotal) &&
      rawTotal >= 0
        ? rawTotal === 0
          ? 0
          : rawTotal
        : undefined;

    callbacks.onSuccess({
      ok: true,
      requests: validRequests,
      totalOpenCount,
    });
    return 'applied';
  } catch {
    if (
      isSignalAbortedSafe(callerController?.signal) ||
      !isCurrentSafe(callbacks.isCurrent)
    ) {
      return isSignalAbortedSafe(callerController?.signal)
        ? 'aborted'
        : 'stale';
    }
    // Keep current list on transient network error
    return 'error';
  } finally {
    guard.cleanup();
    if (abortRef.current === callerController) {
      abortRef.current = null;
    }
    if (isCurrentSafe(callbacks.isCurrent)) {
      callbacks.onFinish?.();
    }
  }
}

export interface FetchWatchSyncCallbacks {
  readonly isCurrent: () => boolean;
  readonly onAnonymous: () => void;
  readonly onReady: (watchedMap: Record<string, boolean>) => void;
  readonly onFailed: () => void;
}

export async function fetchWatchedRequestIdsWithAbort(
  ids: readonly string[],
  controller: AbortController,
  callbacks: FetchWatchSyncCallbacks,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REVIEW_REQUESTS_WATCH_SYNC_TIMEOUT_MS
): Promise<'ready' | 'anonymous' | 'aborted' | 'stale' | 'failed'> {
  if (
    isSignalAbortedSafe(controller?.signal) ||
    !isCurrentSafe(callbacks.isCurrent)
  ) {
    return isSignalAbortedSafe(controller?.signal) ? 'aborted' : 'stale';
  }

  const boundedIds: string[] = [];
  forEachOwnArrayEntry(ids, MAX_REVIEW_REQUESTS_WATCHED_IDS, (entry) => {
    if (
      typeof entry === 'string' &&
      entry.length > 0 &&
      entry.length <= MAX_WATCHED_REQUEST_ID_LEN &&
      !UNSAFE_OBJECT_KEYS.has(entry.toLowerCase())
    ) {
      appendItem(boundedIds, entry);
    }
  });

  const guard = createReviewRequestsTimeoutGuard({
    externalSignal: controller?.signal,
    timeoutMs,
    defaultTimeoutMs: REVIEW_REQUESTS_WATCH_SYNC_TIMEOUT_MS,
  });

  try {
    let lateResponse: Response | null = null;
    let responseHandled = false;
    let raceEnded = false;

    const fetchPromise = Promise.resolve(
      fetchImpl('/api/v1/rate/requests/my-watches', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ ids: boundedIds }),
        redirect: 'error',
        ...(guard.fetchSignal ? { signal: guard.fetchSignal } : {}),
      })
    );
    fetchPromise.then((lateRes) => {
      if (responseHandled) return;
      if (raceEnded) {
        responseHandled = true;
        cancelUnreadResponseBody(lateRes);
      } else {
        lateResponse = lateRes;
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (lateResponse !== null && !responseHandled) {
        responseHandled = true;
        cancelUnreadResponseBody(lateResponse);
      }
      if (
        isSignalAbortedSafe(controller?.signal) ||
        !isCurrentSafe(callbacks.isCurrent)
      ) {
        return isSignalAbortedSafe(controller?.signal) ? 'aborted' : 'stale';
      }
      callbacks.onFailed();
      return 'failed';
    }

    responseHandled = true;
    const res = raced;

    if (
      isSignalAbortedSafe(controller?.signal) ||
      !isCurrentSafe(callbacks.isCurrent)
    ) {
      cancelUnreadResponseBody(res);
      return isSignalAbortedSafe(controller?.signal) ? 'aborted' : 'stale';
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      callbacks.onFailed();
      return 'failed';
    }

    const meta = readReviewRequestsResponseMeta(res);
    if (!meta) {
      cancelUnreadResponseBody(res);
      callbacks.onFailed();
      return 'failed';
    }

    if (!meta.ok && (meta.status === 401 || meta.status === 403)) {
      cancelUnreadResponseBody(res);
      callbacks.onAnonymous();
      return 'anonymous';
    }

    if (!isSuccessJsonStatus(meta)) {
      cancelUnreadResponseBody(res);
      callbacks.onFailed();
      return 'failed';
    }

    const parsed = await parseReviewRequestsJsonResponseWithMeta(
      res,
      meta,
      guard.bodySignal,
      MAX_REVIEW_REQUESTS_WATCH_SYNC_RESPONSE_BYTES
    );

    if (
      isSignalAbortedSafe(controller?.signal) ||
      !isCurrentSafe(callbacks.isCurrent)
    ) {
      return isSignalAbortedSafe(controller?.signal) ? 'aborted' : 'stale';
    }
    if (guard.didTimeout()) {
      callbacks.onFailed();
      return 'failed';
    }
    if (!parsed.ok) {
      if (parsed.reason === 'aborted') {
        return 'aborted';
      }
      callbacks.onFailed();
      return 'failed';
    }

    const body = parsed.data;
    if (readSafeOwnProp(body, 'ok') !== true) {
      callbacks.onFailed();
      return 'failed';
    }

    const rawWatchedIds = readSafeOwnProp(body, 'watched_ids');
    if (!safeIsArray(rawWatchedIds)) {
      callbacks.onFailed();
      return 'failed';
    }

    let rawWatchedLength: number;
    try {
      const len = rawWatchedIds.length;
      if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
        callbacks.onFailed();
        return 'failed';
      }
      rawWatchedLength = len;
    } catch {
      callbacks.onFailed();
      return 'failed';
    }

    const nextWatched = new Set<string>();
    if (rawWatchedLength > 0) {
      forEachOwnArrayEntry(
        rawWatchedIds,
        MAX_REVIEW_REQUESTS_WATCHED_IDS,
        (entry) => {
          if (
            typeof entry === 'string' &&
            entry.length > 0 &&
            entry.length <= MAX_WATCHED_REQUEST_ID_LEN &&
            !UNSAFE_OBJECT_KEYS.has(entry.toLowerCase())
          ) {
            nextWatched.add(entry);
          }
        }
      );
    }

    const fresh = createEmptyWatchedMap();
    for (let i = 0; i < boundedIds.length; i += 1) {
      const id = boundedIds[i]!;
      setSafeOwnProperty(fresh, id, nextWatched.has(id));
    }
    callbacks.onReady(fresh);
    return 'ready';
  } catch {
    if (
      isSignalAbortedSafe(controller?.signal) ||
      !isCurrentSafe(callbacks.isCurrent)
    ) {
      return isSignalAbortedSafe(controller?.signal) ? 'aborted' : 'stale';
    }
    callbacks.onFailed();
    return 'failed';
  } finally {
    guard.cleanup();
  }
}

function buildWriteReviewHref(req: ReviewRequestItem): string {
  const query = req.source_url || req.requested_title;
  return `/inspect?q=${encodeURIComponent(query)}`;
}

export default function ReviewRequestsClient({
  initialRequests,
  initialTotalOpenCount,
  initialTopRespondents,
  initialSort = 'hot',
  schemaReady = true,
  writesEnabled = schemaReady,
  bountyEnabled = false,
  locale,
  categoryLabels,
  allCategoryLabel,
  categoryFilterAriaLabel,
  homeLabel,
  initialPendingWatchRequestId = null,
}: ReviewRequestsClientProps) {
  const t = useTranslations('requests');
  const tNav = useTranslations('rate.nav');
  const contextLocale = useLocale();
  const effectiveLocale = locale ?? contextLocale;
  const formatLocale = toFormatLocale(effectiveLocale);

  const normalizedInitialSort = normalizeRequestSort(initialSort);

  const [mode, setMode] = useState<'url' | 'existing'>('url');
  const [urlInput, setUrlInput] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [questionInput, setQuestionInput] = useState('');
  const [bounty, setBounty] = useState<number>(0);

  const [activeSort, setActiveSort] = useState<ReviewRequestSort>(
    normalizedInitialSort
  );
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [requests, setRequests] =
    useState<readonly ReviewRequestItem[]>(initialRequests);
  const [totalOpenCount, setTotalOpenCount] = useState<number>(
    initialTotalOpenCount
  );
  const [watchedIds, setWatchedIds] = useState<Record<string, boolean>>(() =>
    createEmptyWatchedMap()
  );
  const [watchSyncState, setWatchSyncState] = useState<
    'idle' | 'loading' | 'ready' | 'failed'
  >('idle');
  const [watchSyncNonce, setWatchSyncNonce] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isLoadingFeed, setIsLoadingFeed] = useState(false);
  const [watchingBusyId, setWatchingBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly tone: 'error' | 'success';
    readonly text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const sortRequestSeqRef = useRef(0);
  const sortAbortControllerRef = useRef<AbortController | null>(null);
  const watchSyncSeqRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const submitAbortRef = useRef<AbortController | null>(null);
  const watchingBusyRef = useRef<string | null>(null);
  const watchAbortRef = useRef<AbortController | null>(null);
  const pendingInitialWatchRef = useRef<string | null>(
    initialPendingWatchRequestId
  );
  const handleToggleWatchRef = useRef<
    ((requestId: string) => Promise<void>) | null
  >(null);
  const committedUrlStateRef = useRef<ReviewRequestsUrlState>({
    sort: normalizedInitialSort,
    category: null,
  });
  const pendingLiveSyncRef = useRef(false);
  const prevInitialPropsRef = useRef({
    sort: normalizedInitialSort,
    requests: initialRequests,
    totalOpenCount: initialTotalOpenCount,
  });

  const lookupNavCategory = useCallback(
    (normalizedSlug: string): string | null => {
      if (!isCanonicalCategorySlug(normalizedSlug)) return null;
      if (typeof tNav.has === 'function' && !tNav.has(normalizedSlug)) {
        return null;
      }
      try {
        const label = tNav(normalizedSlug);
        return label &&
          label !== normalizedSlug &&
          !label.startsWith('rate.nav.')
          ? label
          : null;
      } catch {
        return null;
      }
    },
    [tNav]
  );

  const syncUrlState = useCallback((nextState: ReviewRequestsUrlState) => {
    if (typeof window === 'undefined') return;
    try {
      syncReviewRequestsHistory(window.location, window.history, nextState);
    } catch {
      // Ignore history errors in restricted browser environments.
    }
  }, []);

  const loadSortFeed = useCallback(async (nextSort: ReviewRequestSort) => {
    const seq = ++sortRequestSeqRef.current;
    const isCurrent = () =>
      mountedRef.current && sortRequestSeqRef.current === seq;
    const outcome = await fetchReviewRequestsWithAbort(
      nextSort,
      sortAbortControllerRef,
      {
        isCurrent,
        onStart: () => {
          if (isCurrent()) {
            setIsLoadingFeed(true);
          }
        },
        onSuccess: (result) => {
          if (!isCurrent()) return;
          pendingLiveSyncRef.current = false;
          setRequests(result.requests);
          if (typeof result.totalOpenCount === 'number') {
            setTotalOpenCount(result.totalOpenCount);
          }
        },
        onFinish: () => {
          if (isCurrent()) {
            setIsLoadingFeed(false);
          }
        },
      }
    );
    if (outcome === 'error' && isCurrent()) {
      pendingLiveSyncRef.current = false;
    }
  }, []);

  // Clean up all in-flight fetches on unmount and invalidate stale callbacks.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sortRequestSeqRef.current += 1;
      sortAbortControllerRef.current?.abort();
      sortAbortControllerRef.current = null;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      isSubmittingRef.current = false;
      watchAbortRef.current?.abort();
      watchAbortRef.current = null;
      watchingBusyRef.current = null;
    };
  }, []);

  // Resync local state when Next.js delivers updated SSR props (e.g. locale
  // switch router.refresh() or navigation), reconciling against live
  // ?sort=&category= so ISR refreshes never wipe active client URL filters.
  useEffect(() => {
    const prev = prevInitialPropsRef.current;
    if (
      prev.sort === normalizedInitialSort &&
      prev.requests === initialRequests &&
      prev.totalOpenCount === initialTotalOpenCount
    ) {
      return;
    }
    prevInitialPropsRef.current = {
      sort: normalizedInitialSort,
      requests: initialRequests,
      totalOpenCount: initialTotalOpenCount,
    };

    let nextState: ReviewRequestsUrlState = {
      sort: normalizedInitialSort,
      category: null,
    };
    if (typeof window !== 'undefined') {
      try {
        if (isRequestsPathname(window.location.pathname)) {
          nextState = parseReviewRequestsUrlState(window.location.search);
        }
      } catch {
        // Fall back to default SSR state when location access is restricted.
      }
    }

    sortRequestSeqRef.current += 1;
    sortAbortControllerRef.current?.abort();
    sortAbortControllerRef.current = null;
    committedUrlStateRef.current = nextState;
    setActiveCategory(nextState.category);

    if (nextState.sort !== normalizedInitialSort) {
      pendingLiveSyncRef.current = true;
      setActiveSort(nextState.sort);
      syncUrlState(nextState);
      void loadSortFeed(nextState.sort);
      return;
    }

    pendingLiveSyncRef.current = false;
    setActiveSort(normalizedInitialSort);
    setRequests(initialRequests);
    setTotalOpenCount(initialTotalOpenCount);
    setIsLoadingFeed(false);
    syncUrlState(nextState);
  }, [
    normalizedInitialSort,
    initialRequests,
    initialTotalOpenCount,
    loadSortFeed,
    syncUrlState,
  ]);

  // On mount, hydrate shareable ?sort=&category= URL parameters (while keeping
  // /requests ISR) and canonicalize invalid/default query params without
  // touching clean default URLs.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (!isRequestsPathname(window.location.pathname)) {
        return;
      }
      const liveState = parseReviewRequestsUrlState(window.location.search);
      const current = committedUrlStateRef.current;
      if (
        liveState.sort !== current.sort ||
        liveState.category !== current.category ||
        pendingLiveSyncRef.current
      ) {
        const sortChanged =
          liveState.sort !== current.sort || pendingLiveSyncRef.current;
        committedUrlStateRef.current = liveState;
        setActiveCategory(liveState.category);
        syncUrlState(liveState);
        if (sortChanged) {
          pendingLiveSyncRef.current = true;
          setActiveSort(liveState.sort);
          void loadSortFeed(liveState.sort);
        }
        return;
      }
    } catch {
      // Fall back to canonicalizing SSR state when location access is restricted.
    }
    syncUrlState(committedUrlStateRef.current);
  }, [loadSortFeed, syncUrlState]);

  // Keep sort & category controls synchronized on browser Back/Forward (popstate).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      try {
        if (!isRequestsPathname(window.location.pathname)) {
          return;
        }
        const parsed = parseReviewRequestsUrlState(window.location.search);
        const current = committedUrlStateRef.current;
        if (
          parsed.sort === current.sort &&
          parsed.category === current.category
        ) {
          return;
        }
        committedUrlStateRef.current = parsed;
        setActiveCategory(parsed.category);
        if (parsed.sort !== current.sort) {
          setActiveSort(parsed.sort);
          void loadSortFeed(parsed.sort);
        }
      } catch {
        // Ignore restricted location access on popstate.
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [loadSortFeed]);

  const categoryOptions = useMemo(
    () =>
      deriveRequestCategoryOptions(
        requests,
        activeCategory,
        categoryLabels,
        lookupNavCategory
      ),
    [requests, activeCategory, categoryLabels, lookupNavCategory]
  );

  const filteredRequests = useMemo(
    () => filterRequestsByCategory(requests, activeCategory),
    [requests, activeCategory]
  );

  const allCategoryText =
    allCategoryLabel || ALL_CATEGORY_LABEL_BY_LOCALE[formatLocale];

  const categoryFilterAria = useMemo(() => {
    if (categoryFilterAriaLabel) return categoryFilterAriaLabel;
    if (typeof tNav.has !== 'function' || tNav.has('categories')) {
      try {
        const label = tNav('categories');
        if (label) return label;
      } catch {
        // Fall through to locale map
      }
    }
    return CATEGORY_FILTER_ARIA_BY_LOCALE[formatLocale];
  }, [categoryFilterAriaLabel, formatLocale, tNav]);

  const resolvedHomeLabel = useMemo(() => {
    if (homeLabel && homeLabel.trim().length > 0) return homeLabel.trim();
    if (typeof tNav.has !== 'function' || tNav.has('home')) {
      try {
        const label = tNav('home');
        if (label && label !== 'home' && !label.startsWith('rate.nav.')) {
          return label.trim();
        }
      } catch {
        // Fall through to locale map
      }
    }
    return HOME_LABEL_BY_LOCALE[formatLocale];
  }, [homeLabel, formatLocale, tNav]);

  const breadcrumbAriaLabel = BREADCRUMB_ARIA_BY_LOCALE[formatLocale];

  const openRequestIdsKey = useMemo(
    () =>
      requests
        .filter((req) => req.status !== 'fulfilled')
        .map((req) => req.id)
        .slice(0, 100)
        .join(','),
    [requests]
  );

  useEffect(() => {
    const seq = ++watchSyncSeqRef.current;
    if (!writesEnabled || !openRequestIdsKey) {
      setWatchSyncState('idle');
      return;
    }
    const ids = openRequestIdsKey.split(',').filter(Boolean);
    if (ids.length === 0) {
      setWatchSyncState('idle');
      return;
    }

    const controller = new AbortController();
    const isCurrent = () =>
      mountedRef.current && watchSyncSeqRef.current === seq;
    setWatchSyncState('loading');

    void fetchWatchedRequestIdsWithAbort(ids, controller, {
      isCurrent,
      onAnonymous: () => {
        // Visitor is signed out or anonymous: clear any stale watched map.
        setWatchedIds(createEmptyWatchedMap());
        setWatchSyncState('ready');
      },
      onReady: (fresh) => {
        setWatchedIds(fresh);
        setWatchSyncState('ready');
      },
      onFailed: () => {
        // Transient 5xx/503/429: keep watch state unknown rather than risking
        // accidentally toggling off an existing watch.
        setWatchSyncState('failed');
      },
    });

    return () => {
      watchSyncSeqRef.current += 1;
      controller.abort();
    };
  }, [writesEnabled, openRequestIdsKey, watchSyncNonce]);

  useEffect(() => {
    if (!writesEnabled) return;

    const handleStorage = (event: StorageEvent) => {
      // Cross-tab Supabase auth change (sign-in, sign-out, account switch):
      // immediately drop stale caller watches and re-sync before clicks proceed.
      if (
        event.key === null ||
        event.key.includes('auth-token') ||
        event.key.startsWith('sb-')
      ) {
        setWatchedIds(createEmptyWatchedMap());
        setWatchSyncState('loading');
        setWatchSyncNonce((n) => n + 1);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setWatchSyncNonce((n) => n + 1);
      }
    };

    window.addEventListener('storage', handleStorage);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('storage', handleStorage);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [writesEnabled]);

  const parsedUrlPreview = useMemo(() => {
    const trimmed = urlInput.trim();
    if (!trimmed) return null;
    return parseRequestSourceUrl(trimmed);
  }, [urlInput]);

  const hasInvalidUrl =
    mode === 'url' && urlInput.trim().length > 0 && parsedUrlPreview === null;

  function handleSortChange(nextSort: ReviewRequestSort) {
    if (nextSort === committedUrlStateRef.current.sort) return;
    const nextState: ReviewRequestsUrlState = {
      sort: nextSort,
      category: committedUrlStateRef.current.category,
    };
    committedUrlStateRef.current = nextState;
    setActiveSort(nextSort);
    syncUrlState(nextState);
    void loadSortFeed(nextSort);
  }

  function handleCategoryChange(nextCategory: string | null) {
    const normalized = normalizeRequestCategorySlug(nextCategory);
    if (normalized === committedUrlStateRef.current.category) return;
    const nextState: ReviewRequestsUrlState = {
      sort: committedUrlStateRef.current.sort,
      category: normalized,
    };
    committedUrlStateRef.current = nextState;
    setActiveCategory(normalized);
    syncUrlState(nextState);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmittingRef.current || !mountedRef.current) return;
    setFeedback(null);

    if (mode === 'url') {
      if (!urlInput.trim() || !parsedUrlPreview) {
        setFeedback({ tone: 'error', text: t('errorInvalidUrl') });
        return;
      }
    } else if (titleInput.trim().length < 2) {
      setFeedback({ tone: 'error', text: t('errorTitleRequired') });
      return;
    }

    const effectiveBounty = bountyEnabled ? bounty : 0;
    const payload: CreateReviewRequestPayload =
      mode === 'url'
        ? {
            source_url: parsedUrlPreview!.url,
            requested_title:
              titleInput.trim() || parsedUrlPreview!.suggestedTitle,
            question_note: questionInput.trim() || undefined,
            bounty_rate: effectiveBounty,
          }
        : {
            requested_title: titleInput.trim(),
            question_note: questionInput.trim() || undefined,
            bounty_rate: effectiveBounty,
          };

    await submitReviewRequestWithAbort(
      payload,
      {
        isSubmittingRef,
        submitAbortRef,
        mountedRef,
      },
      {
        onStart: () => {
          if (mountedRef.current) {
            setIsSubmitting(true);
          }
        },
        onSuccess: ({ request: createdRequest, watching }) => {
          if (!mountedRef.current) return;
          setRequests((prev) => [createdRequest, ...prev]);
          const createdCategory = normalizeRequestCategorySlug(
            createdRequest.category_slug
          );
          if (
            committedUrlStateRef.current.category !== null &&
            createdCategory !== committedUrlStateRef.current.category
          ) {
            const nextState: ReviewRequestsUrlState = {
              sort: committedUrlStateRef.current.sort,
              category: null,
            };
            committedUrlStateRef.current = nextState;
            setActiveCategory(null);
            syncUrlState(nextState);
          }
          if (watching) {
            setWatchedIds((prev) =>
              withWatchedEntry(prev, createdRequest.id, true)
            );
          }
          setTotalOpenCount((prev) => prev + 1);
          setUrlInput('');
          setTitleInput('');
          setQuestionInput('');
          setBounty(0);
          setFeedback({ tone: 'success', text: t('submitSuccess') });
        },
        onError: ({ errorKey, serverMessage }) => {
          if (!mountedRef.current) return;
          setFeedback({
            tone: 'error',
            text: serverMessage ?? t(errorKey),
          });
        },
        onFinish: () => {
          if (mountedRef.current) {
            setIsSubmitting(false);
          }
        },
      }
    );
  }

  async function handleToggleWatch(requestId: string) {
    if (watchingBusyRef.current !== null || !mountedRef.current) return;
    if (watchSyncState === 'failed') {
      setWatchSyncNonce((n) => n + 1);
      return;
    }
    if (watchSyncState === 'loading') return;

    const desiredWatch = !watchedIds[requestId];
    setFeedback(null);

    await toggleReviewRequestWatchWithAbort(
      requestId,
      desiredWatch,
      {
        watchingBusyRef,
        watchAbortRef,
        mountedRef,
      },
      {
        onStart: (id) => {
          if (mountedRef.current) {
            setWatchingBusyId(id);
          }
        },
        onSuccess: ({ requestId: id, watching, watcherCount }) => {
          if (!mountedRef.current) return;
          setWatchedIds((prev) => withWatchedEntry(prev, id, watching));
          setRequests((prev) =>
            prev.map((item) =>
              item.id === id
                ? {
                    ...item,
                    watcher_count:
                      watcherCount !== undefined
                        ? watcherCount
                        : Math.max(0, item.watcher_count + (watching ? 1 : -1)),
                  }
                : item
            )
          );
        },
        onError: ({ errorKey, clearWatched, serverMessage }) => {
          if (!mountedRef.current) return;
          if (clearWatched) {
            setWatchedIds(createEmptyWatchedMap());
          }
          setFeedback({
            tone: 'error',
            text: serverMessage ?? t(errorKey),
          });
        },
        onFinish: () => {
          if (mountedRef.current) {
            setWatchingBusyId(null);
          }
        },
      }
    );
  }

  useEffect(() => {
    handleToggleWatchRef.current = handleToggleWatch;
  });

  // Execute a deferred first `+1` click captured on the SSR facade once
  // `my-watches` settles, without accidentally unwatching an already-watched
  // request.
  useEffect(() => {
    if (!writesEnabled || watchSyncState !== 'ready') return;
    const pendingId = pendingInitialWatchRef.current;
    if (!pendingId) return;
    pendingInitialWatchRef.current = null;
    const target = requests.find(
      (item) => item.id === pendingId && item.status !== 'fulfilled'
    );
    if (!target) return;
    if (watchedIds[pendingId]) return;
    void handleToggleWatchRef.current?.(pendingId);
  }, [writesEnabled, watchSyncState, requests, watchedIds]);

  return (
    <div className={styles.pageWrap}>
      <div className={styles.container}>
        <nav
          aria-label={breadcrumbAriaLabel}
          data-testid="breadcrumb"
          className={styles.breadcrumbNav}
        >
          <ol className={styles.breadcrumbList}>
            <li>
              <IntentLink
                href="/"
                data-slot="link"
                className={styles.breadcrumbLink}
              >
                {resolvedHomeLabel}
              </IntentLink>
            </li>
            <li aria-hidden="true" className={styles.breadcrumbSep}>
              /
            </li>
            <li aria-current="page" className={styles.breadcrumbCurrent}>
              {t('heading')}
            </li>
          </ol>
        </nav>
        <div className={styles.layout}>
          <div className={styles.mainStack}>
            {/* Composer Card */}
            <section
              id="compose"
              className={styles.card}
              aria-labelledby="requests-heading"
            >
              <div className={styles.composerHeader}>
                <h1 id="requests-heading" className={styles.heading}>
                  {t('heading')}
                </h1>
                <span className={`${styles.pill} ${styles.pillWarn}`}>
                  ⚡ {t('energyCostPill')}
                </span>
              </div>

              {writesEnabled ? (
                <>
                  <div
                    className={styles.segTabs}
                    role="tablist"
                    aria-label={t('modeAriaLabel')}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'url'}
                      data-testid="review-requests-mode-url"
                      className={`${styles.segTab} ${mode === 'url' ? styles.segTabActive : ''}`}
                      onClick={() => setMode('url')}
                    >
                      {t('modeUrl')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'existing'}
                      data-testid="review-requests-mode-existing"
                      className={`${styles.segTab} ${mode === 'existing' ? styles.segTabActive : ''}`}
                      onClick={() => setMode('existing')}
                    >
                      {t('modeExisting')}
                    </button>
                  </div>

                  <form
                    onSubmit={handleSubmit}
                    data-testid="review-requests-composer-form"
                  >
                    {mode === 'url' ? (
                      <div>
                        <div className={styles.composerRow}>
                          <input
                            type="url"
                            value={urlInput}
                            onChange={(e) => setUrlInput(e.target.value)}
                            data-testid="review-requests-url-input"
                            className={`${styles.input} ${styles.urlInput}`}
                            placeholder={t('urlPlaceholder')}
                            aria-label={t('urlPlaceholder')}
                          />
                          <button
                            type="button"
                            data-testid="review-requests-demo-url-btn"
                            className={`${styles.btn} ${styles.btnSm}`}
                            onClick={() => setUrlInput(DEMO_REQUEST_URL)}
                          >
                            {t('demoUrlBtn')}
                          </button>
                        </div>

                        {parsedUrlPreview && (
                          <div
                            className={styles.autoPreview}
                            data-testid="auto-item-preview"
                          >
                            <div
                              className={styles.autoThumb}
                              aria-hidden="true"
                            >
                              ★
                            </div>
                            <div className={styles.autoBody}>
                              <div className={styles.pillRow}>
                                <span
                                  className={`${styles.pill} ${styles.pillGood}`}
                                >
                                  {t('autoCreateBadge')}
                                </span>
                              </div>
                              <strong className={styles.autoTitle}>
                                {parsedUrlPreview.suggestedTitle}
                              </strong>
                              <div className={styles.autoDomain}>
                                {parsedUrlPreview.hostname}
                              </div>
                            </div>
                          </div>
                        )}

                        {hasInvalidUrl && (
                          <div
                            className={styles.autoPreviewInvalid}
                            role="alert"
                          >
                            {t('errorInvalidUrl')}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className={styles.composerRow}>
                        <input
                          type="text"
                          value={titleInput}
                          onChange={(e) => setTitleInput(e.target.value)}
                          maxLength={200}
                          data-testid="review-requests-title-input"
                          className={styles.input}
                          placeholder={t('existingPlaceholder')}
                          aria-label={t('existingPlaceholder')}
                        />
                      </div>
                    )}

                    <textarea
                      value={questionInput}
                      onChange={(e) => setQuestionInput(e.target.value)}
                      maxLength={1000}
                      data-testid="review-requests-question-input"
                      className={styles.textarea}
                      placeholder={t('questionPlaceholder')}
                      aria-label={t('questionPlaceholder')}
                    />

                    <div className={styles.composerFooter}>
                      {bountyEnabled && (
                        <div className={styles.bountyGroup}>
                          <span className={styles.bountyLabel}>
                            {t('bountyLabel')}
                          </span>
                          {BOUNTY_PRESETS.map((amount) => {
                            const isActive = bounty === amount;
                            const label =
                              amount === 0
                                ? '0'
                                : amount === 100
                                  ? '+100 RATE'
                                  : `+${amount}`;
                            return (
                              <button
                                key={amount}
                                type="button"
                                aria-pressed={isActive}
                                data-testid={`review-requests-bounty-${amount}`}
                                className={`${styles.btn} ${styles.btnSm} ${isActive ? styles.btnGood : ''}`}
                                onClick={() => setBounty(amount)}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={isSubmitting}
                        data-testid="review-requests-submit-btn"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                      >
                        {isSubmitting ? t('submitting') : t('submitBtn')}
                      </button>
                    </div>

                    {feedback && (
                      <div
                        role="status"
                        className={`${styles.statusMessage} ${
                          feedback.tone === 'error'
                            ? styles.statusError
                            : styles.statusSuccess
                        }`}
                      >
                        {feedback.text}
                      </div>
                    )}
                  </form>
                </>
              ) : (
                <div
                  className={styles.composerUnavailableNotice}
                  data-testid="review-requests-writes-unavailable"
                  role="note"
                >
                  {t('composerUnavailableNotice')}
                </div>
              )}
            </section>

            {/* Filter Bar */}
            <div className={styles.filterBar}>
              <div
                className={styles.segTabs}
                role="tablist"
                aria-label={t('sortAriaLabel')}
              >
                {(
                  [
                    ['hot', t('sortHot')],
                    ['bounty', t('sortBounty')],
                    ['newest', t('sortNewest')],
                    ['answered', t('sortAnswered')],
                  ] as const
                ).map(([sortKey, label]) => (
                  <button
                    key={sortKey}
                    type="button"
                    role="tab"
                    aria-selected={activeSort === sortKey}
                    data-testid={`review-requests-sort-${sortKey}`}
                    className={`${styles.segTab} ${activeSort === sortKey ? styles.segTabActive : ''}`}
                    onClick={() => handleSortChange(sortKey)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className={styles.openCount}>
                {t('openCount', {
                  count: activeCategory
                    ? filteredRequests.length
                    : totalOpenCount,
                })}
              </span>
            </div>

            {categoryOptions.length > 0 && (
              <div
                className={styles.pillRow}
                role="group"
                aria-label={categoryFilterAria}
                data-testid="review-requests-category-filters"
              >
                <button
                  type="button"
                  aria-pressed={activeCategory === null}
                  data-testid="review-requests-category-all"
                  className={`${styles.btn} ${styles.btnSm} ${activeCategory === null ? styles.btnWatching : ''}`}
                  onClick={() => handleCategoryChange(null)}
                >
                  {allCategoryText}
                </button>
                {categoryOptions.map((option) => {
                  const isSelected = activeCategory === option.slug;
                  return (
                    <button
                      key={option.slug}
                      type="button"
                      aria-pressed={isSelected}
                      data-testid={`review-requests-category-${option.slug}`}
                      className={`${styles.btn} ${styles.btnSm} ${isSelected ? styles.btnWatching : ''}`}
                      onClick={() => handleCategoryChange(option.slug)}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Request Feed */}
            {watchSyncState === 'failed' && (
              <div
                role="status"
                aria-live="polite"
                className={`${styles.statusMessage} ${styles.statusError} ${styles.watchSyncBanner}`}
                data-testid="review-requests-watch-sync-error"
              >
                <span>{t('errorWatchFailed')}</span>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={() => setWatchSyncNonce((n) => n + 1)}
                >
                  {t('retryWatchSync')}
                </button>
              </div>
            )}

            <div
              className={styles.feed}
              aria-busy={isLoadingFeed}
              data-testid="review-requests-feed"
            >
              {filteredRequests.length === 0 ? (
                <div className={styles.emptyCard}>
                  <h2 className={styles.emptyTitle}>
                    {schemaReady ? t('emptyTitle') : t('emptyPendingTitle')}
                  </h2>
                  <p className={styles.emptyDesc}>
                    {schemaReady ? t('emptyDesc') : t('emptyPendingDesc')}
                  </p>
                </div>
              ) : (
                filteredRequests.map((req, index) => {
                  const isAnswered = req.status === 'fulfilled';
                  const isWatching = Boolean(watchedIds[req.id]);
                  const catLabel = resolveRequestCategoryLabel(
                    req.category_slug,
                    categoryLabels,
                    lookupNavCategory
                  );
                  const dateLabel = formatRequestDate(
                    req.created_at,
                    effectiveLocale
                  );
                  const reviewHref = buildWriteReviewHref(req);
                  const containmentClass =
                    index < 4
                      ? '[@media_screen]:[contain:layout_style]'
                      : '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_180px]';

                  return (
                    <article
                      key={req.id}
                      data-testid={`review-request-card-${req.id}`}
                      className={`${styles.reqCard} ${isAnswered ? styles.reqCardAnswered : ''} ${containmentClass}`}
                    >
                      <div className={styles.reqCardHead}>
                        <div className={styles.autoThumb} aria-hidden="true">
                          {req.requested_title.charAt(0).toUpperCase()}
                        </div>
                        <div className={styles.reqCardBody}>
                          <div className={styles.pillRow}>
                            {catLabel && (
                              <span className={styles.pill}>{catLabel}</span>
                            )}
                            {req.source_url && (
                              <span
                                className={`${styles.pill} ${styles.pillInfo}`}
                              >
                                {t('fromLinkPill')}
                              </span>
                            )}
                            {!isAnswered && req.bounty_rate > 0 && (
                              <span
                                className={`${styles.pill} ${styles.pillWarn}`}
                              >
                                {req.bounty_rate} RATE
                              </span>
                            )}
                            {isAnswered && (
                              <span
                                className={`${styles.pill} ${styles.pillGood}`}
                              >
                                ✓ {t('answeredBadge')}
                              </span>
                            )}
                          </div>

                          <h2 className={styles.reqTitle}>
                            {req.requested_title}
                          </h2>

                          {req.question_note && (
                            <p className={styles.reqQuestion}>
                              {req.question_note}
                            </p>
                          )}

                          <div className={styles.reqMeta}>
                            {req.requester ? (
                              <IntentLink
                                href={`/reviewers/${req.requester.slug}`}
                                data-slot="link"
                                className={styles.authorLink}
                              >
                                @{req.requester.slug}
                              </IntentLink>
                            ) : (
                              <span>{t('communityMember')}</span>
                            )}
                            {req.source_hostname && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{req.source_hostname}</span>
                              </>
                            )}
                            {dateLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <time
                                  dateTime={req.created_at}
                                  className={styles.tabular}
                                >
                                  {dateLabel}
                                </time>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className={styles.reqCardFoot}>
                        {isAnswered ? (
                          <>
                            {typeof req.fulfilled_rating_5 === 'number' &&
                            Number.isFinite(req.fulfilled_rating_5) &&
                            req.fulfilled_rating_5 > 0 ? (
                              <StarRating
                                variant="single"
                                value={req.fulfilled_rating_5}
                                count={1}
                                size="sm"
                              />
                            ) : (
                              <span
                                className={`${styles.pill} ${styles.pillGood}`}
                              >
                                ✓ {t('answeredBadge')}
                              </span>
                            )}
                            <IntentLink
                              href={reviewHref}
                              data-slot="link"
                              className={`${styles.btn} ${styles.btnGood} ${styles.btnSm}`}
                            >
                              {t('viewReviewCta')}
                            </IntentLink>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={
                                !writesEnabled ||
                                watchSyncState === 'failed' ||
                                watchingBusyId === req.id
                              }
                              aria-disabled={
                                watchSyncState === 'loading' || undefined
                              }
                              aria-pressed={isWatching}
                              data-testid={`review-requests-watch-${req.id}`}
                              className={`${styles.btn} ${styles.btnSm} ${isWatching ? styles.btnWatching : ''}`}
                              onClick={() => handleToggleWatch(req.id)}
                            >
                              +1 ({req.watcher_count})
                            </button>

                            <div className={styles.reqActions}>
                              <IntentLink
                                href={reviewHref}
                                data-slot="link"
                                className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
                              >
                                {req.bounty_rate > 0
                                  ? t('writeReviewWithBountyCta', {
                                      bounty: req.bounty_rate,
                                    })
                                  : t('writeReviewCta')}
                              </IntentLink>
                            </div>
                          </>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </div>

          {/* Sticky Right Sidebar */}
          <aside className={styles.sidebar} aria-label={t('sidebarAriaLabel')}>
            <section className={styles.card}>
              <h2 className={styles.sbTitle}>
                <span>{t('accountTitle')}</span>
                <span className={`${styles.pill} ${styles.pillWarn}`}>
                  ⚡ {t('energyBadge')}
                </span>
              </h2>
              <div className={styles.energyHeader}>
                <span>⚡ Energy</span>
                <strong className={styles.tabular}>20 / 20 ⚡</strong>
              </div>
              <div className={styles.progTrack} aria-hidden="true">
                <div className={styles.progFill} style={{ width: '100%' }} />
              </div>
              <div className={`${styles.sbRow} ${styles.sbRowFirst}`}>
                <span className={styles.sbLabel}>{t('requestCostLabel')}</span>
                <strong className={styles.sbValue}>2 ⚡</strong>
              </div>
              <div className={styles.sbRow}>
                <span className={styles.sbLabel}>{t('bountyRewardLabel')}</span>
                <strong className={`${styles.sbValue} ${styles.sbValueGood}`}>
                  RATE + XP
                </strong>
              </div>
              <IntentLink
                href="/rewards"
                data-slot="link"
                className={`${styles.btn} ${styles.btnSm} ${styles.btnFull}`}
              >
                {t('rewardsLinkCta')}
              </IntentLink>
            </section>

            <section className={styles.card}>
              <h2 className={styles.sbTitle}>
                <span>{t('topRespondentsTitle')}</span>
              </h2>
              {initialTopRespondents.length === 0 ? (
                <p className={styles.emptyDesc}>{t('topRespondentsEmpty')}</p>
              ) : (
                initialTopRespondents.map((person, index) => (
                  <div
                    key={person.id}
                    className={`${styles.sbRow} ${index === 0 ? styles.sbRowFirst : ''}`}
                  >
                    <div>
                      <IntentLink
                        href={`/reviewers/${person.slug}`}
                        data-slot="link"
                        className={styles.respondentName}
                      >
                        {person.display_name}
                      </IntentLink>
                      <div className={styles.respondentSub}>
                        Lv.{person.level} · {person.rank_tier}
                      </div>
                    </div>
                    <span className={`${styles.pill} ${styles.pillGood}`}>
                      Lv.{person.level}
                    </span>
                  </div>
                ))
              )}
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
