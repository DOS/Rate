'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  setSafeOwnProperty,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';

export const MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES = 64 * 1024;
export const ADMIN_REVIEWS_QUEUE_TIMEOUT_MS = 15_000;
export const ADMIN_REVIEWS_MUTATION_TIMEOUT_MS = 15_000;

const MAX_ADMIN_REVIEWS_TIMEOUT_MS = 60_000;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const MAX_SERVER_ERROR_MESSAGE_LEN = 240;
const MAX_REVIEWS_SCANNED = 500;
const MAX_WRITER_POINTS_PER_LIST = 50;
const MAX_CRITERION_POINT_KEYS = 50;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ALLOWED_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'basic',
  'cors',
  'default',
]);
const BIDI_AND_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const ABORTED_OR_TIMED_OUT = Symbol('admin_reviews_aborted_or_timed_out');
const TIMEOUT_ABORT_REASON = Symbol('admin_reviews_timeout_abort');

function noop(): void {}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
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

function resolveAdminReviewsTimeoutMs(
  rawTimeoutMs: number | undefined,
  fallbackMs: number
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_ADMIN_REVIEWS_TIMEOUT_MS);
  }
  return fallbackMs;
}

const REVIEW_STATUS_FILTERS = [
  'pending',
  'approved',
  'rejected',
  'all',
] as const;
export type ReviewStatusFilter = (typeof REVIEW_STATUS_FILTERS)[number];

const REJECTION_CATEGORIES = [
  'seeding_fake',
  'low_value_coin_spam',
  'competitor_sabotage',
  'review_bombing',
] as const;
type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

export interface AdminCommunityReview {
  readonly id: string;
  readonly product_id: string | null;
  readonly master_product_id: string | null;
  readonly item_id: string | null;
  readonly target_title: string | null;
  readonly target_slug: string | null;
  readonly author_name: string;
  readonly rating_star: number;
  readonly rating_exact: number | null;
  readonly comment: string | null;
  readonly writer_verdict: string | null;
  readonly variation?: string | null;
  readonly writer_pros?: readonly string[];
  readonly writer_cons?: readonly string[];
  readonly writer_criterion_points?: Readonly<
    Record<
      string,
      { readonly pros?: readonly string[]; readonly cons?: readonly string[] }
    >
  >;
  readonly created_at: string;
  readonly edited_at: string | null;
  readonly helpfulness_weight: number;
  readonly generation: number;
  readonly input_hash: string;
  readonly verdict: string;
  readonly flag_category: string | null;
  readonly include_in_rating: boolean;
  readonly reason: string | null;
  readonly detector: string;
  readonly detector_version: string;
  readonly analyzed_at: string | null;
}

interface ReviewModerationCopy {
  readonly filterLabels: Record<ReviewStatusFilter, string>;
  readonly statusPending: string;
  readonly statusApproved: string;
  readonly statusRejected: string;
  readonly refreshButton: string;
  readonly refreshingButton: string;
  readonly loadingLabel: string;
  readonly emptyQueue: string;
  readonly approveButton: string;
  readonly rejectButton: string;
  readonly categoryLabel: string;
  readonly categoryOptions: Record<RejectionCategory, string>;
  readonly approvedNotice: string;
  readonly rejectedNotice: string;
  readonly staleNotice: string;
  readonly genericError: string;
  readonly unauthorizedError: string;
  readonly notConfiguredError: string;
  readonly loadErrorTitle: string;
  readonly retryButton: string;
  readonly generationLabel: string;
  readonly editedLabel: string;
  readonly verdictLabel: string;
  readonly flagReasonLabel: string;
}

const COPY_BY_LOCALE: Record<'vi' | 'en', ReviewModerationCopy> = {
  vi: {
    filterLabels: {
      pending: 'Chờ duyệt',
      approved: 'Đã duyệt',
      rejected: 'Đã từ chối',
      all: 'Tất cả',
    },
    statusPending: 'Chờ kiểm duyệt',
    statusApproved: 'Đang tính điểm',
    statusRejected: 'Đã loại khỏi điểm',
    refreshButton: 'Tải lại',
    refreshingButton: 'Đang tải...',
    loadingLabel: 'Đang tải danh sách đánh giá cộng đồng...',
    emptyQueue: 'Không có đánh giá cộng đồng nào trong mục này.',
    approveButton: 'Duyệt và tính điểm',
    rejectButton: 'Từ chối',
    categoryLabel: 'Lý do từ chối',
    categoryOptions: {
      seeding_fake: 'Seeding / Đánh giá ảo',
      low_value_coin_spam: 'Spam cày xu / Nội dung rác',
      competitor_sabotage: 'Đối thủ dìm hàng',
      review_bombing: 'Bom đánh giá bất thường',
    },
    approvedNotice: 'Đã duyệt đánh giá và cập nhật điểm trung bình.',
    rejectedNotice: 'Đã từ chối đánh giá và loại khỏi điểm trung bình.',
    staleNotice:
      'Đánh giá vừa được chỉnh sửa hoặc đã có người duyệt trước đó. Danh sách đã được tải lại.',
    genericError: 'Không thể xử lý yêu cầu kiểm duyệt đánh giá lúc này.',
    unauthorizedError: 'Mã kiểm duyệt không hợp lệ hoặc đã hết hạn.',
    notConfiguredError:
      'Hệ thống chưa cấu hình mã bí mật kiểm duyệt trên máy chủ (503).',
    loadErrorTitle: 'Không thể tải hàng đợi đánh giá cộng đồng',
    retryButton: 'Thử tải lại',
    generationLabel: 'Phiên bản',
    editedLabel: 'Đã chỉnh sửa',
    verdictLabel: 'Nhận định',
    flagReasonLabel: 'Cảnh báo hệ thống',
  },
  en: {
    filterLabels: {
      pending: 'Pending',
      approved: 'Approved',
      rejected: 'Rejected',
      all: 'All',
    },
    statusPending: 'Pending review',
    statusApproved: 'Counted in rating',
    statusRejected: 'Excluded from rating',
    refreshButton: 'Refresh',
    refreshingButton: 'Loading...',
    loadingLabel: 'Loading community reviews...',
    emptyQueue: 'No community reviews in this queue.',
    approveButton: 'Approve & count',
    rejectButton: 'Reject',
    categoryLabel: 'Rejection category',
    categoryOptions: {
      seeding_fake: 'Seeding / Fake review',
      low_value_coin_spam: 'Coin spam / Low-value filler',
      competitor_sabotage: 'Competitor sabotage',
      review_bombing: 'Review bombing',
    },
    approvedNotice: 'Review approved and rating aggregates refreshed.',
    rejectedNotice: 'Review rejected and excluded from rating.',
    staleNotice:
      'This review was edited or moderated concurrently. The queue has been refreshed.',
    genericError: 'Could not complete review moderation right now.',
    unauthorizedError: 'Invalid or expired moderation secret.',
    notConfiguredError:
      'Moderation secret is not configured on the server (503).',
    loadErrorTitle: 'Could not load community reviews queue',
    retryButton: 'Retry',
    generationLabel: 'Gen',
    editedLabel: 'Edited',
    verdictLabel: 'Summary',
    flagReasonLabel: 'Automated signal',
  },
};

