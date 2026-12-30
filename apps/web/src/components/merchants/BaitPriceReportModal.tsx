'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  BAIT_REPORT_REASONS,
  type BaitReportReason,
} from '@/lib/merchant-bait-signals';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  readSafeOwnProp,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';

export const MAX_BAIT_REPORT_RESPONSE_BYTES = 65_536;
export const BAIT_REPORT_PREFETCH_TIMEOUT_MS = 10_000;
export const BAIT_REPORT_SUBMIT_TIMEOUT_MS = 15_000;

const MAX_BAIT_REPORT_TIMEOUT_MS = 60_000;
const MAX_BAIT_REPORT_CONTENT_TYPE_LENGTH = 512;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.+-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_OR_TIMED_OUT = Symbol('bait_report_aborted_or_timed_out');
const TIMEOUT_ABORT_REASON = Symbol('bait_report_timeout_abort');
const ABORTED_FALLBACK_READ = Symbol('bait_report_aborted_fallback_read');

function noop(): void {}
const VALID_REPORT_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'retracted',
  'dismissed',
]);
const VALID_REPORT_REASONS: ReadonlySet<string> = new Set(BAIT_REPORT_REASONS);

export const BAIT_REPORT_ELIGIBILITY_403_CODES: ReadonlySet<string> = new Set([
  'REPORTER_NOT_ELIGIBLE',
  'ACCOUNT_ANONYMOUS',
  'ACCOUNT_UNCONFIRMED',
  'ACCOUNT_TOO_NEW',
  'ACCOUNT_INELIGIBLE',
]);

export type BaitReportStatus = 'active' | 'retracted' | 'dismissed';
export type BaitReportAction = 'report' | 'retract';

export type BaitReportFeedbackKey =
  | 'baitReportSubmittedSuccess'
  | 'baitReportRetractedSuccess'
  | 'baitReportAuthRequired'
  | 'baitReportEligibilityError'
  | 'baitReportDismissedError'
  | 'baitReportRateLimitError'
  | 'baitReportGenericError';

export interface BaitReportResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get?: (name: string) => string | null } | null;
  readonly body?: {
    cancel?: () => unknown;
    getReader?: () => unknown;
  } | null;
  readonly text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}

export interface BaitPriceReportDialogProps {
  merchantId: string;
  merchantName: string;
  productId?: string | null;
  productTitle?: string | null;
  listedPriceVnd?: number | null;
  onClose: () => void;
  /** Optional pre-loaded `baitReport` message map so lazy loaders avoid mounting a nested NextIntlClientProvider. */
  messages?: Readonly<Record<string, string>>;
}

export interface BaitPriceReportModalProps {
  merchantId: string;
  merchantName: string;
  productId?: string | null;
  productTitle?: string | null;
  listedPriceVnd?: number | null;
  triggerVariant?: 'button' | 'compact';
  initialOpen?: boolean;
}

export interface ExistingReportState {
  readonly status: BaitReportStatus;
  readonly reason: BaitReportReason;
  readonly quoted_price_vnd: number | null;
}

export type ExistingBaitReportParseResult =
  | { readonly ok: true; readonly report: ExistingReportState | null }
  | { readonly ok: false };

export type BaitReportSubmitOutcome =
  | {
      readonly kind: 'success';
      readonly messageKey:
        'baitReportSubmittedSuccess' | 'baitReportRetractedSuccess';
      readonly report: ExistingReportState | null;
    }
  | {
      readonly kind: 'auth';
      readonly messageKey: 'baitReportAuthRequired';
    }
  | {
      readonly kind: 'error';
      readonly messageKey:
        | 'baitReportDismissedError'
        | 'baitReportEligibilityError'
        | 'baitReportRateLimitError'
        | 'baitReportGenericError';
    };

function hasOwnPropSafe(source: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) return false;
  try {
    return Object.hasOwn(source, key);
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

function resolveBaitReportTimeoutMs(
  rawTimeoutMs: number | undefined,
  fallbackMs: number
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_BAIT_REPORT_TIMEOUT_MS);
  }
  return fallbackMs;
}

interface BaitReportResponseMeta {
  readonly ok: boolean;
  readonly status: number;
}

function readBaitReportResponseMeta(
  res: BaitReportResponseLike | null | undefined
): BaitReportResponseMeta | null {
  if (res === null || res === undefined || typeof res !== 'object') {
    return null;
  }
  let ok: unknown;
  let status: unknown;
  try {
    ok = res.ok;
    status = res.status;
  } catch {
    return null;
  }
  if (
    typeof ok !== 'boolean' ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    return null;
  }
  return { ok, status };
}

function isSuccessJsonStatus(meta: BaitReportResponseMeta): boolean {
  return (
    meta.ok &&
    meta.status >= 200 &&
    meta.status <= 299 &&
    meta.status !== 204 &&
    meta.status !== 205
  );
}

