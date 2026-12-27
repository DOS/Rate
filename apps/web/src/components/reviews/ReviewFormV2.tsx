'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  REVIEW_CRITERION_POINTS_MAX,
  REVIEW_POINTS_MAX,
  REVIEW_VERDICT_MAX,
  getRatingCriteria,
  getRatingCriterionLabel,
  type RatingCriterion,
} from '@repo/shared-data/rules';
import type { ReviewItem } from '@/lib/rate-domain';
import { jsonWriteHeaders } from '@/lib/auth/access-token';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { buildReviewSignInHref, submitErrorKey } from '@/lib/review-display';
import { formatDecimal } from '@/lib/locale-format';
import {
  REVIEW_FORM_VERSION,
  REVIEW_V2_DRAFT_PREFIX,
  emptyReviewV2Draft,
  parseReviewV2Draft,
  reviewV2Errors,
  reviewV2InputFromDraft,
  reviewV2Star,
  splitEditCriteria,
  type EditCriteriaSplit,
  type ReviewV2Draft,
  type ReviewV2Error,
  type ReviewV2MessageKey,
} from '@/lib/review-form-v2';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  stripLoneSurrogates,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';

export interface ReviewFormV2Props {
  masterProductId?: string;
  productName: string;
  /** The category row the v2 RPC rates against (never guessed). */
  categorySlug?: string;
  defaultAuthorName: string;
  onStored: (review: ReviewItem) => void;
  /** When set, edits an existing community review via PATCH instead of creating one. */
  editingReview?: ReviewItem;
  onCancel?: () => void;
}

const MESSAGE_KEYS = new Set<ReviewV2MessageKey>([
  'v2ErrCriterion',
  'v2ErrRequired',
  'v2ErrSkipped',
  'v2ErrVerdict',
  'v2ErrCount',
  'v2ErrLength',
  'v2ErrNoContent',
  'v2ErrEvasive',
  'v2ErrDuplicate',
  'v2ErrBoth',
  'v2ErrRejected',
]);

const MULTI_LINE_CTRL_RE = /(?![\t\n\r])\p{Cc}/gu;

/** Strips lone UTF-16 surrogates and control chars (keeping \t, \n, \r in multiline text). */
export function sanitizeReviewText(value: unknown, multiline = false): string {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value).replace(
    multiline ? MULTI_LINE_CTRL_RE : CONTROL_CHARS_RE,
    ''
  );
}

/** Validates a finite 5-star rating in [1, 5]; rejects -0, NaN, Infinity, <=0, and >5. */
export function normalizeStar5(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const v = normalizeZero(value);
  return v >= 1 && v <= 5 ? v : null;
}

/** Clamps any input to a valid half-star step in [1, 5] for keyboard radio navigation. */
export function clampHalfStar5(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  const v = normalizeZero(value);
  const snapped = Math.max(1, Math.min(5, Math.round(v * 2) / 2));
  return Object.is(snapped, -0) ? 1 : snapped;
}

export function isSafeCriterionKey(key: unknown): key is string {
  return (
    typeof key === 'string' && key.length > 0 && !UNSAFE_OBJECT_KEYS.has(key)
  );
}

/** Prototype-pollution-safe lookup for a criterion star rating. */
export function readCriterionRating(
  ratings: Readonly<Record<string, unknown>> | null | undefined,
  key: string
): { present: boolean; value: number | null } {
  if (!isPlainRecord(ratings) || !isSafeCriterionKey(key)) {
    return { present: false, value: null };
  }
  try {
    if (!Object.hasOwn(ratings, key)) return { present: false, value: null };
    return { present: true, value: normalizeStar5(ratings[key]) };
  } catch {
    return { present: false, value: null };
  }
}

/** Prototype-pollution-safe lookup for per-criterion pros/cons arrays. */
export function readCriterionPoints(
  points:
    | Readonly<Record<string, { pros: string[]; cons: string[] }>>
    | null
    | undefined,
  key: string
): { pros: string[]; cons: string[] } {
  if (!isSafeCriterionKey(key)) return { pros: [], cons: [] };
  const entry = readSafeOwnProp(points, key);
  if (!isPlainRecord(entry)) return { pros: [], cons: [] };
  const pros = readSafeOwnProp(entry, 'pros');
  const cons = readSafeOwnProp(entry, 'cons');
  return {
    pros: safeIsArray(pros) ? (pros as string[]) : [],
    cons: safeIsArray(cons) ? (cons as string[]) : [],
  };
}

/** Field errors from the API, guarded against throwing getters, revoked proxies, and unsafe keys. */
export function apiFieldErrors(value: unknown): ReviewV2Error[] {
  const out: ReviewV2Error[] = [];
  let len = 0;
  try {
    if (!safeIsArray(value)) return out;
    len = Math.min(value.length, 40);
  } catch {
    return out;
  }
  for (let i = 0; i < len; i += 1) {
    try {
      const e = value[i];
      const field = readSafeOwnProp(e, 'field');
      const key = readSafeOwnProp(e, 'key');
      if (
        typeof field !== 'string' ||
        field.length === 0 ||
        field.length > 80 ||
        UNSAFE_OBJECT_KEYS.has(field) ||
        typeof key !== 'string' ||
        !MESSAGE_KEYS.has(key as ReviewV2MessageKey)
      ) {
        continue;
      }
      const rawValues = readSafeOwnProp(e, 'values');
      let values: Record<string, number> | undefined;
      if (isPlainRecord(rawValues)) {
        try {
          const clean: Record<string, number> = {};
          let hasAny = false;
          for (const k of Object.keys(rawValues)) {
            if (UNSAFE_OBJECT_KEYS.has(k) || !Object.hasOwn(rawValues, k)) {
              continue;
            }
            const v = rawValues[k];
            if (typeof v === 'number' && Number.isFinite(v)) {
              clean[k] = normalizeZero(v);
              hasAny = true;
            }
          }
          if (hasAny) values = clean;
        } catch {
          // Ignore throwing getters or revoked proxies in values.
        }
      }
      out.push({
        field: sanitizeReviewText(field),
        key: key as ReviewV2MessageKey,
        values,
      });
    } catch {
      // Ignore hostile entries.
    }
  }
  return out;
}