export interface ReviewModerationConsoleProps {
  readonly locale: 'vi' | 'en';
  readonly secret: string;
  readonly onAuthLocked?: (message: string) => void;
  readonly onCountChange?: (count: number | null) => void;
}

export interface AdminReviewsResponseLike extends Pick<
  Response,
  'ok' | 'status' | 'json'
> {
  readonly type?: ResponseType | string;
  readonly headers?: { get?: (name: string) => string | null } | null;
  readonly body?: {
    cancel?: () => unknown;
    getReader?: () => unknown;
  } | null;
  readonly text?: () => Promise<string>;
}

export function isReviewModerationNotConfiguredResponse(
  status: number,
  code: unknown
): boolean {
  return status === 503 && code === 'MODERATION_NOT_CONFIGURED';
}

export type AdminReviewsQueueFetchOutcome =
  | { readonly kind: 'ok'; readonly reviews: readonly AdminCommunityReview[] }
  | { readonly kind: 'auth_locked'; readonly error: string }
  | { readonly kind: 'queue_error'; readonly error: string };

export type AdminReviewsMutationOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'auth_locked'; readonly error: string }
  | { readonly kind: 'stale'; readonly message: string }
  | { readonly kind: 'error'; readonly error: string };

export interface AdminReviewsQueueNotice {
  readonly kind: 'success' | 'error' | 'info';
  readonly message: string;
}

export function sanitizeModerationErrorMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = sliceUtf16Safe(raw, MAX_SERVER_ERROR_MESSAGE_LEN * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const capped = sliceUtf16Safe(cleaned, MAX_SERVER_ERROR_MESSAGE_LEN).trim();
  return capped.length > 0 ? capped : null;
}