/**
 * Validates that a fetch response declares a strict JSON media type while
 * rejecting overlong, comma-joined, control-char, lone-surrogate, or throwing
 * `Content-Type` headers.
 */
export function isJsonContentType(
  res: BaitReportResponseLike | null | undefined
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
  if (typeof raw !== 'string') return false;
  if (
    raw.length === 0 ||
    raw.length > MAX_BAIT_REPORT_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return STRICT_JSON_MEDIA_TYPE_RE.test(mime);
}

function isBoundedContentLengthAllowed(
  res: BaitReportResponseLike,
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
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

async function raceFallbackJsonRead(
  res: BaitReportResponseLike,
  jsonFn: (this: unknown) => Promise<unknown>,
  signal?: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: true };
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_FALLBACK_READ> | null = signal
    ? new Promise<typeof ABORTED_FALLBACK_READ>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          resolve(ABORTED_FALLBACK_READ);
          return;
        }
        onAbort = () => {
          resolve(ABORTED_FALLBACK_READ);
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
    if (raced === ABORTED_FALLBACK_READ || isSignalAbortedSafe(signal)) {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: true };
    }
    return { ok: true, value: raced };
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: isSignalAbortedSafe(signal) };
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

async function readBaitReportJsonBody(
  res: BaitReportResponseLike,
  signal?: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: true };
  }
  if (!isBoundedContentLengthAllowed(res, MAX_BAIT_REPORT_RESPONSE_BYTES)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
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
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: false };
    }
    hasStreamBody = !bodyIsNullish && typeof rawGetReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  let hasTextMethod = false;
  try {
    hasTextMethod = typeof res.text === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  if (hasStreamBody || hasTextMethod) {
    const bounded = await readBoundedJsonResponse(
      res as unknown as Response,
      MAX_BAIT_REPORT_RESPONSE_BYTES,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: bounded.aborted };
    }
    return { ok: true, value: bounded.value };
  }

  let jsonFn: unknown;
  try {
    jsonFn = res.json;
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  return raceFallbackJsonRead(
    res,
    jsonFn as (this: unknown) => Promise<unknown>,
    signal
  );
}

interface BaitReportTimeoutGuard {
  readonly fetchSignal: AbortSignal;
  readonly bodySignal: AbortSignal;
  readonly racePromise: Promise<typeof ABORTED_OR_TIMED_OUT>;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
}

function createBaitReportTimeoutGuard(options: {
  readonly externalSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly defaultTimeoutMs: number;
}): BaitReportTimeoutGuard {
  const resolvedTimeoutMs = resolveBaitReportTimeoutMs(
    options.timeoutMs,
    options.defaultTimeoutMs
  );
  const useExternalSignalForFetch =
    options.externalSignal !== undefined && options.timeoutMs === undefined;

  const linkedController = new AbortController();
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
    fetchSignal: useExternalSignalForFetch
      ? options.externalSignal!
      : linkedController.signal,
    bodySignal: linkedController.signal,
    racePromise,
    didTimeout: () => timedOut,
    cleanup,
  };
}

function parseExistingReportRecord(raw: unknown): ExistingReportState | null {
  if (!isPlainRecord(raw)) return null;
  const status = readSafeOwnProp(raw, 'status');
  const reason = readSafeOwnProp(raw, 'reason');
  if (
    typeof status !== 'string' ||
    !VALID_REPORT_STATUSES.has(status) ||
    typeof reason !== 'string' ||
    !VALID_REPORT_REASONS.has(reason)
  ) {
    return null;
  }
  const rawQuoted = readSafeOwnProp(raw, 'quoted_price_vnd');
  const quoted =
    typeof rawQuoted === 'number' && Number.isFinite(rawQuoted) && rawQuoted > 0
      ? rawQuoted
      : null;
  return {
    status: status as BaitReportStatus,
    reason: reason as BaitReportReason,
    quoted_price_vnd: quoted,
  };
}

/**
 * Strictly validates a parsed JSON payload from
 * `GET /api/v1/rate/merchants/[id]/bait-report`.
 */
export function parseExistingBaitReportPayload(
  raw: unknown
): ExistingBaitReportParseResult {
  if (!isPlainRecord(raw)) return { ok: false };
  if (readSafeOwnProp(raw, 'ok') !== true) return { ok: false };
  const data = readSafeOwnProp(raw, 'data');
  if (!isPlainRecord(data)) return { ok: false };
  if (!hasOwnPropSafe(data, 'report')) return { ok: false };
  const rawReport = readSafeOwnProp(data, 'report');
  if (rawReport === null) {
    return { ok: true, report: null };
  }
  const parsedReport = parseExistingReportRecord(rawReport);
  if (!parsedReport) return { ok: false };
  return { ok: true, report: parsedReport };
}

/**
 * Validates a `GET /api/v1/rate/merchants/[id]/bait-report` fetch response,
 * rejecting non-ok, non-2xx, HTTP 204/205, non-JSON, oversized, aborted, and
 * malformed envelopes while canceling unread response bodies.
 */