export type ParsedReviewSubmitPayload =
  | { ok: true; review: ReviewItem }
  | { ok: false; code?: string; fieldErrors: ReviewV2Error[] };

export const MAX_REVIEW_SUBMIT_RESPONSE_BYTES = 64 * 1024;
export const REVIEW_SUBMIT_TIMEOUT_MS = 15_000;

const MAX_REVIEW_SUBMIT_TIMEOUT_MS = 60_000;
const MAX_REVIEW_SUBMIT_CONTENT_TYPE_LENGTH = 512;
const REVIEW_SUBMIT_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const INVALID_JSON_READ = Symbol('invalid_json_read');
const ABORTED_OR_TIMED_OUT = Symbol('review_submit_aborted_or_timed_out');
const TIMEOUT_ABORT_REASON = Symbol('review_submit_timeout_abort');

function noop(): void {}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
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

function resolveReviewSubmitTimeoutMs(
  rawTimeoutMs: number | undefined
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_REVIEW_SUBMIT_TIMEOUT_MS);
  }
  return REVIEW_SUBMIT_TIMEOUT_MS;
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

export function readSafeHttpStatus(
  res: Response | null | undefined
): number | null {
  if (res === null || res === undefined || typeof res !== 'object') {
    return null;
  }
  try {
    const type = (res as { type?: unknown }).type;
    if (
      type !== undefined &&
      (typeof type !== 'string' ||
        (type !== 'basic' && type !== 'cors' && type !== 'default'))
    ) {
      return null;
    }
    const status = res.status;
    if (
      typeof status !== 'number' ||
      !Number.isInteger(status) ||
      status < 100 ||
      status > 599
    ) {
      return null;
    }
    return status;
  } catch {
    return null;
  }
}

function isBoundedContentLengthAllowed(
  res: Response,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = res?.headers;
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

function isSuccessReviewSubmitStatus(
  res: Response | null | undefined,
  status: number | null
): boolean {
  if (status === null || status < 200 || status > 299) {
    return false;
  }
  if (status === 204 || status === 205) {
    return false;
  }
  try {
    return res?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Validates that a review submit/edit Response declares a single JSON media type
 * (`application/json` or `application/*+json`). Fails closed on missing, empty,
 * overlong, comma-joined, control-char, lone-surrogate, or throwing headers.
 */
export function isReviewSubmitJsonContentType(
  res: Pick<Response, 'headers'> | null | undefined
): boolean {
  let raw: string | null | undefined;
  try {
    raw = res?.headers?.get?.('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_REVIEW_SUBMIT_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return REVIEW_SUBMIT_JSON_MEDIA_TYPE_RE.test(mediaType);
}

/** Safely parses a review submit/edit JSON payload against non-plain envelopes, throwing getters, and revoked proxies. */
export function parseReviewSubmitPayload(
  payload: unknown
): ParsedReviewSubmitPayload {
  if (!isStrictPlainRecord(payload)) {
    return { ok: false, code: undefined, fieldErrors: [] };
  }
  const ok = readSafeOwnProp(payload, 'ok') === true;
  const review = readSafeOwnProp(payload, 'review');
  if (ok && isStrictPlainRecord(review)) {
    const rawId = readSafeOwnProp(review, 'id');
    const cleanId =
      typeof rawId === 'string' ? sanitizeReviewText(rawId).trim() : '';
    if (cleanId.length > 0 && !UNSAFE_OBJECT_KEYS.has(cleanId.toLowerCase())) {
      return { ok: true, review: review as unknown as ReviewItem };
    }
  }
  const rawCode = readSafeOwnProp(payload, 'code');
  return {
    ok: false,
    code: typeof rawCode === 'string' ? sanitizeReviewText(rawCode) : undefined,
    fieldErrors: apiFieldErrors(readSafeOwnProp(payload, 'fieldErrors')),
  };
}

async function readReviewSubmitJsonOrCancel(
  res: Response,
  signal?: AbortSignal
): Promise<unknown> {
  if (isSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return ABORTED_JSON_READ;
  }
  if (!isBoundedContentLengthAllowed(res, MAX_REVIEW_SUBMIT_RESPONSE_BYTES)) {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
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
      return INVALID_JSON_READ;
    }
    hasStreamBody = !bodyIsNullish && typeof rawGetReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
  }

  let hasTextMethod = false;
  try {
    hasTextMethod = typeof res.text === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
  }

  if (hasStreamBody || hasTextMethod) {
    try {
      const bounded = await readBoundedJsonResponse(
        res,
        MAX_REVIEW_SUBMIT_RESPONSE_BYTES,
        signal
      );
      if (!bounded.ok) {
        cancelUnreadResponseBody(res);
        return bounded.aborted || isSignalAborted(signal)
          ? ABORTED_JSON_READ
          : INVALID_JSON_READ;
      }
      return bounded.value;
    } catch {
      cancelUnreadResponseBody(res);
      return isSignalAborted(signal) ? ABORTED_JSON_READ : INVALID_JSON_READ;
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = res.json;
  } catch {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
  }
  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(res);
    return INVALID_JSON_READ;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (isSignalAborted(signal)) {
          cancelUnreadResponseBody(res);
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          cancelUnreadResponseBody(res);
          resolve(ABORTED_JSON_READ);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          cancelUnreadResponseBody(res);
          resolve(ABORTED_JSON_READ);
        }
      })
    : null;

  try {
    const jsonPromise = Promise.resolve().then(() =>
      (jsonFn as (this: Response) => Promise<unknown>).call(res)
    );
    if (abortPromise) {
      jsonPromise.then(noop, noop);
      return await Promise.race([jsonPromise, abortPromise]);
    }
    return await jsonPromise;
  } catch {
    cancelUnreadResponseBody(res);
    return isSignalAborted(signal) ? ABORTED_JSON_READ : INVALID_JSON_READ;
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore teardown failures on synthetic AbortSignal objects.
      }
    }
  }
}

async function readReviewSubmitResponseWithStatus(
  res: Response,
  status: number | null,
  signal?: AbortSignal
): Promise<ParsedReviewSubmitPayload> {
  if (isSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, fieldErrors: [] };
  }
  if (
    status === null ||
    status === 204 ||
    status === 205 ||
    !isReviewSubmitJsonContentType(res)
  ) {
    cancelUnreadResponseBody(res);
    return { ok: false, fieldErrors: [] };
  }
  const raw = await readReviewSubmitJsonOrCancel(res, signal);
  if (
    raw === ABORTED_JSON_READ ||
    raw === INVALID_JSON_READ ||
    isSignalAborted(signal)
  ) {
    return { ok: false, fieldErrors: [] };
  }
  const parsed = parseReviewSubmitPayload(raw);
  if (!isSuccessReviewSubmitStatus(res, status)) {
    if (parsed.ok) {
      const rawCode = readSafeOwnProp(raw, 'code');
      const code =
        typeof rawCode === 'string' ? sanitizeReviewText(rawCode) : undefined;
      const fieldErrors = apiFieldErrors(readSafeOwnProp(raw, 'fieldErrors'));
      return code !== undefined
        ? { ok: false, code, fieldErrors }
        : { ok: false, fieldErrors };
    }
    return parsed;
  }
  return parsed;
}