export function hasAcceptableAdminReviewsJsonContentType(
  res: Pick<AdminReviewsResponseLike, 'headers'> | null | undefined
): boolean {
  let headers: AdminReviewsResponseLike['headers'];
  try {
    headers = res?.headers;
  } catch {
    return false;
  }
  if (headers === undefined || headers === null) {
    return true;
  }
  let raw: string | null | undefined;
  try {
    if (typeof headers.get !== 'function') {
      return false;
    }
    raw = headers.get('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

interface AdminReviewsResponseMeta {
  readonly ok: boolean;
  readonly status: number;
}

function snapshotAdminReviewsResponseMeta(
  res: AdminReviewsResponseLike | null | undefined
): AdminReviewsResponseMeta | null {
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
  if (type !== undefined) {
    if (
      typeof type !== 'string' ||
      HAS_CONTROL_CHAR_RE.test(type) ||
      HAS_LONE_SURROGATE_RE.test(type)
    ) {
      return null;
    }
    if (!ALLOWED_RESPONSE_TYPES.has(type.trim().toLowerCase())) {
      return null;
    }
  }
  return { ok, status };
}

function isBoundedContentLengthAllowed(
  res: AdminReviewsResponseLike,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = res.headers;
    if (headers === undefined || headers === null) return true;
    if (typeof headers.get !== 'function') return false;
    raw = headers.get('content-length');
  } catch {
    return false;
  }
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  if (
    raw.length > MAX_CONTENT_LENGTH_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

interface SafeBridgedAbortSignal {
  readonly signal?: AbortSignal;
  readonly alreadyAborted: boolean;
  readonly cleanup: () => void;
}

function createSafeBridgedAbortSignal(
  signal?: AbortSignal
): SafeBridgedAbortSignal {
  if (!signal) {
    return { signal: undefined, alreadyAborted: false, cleanup: noop };
  }
  if (isSignalAbortedSafe(signal)) {
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  const bridged = new AbortController();
  let attached = false;
  const onAbort = (): void => {
    abortControllerBestEffort(bridged);
  };
  try {
    signal.addEventListener('abort', onAbort, { once: true });
    attached = true;
  } catch {
    // Ignore hostile or non-standard AbortSignal implementations.
  }
  if (isSignalAbortedSafe(signal)) {
    abortControllerBestEffort(bridged);
    if (attached) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
      attached = false;
    }
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  const cleanup = (): void => {
    if (!attached) return;
    attached = false;
    try {
      signal.removeEventListener('abort', onAbort);
    } catch {
      // Ignore hostile or non-standard AbortSignal implementations.
    }
  };
  return { signal: bridged.signal, alreadyAborted: false, cleanup };
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
  onAbortCleanup: () => void
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (isSignalAbortedSafe(signal)) {
    onAbortCleanup();
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  let attached = false;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          onAbortCleanup();
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          onAbortCleanup();
          resolve(ABORTED_JSON_READ);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
          attached = true;
        } catch {
          // Ignore hostile or non-standard AbortSignal implementations.
        }
        if (isSignalAbortedSafe(signal)) {
          onAbortCleanup();
          resolve(ABORTED_JSON_READ);
        }
      })
    : null;

  try {
    const workPromise = Promise.resolve().then(work);
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_JSON_READ || isSignalAbortedSafe(signal)) {
        onAbortCleanup();
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (isSignalAbortedSafe(signal)) {
      onAbortCleanup();
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort && attached) {
      attached = false;
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
    }
  }
}

interface LinkedRequestTimeoutGuard {
  readonly signal: AbortSignal;
  readonly racePromise: Promise<typeof ABORTED_OR_TIMED_OUT>;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
}

function createLinkedRequestTimeoutGuard(options: {
  readonly externalSignal: AbortSignal;
  readonly timeoutMs?: number;
  readonly defaultTimeoutMs: number;
}): LinkedRequestTimeoutGuard {
  const resolvedTimeoutMs = resolveAdminReviewsTimeoutMs(
    options.timeoutMs,
    options.defaultTimeoutMs
  );
  const linkedController = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  let attached = false;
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
    try {
      options.externalSignal.addEventListener('abort', onExternalAbort, {
        once: true,
      });
      attached = true;
    } catch {
      // Ignore hostile or non-standard AbortSignal implementations.
    }
    if (isSignalAbortedSafe(options.externalSignal)) {
      abortControllerBestEffort(linkedController);
      resolveRace(ABORTED_OR_TIMED_OUT);
    } else {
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
  }

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimer();
    if (attached) {
      attached = false;
      try {
        options.externalSignal.removeEventListener('abort', onExternalAbort);
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
    }
  };

  return {
    signal: linkedController.signal,
    racePromise,
    didTimeout: () => timedOut,
    cleanup,
  };
}

function isSuccessHttpStatus(ok: boolean, status: number): boolean {
  return (
    ok === true &&
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 299 &&
    status !== 204 &&
    status !== 205
  );
}

function readOptionalStringProp(
  record: Record<string, unknown>,
  key: string
): string | null {
  const value = readSafeOwnProp(record, key);
  return typeof value === 'string' ? value : null;
}

function readFiniteNumberProp(
  record: Record<string, unknown>,
  key: string,
  fallback: number
): number {
  const value = readSafeOwnProp(record, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readOptionalFiniteNumberProp(
  record: Record<string, unknown>,
  key: string
): number | null {
  const value = readSafeOwnProp(record, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readOwnStringArray(raw: unknown): readonly string[] {
  if (!safeIsArray(raw)) return [];
  const items: string[] = [];
  forEachOwnArrayEntry(raw, MAX_WRITER_POINTS_PER_LIST, (entry) => {
    if (typeof entry === 'string') {
      appendItem(items, entry);
    }
  });
  return items;
}

function readWriterCriterionPoints(
  raw: unknown
): Readonly<
  Record<
    string,
    { readonly pros?: readonly string[]; readonly cons?: readonly string[] }
  >
> {
  if (!isPlainRecord(raw)) return {};
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return {};
  }
  const result: Record<
    string,
    { readonly pros?: readonly string[]; readonly cons?: readonly string[] }
  > = {};
  const limit = Math.min(keys.length, MAX_CRITERION_POINT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) continue;
    const pts = readSafeOwnProp(raw, key);
    if (!isPlainRecord(pts)) continue;
    setSafeOwnProperty(result, key, {
      pros: readOwnStringArray(readSafeOwnProp(pts, 'pros')),
      cons: readOwnStringArray(readSafeOwnProp(pts, 'cons')),
    });
  }
  return result;
}

export function parseAdminCommunityReview(
  raw: unknown
): AdminCommunityReview | null {
  if (!isSafePlainRecord(raw)) return null;

  const rawId = readSafeOwnProp(raw, 'id');
  if (typeof rawId !== 'string') return null;
  const id = rawId.trim();
  if (!id || UNSAFE_OBJECT_KEYS.has(id.toLowerCase())) return null;

  const rawGeneration = readSafeOwnProp(raw, 'generation');
  if (
    typeof rawGeneration !== 'number' ||
    !Number.isSafeInteger(rawGeneration) ||
    rawGeneration < 1
  ) {
    return null;
  }

  const rawInputHash = readSafeOwnProp(raw, 'input_hash');
  if (typeof rawInputHash !== 'string') return null;
  const inputHash = rawInputHash.trim();
  if (!inputHash) return null;

  const rawAuthor = readSafeOwnProp(raw, 'author_name');
  const authorName =
    typeof rawAuthor === 'string' && rawAuthor.trim().length > 0
      ? rawAuthor
      : 'Rate User';

  const rawCreatedAt = readSafeOwnProp(raw, 'created_at');
  const createdAt = typeof rawCreatedAt === 'string' ? rawCreatedAt : '';

  const rawVerdict = readSafeOwnProp(raw, 'verdict');
  const verdict = typeof rawVerdict === 'string' ? rawVerdict : 'unanalyzed';

  const rawDetector = readSafeOwnProp(raw, 'detector');
  const detector = typeof rawDetector === 'string' ? rawDetector : '';

  const rawDetectorVersion = readSafeOwnProp(raw, 'detector_version');
  const detectorVersion =
    typeof rawDetectorVersion === 'string' ? rawDetectorVersion : '';

  return {
    id,
    product_id: readOptionalStringProp(raw, 'product_id'),
    master_product_id: readOptionalStringProp(raw, 'master_product_id'),
    item_id: readOptionalStringProp(raw, 'item_id'),
    target_title: readOptionalStringProp(raw, 'target_title'),
    target_slug: readOptionalStringProp(raw, 'target_slug'),
    author_name: authorName,
    rating_star: readFiniteNumberProp(raw, 'rating_star', 0),
    rating_exact: readOptionalFiniteNumberProp(raw, 'rating_exact'),
    comment: readOptionalStringProp(raw, 'comment'),
    writer_verdict: readOptionalStringProp(raw, 'writer_verdict'),
    variation: readOptionalStringProp(raw, 'variation'),
    writer_pros: readOwnStringArray(readSafeOwnProp(raw, 'writer_pros')),
    writer_cons: readOwnStringArray(readSafeOwnProp(raw, 'writer_cons')),
    writer_criterion_points: readWriterCriterionPoints(
      readSafeOwnProp(raw, 'writer_criterion_points')
    ),
    created_at: createdAt,
    edited_at: readOptionalStringProp(raw, 'edited_at'),
    helpfulness_weight: readFiniteNumberProp(raw, 'helpfulness_weight', 0),
    generation: rawGeneration,
    input_hash: inputHash,
    verdict,
    flag_category: readOptionalStringProp(raw, 'flag_category'),
    include_in_rating: readSafeOwnProp(raw, 'include_in_rating') === true,
    reason: readOptionalStringProp(raw, 'reason'),
    detector,
    detector_version: detectorVersion,
    analyzed_at: readOptionalStringProp(raw, 'analyzed_at'),
  };
}

async function readAdminReviewsJsonSafely(
  res: AdminReviewsResponseLike,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  let cancelled = false;
  const cancelOnce = (): void => {
    if (cancelled) return;
    cancelled = true;
    cancelUnreadResponseBody(res);
  };

  if (isSignalAbortedSafe(signal)) {
    cancelOnce();
    return null;
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelOnce();
    return null;
  }
  const effectiveMaxBytes = Math.floor(maxBytes);

  if (!isBoundedContentLengthAllowed(res, effectiveMaxBytes)) {
    cancelOnce();
    return null;
  }
  if (isSignalAbortedSafe(signal)) {
    cancelOnce();
    return null;
  }

  let bodyIsNullish = false;
  let hasStreamBody = false;
  try {
    const body = res.body;
    bodyIsNullish = body == null;
    const rawGetReader = bodyIsNullish ? undefined : body?.getReader;
    if (
      !bodyIsNullish &&
      rawGetReader !== undefined &&
      typeof rawGetReader !== 'function'
    ) {
      cancelOnce();
      return null;
    }
    hasStreamBody = !bodyIsNullish && typeof rawGetReader === 'function';
  } catch {
    cancelOnce();
    return null;
  }

  let textFn: unknown;
  try {
    textFn = res.text;
  } catch {
    cancelOnce();
    return null;
  }
  const hasTextMethod = typeof textFn === 'function';

  let parsed: unknown;
  if (hasStreamBody || (bodyIsNullish && hasTextMethod)) {
    const bridged = createSafeBridgedAbortSignal(signal);
    if (bridged.alreadyAborted) {
      bridged.cleanup();
      cancelOnce();
      return null;
    }
    let bounded: Awaited<ReturnType<typeof readBoundedJsonResponse>>;
    try {
      bounded = await readBoundedJsonResponse(
        res as unknown as Response,
        effectiveMaxBytes,
        bridged.signal
      );
    } catch {
      cancelOnce();
      return null;
    } finally {
      bridged.cleanup();
    }
    if (!bounded.ok || isSignalAbortedSafe(signal)) {
      return null;
    }
    parsed = bounded.value;
  } else if (hasTextMethod) {
    try {
      const raced = await raceWithAbortSignal(
        () => (textFn as (this: unknown) => Promise<unknown>).call(res),
        signal,
        cancelOnce
      );
      if (raced.aborted) {
        return null;
      }
      if (typeof raced.value !== 'string') {
        cancelOnce();
        return null;
      }
      const rawText = raced.value;
      if (
        rawText.length > effectiveMaxBytes ||
        new TextEncoder().encode(rawText).byteLength > effectiveMaxBytes
      ) {
        cancelOnce();
        return null;
      }
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      cancelOnce();
      return null;
    }
  } else {
    let jsonFn: unknown;
    try {
      jsonFn = res.json;
    } catch {
      cancelOnce();
      return null;
    }
    if (typeof jsonFn !== 'function') {
      cancelOnce();
      return null;
    }
    try {
      const raced = await raceWithAbortSignal(
        () => (jsonFn as (this: unknown) => Promise<unknown>).call(res),
        signal,
        cancelOnce
      );
      if (raced.aborted) {
        return null;
      }
      parsed = raced.value;
    } catch {
      cancelOnce();
      return null;
    }
  }

  if (isSignalAbortedSafe(signal)) {
    return null;
  }
  return isSafePlainRecord(parsed) ? parsed : null;
}

export async function parseAdminReviewsQueueResponse(
  res: AdminReviewsResponseLike,
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<AdminReviewsQueueFetchOutcome> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  const meta = snapshotAdminReviewsResponseMeta(res);
  if (isSignalAbortedSafe(signal) || !meta) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  if (meta.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth_locked', error: messages.unauthorizedError };
  }
  if (meta.status === 204 || meta.status === 205) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  if (!hasAcceptableAdminReviewsJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }

  const json = await readAdminReviewsJsonSafely(
    res,
    MAX_ADMIN_REVIEWS_QUEUE_RESPONSE_BYTES,
    signal
  );
  if (isSignalAbortedSafe(signal)) {
    return { kind: 'queue_error', error: messages.genericError };
  }
  const code = json ? readSafeOwnProp(json, 'code') : undefined;

  if (isReviewModerationNotConfiguredResponse(meta.status, code)) {
    return { kind: 'auth_locked', error: messages.notConfiguredError };
  }

  const okField = json ? readSafeOwnProp(json, 'ok') : undefined;
  const sanitizedError = json
    ? sanitizeModerationErrorMessage(readSafeOwnProp(json, 'error'))
    : null;

  if (!isSuccessHttpStatus(meta.ok, meta.status) || !json || okField !== true) {
    return {
      kind: 'queue_error',
      error: sanitizedError ?? messages.genericError,
    };
  }

  const data = readSafeOwnProp(json, 'data');
  if (!isSafePlainRecord(data)) {
    return { kind: 'queue_error', error: messages.genericError };
  }

  const rawReviews = readSafeOwnProp(data, 'reviews');
  if (!safeIsArray(rawReviews)) {
    return { kind: 'queue_error', error: messages.genericError };
  }

  const reviews: AdminCommunityReview[] = [];
  forEachOwnArrayEntry(rawReviews, MAX_REVIEWS_SCANNED, (entry) => {
    const parsed = parseAdminCommunityReview(entry);
    if (parsed) {
      appendItem(reviews, parsed);
    }
  });

  return {
    kind: 'ok',
    reviews,
  };
}

export async function parseAdminReviewsMutationResponse(
  res: AdminReviewsResponseLike,
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly staleNotice: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<AdminReviewsMutationOutcome> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', error: messages.genericError };
  }
  const meta = snapshotAdminReviewsResponseMeta(res);
  if (isSignalAbortedSafe(signal) || !meta) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', error: messages.genericError };
  }
  if (meta.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth_locked', error: messages.unauthorizedError };
  }
  if (meta.status === 409) {
    cancelUnreadResponseBody(res);
    return { kind: 'stale', message: messages.staleNotice };
  }
  if (meta.status === 204 || meta.status === 205) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', error: messages.genericError };
  }
  if (!hasAcceptableAdminReviewsJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', error: messages.genericError };
  }
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', error: messages.genericError };
  }

  const json = await readAdminReviewsJsonSafely(
    res,
    MAX_ADMIN_REVIEWS_MUTATION_RESPONSE_BYTES,
    signal
  );
  if (isSignalAbortedSafe(signal)) {
    return { kind: 'error', error: messages.genericError };
  }
  const code = json ? readSafeOwnProp(json, 'code') : undefined;

  if (isReviewModerationNotConfiguredResponse(meta.status, code)) {
    return { kind: 'auth_locked', error: messages.notConfiguredError };
  }

  const okField = json ? readSafeOwnProp(json, 'ok') : undefined;
  const sanitizedError = json
    ? sanitizeModerationErrorMessage(readSafeOwnProp(json, 'error'))
    : null;

  if (!isSuccessHttpStatus(meta.ok, meta.status) || !json || okField !== true) {
    return {
      kind: 'error',
      error: sanitizedError ?? messages.genericError,
    };
  }

  return { kind: 'ok' };
}

export interface AdminReviewsQueueFetchParams {
  readonly filter: ReviewStatusFilter;
  readonly secret: string;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  };
  readonly refs: {
    readonly requestSeqRef: { current: number };
    readonly abortRef: { current: AbortController | null };
    readonly mountedRef: { current: boolean };
    readonly secretEpochRef: { current: number };
  };
  readonly callbacks: {
    readonly setLoading: (value: boolean) => void;
    readonly setQueueLoadError: (value: string | null) => void;
    readonly setReviews: (reviews: readonly AdminCommunityReview[]) => void;
    readonly setNotice: (
      next:
        | AdminReviewsQueueNotice
        | null
        | ((
            prev: AdminReviewsQueueNotice | null
          ) => AdminReviewsQueueNotice | null)
    ) => void;
    readonly onAuthLocked?: (message: string) => void;
    readonly onCountChange?: (count: number | null) => void;
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export async function executeAdminReviewsQueueFetch({
  filter,
  secret,
  messages,
  refs,
  callbacks,
  timeoutMs,
  fetchImpl,
}: AdminReviewsQueueFetchParams): Promise<void> {
  if (!refs.mountedRef.current) return;

  abortControllerBestEffort(refs.abortRef.current);
  const controller = new AbortController();
  refs.abortRef.current = controller;
  const reqSeq = ++refs.requestSeqRef.current;
  const epoch = refs.secretEpochRef.current;

  const isCallerStale = () =>
    !refs.mountedRef.current ||
    reqSeq !== refs.requestSeqRef.current ||
    epoch !== refs.secretEpochRef.current ||
    isSignalAbortedSafe(controller.signal);

  const surfaceQueueError = (errorMessage: string): void => {
    callbacks.setReviews([]);
    callbacks.setQueueLoadError(errorMessage);
    if (filter === 'pending') {
      callbacks.onCountChange?.(null);
    }
    callbacks.setNotice((prev) =>
      prev && prev.kind !== 'error'
        ? prev
        : {
            kind: 'error',
            message: errorMessage,
          }
    );
  };

  callbacks.setLoading(true);
  callbacks.setQueueLoadError(null);
  callbacks.setNotice((prev) => (prev?.kind === 'error' ? null : prev));

  const guard = createLinkedRequestTimeoutGuard({
    externalSignal: controller.signal,
    timeoutMs,
    defaultTimeoutMs: ADMIN_REVIEWS_QUEUE_TIMEOUT_MS,
  });

  try {
    const url = `/api/v1/rate/admin/reviews?status=${encodeURIComponent(filter)}&limit=50`;
    let raceEnded = false;
    let responseHandled = false;
    const fetchPromise = Promise.resolve(
      fetchImpl
        ? fetchImpl(url, {
            method: 'GET',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
            cache: 'no-store',
            redirect: 'error',
            signal: guard.signal,
          })
        : fetch(url, {
            method: 'GET',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
            cache: 'no-store',
            redirect: 'error',
            signal: guard.signal,
          })
    );
    fetchPromise.then((lateRes) => {
      if (raceEnded && !responseHandled) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (isCallerStale()) {
        return;
      }
      if (guard.didTimeout()) {
        surfaceQueueError(messages.genericError);
      }
      return;
    }

    responseHandled = true;
    const res = raced;
    if (isCallerStale()) {
      cancelUnreadResponseBody(res);
      return;
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      surfaceQueueError(messages.genericError);
      return;
    }
    const outcome = await parseAdminReviewsQueueResponse(
      res,
      messages,
      guard.signal
    );
    if (isCallerStale()) {
      return;
    }
    if (guard.didTimeout()) {
      surfaceQueueError(messages.genericError);
      return;
    }
    if (outcome.kind === 'auth_locked') {
      callbacks.onAuthLocked?.(outcome.error);
      return;
    }
    if (outcome.kind === 'queue_error') {
      surfaceQueueError(outcome.error);
      return;
    }
    callbacks.setQueueLoadError(null);
    callbacks.setNotice((prev) => (prev?.kind === 'error' ? null : prev));
    callbacks.setReviews(outcome.reviews);
    if (filter === 'pending') {
      callbacks.onCountChange?.(outcome.reviews.length);
    }
  } catch {
    if (isCallerStale()) {
      return;
    }
    surfaceQueueError(messages.genericError);
  } finally {
    guard.cleanup();
    if (refs.abortRef.current === controller) {
      refs.abortRef.current = null;
    }
    if (
      refs.mountedRef.current &&
      reqSeq === refs.requestSeqRef.current &&
      epoch === refs.secretEpochRef.current
    ) {
      callbacks.setLoading(false);
    }
  }
}

export interface AdminReviewModerationSubmitParams {
  readonly review: Pick<
    AdminCommunityReview,
    'id' | 'generation' | 'input_hash'
  >;
  readonly action: 'approve' | 'reject';
  readonly flagCategory?: RejectionCategory;
  readonly secret: string;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly staleNotice: string;
    readonly genericError: string;
    readonly approvedNotice: string;
    readonly rejectedNotice: string;
  };
  readonly refs: {
    readonly moderatingRef: { current: boolean };
    readonly mutationAbortRef: { current: AbortController | null };
    readonly mountedRef: { current: boolean };
    readonly secretEpochRef: { current: number };
    readonly statusFilterRef: { current: ReviewStatusFilter };
  };
  readonly callbacks: {
    readonly setBusyId: (id: string | null) => void;
    readonly setNotice: (
      next:
        | AdminReviewsQueueNotice
        | null
        | ((
            prev: AdminReviewsQueueNotice | null
          ) => AdminReviewsQueueNotice | null)
    ) => void;
    readonly onAuthLocked?: (message: string) => void;
    readonly refreshQueue: (filter: ReviewStatusFilter) => Promise<void>;
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export async function executeAdminReviewModeration({
  review,
  action,
  flagCategory,
  secret,
  messages,
  refs,
  callbacks,
  timeoutMs,
  fetchImpl,
}: AdminReviewModerationSubmitParams): Promise<'locked' | 'aborted' | 'done'> {
  if (refs.moderatingRef.current || !refs.mountedRef.current) {
    return 'locked';
  }
  refs.moderatingRef.current = true;
  const epoch = refs.secretEpochRef.current;

  abortControllerBestEffort(refs.mutationAbortRef.current);
  const controller = new AbortController();
  refs.mutationAbortRef.current = controller;

  const isCallerStale = () =>
    !refs.mountedRef.current ||
    epoch !== refs.secretEpochRef.current ||
    isSignalAbortedSafe(controller.signal);

  callbacks.setBusyId(review.id);
  callbacks.setNotice(null);

  const guard = createLinkedRequestTimeoutGuard({
    externalSignal: controller.signal,
    timeoutMs,
    defaultTimeoutMs: ADMIN_REVIEWS_MUTATION_TIMEOUT_MS,
  });

  const handleMutationTimeout = async (): Promise<'aborted' | 'done'> => {
    if (isCallerStale()) {
      return 'aborted';
    }
    callbacks.setNotice({ kind: 'error', message: messages.genericError });
    guard.cleanup();
    try {
      await callbacks.refreshQueue(refs.statusFilterRef.current);
    } catch {
      // Preserve timeout notice if reconciliation queue refresh throws.
    }
    if (!isCallerStale()) {
      callbacks.setNotice(
        (prev) => prev ?? { kind: 'error', message: messages.genericError }
      );
    }
    return 'done';
  };

  try {
    const body = JSON.stringify({
      reviewId: review.id,
      action,
      generation: review.generation,
      inputHash: review.input_hash,
      ...(flagCategory ? { flagCategory } : {}),
    });
    let raceEnded = false;
    let responseHandled = false;
    const fetchPromise = Promise.resolve(
      fetchImpl
        ? fetchImpl('/api/v1/rate/admin/reviews', {
            method: 'PATCH',
            cache: 'no-store',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            redirect: 'error',
            signal: guard.signal,
            body,
          })
        : fetch('/api/v1/rate/admin/reviews', {
            method: 'PATCH',
            cache: 'no-store',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            redirect: 'error',
            signal: guard.signal,
            body,
          })
    );
    fetchPromise.then((lateRes) => {
      if (raceEnded && !responseHandled) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (isCallerStale()) {
        return 'aborted';
      }
      if (guard.didTimeout()) {
        return await handleMutationTimeout();
      }
      return 'aborted';
    }

    responseHandled = true;
    const res = raced;
    if (isCallerStale()) {
      cancelUnreadResponseBody(res);
      return 'aborted';
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      return await handleMutationTimeout();
    }
    const outcome = await parseAdminReviewsMutationResponse(
      res,
      {
        unauthorizedError: messages.unauthorizedError,
        notConfiguredError: messages.notConfiguredError,
        staleNotice: messages.staleNotice,
        genericError: messages.genericError,
      },
      guard.signal
    );
    if (isCallerStale()) {
      return 'aborted';
    }
    if (guard.didTimeout()) {
      return await handleMutationTimeout();
    }
    if (outcome.kind === 'auth_locked') {
      callbacks.onAuthLocked?.(outcome.error);
      return 'done';
    }
    if (outcome.kind === 'stale') {
      callbacks.setNotice({ kind: 'info', message: outcome.message });
      guard.cleanup();
      try {
        await callbacks.refreshQueue(refs.statusFilterRef.current);
      } catch {
        // Preserve committed stale notice if follow-up queue refresh throws.
      }
      return 'done';
    }
    if (outcome.kind === 'error') {
      callbacks.setNotice({
        kind: 'error',
        message: outcome.error,
      });
      return 'done';
    }
    callbacks.setNotice({
      kind: 'success',
      message:
        action === 'approve'
          ? messages.approvedNotice
          : messages.rejectedNotice,
    });
    guard.cleanup();
    try {
      await callbacks.refreshQueue(refs.statusFilterRef.current);
    } catch {
      // Preserve committed moderation notice if follow-up queue refresh throws.
    }
    return 'done';
  } catch {
    if (isCallerStale()) {
      return 'aborted';
    }
    if (guard.didTimeout()) {
      return await handleMutationTimeout();
    }
    callbacks.setNotice({ kind: 'error', message: messages.genericError });
    return 'done';
  } finally {
    guard.cleanup();
    if (refs.mutationAbortRef.current === controller) {
      refs.mutationAbortRef.current = null;
    }
    if (epoch === refs.secretEpochRef.current) {
      refs.moderatingRef.current = false;
    }
    if (refs.mountedRef.current && epoch === refs.secretEpochRef.current) {
      callbacks.setBusyId(null);
    }
  }
}

export default function ReviewModerationConsole({
  locale,
  secret,
  onAuthLocked,
  onCountChange,
}: ReviewModerationConsoleProps) {
  const copy = COPY_BY_LOCALE[locale];
  const [statusFilter, setStatusFilter] =
    useState<ReviewStatusFilter>('pending');
  const statusFilterRef = useRef<ReviewStatusFilter>('pending');
  statusFilterRef.current = statusFilter;
  const [reviews, setReviews] = useState<readonly AdminCommunityReview[]>([]);
  const [loading, setLoading] = useState(false);
  const [queueLoadError, setQueueLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [categories, setCategories] = useState<
    Record<string, RejectionCategory>
  >({});
  const [notice, setNotice] = useState<AdminReviewsQueueNotice | null>(null);
  const mountedRef = useRef(true);
  const secretEpochRef = useRef(0);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const moderatingRef = useRef(false);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const prevSecretRef = useRef(secret);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      secretEpochRef.current += 1;
      abortControllerBestEffort(abortRef.current);
      abortRef.current = null;
      abortControllerBestEffort(mutationAbortRef.current);
      mutationAbortRef.current = null;
      moderatingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevSecretRef.current !== secret) {
      prevSecretRef.current = secret;
      setBusyId(null);
    }
    return () => {
      secretEpochRef.current += 1;
      requestSeqRef.current += 1;
      abortControllerBestEffort(abortRef.current);
      abortRef.current = null;
      abortControllerBestEffort(mutationAbortRef.current);
      mutationAbortRef.current = null;
      moderatingRef.current = false;
    };
  }, [secret]);

  const fetchReviews = useCallback(
    async (filter: ReviewStatusFilter) => {
      await executeAdminReviewsQueueFetch({
        filter,
        secret,
        messages: {
          unauthorizedError: copy.unauthorizedError,
          notConfiguredError: copy.notConfiguredError,
          genericError: copy.genericError,
        },
        refs: {
          requestSeqRef,
          abortRef,
          mountedRef,
          secretEpochRef,
        },
        callbacks: {
          setLoading,
          setQueueLoadError,
          setReviews,
          setNotice,
          onAuthLocked,
          onCountChange,
        },
      });
    },
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      onAuthLocked,
      onCountChange,
      secret,
    ]
  );

  useEffect(() => {
    void fetchReviews(statusFilter);
    return () => {
      abortControllerBestEffort(abortRef.current);
    };
  }, [fetchReviews, statusFilter]);

  const handleModerate = async (
    review: AdminCommunityReview,
    action: 'approve' | 'reject'
  ) => {
    const flagCategory =
      action === 'reject'
        ? Object.hasOwn(categories, review.id)
          ? categories[review.id]
          : 'seeding_fake'
        : undefined;
    await executeAdminReviewModeration({
      review,
      action,
      flagCategory,
      secret,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        notConfiguredError: copy.notConfiguredError,
        staleNotice: copy.staleNotice,
        genericError: copy.genericError,
        approvedNotice: copy.approvedNotice,
        rejectedNotice: copy.rejectedNotice,
      },
      refs: {
        moderatingRef,
        mutationAbortRef,
        mountedRef,
        secretEpochRef,
        statusFilterRef,
      },
      callbacks: {
        setBusyId,
        setNotice,
        onAuthLocked,
        refreshQueue: fetchReviews,
      },
    });
  };

  return (
    <div
      className="flex flex-col gap-[16px]"
      data-testid="review-moderation-console"
    >
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <div
          className="flex flex-wrap items-center gap-[8px]"
          role="group"
          aria-label="Review moderation status filter"
        >
          {REVIEW_STATUS_FILTERS.map((filter) => (
            <Button
              key={filter}
              type="button"
              size="sm"
              variant={statusFilter === filter ? 'primary' : 'outline'}
              disabled={busyId !== null}
              onClick={() => setStatusFilter(filter)}
              data-testid={`review-filter-${filter}`}
            >
              {copy.filterLabels[filter]}
            </Button>
          ))}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading}
          onClick={() => void fetchReviews(statusFilter)}
          data-testid="review-queue-refresh"
        >
          <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
          <span>{loading ? copy.refreshingButton : copy.refreshButton}</span>
        </Button>
      </div>

      {notice && (!queueLoadError || notice.kind !== 'error') && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-[10px] border-[1px] border-solid px-[14px] py-[10px] text-[13px] font-medium ${
            notice.kind === 'error'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : notice.kind === 'success'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : 'border-border-subtle bg-surface-subtle text-fg-secondary'
          }`}
        >
          {notice.message}
        </div>
      )}

      {loading && reviews.length === 0 ? (
        <Card>
          <CardContent className="py-[28px] text-center text-[14px] text-fg-muted">
            {copy.loadingLabel}
          </CardContent>
        </Card>
      ) : queueLoadError !== null ? (
        <Card role="alert" data-testid="review-queue-error-card">
          <CardContent className="flex flex-col items-center gap-[10px] py-[28px] text-center">
            <RouteUiIcon
              name="exclamationTriangle"
              size={22}
              aria-hidden="true"
              className="text-status-warn-fg"
            />
            <p className="m-[0px]! text-[14px] font-semibold text-fg-primary">
              {copy.loadErrorTitle}
            </p>
            <p className="m-[0px]! max-w-[460px] text-[13px] text-fg-secondary">
              {queueLoadError}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void fetchReviews(statusFilter)}
              data-testid="review-queue-retry"
            >
              <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
              <span>{copy.retryButton}</span>
            </Button>
          </CardContent>
        </Card>
      ) : reviews.length === 0 ? (
        <Card>
          <CardContent className="py-[28px] text-center text-[14px] text-fg-muted">
            {copy.emptyQueue}
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-[12px]">
          {reviews.map((review) => {
            const isBusy = busyId !== null;
            const statusBadge = review.include_in_rating
              ? { label: copy.statusApproved, variant: 'success' as const }
              : review.verdict === 'fake'
                ? {
                    label: copy.statusRejected,
                    variant: 'danger' as const,
                  }
                : { label: copy.statusPending, variant: 'secondary' as const };

            return (
              <Card
                key={review.id}
                data-testid={`review-mod-card-${review.id}`}
              >
                <CardHeader className="flex flex-col gap-[8px] pb-[10px]">
                  <div className="flex flex-wrap items-center justify-between gap-[8px]">
                    <div className="flex flex-wrap items-center gap-[10px]">
                      <span className="text-[14px] font-semibold text-fg-primary">
                        {review.author_name}
                      </span>
                      <StarRating
                        value={review.rating_exact ?? review.rating_star}
                        size="sm"
                      />
                      <Badge variant={statusBadge.variant}>
                        {statusBadge.label}
                      </Badge>
                      {review.flag_category &&
                        review.flag_category !== 'authentic' && (
                          <Badge variant="outline">
                            {review.flag_category}
                          </Badge>
                        )}
                      {review.edited_at && (
                        <Badge variant="outline">{copy.editedLabel}</Badge>
                      )}
                    </div>
                    <span className="text-[12px] text-fg-muted">
                      {copy.generationLabel} #{review.generation} -{' '}
                      {review.detector_version || review.detector}
                    </span>
                  </div>

                  {review.target_title && (
                    <div className="text-[13px] text-fg-secondary">
                      <span className="font-medium">{review.target_title}</span>
                    </div>
                  )}
                </CardHeader>

                <CardContent className="flex flex-col gap-[12px]">
                  {review.variation && (
                    <p className="m-[0px]! text-[12px] text-fg-muted">
                      Variant: {review.variation}
                    </p>
                  )}
                  {review.writer_verdict && (
                    <p className="m-[0px]! text-[13px] font-medium text-fg-primary">
                      {copy.verdictLabel}: {review.writer_verdict}
                    </p>
                  )}
                  {review.comment && (
                    <p className="m-[0px]! whitespace-pre-wrap text-[13px] text-fg-secondary">
                      {review.comment}
                    </p>
                  )}
                  {((review.writer_pros && review.writer_pros.length > 0) ||
                    (review.writer_cons && review.writer_cons.length > 0)) && (
                    <div className="flex flex-col gap-[4px] text-[12px] text-fg-secondary">
                      {review.writer_pros?.map((line, idx) => (
                        <div key={`pro-${idx}`}>+ {line}</div>
                      ))}
                      {review.writer_cons?.map((line, idx) => (
                        <div key={`con-${idx}`}>- {line}</div>
                      ))}
                    </div>
                  )}
                  {review.writer_criterion_points &&
                    Object.keys(review.writer_criterion_points).length > 0 && (
                      <div className="flex flex-col gap-[4px] text-[12px] text-fg-secondary">
                        {Object.entries(review.writer_criterion_points).map(
                          ([key, pts]) => (
                            <div key={key}>
                              <strong>{key}:</strong>{' '}
                              {[
                                ...(pts.pros ?? []).map((p) => `+ ${p}`),
                                ...(pts.cons ?? []).map((c) => `- ${c}`),
                              ].join(' | ')}
                            </div>
                          )
                        )}
                      </div>
                    )}
                  {review.reason && (
                    <p className="m-[0px]! rounded-[8px] bg-surface-subtle px-[10px] py-[6px] text-[12px] text-fg-secondary">
                      <strong>{copy.flagReasonLabel}:</strong> {review.reason}
                    </p>
                  )}

                  <div className="flex flex-col gap-[8px] sm:flex-row sm:items-center sm:justify-end">
                    <select
                      aria-label={copy.categoryLabel}
                      value={
                        Object.hasOwn(categories, review.id)
                          ? categories[review.id]
                          : 'seeding_fake'
                      }
                      onChange={(event) =>
                        setCategories((prev) => ({
                          ...prev,
                          [review.id]: event.target.value as RejectionCategory,
                        }))
                      }
                      disabled={isBusy}
                      className="h-[36px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface px-[10px] text-[13px] text-fg-primary"
                    >
                      {REJECTION_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {copy.categoryOptions[cat]}
                        </option>
                      ))}
                    </select>
                    <div className="flex items-center gap-[8px]">
                      <Button
                        type="button"
                        size="sm"
                        variant="success"
                        disabled={isBusy}
                        onClick={() => void handleModerate(review, 'approve')}
                        data-testid={`review-approve-${review.id}`}
                      >
                        <RouteUiIcon name="checkCircle" aria-hidden="true" />
                        <span>{copy.approveButton}</span>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="warning"
                        disabled={isBusy}
                        onClick={() => void handleModerate(review, 'reject')}
                        data-testid={`review-reject-${review.id}`}
                      >
                        <RouteUiIcon name="xCircle" aria-hidden="true" />
                        <span>{copy.rejectButton}</span>
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