export async function parseExistingBaitReportResponse(
  res: BaitReportResponseLike,
  signal?: AbortSignal
): Promise<ExistingBaitReportParseResult> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false };
  }
  const meta = readBaitReportResponseMeta(res);
  if (!meta || !isSuccessJsonStatus(meta) || !isJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return { ok: false };
  }
  const readResult = await readBaitReportJsonBody(res, signal);
  if (!readResult.ok || isSignalAbortedSafe(signal)) {
    return { ok: false };
  }
  return parseExistingBaitReportPayload(readResult.value);
}

/**
 * Pure mapper for `POST /api/v1/rate/merchants/[id]/bait-report` outcomes.
 * Allowlists 403 error codes and fails closed on 204/205, non-2xx, or
 * malformed 2xx envelopes without mutating state.
 */
export function mapBaitReportSubmitOutcome(
  status: number,
  ok: boolean,
  action: BaitReportAction,
  payload: unknown
): BaitReportSubmitOutcome {
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    typeof ok !== 'boolean'
  ) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (status === 401 && !ok) {
    return { kind: 'auth', messageKey: 'baitReportAuthRequired' };
  }
  if (status === 403 && !ok) {
    const rawCode = readSafeOwnProp(payload, 'code');
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (code === 'REPORT_DISMISSED') {
      return { kind: 'error', messageKey: 'baitReportDismissedError' };
    }
    if (BAIT_REPORT_ELIGIBILITY_403_CODES.has(code)) {
      return { kind: 'error', messageKey: 'baitReportEligibilityError' };
    }
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (status === 429 && !ok) {
    return { kind: 'error', messageKey: 'baitReportRateLimitError' };
  }
  if (!ok || status < 200 || status > 299 || status === 204 || status === 205) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  if (!isPlainRecord(payload) || readSafeOwnProp(payload, 'ok') !== true) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data)) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  const hasStatus = hasOwnPropSafe(data, 'status');
  const rawStatus = hasStatus ? readSafeOwnProp(data, 'status') : undefined;
  const hasReport = hasOwnPropSafe(data, 'report');
  const rawReport = hasReport ? readSafeOwnProp(data, 'report') : undefined;

  if (action === 'retract') {
    if (rawStatus !== 'retracted') {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    if (rawReport === undefined || rawReport === null) {
      return {
        kind: 'success',
        messageKey: 'baitReportRetractedSuccess',
        report: null,
      };
    }
    const parsedReport = parseExistingReportRecord(rawReport);
    if (!parsedReport || parsedReport.status !== 'retracted') {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    return {
      kind: 'success',
      messageKey: 'baitReportRetractedSuccess',
      report: parsedReport,
    };
  }

  if (rawStatus !== undefined && rawStatus !== 'active') {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  if (rawReport !== undefined && rawReport !== null) {
    const parsedReport = parseExistingReportRecord(rawReport);
    if (!parsedReport || parsedReport.status !== 'active') {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    return {
      kind: 'success',
      messageKey: 'baitReportSubmittedSuccess',
      report: parsedReport,
    };
  }

  if (rawStatus === 'active') {
    return {
      kind: 'success',
      messageKey: 'baitReportSubmittedSuccess',
      report: null,
    };
  }

  return { kind: 'error', messageKey: 'baitReportGenericError' };
}

/**
 * Resolves a `POST /api/v1/rate/merchants/[id]/bait-report` response while
 * enforcing bounded JSON reads and canceling unread bodies for 401, 429,
 * 204/205, non-2xx, non-403 errors, non-JSON, oversized, aborted, and
 * malformed JSON responses.
 */
export async function resolveBaitReportSubmitResponse(
  res: BaitReportResponseLike,
  action: BaitReportAction,
  signal?: AbortSignal
): Promise<BaitReportSubmitOutcome> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  const meta = readBaitReportResponseMeta(res);
  if (!meta) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (meta.status === 401 && !meta.ok) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', messageKey: 'baitReportAuthRequired' };
  }
  if (meta.status === 429 && !meta.ok) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportRateLimitError' };
  }
  const isAllowed403 = meta.status === 403 && !meta.ok;
  if (!isAllowed403 && !isSuccessJsonStatus(meta)) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (!isJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return mapBaitReportSubmitOutcome(meta.status, meta.ok, action, null);
  }
  const readResult = await readBaitReportJsonBody(res, signal);
  const raw = readResult.ok ? readResult.value : null;
  return mapBaitReportSubmitOutcome(meta.status, meta.ok, action, raw);
}

/**
 * Executes the initial `GET /api/v1/rate/merchants/[id]/bait-report` pre-fetch
 * with `cache: 'no-store'`, `credentials: 'include'`, `redirect: 'error'`,
 * `AbortSignal`, bounded timeout, and stale/aborted unread body cleanup.
 */