/**
 * Reads and validates a review submit/edit Response safely:
 * - Rejects 204/205, invalid statuses, oversized payloads, and non-JSON Content-Type while cancelling unread bodies.
 * - On non-2xx JSON responses, preserves `code` and `fieldErrors` while forcing `ok: false`.
 * - Cancels unread bodies if `signal` aborts before or during JSON parsing.
 */
export async function readReviewSubmitResponse(
  res: Response,
  signal?: AbortSignal
): Promise<ParsedReviewSubmitPayload> {
  if (isSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, fieldErrors: [] };
  }
  const status = readSafeHttpStatus(res);
  return readReviewSubmitResponseWithStatus(res, status, signal);
}

export type ReviewSubmitMutationRequest =
  | {
      readonly mode: 'edit';
      readonly reviewId: string;
      readonly body: string;
    }
  | {
      readonly mode: 'create';
      readonly body: string;
    };

export type ReviewSubmitMutationOutcome =
  'ok' | 'auth' | 'error' | 'aborted' | 'locked';

export interface SubmitReviewMutationParams {
  readonly request: ReviewSubmitMutationRequest;
  readonly refs: {
    readonly submittingRef: { current: boolean };
    readonly submitAbortRef: { current: AbortController | null };
    readonly mountedRef: { current: boolean };
  };
  readonly callbacks: {
    readonly setSubmitting: (submitting: boolean) => void;
    readonly setServerErrors: (errors: ReviewV2Error[]) => void;
    readonly setSubmitError: (message: string | null) => void;
    readonly onSuccess: (review: ReviewItem) => void;
  };
  readonly messages: {
    readonly loginRequired: string;
    readonly networkFailed: string;
    readonly resolveSubmitError: (code: string | undefined) => string;
  };
  readonly getHeaders?: () => Promise<HeadersInit>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * Executes a community review POST/PATCH mutation with a synchronous double-submit
 * lock, linked per-request timeout AbortController, bounded JSON reads,
 * unread-body cleanup, and unmount-safe local state updates while still
 * delivering committed results.
 */
export async function submitReviewMutation({
  request,
  refs,
  callbacks,
  messages,
  getHeaders = jsonWriteHeaders,
  fetchImpl,
  timeoutMs,
}: SubmitReviewMutationParams): Promise<ReviewSubmitMutationOutcome> {
  if (refs.submittingRef.current || !refs.mountedRef.current) {
    return 'locked';
  }
  refs.submittingRef.current = true;
  refs.submitAbortRef.current?.abort();
  const callerController = new AbortController();
  refs.submitAbortRef.current = callerController;

  const setSubmitting = (value: boolean) => {
    if (refs.mountedRef.current) {
      callbacks.setSubmitting(value);
    }
  };
  const setServerErrors = (errors: ReviewV2Error[]) => {
    if (refs.mountedRef.current) {
      callbacks.setServerErrors(errors);
    }
  };
  const setSubmitError = (message: string | null) => {
    if (refs.mountedRef.current) {
      callbacks.setSubmitError(message);
    }
  };
  setSubmitting(true);

  let res: Response | null = null;
  let responseHandedToReader = false;
  const controller = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let onCallerAbort: (() => void) | null = null;

  const cleanupRequestTimeout = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (onCallerAbort) {
      try {
        callerController.signal.removeEventListener('abort', onCallerAbort);
      } catch {
        // Ignore teardown failures on synthetic AbortSignal objects.
      }
      onCallerAbort = null;
    }
  };

  try {
    let resolveAbortOrTimeout!: (value: typeof ABORTED_OR_TIMED_OUT) => void;
    const abortOrTimeoutPromise = new Promise<typeof ABORTED_OR_TIMED_OUT>(
      (resolve) => {
        resolveAbortOrTimeout = resolve;
      }
    );

    onCallerAbort = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      abortControllerBestEffort(controller);
      resolveAbortOrTimeout(ABORTED_OR_TIMED_OUT);
    };

    if (isSignalAborted(callerController.signal)) {
      abortControllerBestEffort(controller);
      return 'aborted';
    }
    try {
      callerController.signal.addEventListener('abort', onCallerAbort, {
        once: true,
      });
    } catch {
      // Ignore non-standard AbortSignal implementations.
    }

    const resolvedTimeoutMs = resolveReviewSubmitTimeoutMs(timeoutMs);
    timerId = setTimeout(() => {
      timerId = null;
      if (cleanedUp || isSignalAborted(callerController.signal)) {
        return;
      }
      timedOut = true;
      abortControllerBestEffort(controller, TIMEOUT_ABORT_REASON);
      resolveAbortOrTimeout(ABORTED_OR_TIMED_OUT);
    }, resolvedTimeoutMs);

    const headersPromise = Promise.resolve(getHeaders());
    headersPromise.then(noop, noop);
    const racedHeaders = await Promise.race([
      headersPromise,
      abortOrTimeoutPromise,
    ]);
    if (racedHeaders === ABORTED_OR_TIMED_OUT) {
      if (timedOut) {
        setSubmitError(messages.networkFailed);
        return 'error';
      }
      return 'aborted';
    }
    if (timedOut) {
      setSubmitError(messages.networkFailed);
      return 'error';
    }
    if (isSignalAborted(callerController.signal) || !refs.mountedRef.current) {
      return 'aborted';
    }
    const headers = racedHeaders;
    // Detach before dispatching the write: the reviews API routes do not honor
    // request.signal, so aborting on form unmount would silently discard a
    // committed create/edit and leave stale drafts behind.
    if (refs.submitAbortRef.current === callerController) {
      refs.submitAbortRef.current = null;
    }