export async function executeBaitReportPrefetch(options: {
  readonly merchantId: string;
  readonly productId?: string | null;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<ExistingBaitReportParseResult | null> {
  const fetchFn = options.fetchImpl ?? fetch;
  const isExternallyStale = (): boolean => {
    if (isSignalAbortedSafe(options.signal)) return true;
    if (!options.isStale) return false;
    try {
      return Boolean(options.isStale());
    } catch {
      return true;
    }
  };

  if (isExternallyStale()) return null;

  const guard = createBaitReportTimeoutGuard({
    externalSignal: options.signal,
    timeoutMs: options.timeoutMs,
    defaultTimeoutMs: BAIT_REPORT_PREFETCH_TIMEOUT_MS,
  });

  const query = options.productId
    ? `?productId=${encodeURIComponent(options.productId)}`
    : '';
  try {
    let responseHandled = false;
    let raceEnded = false;

    const fetchPromise = Promise.resolve(
      fetchFn(
        `/api/v1/rate/merchants/${encodeURIComponent(options.merchantId)}/bait-report${query}`,
        {
          method: 'GET',
          cache: 'no-store',
          credentials: 'include',
          redirect: 'error',
          signal: guard.fetchSignal,
        }
      )
    );
    fetchPromise.then((lateRes) => {
      if (!responseHandled && raceEnded) {
        responseHandled = true;
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      return null;
    }

    responseHandled = true;
    const res = raced;
    if (isExternallyStale() || guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      return null;
    }
    const parsed = await parseExistingBaitReportResponse(res, guard.bodySignal);
    if (isExternallyStale() || guard.didTimeout()) return null;
    return parsed;
  } catch {
    return null;
  } finally {
    guard.cleanup();
  }
}

/**
 * Executes `POST /api/v1/rate/merchants/[id]/bait-report` with
 * `cache: 'no-store'`, `credentials: 'include'`, `redirect: 'error'`,
 * `AbortSignal`, bounded timeout, and stale/aborted unread body cleanup.
 * Distinguishes timeout aborts (returns `baitReportGenericError`) from
 * external unmount/target-change aborts (returns `null`).
 */
export async function executeBaitReportSubmit(options: {
  readonly merchantId: string;
  readonly action: BaitReportAction;
  readonly body: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<BaitReportSubmitOutcome | null> {
  const fetchFn = options.fetchImpl ?? fetch;
  const isExternallyStale = (): boolean => {
    if (isSignalAbortedSafe(options.signal)) return true;
    if (!options.isStale) return false;
    try {
      return Boolean(options.isStale());
    } catch {
      return true;
    }
  };

  if (isExternallyStale()) return null;

  const guard = createBaitReportTimeoutGuard({
    externalSignal: options.signal,
    timeoutMs: options.timeoutMs,
    defaultTimeoutMs: BAIT_REPORT_SUBMIT_TIMEOUT_MS,
  });

  try {
    let responseHandled = false;
    let raceEnded = false;

    const fetchPromise = Promise.resolve(
      fetchFn(
        `/api/v1/rate/merchants/${encodeURIComponent(options.merchantId)}/bait-report`,
        {
          method: 'POST',
          cache: 'no-store',
          credentials: 'include',
          redirect: 'error',
          signal: guard.fetchSignal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options.body),
        }
      )
    );
    fetchPromise.then((lateRes) => {
      if (!responseHandled && raceEnded) {
        responseHandled = true;
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (isExternallyStale()) return null;
      if (guard.didTimeout()) {
        return { kind: 'error', messageKey: 'baitReportGenericError' };
      }
      return null;
    }

    responseHandled = true;
    const res = raced;
    if (isExternallyStale()) {
      cancelUnreadResponseBody(res);
      return null;
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    const outcome = await resolveBaitReportSubmitResponse(
      res,
      options.action,
      guard.bodySignal
    );
    if (isExternallyStale()) return null;
    if (guard.didTimeout()) {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    return outcome;
  } catch {
    if (isExternallyStale()) return null;
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  } finally {
    guard.cleanup();
  }
}

export interface BaitReportRequestRefs {
  readonly mountedRef: { current: boolean };
  readonly prefetchAbortRef: { current: AbortController | null };
  readonly submitAbortRef: { current: AbortController | null };
  readonly submittingRef: { current: boolean };
  readonly prefetchResolvedRef: { current: boolean };
  readonly targetSeqRef: { current: number };
  readonly requestSeqRef: { current: number };
}

export interface BaitReportPrefetchHandle {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

/**
 * Pure decision helper for restarting an aborted or unresolved bait-report
 * prefetch after a non-success submit outcome on the same mounted target.
 */
export function shouldRestartBaitReportPrefetch(options: {
  readonly outcome: BaitReportSubmitOutcome | null;
  readonly prefetchWasUnresolved: boolean;
  readonly prefetchResolved: boolean;
  readonly isStale: boolean;
}): boolean {
  if (options.isStale) return false;
  if (!options.outcome || options.outcome.kind === 'success') return false;
  return options.prefetchWasUnresolved && !options.prefetchResolved;
}

/**
 * Applies a validated GET prefetch report to modal state. When `hydrateForm`
 * is false (post-error recovery), only `existing` is updated so user-edited
 * form inputs and visible submit feedback remain untouched.
 */
export function applyBaitReportPrefetchResult(
  report: ExistingReportState | null,
  options: {
    readonly hydrateForm: boolean;
    readonly setExisting: (next: ExistingReportState | null) => void;
    readonly setReason: (next: BaitReportReason) => void;
    readonly setQuotedPriceInput: (next: string) => void;
  }
): void {
  if (!report) {
    options.setExisting(null);
    return;
  }
  options.setExisting(report);
  if (!options.hydrateForm) {
    return;
  }
  options.setReason(report.reason);
  if (report.quoted_price_vnd !== null) {
    options.setQuotedPriceInput(String(report.quoted_price_vnd));
  }
}

/**
 * Starts a target-scoped GET bait-report prefetch under a fresh AbortController
 * and request sequence, marking `prefetchResolvedRef` true only on a non-stale
 * `result.ok === true` response.
 */
export function startBaitReportPrefetch(options: {
  readonly refs: BaitReportRequestRefs;
  readonly merchantId: string;
  readonly productId: string | null;
  readonly targetSeq: number;
  readonly hydrateForm: boolean;
  readonly setExisting: (next: ExistingReportState | null) => void;
  readonly setReason: (next: BaitReportReason) => void;
  readonly setQuotedPriceInput: (next: string) => void;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): BaitReportPrefetchHandle {
  const { refs } = options;

  abortControllerBestEffort(refs.prefetchAbortRef.current);
  const controller = new AbortController();
  refs.prefetchAbortRef.current = controller;

  refs.requestSeqRef.current += 1;
  const requestSeq = refs.requestSeqRef.current;

  const isStale = () =>
    !refs.mountedRef.current ||
    isSignalAbortedSafe(controller.signal) ||
    refs.targetSeqRef.current !== options.targetSeq ||
    refs.requestSeqRef.current !== requestSeq;

  const promise = executeBaitReportPrefetch({
    merchantId: options.merchantId,
    productId: options.productId,
    signal: controller.signal,
    isStale,
    timeoutMs: options.timeoutMs ?? BAIT_REPORT_PREFETCH_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
  }).then((result) => {
    if (refs.prefetchAbortRef.current === controller) {
      refs.prefetchAbortRef.current = null;
    }
    if (!result || !result.ok || isStale()) return;
    refs.prefetchResolvedRef.current = true;
    applyBaitReportPrefetchResult(result.report, {
      hydrateForm: options.hydrateForm,
      setExisting: options.setExisting,
      setReason: options.setReason,
      setQuotedPriceInput: options.setQuotedPriceInput,
    });
  });

  return { controller, promise };
}

/**
 * Runs a guarded bait-report submit/retract lifecycle. If an unresolved
 * prefetch was aborted (or prefetch has not succeeded for this target) and the
 * submit ends with a non-success outcome on the same mounted target, releases
 * the submit lock first and restarts prefetch in existing-only mode.
 */
export async function runBaitReportSubmit(options: {
  readonly refs: BaitReportRequestRefs;
  readonly merchantId: string;
  readonly productId: string | null;
  readonly listedPriceVnd: number | null;
  readonly action: BaitReportAction;
  readonly reason: BaitReportReason;
  readonly quotedPriceInput: string;
  readonly note: string;
  readonly t: (key: string) => string;
  readonly setSubmitting: (next: boolean) => void;
  readonly setFeedback: (
    next: { kind: 'success' | 'error' | 'auth'; message: string } | null
  ) => void;
  readonly setExisting: (
    next:
      | ExistingReportState
      | null
      | ((prev: ExistingReportState | null) => ExistingReportState | null)
  ) => void;
  readonly setReason: (next: BaitReportReason) => void;
  readonly setQuotedPriceInput: (next: string) => void;
  readonly timeoutMs?: number;
  readonly prefetchTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly restartedPrefetch: BaitReportPrefetchHandle | null }> {
  const { refs } = options;
  if (refs.submittingRef.current || !refs.mountedRef.current) {
    return { restartedPrefetch: null };
  }
  refs.submittingRef.current = true;
  options.setSubmitting(true);
  options.setFeedback(null);

  const prefetchWasUnresolved = !refs.prefetchResolvedRef.current;

  abortControllerBestEffort(refs.prefetchAbortRef.current);
  refs.prefetchAbortRef.current = null;

  abortControllerBestEffort(refs.submitAbortRef.current);
  const controller = new AbortController();
  refs.submitAbortRef.current = controller;

  refs.requestSeqRef.current += 1;
  const submitTargetSeq = refs.targetSeqRef.current;
  const submitRequestSeq = refs.requestSeqRef.current;

  const isStale = () =>
    !refs.mountedRef.current ||
    isSignalAbortedSafe(controller.signal) ||
    refs.targetSeqRef.current !== submitTargetSeq ||
    refs.requestSeqRef.current !== submitRequestSeq;

  let outcome: BaitReportSubmitOutcome | null = null;
  let outcomeApplied = false;

  try {
    const digitsOnly = options.quotedPriceInput.replace(/[^\d]/g, '');
    const parsedQuoted =
      options.action === 'report' &&
      options.reason === 'quoted_higher_price' &&
      digitsOnly.length > 0
        ? Number.parseInt(digitsOnly, 10)
        : null;
    const normalizedQuoted =
      parsedQuoted !== null && Number.isFinite(parsedQuoted) && parsedQuoted > 0
        ? parsedQuoted
        : null;

    const body: Record<string, unknown> = {
      action: options.action,
      productId: options.productId,
    };
    if (options.action === 'report') {
      body.reason = options.reason;
      if (
        typeof options.listedPriceVnd === 'number' &&
        Number.isFinite(options.listedPriceVnd) &&
        options.listedPriceVnd > 0
      ) {
        body.listedPriceVnd = Math.round(options.listedPriceVnd);
      }
      if (normalizedQuoted !== null) {
        body.quotedPriceVnd = normalizedQuoted;
      }
      const trimmedNote = options.note.trim();
      if (trimmedNote.length > 0) {
        body.note = trimmedNote;
      }
    }

    outcome = await executeBaitReportSubmit({
      merchantId: options.merchantId,
      action: options.action,
      body,
      signal: controller.signal,
      isStale,
      timeoutMs: options.timeoutMs ?? BAIT_REPORT_SUBMIT_TIMEOUT_MS,
      fetchImpl: options.fetchImpl,
    });

    if (!outcome || isStale()) {
      return { restartedPrefetch: null };
    }
    outcomeApplied = true;

    if (outcome.kind === 'success') {
      if (options.action === 'retract') {
        const resolvedReport = outcome.report;
        options.setExisting((prev) =>
          resolvedReport
            ? resolvedReport
            : prev
              ? { ...prev, status: 'retracted' }
              : null
        );
      } else {
        options.setExisting(
          outcome.report ?? {
            status: 'active',
            reason: options.reason,
            quoted_price_vnd: normalizedQuoted,
          }
        );
      }
    }

    options.setFeedback({
      kind: outcome.kind,
      message: options.t(outcome.messageKey),
    });
  } finally {
    if (refs.submitAbortRef.current === controller) {
      refs.submitAbortRef.current = null;
      refs.submittingRef.current = false;
      if (refs.mountedRef.current) {
        options.setSubmitting(false);
      }
    }
  }

  if (
    outcomeApplied &&
    shouldRestartBaitReportPrefetch({
      outcome,
      prefetchWasUnresolved,
      prefetchResolved: refs.prefetchResolvedRef.current,
      isStale: isStale(),
    })
  ) {
    const restartedPrefetch = startBaitReportPrefetch({
      refs,
      merchantId: options.merchantId,
      productId: options.productId,
      targetSeq: submitTargetSeq,
      hydrateForm: false,
      setExisting: options.setExisting,
      setReason: options.setReason,
      setQuotedPriceInput: options.setQuotedPriceInput,
      timeoutMs: options.prefetchTimeoutMs,
      fetchImpl: options.fetchImpl,
    });
    return { restartedPrefetch };
  }

  return { restartedPrefetch: null };
}

function BaitPriceReportDialogCore({
  merchantId,
  merchantName,
  productId = null,
  productTitle = null,
  listedPriceVnd = null,
  onClose,
  t,
}: Omit<BaitPriceReportDialogProps, 'messages'> & {
  readonly t: (key: string) => string;
}) {
  const dialogId = useId();
  const [reason, setReason] = useState<BaitReportReason>(
    'messaged_out_of_stock'
  );
  const [quotedPriceInput, setQuotedPriceInput] = useState('');
  const [note, setNote] = useState('');
  const [existing, setExisting] = useState<ExistingReportState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const submitAbortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);
  const prefetchResolvedRef = useRef(false);
  const targetSeqRef = useRef(0);
  const requestSeqRef = useRef(0);
  const prevTargetKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    closeButtonRef.current?.focus();

    const targetKey = `${merchantId}\0${productId ?? ''}`;
    const targetChanged =
      prevTargetKeyRef.current !== null &&
      prevTargetKeyRef.current !== targetKey;
    prevTargetKeyRef.current = targetKey;

    targetSeqRef.current += 1;
    const targetSeq = targetSeqRef.current;
    prefetchResolvedRef.current = false;

    if (targetChanged) {
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      submittingRef.current = false;
      setExisting(null);
      setFeedback(null);
      setSubmitting(false);
      setReason('messaged_out_of_stock');
      setQuotedPriceInput('');
      setNote('');
    }

    const { controller } = startBaitReportPrefetch({
      refs: {
        mountedRef,
        prefetchAbortRef,
        submitAbortRef,
        submittingRef,
        prefetchResolvedRef,
        targetSeqRef,
        requestSeqRef,
      },
      merchantId,
      productId,
      targetSeq,
      hydrateForm: true,
      setExisting,
      setReason,
      setQuotedPriceInput,
    });

    return () => {
      controller.abort();
      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;
    };
  }, [merchantId, productId]);

  const handleSubmit = useCallback(
    async (action: BaitReportAction) => {
      await runBaitReportSubmit({
        refs: {
          mountedRef,
          prefetchAbortRef,
          submitAbortRef,
          submittingRef,
          prefetchResolvedRef,
          targetSeqRef,
          requestSeqRef,
        },
        merchantId,
        productId,
        listedPriceVnd,
        action,
        reason,
        quotedPriceInput,
        note,
        t,
        setSubmitting,
        setFeedback,
        setExisting,
        setReason,
        setQuotedPriceInput,
      });
    },
    [merchantId, productId, listedPriceVnd, reason, quotedPriceInput, note, t]
  );

  const reasonLabel = (r: BaitReportReason): string => {
    if (r === 'messaged_out_of_stock') return t('baitReportReasonOos');
    if (r === 'quoted_higher_price') return t('baitReportReasonHigherPrice');
    return t('baitReportReasonSwitchModel');
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      data-testid="bait-report-modal"
      className="w-[min(460px,calc(100vw-2rem))]"
    >
      <DialogHeader className="flex-row items-start justify-between gap-[12px]">
        <div>
          <DialogTitle className="text-[16px]">
            {t('baitReportModalTitle')}
          </DialogTitle>
          <DialogDescription className="mt-[4px] text-[13px]">
            {merchantName}
            {productTitle ? ` - ${productTitle}` : ''}
          </DialogDescription>
        </div>
        <DialogClose
          ref={closeButtonRef}
          aria-label={t('baitReportClose')}
          className="h-auto w-auto rounded-[6px] border-[1px] border-solid border-border-default px-[8px] py-[4px] text-[12px]"
        >
          ✕
        </DialogClose>
      </DialogHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
        {existing?.status === 'active' && (
          <div className="mb-[12px] rounded-[8px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[10px] py-[8px] text-[12px] text-fg-primary">
            {t('baitReportAlreadyActive')}
          </div>
        )}

        {existing?.status === 'dismissed' && (
          <div className="mb-[12px] rounded-[8px] border-[1px] border-solid border-status-danger-fg/40 bg-status-danger-bg px-[10px] py-[8px] text-[12px] text-fg-primary">
            {t('baitReportDismissedError')}
          </div>
        )}

        <fieldset className="mb-[12px] border-0 p-0">
          <legend className="mb-[8px] text-[13px] font-semibold text-fg-primary">
            {t('baitReportSelectReason')}
          </legend>
          <div className="flex flex-col gap-[8px]">
            {BAIT_REPORT_REASONS.map((item) => (
              <label
                key={item}
                className="flex cursor-pointer items-start gap-[8px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              >
                <input
                  type="radio"
                  name={`${dialogId}-reason`}
                  value={item}
                  checked={reason === item}
                  onChange={() => setReason(item)}
                  className="mt-[3px]"
                />
                <span>{reasonLabel(item)}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {reason === 'quoted_higher_price' && (
          <div className="mb-[12px]">
            <label
              htmlFor={`${dialogId}-quoted`}
              className="mb-[4px] block text-[12px] font-medium text-fg-secondary"
            >
              {t('baitReportQuotedPriceLabel')}
            </label>
            <input
              id={`${dialogId}-quoted`}
              type="text"
              inputMode="numeric"
              placeholder={t('baitReportQuotedPricePlaceholder')}
              value={quotedPriceInput}
              onChange={(e) => setQuotedPriceInput(e.target.value)}
              className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-base px-[10px] py-[8px] text-[13px] text-fg-primary"
            />
          </div>
        )}

        <div className="mb-[12px]">
          <label
            htmlFor={`${dialogId}-note`}
            className="mb-[4px] block text-[12px] font-medium text-fg-secondary"
          >
            {t('baitReportNoteLabel')}
          </label>
          <textarea
            id={`${dialogId}-note`}
            rows={2}
            maxLength={280}
            placeholder={t('baitReportNotePlaceholder')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-base px-[10px] py-[8px] text-[13px] text-fg-primary"
          />
        </div>

        <p className="m-[0px]! text-[13px]! leading-[1.45]! text-fg-muted!">
          {t('baitReportAntiAbuseHint')}
        </p>

        {feedback && (
          <div
            role="status"
            data-testid="bait-report-feedback"
            className={
              feedback.kind === 'success'
                ? 'mt-[12px] rounded-[8px] border-[1px] border-solid border-status-ok-fg/40 bg-status-ok-bg px-[10px] py-[8px] text-[12px] text-fg-primary'
                : 'mt-[12px] rounded-[8px] border-[1px] border-solid border-status-danger-fg/40 bg-status-danger-bg px-[10px] py-[8px] text-[12px] text-fg-primary'
            }
          >
            <span>{feedback.message}</span>
            {feedback.kind === 'auth' && (
              <div className="mt-[6px]">
                <IntentLink
                  href={`/login?callbackUrl=${encodeURIComponent(
                    typeof window !== 'undefined'
                      ? `${window.location.pathname}${window.location.search}`
                      : `/merchants/${merchantId}`
                  )}`}
                  className="font-semibold text-accent-primary underline"
                >
                  {t('baitReportSignInCta')}
                </IntentLink>
              </div>
            )}
          </div>
        )}
      </div>

      <DialogFooter>
        {existing?.status === 'active' && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => void handleSubmit('retract')}
          >
            {t('baitReportRetractButton')}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting}
          onClick={onClose}
        >
          {t('baitReportClose')}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={submitting || existing?.status === 'dismissed'}
          data-testid="bait-report-submit-btn"
          onClick={() => void handleSubmit('report')}
        >
          {submitting ? t('baitReportSubmitting') : t('baitReportSubmit')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function BaitPriceReportDialogWithIntl(
  props: Omit<BaitPriceReportDialogProps, 'messages'>
) {
  const t = useTranslations('baitReport');
  const translate = useCallback((key: string) => t(key), [t]);
  return <BaitPriceReportDialogCore {...props} t={translate} />;
}

export function BaitPriceReportDialog({
  messages,
  ...rest
}: BaitPriceReportDialogProps) {
  const translateFromMap = useCallback(
    (key: string) =>
      messages && Object.hasOwn(messages, key) ? (messages[key] ?? key) : key,
    [messages]
  );
  if (messages) {
    return <BaitPriceReportDialogCore {...rest} t={translateFromMap} />;
  }
  return <BaitPriceReportDialogWithIntl {...rest} />;
}

export function BaitPriceReportModal({
  merchantId,
  merchantName,
  productId = null,
  productTitle = null,
  listedPriceVnd = null,
  triggerVariant = 'button',
  initialOpen = false,
}: BaitPriceReportModalProps) {
  const t = useTranslations('baitReport');
  const [open, setOpen] = useState(initialOpen);
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (initialOpen) setOpen(true);
  }, [initialOpen]);

  const handleClose = useCallback(() => {
    setOpen(false);
    queueMicrotask(() => {
      triggerButtonRef.current?.focus();
    });
  }, []);

  return (
    <>
      <button
        ref={triggerButtonRef}
        type="button"
        onClick={() => setOpen(true)}
        data-testid={
          triggerVariant === 'compact'
            ? 'offer-report-bait-btn'
            : 'merchant-report-bait-btn'
        }
        className={
          triggerVariant === 'compact'
            ? 'inline-flex cursor-pointer items-center gap-[4px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-transparent px-[8px] py-[4px] text-[12px] font-medium text-fg-secondary transition-colors hover:border-status-warn-fg/50 hover:text-status-warn-fg'
            : 'inline-flex cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-warn-fg/40 bg-status-warn-bg px-[10px] py-[6px] text-[12px] font-semibold text-status-warn-fg transition-colors hover:border-status-warn-fg'
        }
      >
        {triggerVariant === 'compact'
          ? t('baitReportCompactButton')
          : t('baitReportButton')}
      </button>

      {open && (
        <BaitPriceReportDialog
          merchantId={merchantId}
          merchantName={merchantName}
          productId={productId}
          productTitle={productTitle}
          listedPriceVnd={listedPriceVnd}
          onClose={handleClose}
        />
      )}
    </>
  );
}

/**
 * Client wrapper for `/merchants/[id]` `#mer-reviews` that reads `?report_bait=1`
 * from `window.location.search` on mount (preserving static/ISR rendering).
 */
export function MerchantBaitReportTrigger({
  merchantId,
  merchantName,
}: {
  merchantId: string;
  merchantName: string;
}) {
  const [deepLink, setDeepLink] = useState<{
    open: boolean;
    productId: string | null;
    listedPriceVnd: number | null;
  }>({ open: false, productId: null, listedPriceVnd: null });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('report_bait') !== '1') return;
    const rawProduct = params.get('product')?.trim() || '';
    const productId = UUID_REGEX.test(rawProduct) ? rawProduct : null;
    const rawPrice = params.get('price')?.trim() || '';
    const parsedPrice = /^\d{1,11}$/.test(rawPrice)
      ? Number.parseInt(rawPrice, 10)
      : null;
    setDeepLink({
      open: true,
      productId,
      listedPriceVnd:
        parsedPrice && parsedPrice > 0 && parsedPrice <= 10_000_000_000
          ? parsedPrice
          : null,
    });
  }, []);

  return (
    <BaitPriceReportModal
      merchantId={merchantId}
      merchantName={merchantName}
      productId={deepLink.productId}
      listedPriceVnd={deepLink.listedPriceVnd}
      triggerVariant="button"
      initialOpen={deepLink.open}
    />
  );
}