    const fetchPromise = Promise.resolve(
      request.mode === 'edit'
        ? fetchImpl
          ? fetchImpl(
              `/api/v1/rate/reviews/${encodeURIComponent(request.reviewId)}`,
              {
                method: 'PATCH',
                headers,
                redirect: 'error',
                signal: controller.signal,
                body: request.body,
              }
            )
          : fetch(
              `/api/v1/rate/reviews/${encodeURIComponent(request.reviewId)}`,
              {
                method: 'PATCH',
                headers,
                redirect: 'error',
                signal: controller.signal,
                body: request.body,
              }
            )
        : fetchImpl
          ? fetchImpl('/api/v1/rate/reviews', {
              method: 'POST',
              headers,
              redirect: 'error',
              signal: controller.signal,
              body: request.body,
            })
          : fetch('/api/v1/rate/reviews', {
              method: 'POST',
              headers,
              redirect: 'error',
              signal: controller.signal,
              body: request.body,
            })
    );
    fetchPromise.then((lateRes) => {
      if (timedOut || isSignalAborted(callerController.signal)) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const racedFetch = await Promise.race([
      fetchPromise,
      abortOrTimeoutPromise,
    ]);
    if (racedFetch === ABORTED_OR_TIMED_OUT) {
      if (timedOut) {
        setSubmitError(messages.networkFailed);
        return 'error';
      }
      return 'aborted';
    }
    res = racedFetch;

    if (timedOut) {
      cancelUnreadResponseBody(res);
      setSubmitError(messages.networkFailed);
      return 'error';
    }
    if (
      isSignalAborted(callerController.signal) ||
      isSignalAborted(controller.signal)
    ) {
      cancelUnreadResponseBody(res);
      return 'aborted';
    }

    const status = readSafeHttpStatus(res);
    if (status === 401) {
      cancelUnreadResponseBody(res);
      setSubmitError(messages.loginRequired);
      return 'auth';
    }
    if (status === null) {
      cancelUnreadResponseBody(res);
      setServerErrors([]);
      setSubmitError(messages.resolveSubmitError(undefined));
      return 'error';
    }

    responseHandedToReader = true;
    const parsed = await readReviewSubmitResponseWithStatus(
      res,
      status,
      controller.signal
    );
    if (timedOut) {
      cancelUnreadResponseBody(res);
      setSubmitError(messages.networkFailed);
      return 'error';
    }
    if (
      isSignalAborted(callerController.signal) ||
      isSignalAborted(controller.signal)
    ) {
      cancelUnreadResponseBody(res);
      return 'aborted';
    }
    cleanupRequestTimeout();
    if (!parsed.ok) {
      setServerErrors(parsed.fieldErrors);
      setSubmitError(messages.resolveSubmitError(parsed.code));
      return 'error';
    }
    callbacks.onSuccess(parsed.review);
    return 'ok';
  } catch {
    if (res && !responseHandedToReader) {
      cancelUnreadResponseBody(res);
    }
    if (timedOut) {
      setSubmitError(messages.networkFailed);
      return 'error';
    }
    if (
      isSignalAborted(callerController.signal) ||
      isSignalAborted(controller.signal)
    ) {
      return 'aborted';
    }
    setSubmitError(messages.networkFailed);
    return 'error';
  } finally {
    cleanupRequestTimeout();
    refs.submittingRef.current = false;
    if (refs.submitAbortRef.current === callerController) {
      refs.submitAbortRef.current = null;
    }
    setSubmitting(false);
  }
}

/**
 * Stars from 1 to 5 in half steps, as a radio group: one tab stop, arrows
 * move by half a star (design 4.1, no default value).
 */
function HalfStarPicker({
  value,
  label,
  invalid,
  required,
  describedBy,
  onChange,
}: {
  value: number | null;
  label: string;
  invalid: boolean;
  required: boolean;
  describedBy?: string;
  onChange: (star: number) => void;
}) {
  const t = useTranslations('reviews');
  const locale = useLocale();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const safeValue = normalizeStar5(value);
  const snappedValue = safeValue == null ? null : clampHalfStar5(safeValue);
  const focusable = snappedValue ?? 1;

  function move(next: number) {
    const star = clampHalfStar5(next);
    onChange(star);
    refs.current[String(star)]?.focus();
  }

  function handleKey(e: React.KeyboardEvent) {
    const step =
      e.key === 'ArrowRight' || e.key === 'ArrowUp'
        ? 0.5
        : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
          ? -0.5
          : 0;
    if (step) {
      e.preventDefault();
      move((snappedValue ?? (step > 0 ? 0.5 : 1.5)) + step);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      move(e.key === 'Home' ? 1 : 5);
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-invalid={invalid || undefined}
      aria-required={required || undefined}
      aria-describedby={describedBy}
      className="inline-flex items-center"
    >
      {[1, 2, 3, 4, 5].map((n) => {
        const fill =
          safeValue != null && safeValue >= n
            ? 100
            : safeValue != null && safeValue >= n - 0.5
              ? 50
              : 0;
        return (
          <span
            key={n}
            className="relative inline-block h-11 w-11 sm:h-8 sm:w-8"
          >
            <ProductUiIcon
              name="starFill"
              aria-hidden="true"
              className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-fg-muted opacity-25"
              size={20}
            />
            {fill > 0 && (
              <span
                aria-hidden="true"
                className="absolute top-0 left-0 h-full overflow-hidden"
                style={{ width: `${fill}%` }}
              >
                <ProductUiIcon
                  name="starFill"
                  className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-ink-warning"
                  style={{ left: `${(100 * 50) / fill}%` }}
                  size={20}
                />
              </span>
            )}
            {[n - 0.5, n].map((star) =>
              star < 1 ? null : (
                <button
                  key={star}
                  ref={(el) => {
                    refs.current[String(star)] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={snappedValue === star}
                  aria-label={t('v2StarAria', {
                    criterion: label,
                    star: formatDecimal(star, locale, star % 1 ? 1 : 0),
                  })}
                  tabIndex={star === focusable ? 0 : -1}
                  onClick={() => onChange(star)}
                  onKeyDown={handleKey}
                  className="absolute top-0 h-full cursor-pointer rounded-[4px] border-[0px] bg-[transparent] p-[0px] transition-colors hover:bg-ink-warning/10 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring motion-reduce:transition-none"
                  // The first star has no half below 1: it takes the whole star.
                  style={{
                    left: star === 1 || star % 1 ? 0 : '50%',
                    width: star === 1 ? '100%' : '50%',
                  }}
                />
              )
            )}
          </span>
        );
      })}
    </div>
  );
}

function LineList({
  label,
  hint,
  field,
  lines,
  max,
  errorFor,
  onChange,
}: {
  label: string;
  hint?: string;
  field: string;
  lines: string[];
  max: number;
  errorFor: (field: string) => string | null;
  onChange: (lines: string[]) => void;
}) {
  const t = useTranslations('reviews');
  const baseId = useId();
  const listError = errorFor(field);
  const listErrorId = `${baseId}-err`;
  const rows = lines.length > 0 ? lines : [''];
  // Blank lines are dropped before the check, so error N is the Nth line
  // with text in it, not the Nth row.
  let checked = -1;
  const checkedIndex = rows.map((line) =>
    line.trim() ? (checked += 1) : null
  );
  return (
    <fieldset
      className="mb-[8px] border-[0px] p-[0px]"
      aria-describedby={listError ? listErrorId : undefined}
    >
      <legend className="mb-[4px] text-[13px] font-semibold text-fg-primary">
        {label}
      </legend>
      {rows.map((line, index) => {
        const at = checkedIndex[index];
        const error = at == null ? null : errorFor(`${field}.${at}`);
        const errorId = `${baseId}-${index}-err`;
        return (
          <div key={index} className="mb-[4px]">
            <div className="flex items-center gap-[4px]">
              <Input
                type="text"
                value={line}
                maxLength={200}
                placeholder={index === 0 ? hint : undefined}
                aria-label={`${label} ${index + 1}`}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                onChange={(e) =>
                  onChange(
                    rows.map((l, i) =>
                      i === index ? sanitizeReviewText(e.target.value) : l
                    )
                  )
                }
                className={`min-h-11 text-[13px] sm:h-9 sm:min-h-9 ${error ? 'border-status-bad-fg!' : ''}`}
              />
              {rows.length > 1 && (
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="min-h-11 min-w-11 shrink-0 sm:h-9 sm:min-h-9 sm:w-9 sm:min-w-9"
                  aria-label={t('v2RemoveLine')}
                  onClick={() => onChange(rows.filter((_, i) => i !== index))}
                >
                  <ProductUiIcon name="x" aria-hidden="true" />
                </Button>
              )}
            </div>
            {error && (
              <div id={errorId} className="text-[13px] text-ink-danger">
                {error}
              </div>
            )}
          </div>
        );
      })}
      {listError && (
        <div id={listErrorId} className="text-[13px] text-ink-danger">
          {listError}
        </div>
      )}
      {rows.length < max && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11 sm:min-h-9"
          onClick={() => onChange([...rows, ''])}
        >
          + {t('v2AddLine')}
        </Button>
      )}
    </fieldset>
  );
}

function initialDraftFromReview(
  review: ReviewItem,
  split: EditCriteriaSplit
): ReviewV2Draft {
  const verdict = sanitizeReviewText(review.writer_verdict, true);
  const rawComment = sanitizeReviewText(review.comment, true);
  const distinctComment =
    rawComment && rawComment.trim() !== verdict.trim() ? rawComment : '';
  return {
    ratings: { ...split.ratings },
    verdict,
    pros: review.writer_pros?.length
      ? review.writer_pros.map((l) => sanitizeReviewText(l))
      : [''],
    cons: review.writer_cons?.length
      ? review.writer_cons.map((l) => sanitizeReviewText(l))
      : [''],
    points: split.points,
    comment: distinctComment,
  };
}

/**
 * The v2 review form (DOS/Rate#1544, design #1531 section 4.1): per-category
 * criteria in half stars with the weighted star beside them, a verdict, 1-5
 * pros and cons, and optional pros and cons per rated criterion. Errors show
 * on the field they belong to, and the draft stays in the browser until the
 * review is stored.
 */
export default function ReviewFormV2({
  masterProductId,
  productName,
  categorySlug,
  defaultAuthorName,
  onStored,
  editingReview,
  onCancel,
}: ReviewFormV2Props) {
  const t = useTranslations('reviews');
  const locale = useLocale();
  const fieldId = useId();
  const isEditMode = Boolean(editingReview);
  const criteria: readonly RatingCriterion[] = useMemo(
    () => getRatingCriteria(categorySlug ?? null),
    [categorySlug]
  );
  const labelOf = (c: RatingCriterion) => getRatingCriterionLabel(c, locale);
  const draftKey =
    !isEditMode && masterProductId
      ? `${REVIEW_V2_DRAFT_PREFIX}${masterProductId}`
      : null;

  // A review written with an older criteria version keeps what the newest
  // list has a key for; the rest is shown, never dropped silently.
  const editSplit = useMemo(
    () =>
      editingReview
        ? splitEditCriteria(
            categorySlug ?? null,
            editingReview.criteria_ratings,
            editingReview.writer_criterion_points,
            editingReview.criteria_version
          )
        : null,
    [editingReview, categorySlug]
  );
  const [draft, setDraft] = useState<ReviewV2Draft>(() =>
    editingReview && editSplit
      ? initialDraftFromReview(editingReview, editSplit)
      : emptyReviewV2Draft()
  );
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [authorName, setAuthorName] = useState('');
  const [variation, setVariation] = useState(() =>
    sanitizeReviewText(editingReview?.variation)
  );
  const [openPoints, setOpenPoints] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<ReviewV2Error[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const submitAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!draftKey) return;
    try {
      const saved = parseReviewV2Draft(
        window.localStorage.getItem(draftKey),
        categorySlug ?? null
      );
      if (saved) setDraft(saved);
    } catch {
      // Storage blocked: the form starts empty.
    }
    setDraftLoaded(true);
  }, [draftKey, categorySlug]);

  useEffect(() => {
    if (!draftLoaded || !draftKey) return;
    try {
      window.localStorage.setItem(draftKey, JSON.stringify(draft));
    } catch {
      // Storage full or blocked: the draft lives only in the page.
    }
  }, [draft, draftKey, draftLoaded]);

  const input = useMemo(() => reviewV2InputFromDraft(draft), [draft]);
  const overall = normalizeStar5(
    reviewV2Star(categorySlug ?? null, input.criteriaRatings)
  );
  const liveErrors = useMemo(
    () => (attempted ? reviewV2Errors(categorySlug ?? null, input) : []),
    [attempted, categorySlug, input]
  );
  const errors = liveErrors.length > 0 ? liveErrors : serverErrors;
  const errorFor = (field: string): string | null => {
    const error = errors.find((e) => e.field === field);
    return error ? t(error.key, error.values) : null;
  };

  function update(next: (prev: ReviewV2Draft) => ReviewV2Draft) {
    setServerErrors([]);
    setDraft(next);
  }

  function setRating(key: string, star: number | null) {
    if (!isSafeCriterionKey(key)) return;
    const nextStar = star == null ? null : normalizeStar5(star);
    if (star != null && nextStar == null) return;
    update((prev) => ({
      ...prev,
      ratings: { ...prev.ratings, [key]: nextStar },
    }));
    if (nextStar == null && openPoints === key) setOpenPoints(null);
  }

  function setPoints(key: string, list: 'pros' | 'cons', lines: string[]) {
    if (!isSafeCriterionKey(key)) return;
    const cleanLines = lines.map((l) => sanitizeReviewText(l));
    update((prev) => {
      const entry = readCriterionPoints(prev.points, key);
      return {
        ...prev,
        points: { ...prev.points, [key]: { ...entry, [list]: cleanLines } },
      };
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submittingRef.current || !mountedRef.current) return;
    setSubmitError(null);
    setAttempted(true);
    if (!masterProductId) {
      setSubmitError(t('errMissingMasterId'));
      return;
    }
    if (reviewV2Errors(categorySlug ?? null, input).length > 0) {
      setSubmitError(t('v2ErrInvalid'));
      return;
    }

    let request: ReviewSubmitMutationRequest;
    if (editingReview) {
      const hadVariation = Boolean(editingReview.variation?.trim());
      const trimmedVariation = sanitizeReviewText(variation).trim();
      const hadDistinctComment = Boolean(
        editingReview.comment &&
        editingReview.comment.trim() !==
          (editingReview.writer_verdict ?? '').trim()
      );
      const trimmedComment = sanitizeReviewText(draft.comment, true).trim();
      const hadPoints = Boolean(
        editingReview.writer_criterion_points &&
        Object.keys(editingReview.writer_criterion_points).length > 0
      );
      const hasNextPoints = Boolean(
        input.criterionPoints && Object.keys(input.criterionPoints).length > 0
      );

      const patchBody: Record<string, unknown> = {
        masterProductId,
        formVersion: REVIEW_FORM_VERSION,
        criteriaRatings: input.criteriaRatings,
        verdict: input.verdict,
        pros: input.pros,
        cons: input.cons,
        ...(trimmedVariation
          ? { variation: trimmedVariation }
          : hadVariation
            ? { variation: '' }
            : {}),
        ...(trimmedComment
          ? { comment: trimmedComment }
          : hadDistinctComment
            ? { comment: '' }
            : {}),
        ...(hasNextPoints
          ? { criterionPoints: input.criterionPoints }
          : hadPoints
            ? { criterionPoints: {} }
            : {}),
      };
      request = {
        mode: 'edit',
        reviewId: editingReview.id,
        body: JSON.stringify(patchBody),
      };
    } else {
      request = {
        mode: 'create',
        body: JSON.stringify({
          masterProductId,
          formVersion: REVIEW_FORM_VERSION,
          authorName:
            sanitizeReviewText(authorName).trim() ||
            sanitizeReviewText(defaultAuthorName).trim(),
          variation: sanitizeReviewText(variation).trim() || undefined,
          comment: sanitizeReviewText(draft.comment, true).trim() || undefined,
          ...input,
        }),
      };
    }

    await submitReviewMutation({
      request,
      refs: { submittingRef, submitAbortRef, mountedRef },
      callbacks: {
        setSubmitting,
        setServerErrors,
        setSubmitError,
        onSuccess: (review) => {
          if (!isEditMode) {
            try {
              if (draftKey) window.localStorage.removeItem(draftKey);
            } catch {
              // Nothing to clear when storage is blocked.
            }
            if (mountedRef.current) {
              setDraft(emptyReviewV2Draft());
              setAttempted(false);
            }
          }
          onStored(review);
        },
      },
      messages: {
        loginRequired: t('errLoginRequired'),
        networkFailed: t('errNetworkFailed'),
        resolveSubmitError: (code) =>
          t(
            submitErrorKey(
              code,
              isEditMode ? 'errEditFailed' : 'errSubmitFailed'
            )
          ),
      },
    });
  }

  const skippedError = errorFor('criteria');
  const verdictError = errorFor('verdict');
  const commentError = errorFor('comment');
  const verdictLength = [...draft.verdict.trim()].length;
  const textareaBaseCls =
    'w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary placeholder:text-fg-muted transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring motion-reduce:transition-none';

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      data-testid={isEditMode ? 'review-edit-form-v2' : 'review-form-v2'}
      className={
        isEditMode
          ? 'mt-[8px] mb-[8px] rounded-[12px] border-[1px] border-solid border-ink-primary/25 bg-elevated p-[16px]'
          : 'mb-[24px] rounded-[14px] border-[1px] border-solid border-ink-primary/25 bg-elevated p-[20px] sm:p-[24px]'
      }
    >
      <h3 className="mt-[0px]! mb-[12px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
        {isEditMode
          ? t('editFormHeading', {
              productName: sanitizeReviewText(productName),
            })
          : t('v2FormHeading', {
              productName: sanitizeReviewText(productName),
            })}
      </h3>

      {!isEditMode && (
        <p
          data-testid="review-independent-disclosure"
          className="mt-[0px]! mb-[12px]! rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface px-[12px] py-[8px] text-[12px]! leading-[1.5]! text-fg-secondary!"
        >
          {t('independentDisclosureNote')}
        </p>
      )}

      {submitError && (
        <div
          role="alert"
          className="mb-[12px] flex flex-wrap items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
        >
          <ProductUiIcon
            name="exclamationTriangle"
            aria-hidden="true"
            className="shrink-0"
          />
          <span>{submitError}</span>
          {submitError === t('errLoginRequired') && (
            <IntentLink
              href={buildReviewSignInHref()}
              data-testid="review-signin-cta"
              className="ml-auto shrink-0 rounded-[4px] font-semibold text-status-bad-fg underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              {t('signInToContinueCta')}
            </IntentLink>
          )}
        </div>
      )}

      <div className="mb-[12px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
        {!isEditMode && (
          <div>
            <label
              className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
              htmlFor={`${fieldId}-author`}
            >
              {t('authorNameLabel')}
            </label>
            <Input
              id={`${fieldId}-author`}
              type="text"
              value={authorName}
              onChange={(e) =>
                setAuthorName(sanitizeReviewText(e.target.value))
              }
              placeholder={t('authorNamePlaceholder')}
              className="min-h-11 text-[13px] sm:h-9 sm:min-h-9"
              maxLength={80}
            />
          </div>
        )}
        <div className={isEditMode ? 'md:col-span-2' : undefined}>
          <label
            className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
            htmlFor={`${fieldId}-variation`}
          >
            {t('variationLabel')}
          </label>
          <Input
            id={`${fieldId}-variation`}
            type="text"
            value={variation}
            onChange={(e) => setVariation(sanitizeReviewText(e.target.value))}
            placeholder={t('variationPlaceholder')}
            className="min-h-11 text-[13px] sm:h-9 sm:min-h-9"
            maxLength={100}
          />
        </div>
      </div>

      <Card className="mb-[12px] p-[16px]">
        <div className="mb-[8px] flex items-center justify-between gap-[8px]">
          <span className="text-[13px] font-semibold text-fg-primary">
            {t('v2CriteriaLabel')}
          </span>
          <span
            className="rate-tabular text-[13px] text-fg-primary"
            aria-live="polite"
            data-testid="review-v2-overall"
          >
            {t('v2Overall')}{' '}
            <strong>
              {overall == null ? '-' : formatDecimal(overall, locale, 1)} ★
            </strong>
          </span>
        </div>
        {editSplit && editSplit.dropped.length > 0 && (
          <div
            className="mb-[8px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[12px] py-[10px] text-[13px] text-status-warn-fg"
            role="note"
            data-testid="review-v2-dropped-criteria"
          >
            <p className="mb-[4px]! text-[13px]! text-status-warn-fg!">
              {t('v2EditDroppedNotice')}
            </p>
            <ul className="mb-[0px]! list-disc! pl-[18px]!">
              {editSplit.dropped.map((d) => {
                const droppedStar = normalizeStar5(d.star);
                const droppedLines = [...d.pros, ...d.cons]
                  .map((l) => sanitizeReviewText(l))
                  .filter(Boolean);
                return (
                  <li key={d.key} data-testid={`review-v2-dropped-${d.key}`}>
                    <strong>
                      {d.label
                        ? sanitizeReviewText(
                            getRatingCriterionLabel({ label: d.label }, locale)
                          )
                        : sanitizeReviewText(d.key)}
                    </strong>
                    {droppedStar != null &&
                      `: ${formatDecimal(droppedStar, locale, 1)} ★`}
                    {droppedLines.length > 0 && ` (${droppedLines.join('; ')})`}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {criteria.map((c) => {
          const { present, value } = readCriterionRating(draft.ratings, c.key);
          // Skipped on purpose: null; not rated yet: no key at all.
          const skipped = present && value == null;
          const label = labelOf(c);
          const error = errorFor(`criterion.${c.key}`);
          const errorId = `${fieldId}-${c.key}-err`;
          const pointsOpen = openPoints === c.key && value != null;
          const points = readCriterionPoints(draft.points, c.key);
          return (
            <div
              key={c.key}
              className="border-b-[1px] border-solid border-border-subtle py-[8px]"
            >
              <div className="flex flex-wrap items-center gap-[8px]">
                <span className="min-w-[9rem] text-[13px] text-fg-primary">
                  {label}
                  {c.required && (
                    <span className="text-ink-danger" aria-hidden="true">
                      {' '}
                      *
                    </span>
                  )}
                </span>
                <HalfStarPicker
                  value={value}
                  label={label}
                  invalid={Boolean(error)}
                  required={c.required}
                  describedBy={error ? errorId : undefined}
                  onChange={(star) => setRating(c.key, star)}
                />
                <span className="rate-tabular min-w-[2rem] text-[13px] font-bold text-fg-primary">
                  {value == null ? '' : formatDecimal(value, locale, 1)}
                </span>
                {!c.required && (
                  <Button
                    type="button"
                    variant={skipped ? 'secondary' : 'outline'}
                    size="sm"
                    className="min-h-11 sm:min-h-9"
                    aria-pressed={skipped}
                    onClick={() => setRating(c.key, null)}
                  >
                    {t('v2Skip')}
                  </Button>
                )}
                {value != null && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 sm:min-h-9"
                    aria-expanded={pointsOpen}
                    onClick={() => setOpenPoints(pointsOpen ? null : c.key)}
                  >
                    {t('v2CriterionPoints')}
                  </Button>
                )}
              </div>
              {error && (
                <div id={errorId} className="text-[13px] text-ink-danger">
                  {error}
                </div>
              )}
              {pointsOpen && (
                <div className="mt-[4px] grid grid-cols-1 gap-[8px] md:grid-cols-2">
                  <div>
                    <LineList
                      label={`${t('v2Pros')}: ${label}`}
                      field={`points.${c.key}.pros`}
                      lines={points.pros}
                      max={REVIEW_CRITERION_POINTS_MAX}
                      errorFor={errorFor}
                      onChange={(lines) => setPoints(c.key, 'pros', lines)}
                    />
                  </div>
                  <div>
                    <LineList
                      label={`${t('v2Cons')}: ${label}`}
                      field={`points.${c.key}.cons`}
                      lines={points.cons}
                      max={REVIEW_CRITERION_POINTS_MAX}
                      errorFor={errorFor}
                      onChange={(lines) => setPoints(c.key, 'cons', lines)}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {skippedError && (
          <div
            id={`${fieldId}-skipped-err`}
            className="mt-[4px] text-[13px] text-ink-danger"
          >
            {skippedError}
          </div>
        )}
      </Card>

      <div className="mb-[12px]">
        <label
          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
          htmlFor={`${fieldId}-verdict`}
        >
          {t('v2Verdict')}
        </label>
        <textarea
          id={`${fieldId}-verdict`}
          rows={2}
          value={draft.verdict}
          maxLength={REVIEW_VERDICT_MAX + 50}
          placeholder={t('v2VerdictHint')}
          aria-invalid={verdictError ? true : undefined}
          aria-describedby={verdictError ? `${fieldId}-verdict-err` : undefined}
          onChange={(e) =>
            update((prev) => ({
              ...prev,
              verdict: sanitizeReviewText(e.target.value, true),
            }))
          }
          className={`${textareaBaseCls} ${verdictError ? 'border-status-bad-fg' : 'border-[var(--rate-input-border)]'}`}
        />
        <div className="mt-[4px] flex justify-between gap-[8px] text-[13px]">
          <span id={`${fieldId}-verdict-err`} className="text-ink-danger">
            {verdictError}
          </span>
          <span
            className={`rate-tabular shrink-0 ${verdictLength > REVIEW_VERDICT_MAX ? 'font-semibold text-ink-danger' : 'text-fg-secondary'}`}
          >
            {verdictLength}/{REVIEW_VERDICT_MAX}
          </span>
        </div>
      </div>

      <div className="mb-[8px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
        <div>
          <LineList
            label={t('v2Pros')}
            field="pros"
            lines={draft.pros}
            max={REVIEW_POINTS_MAX}
            errorFor={errorFor}
            onChange={(lines) => update((prev) => ({ ...prev, pros: lines }))}
          />
        </div>
        <div>
          <LineList
            label={t('v2Cons')}
            hint={t('v2ConsHint')}
            field="cons"
            lines={draft.cons}
            max={REVIEW_POINTS_MAX}
            errorFor={errorFor}
            onChange={(lines) => update((prev) => ({ ...prev, cons: lines }))}
          />
        </div>
      </div>

      <div className="mb-[12px]">
        <label
          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
          htmlFor={`${fieldId}-comment`}
        >
          {t('v2Comment')}
        </label>
        <textarea
          id={`${fieldId}-comment`}
          rows={3}
          value={draft.comment}
          maxLength={3000}
          aria-invalid={commentError ? true : undefined}
          aria-describedby={commentError ? `${fieldId}-comment-err` : undefined}
          onChange={(e) =>
            update((prev) => ({
              ...prev,
              comment: sanitizeReviewText(e.target.value, true),
            }))
          }
          className={`${textareaBaseCls} ${commentError ? 'border-status-bad-fg' : 'border-[var(--rate-input-border)]'}`}
        />
        {commentError && (
          <div
            id={`${fieldId}-comment-err`}
            className="text-[13px] text-ink-danger"
          >
            {commentError}
          </div>
        )}
      </div>

      <div className="flex flex-wrap justify-end gap-[8px]">
        {isEditMode && onCancel && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-9"
            onClick={onCancel}
            disabled={submitting}
            data-testid="review-edit-cancel-btn"
          >
            {t('cancelEditBtn')}
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          className="min-h-11 sm:min-h-9"
          disabled={submitting}
          data-testid={
            isEditMode ? 'review-edit-submit-btn' : 'review-v2-submit-btn'
          }
        >
          {submitting
            ? t(isEditMode ? 'savingEditBtn' : 'v2Submitting')
            : t(isEditMode ? 'saveEditBtn' : 'v2Submit')}
        </Button>
      </div>
    </form>
  );
}
