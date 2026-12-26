'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_PATH,
  isAutomatedBenchmarkSource,
} from '@/lib/expert-citations';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
  safeExternalHttpUrl,
  sanitizeInlineText,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { formatDecimal, formatNumber } from '@/lib/locale-format';
import {
  DEFAULT_REVIEWER_PROFILE_URL_STATE,
  DEFAULT_REVIEWER_REVIEW_FILTER,
  DEFAULT_REVIEWER_REVIEW_SORT,
  MAX_REVIEWER_SEARCH_QUERY_LENGTH,
  filterAndSortExpertScores,
  filterAndSortMemberReviews,
  isDefaultReviewerProfileUrlState,
  isReviewerProfilePathname,
  normalizeReviewerProfileUrlStateForMode,
  parseReviewerProfileUrlState,
  sanitizeReviewerReviewSort,
  syncReviewerProfileHistory,
  type ReviewerProfileUrlState,
  type ReviewerReviewFilter,
  type ReviewerReviewSort,
} from '@/lib/reviewer-profile-url';
import type {
  ExpertClaimMethod,
  PublicReviewerProfile,
  ReviewerRankTier,
} from '@/lib/reviewer-profiles-shared';
import styles from './ReviewerProfile.module.css';

export interface ReviewerProfileClientProps {
  readonly profile: PublicReviewerProfile;
  readonly claimEnabled?: boolean;
  readonly homeLabel?: string;
}

export type ExpertClaimPayload =
  | { readonly method: 'email_domain'; readonly contactEmail: string }
  | { readonly method: 'dns_txt'; readonly domain: string };

export interface ExpertClaimResponsePayload {
  readonly ok?: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly claim?: {
    readonly verificationTarget?: string;
    readonly txtRecordHint?: string;
  };
}

export interface SubmitExpertClaimCallbacks {
  readonly isCurrent: () => boolean;
  readonly onSuccess: (claim: {
    readonly verificationTarget: string;
    readonly txtRecordHint?: string;
  }) => void;
  readonly onError: (status: number, serverError?: string) => void;
  readonly onFinish: () => void;
}

export type SubmitExpertClaimOutcome = 'ok' | 'error' | 'aborted';

export interface SubmitExpertClaimOptions {
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly setTimeoutFn?: (
    callback: () => void,
    delayMs: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface ParsedExpertClaimSuccess {
  readonly verificationTarget: string;
  readonly txtRecordHint?: string;
}

export interface ExpertClaimSubmissionRefs {
  readonly isMountedRef: { current: boolean };
  readonly claimRequestSeqRef: { current: number };
  readonly claimAbortControllerRef: { current: AbortController | null };
  readonly claimSubmittingRef: { current: boolean };
}

export const MAX_EXPERT_CLAIM_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_EXPERT_CLAIM_TIMEOUT_MS = 15_000;
const MAX_EXPERT_CLAIM_TIMEOUT_MS = 60_000;
const MAX_CLAIM_CONTENT_TYPE_LEN = 256;
const MAX_CLAIM_CONTENT_LENGTH_LEN = 64;
const MAX_CLAIM_VERIFICATION_TARGET_LEN = 320;
const MAX_CLAIM_TXT_RECORD_HINT_LEN = 256;
const MAX_CLAIM_ERROR_LEN = 300;
const CLAIM_JSON_MEDIA_TYPE_RE =
  /^application\/(?:[a-z0-9][a-z0-9.+-]*\+)?json$/;
const STRICT_NON_NEGATIVE_INT_RE = /^\d+$/;
const CLAIM_BIDI_INVISIBLE_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/gu;
const ABORTED_CLAIM_RACE = Symbol('aborted_claim_race');

function noopClaim(): void {}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasUnsafeOwnClaimKey(record: Record<string, unknown>): boolean {
  try {
    return (
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    );
  } catch {
    return true;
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

function isAbortErrorSafe(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  try {
    return (err as { readonly name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function sanitizeClaimInlineString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeInlineText(raw, maxLen, true);
  if (!cleaned) return '';
  return sanitizeInlineText(
    cleaned.replace(CLAIM_BIDI_INVISIBLE_RE, ''),
    maxLen,
    true
  );
}

export function isValidExpertClaim2xxStatus(status: unknown): boolean {
  return (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 299 &&
    status !== 204 &&
    status !== 205
  );
}

export function parseExpertClaimSuccessEnvelope(
  data: unknown
): ParsedExpertClaimSuccess | null {
  if (!isPlainRecord(data) || hasUnsafeOwnClaimKey(data)) {
    return null;
  }
  if (readSafeOwnProp(data, 'ok') !== true) {
    return null;
  }

  const claim = readSafeOwnProp(data, 'claim');
  if (!isPlainRecord(claim) || hasUnsafeOwnClaimKey(claim)) {
    return null;
  }

  const rawTarget = readSafeOwnProp(claim, 'verificationTarget');
  if (typeof rawTarget !== 'string') {
    return null;
  }
  const verificationTarget = sanitizeClaimInlineString(
    rawTarget,
    MAX_CLAIM_VERIFICATION_TARGET_LEN
  );
  if (verificationTarget.length === 0) {
    return null;
  }

  const rawHint = readSafeOwnProp(claim, 'txtRecordHint');
  if (rawHint === undefined || rawHint === null) {
    return { verificationTarget };
  }
  if (typeof rawHint !== 'string') {
    return null;
  }
  const txtRecordHint = sanitizeClaimInlineString(
    rawHint,
    MAX_CLAIM_TXT_RECORD_HINT_LEN
  );
  if (txtRecordHint.length === 0) {
    return null;
  }
  return { verificationTarget, txtRecordHint };
}

export function sanitizeExpertClaimServerError(
  data: unknown
): string | undefined {
  if (!isPlainRecord(data) || hasUnsafeOwnClaimKey(data)) {
    return undefined;
  }
  const rawError = readSafeOwnProp(data, 'error');
  if (typeof rawError !== 'string') {
    return undefined;
  }
  const cleaned = sanitizeClaimInlineString(rawError, MAX_CLAIM_ERROR_LEN);
  return cleaned.length > 0 ? cleaned : undefined;
}

function readClaimResponseHeaderSafe(
  response: unknown,
  headerName: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const headers = (response as { headers?: unknown }).headers;
    if (headers === null || headers === undefined) {
      return { ok: true, value: null };
    }
    if (
      typeof headers !== 'object' ||
      typeof (headers as { get?: unknown }).get !== 'function'
    ) {
      return { ok: false };
    }
    const raw = (headers as { get: (name: string) => unknown }).get(headerName);
    if (raw === null || raw === undefined) {
      return { ok: true, value: null };
    }
    return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function hasExplicitNonJsonClaimContentType(response: unknown): boolean {
  const header = readClaimResponseHeaderSafe(response, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_CLAIM_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !CLAIM_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedClaimContentLength(
  response: unknown,
  maxBytes: number
): boolean {
  const header = readClaimResponseHeaderSafe(response, 'content-length');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_CLAIM_CONTENT_LENGTH_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  const parts = trimmed.split(',');
  let firstDeclared: number | null = null;
  for (const part of parts) {
    const token = part.trim();
    if (!STRICT_NON_NEGATIVE_INT_RE.test(token)) return true;
    const declared = Number(token);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return true;
    }
    if (firstDeclared === null) {
      firstDeclared = declared;
    } else if (firstDeclared !== declared) {
      return true;
    }
  }
  return false;
}

async function raceClaimWorkWithSignal<T>(
  work: () => Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (isSignalAbortedSafe(signal)) {
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_CLAIM_RACE> | null = signal
    ? new Promise<typeof ABORTED_CLAIM_RACE>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          resolve(ABORTED_CLAIM_RACE);
          return;
        }
        onAbort = () => {
          resolve(ABORTED_CLAIM_RACE);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          resolve(ABORTED_CLAIM_RACE);
        }
      })
    : null;

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noopClaim, noopClaim);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_CLAIM_RACE || isSignalAbortedSafe(signal)) {
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (isSignalAbortedSafe(signal)) {
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener teardown failures on custom signals.
      }
    }
  }
}

export async function readExpertClaimJsonSafely(
  response: Response,
  signal?: AbortSignal,
  maxBytes: number = MAX_EXPERT_CLAIM_RESPONSE_BYTES
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (!response || typeof response !== 'object') {
    return { ok: false, aborted: false };
  }
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: true };
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: false };
  }

  let hasStreamBody = false;
  try {
    const body = response.body;
    hasStreamBody = body != null && typeof body.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: false };
  }

  if (hasStreamBody) {
    const bounded = await readBoundedJsonResponse(response, maxBytes, signal);
    if (!bounded.ok) {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: bounded.aborted };
    }
    return { ok: true, value: bounded.value };
  }

  let textFn: unknown;
  try {
    textFn = response.text;
  } catch {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: false };
  }

  if (typeof textFn === 'function') {
    try {
      const raced = await raceClaimWorkWithSignal(
        () => (textFn as (this: unknown) => Promise<unknown>).call(response),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: true };
      }
      if (typeof raced.value !== 'string') {
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
      const rawText = raced.value;
      if (rawText.length > maxBytes || utf8ByteLength(rawText) > maxBytes) {
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: isSignalAbortedSafe(signal) };
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = response.json;
  } catch {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: false };
  }

  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: false };
  }

  try {
    const raced = await raceClaimWorkWithSignal(
      () => (jsonFn as (this: unknown) => Promise<unknown>).call(response),
      signal
    );
    if (raced.aborted) {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: true };
    }
    const value = raced.value;
    if (value !== undefined) {
      const serialized = JSON.stringify(value);
      if (
        typeof serialized === 'string' &&
        (serialized.length > maxBytes || utf8ByteLength(serialized) > maxBytes)
      ) {
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
    }
    return { ok: true, value };
  } catch {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: isSignalAbortedSafe(signal) };
  }
}

function resolveClaimTimeoutMs(rawTimeoutMs: unknown): number {
  if (
    typeof rawTimeoutMs !== 'number' ||
    !Number.isFinite(rawTimeoutMs) ||
    rawTimeoutMs <= 0
  ) {
    return DEFAULT_EXPERT_CLAIM_TIMEOUT_MS;
  }
  return Math.max(
    1,
    Math.min(Math.floor(rawTimeoutMs), MAX_EXPERT_CLAIM_TIMEOUT_MS)
  );
}

function resolveClaimMaxResponseBytes(rawMaxBytes: unknown): number {
  if (rawMaxBytes === undefined) {
    return MAX_EXPERT_CLAIM_RESPONSE_BYTES;
  }
  if (
    typeof rawMaxBytes !== 'number' ||
    !Number.isFinite(rawMaxBytes) ||
    rawMaxBytes < 0
  ) {
    return -1;
  }
  return Math.floor(rawMaxBytes);
}

/**
 * Submits an expert profile claim request with AbortController cancellation for
 * re-submissions and unmount cleanup, bounded request timeout, strict response
 * metadata/content-type/size guards, strict claim envelope validation, and
 * stale-response body cancellation.
 */
export async function submitExpertClaimWithAbort(
  slug: string,
  payload: ExpertClaimPayload,
  abortRef: { current: AbortController | null },
  callbacks: SubmitExpertClaimCallbacks,
  fetchImpl: typeof fetch = fetch,
  options?: SubmitExpertClaimOptions
): Promise<SubmitExpertClaimOutcome> {
  try {
    abortRef.current?.abort();
  } catch {
    // Ignore abort failures on previous controller.
  }
  const controller = new AbortController();
  abortRef.current = controller;

  const effectiveTimeoutMs = resolveClaimTimeoutMs(options?.timeoutMs);
  const maxResponseBytes = resolveClaimMaxResponseBytes(
    options?.maxResponseBytes
  );
  const setTimeoutImpl =
    options?.setTimeoutFn ??
    ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimeoutImpl =
    options?.clearTimeoutFn ??
    ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  let timedOut = false;
  let abortedByError = false;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timeoutId !== null) {
      try {
        clearTimeoutImpl(timeoutId);
      } catch {
        // Ignore timer cleanup failures.
      }
      timeoutId = null;
    }
  };

  const isCurrentSafe = (): boolean => {
    try {
      return Boolean(callbacks.isCurrent());
    } catch {
      return false;
    }
  };

  const isSupersededOrUnmounted = (): boolean =>
    abortRef.current !== controller || !isCurrentSafe();

  const isExternallyAborted = (): boolean =>
    isSupersededOrUnmounted() ||
    (isSignalAbortedSafe(controller.signal) && !timedOut);

  type InternalSettlement =
    | { readonly kind: 'ok'; readonly claim: ParsedExpertClaimSuccess }
    | {
        readonly kind: 'error';
        readonly status: number;
        readonly serverError?: string;
      }
    | { readonly kind: 'aborted' };

  const evaluateResponse = async (
    response: Response
  ): Promise<InternalSettlement> => {
    if (isExternallyAborted()) {
      cancelUnreadResponseBody(response);
      return { kind: 'aborted' };
    }
    if (timedOut) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: 0 };
    }
    if (!response || typeof response !== 'object') {
      return { kind: 'error', status: 0 };
    }

    let resOk: unknown;
    let resStatus: unknown;
    let resType: unknown;
    let resRedirected: unknown;
    try {
      resOk = (response as { ok?: unknown }).ok;
      resStatus = (response as { status?: unknown }).status;
      resType = (response as { type?: unknown }).type;
      resRedirected = (response as { redirected?: unknown }).redirected;
    } catch {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: 0 };
    }

    if (
      resType !== undefined &&
      (typeof resType !== 'string' ||
        (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
    ) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: 0 };
    }

    if (resRedirected !== undefined && resRedirected !== false) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: 0 };
    }

    if (
      typeof resOk !== 'boolean' ||
      typeof resStatus !== 'number' ||
      !Number.isInteger(resStatus) ||
      resStatus < 100 ||
      resStatus > 599
    ) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: 0 };
    }

    if (
      resStatus === 204 ||
      resStatus === 205 ||
      resStatus === 304 ||
      resStatus < 200 ||
      (resStatus >= 300 && resStatus < 400)
    ) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: resStatus };
    }

    const is2xx = isValidExpertClaim2xxStatus(resStatus);
    if (resOk && !is2xx) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: resStatus };
    }

    if (
      maxResponseBytes < 0 ||
      hasExplicitNonJsonClaimContentType(response) ||
      hasInvalidOrOversizedClaimContentLength(response, maxResponseBytes)
    ) {
      cancelUnreadResponseBody(response);
      return { kind: 'error', status: resStatus };
    }

    const bodyResult = await readExpertClaimJsonSafely(
      response,
      controller.signal,
      maxResponseBytes
    );

    if (isExternallyAborted()) {
      return { kind: 'aborted' };
    }
    if (timedOut) {
      return { kind: 'error', status: 0 };
    }
    if (!bodyResult.ok) {
      if (bodyResult.aborted) {
        return { kind: 'aborted' };
      }
      return { kind: 'error', status: resStatus };
    }

    if (resOk && is2xx) {
      const parsedClaim = parseExpertClaimSuccessEnvelope(bodyResult.value);
      if (parsedClaim) {
        return { kind: 'ok', claim: parsedClaim };
      }
    }

    return {
      kind: 'error',
      status: resStatus,
      serverError: sanitizeExpertClaimServerError(bodyResult.value),
    };
  };

  try {
    timeoutId = setTimeoutImpl(() => {
      timeoutId = null;
      if (isSignalAbortedSafe(controller.signal) || isSupersededOrUnmounted()) {
        return;
      }
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // Ignore abort failures on custom AbortController.
      }
    }, effectiveTimeoutMs);

    const settlement = await new Promise<InternalSettlement>((resolve) => {
      let fetchSettled = false;
      const resolveOnce = (result: InternalSettlement): void => {
        resolve(result);
      };

      const onFetchAbort = (): void => {
        if (fetchSettled) return;
        fetchSettled = true;
        if (isExternallyAborted()) {
          resolveOnce({ kind: 'aborted' });
          return;
        }
        if (timedOut) {
          resolveOnce({ kind: 'error', status: 0 });
          return;
        }
        resolveOnce({ kind: 'aborted' });
      };

      let fetchPromise: Promise<Response>;
      try {
        const bodyJson = JSON.stringify(payload);
        const rawFetch = fetchImpl(
          `/api/v1/rate/reviewers/${encodeURIComponent(slug)}/claim`,
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: bodyJson,
            redirect: 'error',
            signal: controller.signal,
          }
        );
        fetchPromise = Promise.resolve(rawFetch);
      } catch (err) {
        fetchSettled = true;
        if (isExternallyAborted()) {
          resolveOnce({ kind: 'aborted' });
          return;
        }
        if (timedOut) {
          resolveOnce({ kind: 'error', status: 0 });
          return;
        }
        if (isAbortErrorSafe(err)) {
          abortedByError = true;
          resolveOnce({ kind: 'aborted' });
          return;
        }
        resolveOnce({ kind: 'error', status: 0 });
        return;
      }

      try {
        controller.signal.addEventListener('abort', onFetchAbort, {
          once: true,
        });
      } catch {
        // Ignore custom signal listener errors.
      }

      fetchPromise.then(
        (response) => {
          try {
            controller.signal.removeEventListener('abort', onFetchAbort);
          } catch {
            // Ignore custom signal listener teardown errors.
          }
          if (fetchSettled) {
            cancelUnreadResponseBody(response);
            return;
          }
          fetchSettled = true;
          evaluateResponse(response).then(resolveOnce, (err) => {
            cancelUnreadResponseBody(response);
            if (isExternallyAborted()) {
              resolveOnce({ kind: 'aborted' });
              return;
            }
            if (timedOut) {
              resolveOnce({ kind: 'error', status: 0 });
              return;
            }
            if (isAbortErrorSafe(err)) {
              abortedByError = true;
              resolveOnce({ kind: 'aborted' });
              return;
            }
            resolveOnce({ kind: 'error', status: 0 });
          });
        },
        (err) => {
          try {
            controller.signal.removeEventListener('abort', onFetchAbort);
          } catch {
            // Ignore custom signal listener teardown errors.
          }
          if (fetchSettled) {
            return;
          }
          fetchSettled = true;
          if (isExternallyAborted()) {
            resolveOnce({ kind: 'aborted' });
            return;
          }
          if (timedOut) {
            resolveOnce({ kind: 'error', status: 0 });
            return;
          }
          if (isAbortErrorSafe(err)) {
            abortedByError = true;
            resolveOnce({ kind: 'aborted' });
            return;
          }
          resolveOnce({ kind: 'error', status: 0 });
        }
      );
    });

    if (settlement.kind === 'aborted' || isExternallyAborted()) {
      return 'aborted';
    }
    if (settlement.kind === 'ok') {
      callbacks.onSuccess(settlement.claim);
      return 'ok';
    }
    callbacks.onError(settlement.status, settlement.serverError);
    return 'error';
  } finally {
    clearTimer();
    const shouldFinish = !isExternallyAborted() && !abortedByError;
    if (abortRef.current === controller) {
      abortRef.current = null;
    }
    if (shouldFinish) {
      callbacks.onFinish();
    }
  }
}

export function resetExpertClaimSubmissionRefs(
  refs: ExpertClaimSubmissionRefs,
  options?: { readonly unmount?: boolean }
): void {
  if (options?.unmount) {
    refs.isMountedRef.current = false;
  }
  refs.claimRequestSeqRef.current += 1;
  refs.claimSubmittingRef.current = false;
  const active = refs.claimAbortControllerRef.current;
  refs.claimAbortControllerRef.current = null;
  try {
    active?.abort();
  } catch {
    // Ignore abort errors during cleanup.
  }
}

export async function runExpertClaimSubmission(params: {
  readonly slug: string;
  readonly payload: ExpertClaimPayload;
  readonly refs: ExpertClaimSubmissionRefs;
  readonly onStart: () => void;
  readonly onSuccess: SubmitExpertClaimCallbacks['onSuccess'];
  readonly onError: SubmitExpertClaimCallbacks['onError'];
  readonly onFinish: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly options?: SubmitExpertClaimOptions;
}): Promise<SubmitExpertClaimOutcome | 'locked'> {
  const {
    slug,
    payload,
    refs,
    onStart,
    onSuccess,
    onError,
    onFinish,
    fetchImpl,
    options,
  } = params;

  if (!refs.isMountedRef.current || refs.claimSubmittingRef.current) {
    return 'locked';
  }

  refs.claimSubmittingRef.current = true;
  const requestSeq = refs.claimRequestSeqRef.current + 1;
  refs.claimRequestSeqRef.current = requestSeq;

  let finished = false;
  const finalizeOnce = (): void => {
    if (finished) return;
    finished = true;
    if (refs.claimRequestSeqRef.current === requestSeq) {
      refs.claimSubmittingRef.current = false;
      if (refs.isMountedRef.current) {
        onFinish();
      }
    }
  };

  try {
    onStart();
    return await submitExpertClaimWithAbort(
      slug,
      payload,
      refs.claimAbortControllerRef,
      {
        isCurrent: () =>
          refs.isMountedRef.current &&
          refs.claimRequestSeqRef.current === requestSeq,
        onSuccess,
        onError,
        onFinish: finalizeOnce,
      },
      fetchImpl,
      options
    );
  } finally {
    finalizeOnce();
  }
}

const RANK_PILL_CLASS: Readonly<Record<ReviewerRankTier, string>> = {
  bronze: styles.rankPillBronze ?? '',
  silver: styles.rankPillSilver ?? '',
  gold: styles.rankPillGold ?? '',
  platinum: styles.rankPillPlatinum ?? '',
  diamond: styles.rankPillDiamond ?? '',
};

/**
 * Crisp geometric inline SVG rank emblems replacing raw platform emojis.
 * Decorative alongside the adjacent localized rank label (`aria-hidden="true"`).
 */
export function RankTierEmblem({ tier }: { readonly tier: ReviewerRankTier }) {
  switch (tier) {
    case 'bronze':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="bronze"
        >
          <path
            d="M8 1.75L13 4v4c0 3.05-2.1 5.3-5 6.25C5.1 13.3 3 11.05 3 8V4l5-2.25Z"
            fill="currentColor"
            fillOpacity={0.22}
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
          <circle cx={8} cy={8} r={2} fill="currentColor" />
        </svg>
      );
    case 'silver':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="silver"
        >
          <path
            d="M8 1.5L13.25 4.25v4.1c0 2.95-2.15 5.15-5.25 6.15-3.1-1-5.25-3.2-5.25-6.15v-4.1L8 1.5Z"
            fill="currentColor"
            fillOpacity={0.22}
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
          <path
            d="M5.5 8.2L8 6l2.5 2.2M5.5 10.6L8 8.4l2.5 2.2"
            stroke="currentColor"
            strokeWidth={1.3}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'gold':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="gold"
        >
          <path
            d="M8 1.6l1.85 3.75 4.15.6-3 2.92.71 4.13L8 11.05 4.29 13l.71-4.13-3-2.92 4.15-.6L8 1.6Z"
            fill="currentColor"
            fillOpacity={0.26}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'platinum':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="platinum"
        >
          <polygon
            points="8,1.5 13.5,4.75 13.5,11.25 8,14.5 2.5,11.25 2.5,4.75"
            fill="currentColor"
            fillOpacity={0.22}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <polygon points="8,4.6 10.8,8 8,11.4 5.2,8" fill="currentColor" />
        </svg>
      );
    case 'diamond':
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
          className={styles.rankEmblem}
          data-rank-emblem="diamond"
        >
          <path
            d="M4.4 2.2h7.2l2.6 3.8L8 14 1.8 6l2.6-3.8Z"
            fill="currentColor"
            fillOpacity={0.24}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <path
            d="M2.2 6h11.6M5.8 6L8 13.6 10.2 6M4.4 2.2L5.8 6M11.6 2.2L10.2 6"
            stroke="currentColor"
            strokeWidth={1.1}
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

const MAX_AVATAR_URL_LEN = 2_048;
const QUERY_URL_SYNC_DEBOUNCE_MS = 250;
const AVATAR_UNSAFE_CHARS_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const AVATAR_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function isSafeAvatarUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_AVATAR_URL_LEN ||
    AVATAR_UNSAFE_CHARS_RE.test(trimmed) ||
    AVATAR_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return false;
  }
  if (trimmed.startsWith('/')) {
    return (
      !trimmed.startsWith('//') &&
      !trimmed.startsWith('/\\') &&
      !trimmed.includes('\\')
    );
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname.length > 0 &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

function initialsFromName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return 'R';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function ReviewerAvatar({
  avatarUrl,
  displayName,
  initials,
  isExpert,
}: {
  readonly avatarUrl: string | null;
  readonly displayName: string;
  readonly initials: string;
  readonly isExpert: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const safeSrc = isSafeAvatarUrl(avatarUrl) ? avatarUrl.trim() : null;
  const showImage = safeSrc !== null && failedSrc !== safeSrc;

  // Catch images that already failed during SSR before React attached onError.
  useEffect(() => {
    const el = imgRef.current;
    if (safeSrc && el && el.complete && el.naturalWidth === 0) {
      setFailedSrc(safeSrc);
    }
  }, [safeSrc]);

  return (
    <div className={`${styles.avatar} ${isExpert ? styles.avatarExpert : ''}`}>
      {showImage ? (
        <img
          ref={imgRef}
          src={safeSrc}
          alt={displayName}
          className={styles.avatarImg}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedSrc(safeSrc)}
        />
      ) : (
        initials
      )}
    </div>
  );
}

const BIO_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const BIO_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function hasSpeakableBio(rawBio: string | null | undefined): boolean {
  if (typeof rawBio !== 'string') return false;
  return (
    rawBio
      .replace(BIO_LONE_SURROGATE_RE, '')
      .replace(BIO_CONTROL_CHARS_RE, ' ')
      .trim().length > 0
  );
}

function ReviewerBreadcrumb({
  locale,
  homeLabel,
  displayName,
}: {
  readonly locale: string;
  readonly homeLabel: string;
  readonly displayName: string;
}) {
  const breadcrumbAriaLabel = locale === 'en' ? 'Breadcrumb' : 'Đường dẫn';
  return (
    <nav
      aria-label={breadcrumbAriaLabel}
      data-testid="breadcrumb"
      className="mb-[12px]"
    >
      <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
        <li>
          <IntentLink
            href="/"
            data-slot="link"
            className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0 [@media(pointer:coarse)]:min-h-[44px]"
          >
            {homeLabel}
          </IntentLink>
        </li>
        <li aria-hidden="true" className="text-fg-muted">
          /
        </li>
        <li
          aria-current="page"
          className="min-w-0 max-w-full font-semibold wrap-anywhere text-fg-primary"
        >
          {displayName}
        </li>
      </ol>
    </nav>
  );
}

export default function ReviewerProfileClient({
  profile,
  claimEnabled = false,
  homeLabel,
}: ReviewerProfileClientProps) {
  const t = useTranslations('reviewers');
  const tNav = useTranslations('rate.nav');
  const locale = useLocale();
  const isExpert = profile.profileKind !== 'rate_member';
  const isVerifiedExpert = profile.profileKind === 'verified_expert';
  const profileMode: 'member' | 'expert' = isExpert ? 'expert' : 'member';
  const hasCleanBio = hasSpeakableBio(profile.bio);

  let resolvedHomeLabel = locale === 'en' ? 'Home' : 'Trang chủ';
  if (homeLabel && homeLabel.trim().length > 0) {
    resolvedHomeLabel = homeLabel.trim();
  } else if (typeof tNav.has !== 'function' || tNav.has('home')) {
    try {
      const translatedHome = tNav('home');
      if (
        translatedHome &&
        translatedHome !== 'home' &&
        !translatedHome.startsWith('rate.nav.')
      ) {
        resolvedHomeLabel = translatedHome.trim();
      }
    } catch {
      // Keep locale fallback when nav translation is unavailable.
    }
  }

  const [reviewFilter, setReviewFilter] = useState<ReviewerReviewFilter>(
    DEFAULT_REVIEWER_REVIEW_FILTER
  );
  const [reviewSort, setReviewSort] = useState<ReviewerReviewSort>(
    DEFAULT_REVIEWER_REVIEW_SORT
  );
  const [reviewQuery, setReviewQuery] = useState('');
  const latestQueryRef = useRef('');
  const querySyncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const committedUrlStateRef = useRef<ReviewerProfileUrlState>(
    DEFAULT_REVIEWER_PROFILE_URL_STATE
  );

  const clearPendingQuerySync = useCallback(() => {
    if (querySyncTimeoutRef.current !== null) {
      clearTimeout(querySyncTimeoutRef.current);
      querySyncTimeoutRef.current = null;
    }
  }, []);

  const [helpfulState, setHelpfulState] = useState<Record<string, boolean>>({});
  const [superDelta, setSuperDelta] = useState<Record<string, number>>({});

  const [claimMethod, setClaimMethod] =
    useState<ExpertClaimMethod>('email_domain');
  const [contactEmail, setContactEmail] = useState('');
  const [domainInput, setDomainInput] = useState(
    profile.expertSource?.domain ?? ''
  );
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimFeedback, setClaimFeedback] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  const claimAbortControllerRef = useRef<AbortController | null>(null);
  const claimRequestSeqRef = useRef(0);
  const claimSubmittingRef = useRef(false);
  const isMountedRef = useRef(true);
  const claimEmailTabRef = useRef<HTMLButtonElement | null>(null);
  const claimDnsTabRef = useRef<HTMLButtonElement | null>(null);

  const handleClaimTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const nextMethod: ExpertClaimMethod =
      event.key === 'Home'
        ? 'email_domain'
        : event.key === 'End'
          ? 'dns_txt'
          : claimMethod === 'email_domain'
            ? 'dns_txt'
            : 'email_domain';
    setClaimMethod(nextMethod);
    const nextRef =
      nextMethod === 'email_domain' ? claimEmailTabRef : claimDnsTabRef;
    nextRef.current?.focus();
  };

  const syncUrlState = useCallback(
    (nextState: ReviewerProfileUrlState) => {
      const normalized = normalizeReviewerProfileUrlStateForMode(
        nextState,
        profileMode
      );
      committedUrlStateRef.current = normalized;
      if (typeof window === 'undefined') return;
      try {
        syncReviewerProfileHistory(
          window.location,
          window.history,
          normalized,
          {
            expectedSlug: profile.slug,
          }
        );
      } catch {
        // Ignore restricted location/history access in sandboxed contexts.
      }
    },
    [profile.slug, profileMode]
  );

  // Abort any in-flight expert claim submission and clear timers on unmount.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      clearPendingQuerySync();
      resetExpertClaimSubmissionRefs(
        {
          isMountedRef,
          claimRequestSeqRef,
          claimAbortControllerRef,
          claimSubmittingRef,
        },
        { unmount: true }
      );
    };
  }, [clearPendingQuerySync]);

  // Reset per-profile claim state when navigating between reviewer slugs.
  useEffect(() => {
    clearPendingQuerySync();
    resetExpertClaimSubmissionRefs({
      isMountedRef,
      claimRequestSeqRef,
      claimAbortControllerRef,
      claimSubmittingRef,
    });
    setClaimSubmitting(false);
    setClaimFeedback(null);
    setClaimMethod('email_domain');
    setContactEmail('');
    setDomainInput(profile.expertSource?.domain ?? '');
  }, [profile.slug, profile.expertSource?.domain, clearPendingQuerySync]);

  // Hydrate shareable ?filter=&sort=&q= URL state on mount via History API
  // while keeping /reviewers/[slug] ISR (revalidate = 120).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (!isReviewerProfilePathname(window.location.pathname, profile.slug)) {
        return;
      }
      clearPendingQuerySync();
      const liveState = normalizeReviewerProfileUrlStateForMode(
        parseReviewerProfileUrlState(window.location.search),
        profileMode
      );
      committedUrlStateRef.current = liveState;
      latestQueryRef.current = liveState.q;
      setReviewFilter(liveState.filter);
      setReviewSort(liveState.sort);
      setReviewQuery(liveState.q);
      syncReviewerProfileHistory(window.location, window.history, liveState, {
        expectedSlug: profile.slug,
      });
    } catch {
      // Ignore restricted location/history access in sandboxed contexts.
    }
  }, [profile.slug, profileMode, clearPendingQuerySync]);

  // Keep filter, sort, and search synchronized on browser Back/Forward (popstate).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      try {
        if (
          !isReviewerProfilePathname(window.location.pathname, profile.slug)
        ) {
          return;
        }
        clearPendingQuerySync();
        const parsed = normalizeReviewerProfileUrlStateForMode(
          parseReviewerProfileUrlState(window.location.search),
          profileMode
        );
        const current = committedUrlStateRef.current;
        if (
          parsed.filter === current.filter &&
          parsed.sort === current.sort &&
          parsed.q === current.q
        ) {
          return;
        }
        committedUrlStateRef.current = parsed;
        latestQueryRef.current = parsed.q;
        setReviewFilter(parsed.filter);
        setReviewSort(parsed.sort);
        setReviewQuery(parsed.q);
      } catch {
        // Ignore restricted location access on popstate.
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [profile.slug, profileMode, clearPendingQuerySync]);

  const activeUrlState = useMemo<ReviewerProfileUrlState>(
    () =>
      normalizeReviewerProfileUrlStateForMode(
        {
          filter: reviewFilter,
          sort: reviewSort,
          q: reviewQuery,
        },
        profileMode
      ),
    [reviewFilter, reviewSort, reviewQuery, profileMode]
  );

  const isDefaultReviewsState =
    isDefaultReviewerProfileUrlState(activeUrlState);

  const verifiedReviewCount = useMemo(
    () => profile.recentReviews.filter((item) => item.verifiedPurchase).length,
    [profile.recentReviews]
  );

  const filteredMemberReviews = useMemo(
    () => filterAndSortMemberReviews(profile.recentReviews, activeUrlState),
    [profile.recentReviews, activeUrlState]
  );

  const filteredExpertScores = useMemo(
    () => filterAndSortExpertScores(profile.recentExpertScores, activeUrlState),
    [profile.recentExpertScores, activeUrlState]
  );

  const handleFilterChange = (nextFilter: ReviewerReviewFilter) => {
    clearPendingQuerySync();
    setReviewFilter(nextFilter);
    syncUrlState({
      ...committedUrlStateRef.current,
      filter: nextFilter,
      q: latestQueryRef.current,
    });
  };

  const handleSortChange = (nextRawSort: string) => {
    clearPendingQuerySync();
    const nextSort = sanitizeReviewerReviewSort(nextRawSort);
    setReviewSort(nextSort);
    syncUrlState({
      ...committedUrlStateRef.current,
      sort: nextSort,
      q: latestQueryRef.current,
    });
  };

  const handleQueryChange = (nextQuery: string) => {
    latestQueryRef.current = nextQuery;
    setReviewQuery(nextQuery);
    clearPendingQuerySync();
    if (nextQuery.trim().length === 0) {
      syncUrlState({
        ...committedUrlStateRef.current,
        q: '',
      });
      return;
    }
    querySyncTimeoutRef.current = setTimeout(() => {
      querySyncTimeoutRef.current = null;
      syncUrlState({
        ...committedUrlStateRef.current,
        q: latestQueryRef.current,
      });
    }, QUERY_URL_SYNC_DEBOUNCE_MS);
  };

  const handleResetFilters = () => {
    clearPendingQuerySync();
    latestQueryRef.current = '';
    setReviewFilter(DEFAULT_REVIEWER_REVIEW_FILTER);
    setReviewSort(DEFAULT_REVIEWER_REVIEW_SORT);
    setReviewQuery('');
    syncUrlState(DEFAULT_REVIEWER_PROFILE_URL_STATE);
  };

  const initials = initialsFromName(profile.displayName);
  const rankLabel = t(`rank.${profile.rankTier}`);
  const rankPillClass = RANK_PILL_CLASS[profile.rankTier];
  const nextTierLabel = profile.rankProgress.nextTier
    ? t(`rank.${profile.rankProgress.nextTier}`)
    : null;

  const formatWeight = (value: number) => `${formatDecimal(value, locale, 1)}x`;
  const formatLabWeight = (value: number) =>
    `${formatDecimal(value, locale, 2)}x`;

  const toggleHelpful = (reviewId: string) => {
    setHelpfulState((prev) => ({ ...prev, [reviewId]: !prev[reviewId] }));
  };

  const triggerSuperUpvote = (reviewId: string) => {
    setSuperDelta((prev) => ({
      ...prev,
      [reviewId]: (prev[reviewId] ?? 0) + 1,
    }));
  };

  const handleClaimSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (claimSubmittingRef.current) return;

    const payload: ExpertClaimPayload =
      claimMethod === 'email_domain'
        ? { method: 'email_domain', contactEmail: contactEmail.trim() }
        : { method: 'dns_txt', domain: domainInput.trim() };

    await runExpertClaimSubmission({
      slug: profile.slug,
      payload,
      refs: {
        isMountedRef,
        claimRequestSeqRef,
        claimAbortControllerRef,
        claimSubmittingRef,
      },
      onStart: () => {
        setClaimSubmitting(true);
        setClaimFeedback(null);
      },
      onSuccess: ({ verificationTarget, txtRecordHint }) => {
        setClaimFeedback({
          ok: true,
          text: txtRecordHint
            ? t('claimSuccessDns', {
                target: verificationTarget,
                txtRecord: txtRecordHint,
              })
            : t('claimSuccessEmail', { target: verificationTarget }),
        });
      },
      onError: (status, serverError) => {
        if (status === 401 || status === 403) {
          setClaimFeedback({ ok: false, text: t('claimAuthRequired') });
        } else if (status === 429) {
          setClaimFeedback({ ok: false, text: t('claimRateLimited') });
        } else if (status === 503) {
          setClaimFeedback({ ok: false, text: t('claimUnavailable') });
        } else {
          setClaimFeedback({
            ok: false,
            text: serverError || t('claimErrorGeneric'),
          });
        }
      },
      onFinish: () => {
        setClaimSubmitting(false);
      },
    });
  };

  if (isExpert) {
    const source = profile.expertSource;
    const isAutomatedBenchmark = isAutomatedBenchmarkSource({
      slug: source?.slug ?? profile.slug,
      domain: source?.domain,
      sourceKind: source?.sourceKind,
    });
    const domain = source?.domain ?? `${profile.slug}.com`;
    const citationCount =
      source?.citationCount ?? profile.recentExpertScores.length;
    const labMultiplier = source?.labWeightMultiplier ?? 1.2;
    const categoryCount = source?.categoryCount ?? 1;
    const sourceKindKey = source?.sourceKind ?? 'lab_benchmark';
    const expertSortValue: 'newest' | 'rating_desc' =
      reviewSort === 'rating_desc' ? 'rating_desc' : 'newest';

    return (
      <div className={styles.root} data-testid="reviewer-profile-expert">
        <ReviewerBreadcrumb
          locale={locale}
          homeLabel={resolvedHomeLabel}
          displayName={profile.displayName}
        />
        <div className={styles.layout}>
          <div className={styles.main}>
            <section className={styles.card}>
              <div className={styles.heroRow}>
                <ReviewerAvatar
                  avatarUrl={profile.avatarUrl}
                  displayName={profile.displayName}
                  initials={initials}
                  isExpert
                />

                <div className={styles.heroBody}>
                  <div className={styles.badgeRow}>
                    <span className={`${styles.pill} ${styles.pillExpert}`}>
                      {isAutomatedBenchmark
                        ? t('sourceKindAutomatedBenchmark')
                        : t(`sourceKind.${sourceKindKey}`)}
                    </span>
                    <span
                      className={`${styles.pill} ${
                        isVerifiedExpert || isAutomatedBenchmark
                          ? styles.pillGood
                          : ''
                      }`}
                      data-testid="expert-claim-status"
                    >
                      {isAutomatedBenchmark
                        ? t('automatedBenchmarkStatusFirstParty')
                        : isVerifiedExpert
                          ? t('expertStatusVerified')
                          : t('expertStatusUnclaimed')}
                    </span>
                  </div>
                  <h1 className={styles.displayName}>{profile.displayName}</h1>
                  {hasCleanBio ? (
                    <p className={styles.bio} data-speakable="reviewer-bio">
                      {profile.bio}
                    </p>
                  ) : (
                    <p className={styles.bio}>
                      {isAutomatedBenchmark
                        ? t('automatedBenchmarkDefaultBio')
                        : t('expertDefaultBio', { domain })}
                    </p>
                  )}
                </div>
              </div>

              <div className={styles.statsGrid}>
                <div className={styles.statTile}>
                  <div className={`${styles.statVal} ${styles.statValExpert}`}>
                    {formatNumber(citationCount, locale)}
                  </div>
                  <div className={styles.statLbl}>{t('statCitations')}</div>
                </div>
                <div className={styles.statTile}>
                  <div className={styles.statVal}>
                    {formatLabWeight(labMultiplier)}
                  </div>
                  <div className={styles.statLbl}>{t('statLabWeight')}</div>
                </div>
                <div className={styles.statTile}>
                  <div className={styles.statVal}>
                    {formatNumber(categoryCount, locale)}
                  </div>
                  <div className={styles.statLbl}>{t('statCategories')}</div>
                </div>
                <div className={styles.statTile}>
                  <div className={styles.statVal}>{domain}</div>
                  <div className={styles.statLbl}>{t('statDomain')}</div>
                </div>
              </div>
            </section>

            <section className={styles.card}>
              <div className={styles.reviewsHeader}>
                <h2 className={styles.sectionTitle}>
                  {t('recentReviewsTitle')}
                </h2>
                {profile.recentExpertScores.length > 0 &&
                !isDefaultReviewsState ? (
                  <span className={styles.reviewsCount} aria-live="polite">
                    {t('reviewsCountShowing', {
                      shown: formatNumber(filteredExpertScores.length, locale),
                      total: formatNumber(
                        profile.recentExpertScores.length,
                        locale
                      ),
                    })}
                  </span>
                ) : null}
              </div>
              {profile.recentExpertScores.length === 0 ? (
                <p className={styles.emptyText}>
                  {t(
                    isAutomatedBenchmark
                      ? 'emptyAutomatedBenchmarkScores'
                      : 'emptyExpertScores'
                  )}
                </p>
              ) : (
                <>
                  <div
                    className={styles.reviewsToolbar}
                    role="region"
                    aria-label={t('reviewsToolbarAria')}
                    data-testid="reviewer-reviews-toolbar"
                  >
                    <div className={styles.searchWrap}>
                      <label
                        htmlFor="reviewer-expert-search"
                        className={styles.srOnly}
                      >
                        {t('searchLabel')}
                      </label>
                      <input
                        id="reviewer-expert-search"
                        type="search"
                        className={styles.searchInput}
                        value={reviewQuery}
                        onChange={(e) => handleQueryChange(e.target.value)}
                        placeholder={t('searchPlaceholder')}
                        maxLength={MAX_REVIEWER_SEARCH_QUERY_LENGTH}
                      />
                      {reviewQuery.length > 0 ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.searchClearBtn}`}
                          onClick={() => handleQueryChange('')}
                        >
                          {t('searchClear')}
                        </button>
                      ) : null}
                    </div>

                    <div className={styles.sortWrap}>
                      <label
                        htmlFor="reviewer-expert-sort"
                        className={styles.sortLabel}
                      >
                        {t('sortLabel')}
                      </label>
                      <select
                        id="reviewer-expert-sort"
                        className={styles.sortSelect}
                        value={expertSortValue}
                        onChange={(e) => handleSortChange(e.target.value)}
                      >
                        <option value="newest">{t('sortNewest')}</option>
                        <option value="rating_desc">
                          {t('sortRatingDesc')}
                        </option>
                      </select>
                    </div>
                  </div>

                  {filteredExpertScores.length === 0 ? (
                    <div className={styles.emptyFiltered} role="status">
                      <p className={styles.emptyText}>
                        {t('emptyFilteredReviews')}
                      </p>
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={handleResetFilters}
                      >
                        {t('resetFilters')}
                      </button>
                    </div>
                  ) : (
                    filteredExpertScores.map((item) => {
                      const safeSourceUrl = safeExternalHttpUrl(item.sourceUrl);
                      return (
                        <div key={item.id} className={styles.expertScoreRow}>
                          <div>
                            {item.targetHref ? (
                              <IntentLink
                                href={item.targetHref}
                                className={styles.reviewTitle}
                              >
                                {item.targetTitle}
                              </IntentLink>
                            ) : (
                              <strong className={styles.reviewTitle}>
                                {item.targetTitle}
                              </strong>
                            )}
                            <div>
                              {isAutomatedBenchmark ? (
                                <IntentLink
                                  href={AUTOMATED_BENCHMARK_METHODOLOGY_PATH}
                                  className={styles.expertScoreDomain}
                                >
                                  {t('automatedBenchmarkMethodologyCta')}
                                </IntentLink>
                              ) : safeSourceUrl ? (
                                <a
                                  href={safeSourceUrl}
                                  target="_blank"
                                  rel="noopener noreferrer nofollow"
                                  className={styles.expertScoreDomain}
                                >
                                  {item.sourceDomain ?? domain} ↗
                                </a>
                              ) : (
                                <span className={styles.expertScoreDomain}>
                                  {item.sourceDomain ?? domain}
                                </span>
                              )}
                            </div>
                          </div>
                          <ExpertStarRating
                            score10={item.score10}
                            variant="single"
                            compactLabel
                            size="sm"
                            isAutomatedBenchmark={isAutomatedBenchmark}
                          />
                        </div>
                      );
                    })
                  )}
                </>
              )}
            </section>
          </div>

          <aside className={styles.sidebar}>
            {isAutomatedBenchmark ? (
              <section
                className={`${styles.card} ${styles.cardExpertAccent}`}
                data-testid="automated-benchmark-methodology-card"
              >
                <h2 className={styles.sbTitle}>
                  <span>{t('sourceKindAutomatedBenchmark')}</span>
                  <span className={`${styles.pill} ${styles.pillGood}`}>
                    {t('automatedBenchmarkStatusFirstParty')}
                  </span>
                </h2>
                <p className={styles.bio}>
                  {t('automatedBenchmarkDefaultBio')}
                </p>
                <div className={styles.sidebarLinks}>
                  <IntentLink
                    href={AUTOMATED_BENCHMARK_METHODOLOGY_PATH}
                    className={`${styles.btn} ${styles.btnPrimary} ${styles.btnFull}`}
                  >
                    {t('automatedBenchmarkMethodologyCta')}
                  </IntentLink>
                </div>
              </section>
            ) : isVerifiedExpert ? (
              <section
                className={`${styles.card} ${styles.cardVerifiedAccent}`}
                data-testid="expert-verified-card"
              >
                <h2 className={styles.sbTitle}>
                  <span>{t('verifiedExpertTitle')}</span>
                  <span className={`${styles.pill} ${styles.pillGood}`}>
                    {t('expertStatusVerified')}
                  </span>
                </h2>
                <p className={styles.bio}>
                  {t('verifiedExpertSummary', {
                    domain,
                    count: formatNumber(citationCount, locale),
                  })}
                </p>
                <div className={styles.sidebarLinks}>
                  <IntentLink
                    href="/requests"
                    className={`${styles.btn} ${styles.btnFull}`}
                  >
                    {t('linkRequests')}
                  </IntentLink>
                </div>
              </section>
            ) : (
              <section
                className={`${styles.card} ${styles.cardExpertAccent}`}
                data-testid="expert-claim-card"
              >
                <h2 className={styles.sbTitle}>
                  <span>{t('claimTitle', { name: profile.displayName })}</span>
                  <span className={`${styles.pill} ${styles.pillExpert}`}>
                    {claimEnabled ? t('claimBadge') : t('claimSoonBadge')}
                  </span>
                </h2>

                <ul className={styles.claimBenefits}>
                  <li>✓ {t('claimBenefitVerify', { domain: `@${domain}` })}</li>
                  <li>
                    ✓{' '}
                    {t('claimBenefitMerge', {
                      count: formatNumber(citationCount, locale),
                    })}
                  </li>
                  <li>✓ {t('claimBenefitDirect')}</li>
                </ul>

                {claimEnabled ? (
                  <form
                    className={styles.claimForm}
                    onSubmit={handleClaimSubmit}
                    noValidate
                  >
                    <div
                      className={styles.segTabs}
                      role="tablist"
                      aria-label={t('claimMethodAria')}
                    >
                      <button
                        ref={claimEmailTabRef}
                        id="expert-claim-tab-email"
                        type="button"
                        role="tab"
                        aria-selected={claimMethod === 'email_domain'}
                        aria-controls="expert-claim-panel"
                        tabIndex={claimMethod === 'email_domain' ? 0 : -1}
                        className={`${styles.segTab} ${
                          claimMethod === 'email_domain'
                            ? styles.segTabActive
                            : ''
                        }`}
                        onClick={() => setClaimMethod('email_domain')}
                        onKeyDown={handleClaimTabKeyDown}
                      >
                        {t('claimMethodEmail')}
                      </button>
                      <button
                        ref={claimDnsTabRef}
                        id="expert-claim-tab-dns"
                        type="button"
                        role="tab"
                        aria-selected={claimMethod === 'dns_txt'}
                        aria-controls="expert-claim-panel"
                        tabIndex={claimMethod === 'dns_txt' ? 0 : -1}
                        className={`${styles.segTab} ${
                          claimMethod === 'dns_txt' ? styles.segTabActive : ''
                        }`}
                        onClick={() => setClaimMethod('dns_txt')}
                        onKeyDown={handleClaimTabKeyDown}
                      >
                        {t('claimMethodDns')}
                      </button>
                    </div>

                    <div
                      id="expert-claim-panel"
                      role="tabpanel"
                      aria-labelledby={
                        claimMethod === 'email_domain'
                          ? 'expert-claim-tab-email'
                          : 'expert-claim-tab-dns'
                      }
                    >
                      {claimMethod === 'email_domain' ? (
                        <div>
                          <label
                            htmlFor="expert-claim-email"
                            className={styles.fieldLabel}
                          >
                            {t('claimEmailLabel')}
                          </label>
                          <input
                            id="expert-claim-email"
                            type="email"
                            className={styles.input}
                            value={contactEmail}
                            onChange={(e) => setContactEmail(e.target.value)}
                            placeholder={`editor@${domain}`}
                            autoComplete="email"
                            required
                          />
                        </div>
                      ) : (
                        <div>
                          <label
                            htmlFor="expert-claim-domain"
                            className={styles.fieldLabel}
                          >
                            {t('claimDomainLabel')}
                          </label>
                          <input
                            id="expert-claim-domain"
                            type="text"
                            className={styles.input}
                            value={domainInput}
                            onChange={(e) => setDomainInput(e.target.value)}
                            placeholder={domain}
                            required
                          />
                          <div className={styles.statLbl}>
                            {t('claimDnsHint')}{' '}
                            <code className={styles.codeInline}>
                              rate-expert-verify={profile.slug}
                            </code>
                          </div>
                        </div>
                      )}
                    </div>

                    <button
                      type="submit"
                      className={`${styles.btn} ${styles.btnPrimary} ${styles.btnFull}`}
                      disabled={claimSubmitting}
                    >
                      {claimSubmitting
                        ? t('claimSubmitting')
                        : t('claimSubmitBtn')}
                    </button>

                    {claimFeedback ? (
                      <div
                        role="status"
                        className={`${styles.claimFeedback} ${
                          claimFeedback.ok
                            ? styles.claimFeedbackOk
                            : styles.claimFeedbackErr
                        }`}
                      >
                        {claimFeedback.text}
                      </div>
                    ) : null}
                  </form>
                ) : (
                  <div
                    className={styles.claimRolloutNotice}
                    data-testid="expert-claim-rollout-notice"
                    role="note"
                  >
                    {t('claimUnavailable')}
                  </div>
                )}
              </section>
            )}
          </aside>
        </div>
      </div>
    );
  }

  const unlockedCount = profile.achievements.filter((a) => a.unlocked).length;
  const totalAchievements = profile.achievements.length;
  const showVneidSoon = profile.identityLevel < 3;

  return (
    <div className={styles.root} data-testid="reviewer-profile-member">
      <ReviewerBreadcrumb
        locale={locale}
        homeLabel={resolvedHomeLabel}
        displayName={profile.displayName}
      />
      <div className={styles.layout}>
        <div className={styles.main}>
          <section className={styles.card}>
            <div className={styles.heroRow}>
              <ReviewerAvatar
                avatarUrl={profile.avatarUrl}
                displayName={profile.displayName}
                initials={initials}
                isExpert={false}
              />

              <div className={styles.heroBody}>
                <div className={styles.badgeRow}>
                  <span
                    className={`${styles.pill} ${rankPillClass}`}
                    data-testid="reviewer-rank-badge"
                  >
                    <RankTierEmblem tier={profile.rankTier} />
                    <span>
                      {rankLabel} · Lv.{profile.level}
                    </span>
                  </span>
                  <span
                    className={`${styles.pill} ${
                      profile.identityLevel > 0 ? styles.pillGood : ''
                    }`}
                  >
                    {t(`identity.${profile.identityLevelKey}`)}
                  </span>
                  {showVneidSoon ? (
                    <span className={styles.pill}>{t('vneidSoon')}</span>
                  ) : null}
                </div>

                <h1 className={styles.displayName}>{profile.displayName}</h1>
                {hasCleanBio ? (
                  <p className={styles.bio} data-speakable="reviewer-bio">
                    {profile.bio}
                  </p>
                ) : null}

                <div className={styles.xpHead}>
                  <span className={styles.xpNextLabel}>
                    {nextTierLabel && profile.rankProgress.nextLevel
                      ? t('xpNextRank', {
                          level: profile.rankProgress.nextLevel,
                          rank: nextTierLabel,
                        })
                      : t('xpMaxRank')}
                  </span>
                  <span className={styles.xpNumbers}>
                    {profile.rankProgress.nextThreshold
                      ? `${formatNumber(profile.trustXp, locale)} / ${formatNumber(profile.rankProgress.nextThreshold, locale)} XP`
                      : `${formatNumber(profile.trustXp, locale)} XP`}
                  </span>
                </div>
                <div
                  className={styles.progTrack}
                  role="progressbar"
                  aria-valuenow={Math.round(profile.rankProgress.percentage)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={t('xpProgressAria')}
                >
                  <div
                    className={styles.progFill}
                    style={{ width: `${profile.rankProgress.percentage}%` }}
                  />
                </div>
              </div>
            </div>

            <div className={styles.statsGrid}>
              <div className={styles.statTile}>
                <div className={styles.statVal}>
                  {formatNumber(profile.memberStats.realReviews, locale)}
                </div>
                <div className={styles.statLbl}>{t('statRealReviews')}</div>
              </div>
              <div className={styles.statTile}>
                <div className={`${styles.statVal} ${styles.statValGood}`}>
                  {formatNumber(profile.memberStats.verifiedOrders, locale)}
                </div>
                <div className={styles.statLbl}>{t('statVerifiedOrders')}</div>
              </div>
              <div className={styles.statTile}>
                <div className={styles.statVal}>
                  {formatNumber(profile.memberStats.helpfulVotes, locale)}
                </div>
                <div className={styles.statLbl}>{t('statHelpful')}</div>
              </div>
              <div className={styles.statTile}>
                <div className={`${styles.statVal} ${styles.statValSky}`}>
                  {formatNumber(profile.memberStats.extensionPrices, locale)}
                </div>
                <div className={styles.statLbl}>{t('statExtensionPrices')}</div>
              </div>
            </div>
          </section>

          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>
              {totalAchievements > 0
                ? t('achievementsTitleWithCount', {
                    unlocked: unlockedCount,
                    total: totalAchievements,
                  })
                : t('achievementsTitle')}
            </h2>
            {totalAchievements === 0 ? (
              <p className={styles.emptyText}>{t('emptyAchievements')}</p>
            ) : (
              <div className={styles.achGrid}>
                {profile.achievements.map((ach) => (
                  <div
                    key={ach.code}
                    className={`${styles.achBadge} ${
                      ach.unlocked ? '' : styles.achLocked
                    }`}
                  >
                    <span className={styles.achIcon} aria-hidden="true">
                      {ach.icon}
                    </span>
                    <div>
                      <div className={styles.achTitle}>{ach.title}</div>
                      <div
                        className={`${styles.achMeta} ${
                          ach.unlocked ? '' : styles.achMetaLocked
                        }`}
                      >
                        {ach.unlocked
                          ? `+${formatNumber(ach.xpBonus, locale)} XP`
                          : (ach.unlockHint ?? t('achievementLocked'))}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className={styles.card}>
            <div className={styles.reviewsHeader}>
              <h2 className={styles.sectionTitle}>{t('recentReviewsTitle')}</h2>
              {profile.recentReviews.length > 0 && !isDefaultReviewsState ? (
                <span className={styles.reviewsCount} aria-live="polite">
                  {t('reviewsCountShowing', {
                    shown: formatNumber(filteredMemberReviews.length, locale),
                    total: formatNumber(profile.recentReviews.length, locale),
                  })}
                </span>
              ) : null}
            </div>
            {profile.recentReviews.length === 0 ? (
              <p className={styles.emptyText}>{t('emptyMemberReviews')}</p>
            ) : (
              <>
                <div
                  className={styles.reviewsToolbar}
                  role="region"
                  aria-label={t('reviewsToolbarAria')}
                  data-testid="reviewer-reviews-toolbar"
                >
                  <div
                    className={styles.filterGroup}
                    role="group"
                    aria-label={t('filterGroupAria')}
                  >
                    <button
                      type="button"
                      aria-pressed={reviewFilter === 'all'}
                      className={`${styles.filterBtn} ${
                        reviewFilter === 'all' ? styles.filterBtnActive : ''
                      }`}
                      onClick={() => handleFilterChange('all')}
                    >
                      {t('filterAll', {
                        count: formatNumber(
                          profile.recentReviews.length,
                          locale
                        ),
                      })}
                    </button>
                    <button
                      type="button"
                      aria-pressed={reviewFilter === 'verified'}
                      className={`${styles.filterBtn} ${
                        reviewFilter === 'verified'
                          ? styles.filterBtnActive
                          : ''
                      }`}
                      onClick={() => handleFilterChange('verified')}
                    >
                      {t('filterVerified', {
                        count: formatNumber(verifiedReviewCount, locale),
                      })}
                    </button>
                  </div>

                  <div className={styles.searchWrap}>
                    <label
                      htmlFor="reviewer-member-search"
                      className={styles.srOnly}
                    >
                      {t('searchLabel')}
                    </label>
                    <input
                      id="reviewer-member-search"
                      type="search"
                      className={styles.searchInput}
                      value={reviewQuery}
                      onChange={(e) => handleQueryChange(e.target.value)}
                      placeholder={t('searchPlaceholder')}
                      maxLength={MAX_REVIEWER_SEARCH_QUERY_LENGTH}
                    />
                    {reviewQuery.length > 0 ? (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.searchClearBtn}`}
                        onClick={() => handleQueryChange('')}
                      >
                        {t('searchClear')}
                      </button>
                    ) : null}
                  </div>

                  <div className={styles.sortWrap}>
                    <label
                      htmlFor="reviewer-member-sort"
                      className={styles.sortLabel}
                    >
                      {t('sortLabel')}
                    </label>
                    <select
                      id="reviewer-member-sort"
                      className={styles.sortSelect}
                      value={reviewSort}
                      onChange={(e) => handleSortChange(e.target.value)}
                    >
                      <option value="newest">{t('sortNewest')}</option>
                      <option value="rating_desc">{t('sortRatingDesc')}</option>
                      <option value="helpful">{t('sortHelpful')}</option>
                    </select>
                  </div>
                </div>

                {filteredMemberReviews.length === 0 ? (
                  <div className={styles.emptyFiltered} role="status">
                    <p className={styles.emptyText}>
                      {t('emptyFilteredReviews')}
                    </p>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={handleResetFilters}
                    >
                      {t('resetFilters')}
                    </button>
                  </div>
                ) : (
                  filteredMemberReviews.map((review) => {
                    const isHelpful = Boolean(helpfulState[review.id]);
                    const helpfulTotal =
                      review.helpfulCount + (isHelpful ? 1 : 0);
                    const extraSupers = superDelta[review.id] ?? 0;
                    const superTotal = review.superUpvoteCount + extraSupers;

                    return (
                      <article key={review.id} className={styles.reviewItem}>
                        <div className={styles.reviewHead}>
                          <div className={styles.reviewMetaRow}>
                            {review.targetHref ? (
                              <IntentLink
                                href={review.targetHref}
                                className={styles.reviewTitle}
                              >
                                {review.targetTitle}
                              </IntentLink>
                            ) : (
                              <strong className={styles.reviewTitle}>
                                {review.targetTitle}
                              </strong>
                            )}
                            {review.verifiedPurchase ? (
                              <span
                                className={`${styles.pill} ${styles.pillGood}`}
                              >
                                {review.verifiedLabel ??
                                  t('verifiedPurchasePill')}
                              </span>
                            ) : null}
                            <span
                              className={`${styles.pill} ${styles.pillWarn}`}
                            >
                              {formatWeight(review.weightMultiplier)}
                            </span>
                          </div>
                          <StarRating value={review.rating5} size="sm" />
                        </div>

                        <p className={styles.reviewBody}>{review.body}</p>

                        {review.pros.length > 0 || review.cons.length > 0 ? (
                          <div className={styles.prosConsGrid}>
                            {review.pros.length > 0 ? (
                              <div>
                                <div className={styles.prosHeading}>
                                  {t('prosLabel')}
                                </div>
                                <ul className={styles.pointsList}>
                                  {review.pros.map((pro, idx) => (
                                    <li key={`${review.id}-pro-${idx}`}>
                                      {pro}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ) : null}
                            {review.cons.length > 0 ? (
                              <div>
                                <div className={styles.consHeading}>
                                  {t('consLabel')}
                                </div>
                                <ul className={styles.pointsList}>
                                  {review.cons.map((con, idx) => (
                                    <li key={`${review.id}-con-${idx}`}>
                                      {con}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ) : null}
                          </div>
                        ) : null}

                        <div className={styles.reviewActions}>
                          <div className={styles.actionGroup}>
                            <button
                              type="button"
                              aria-pressed={isHelpful}
                              className={`${styles.btn} ${
                                isHelpful ? styles.btnGood : ''
                              }`}
                              onClick={() => toggleHelpful(review.id)}
                            >
                              {t('helpfulBtn', {
                                count: formatNumber(helpfulTotal, locale),
                              })}
                            </button>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnGood}`}
                              title={t('superUpvoteTooltip')}
                              onClick={() => triggerSuperUpvote(review.id)}
                            >
                              {t('superUpvoteBtn', {
                                count: formatNumber(superTotal, locale),
                              })}
                            </button>
                          </div>
                          {extraSupers > 0 ? (
                            <span className={styles.actionHint}>
                              {t('superUpvoteHint')}
                            </span>
                          ) : null}
                        </div>
                      </article>
                    );
                  })
                )}
              </>
            )}
          </section>
        </div>

        <aside className={styles.sidebar}>
          <section className={styles.card}>
            <h2 className={styles.sbTitle}>
              <span>{t('sidebarWeightTitle')}</span>
              <span className={`${styles.pill} ${styles.pillGood}`}>
                {formatWeight(profile.reviewWeightVerified)}
              </span>
            </h2>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('weightExternalCrawl')}</span>
              <strong className={styles.sbVal}>{formatWeight(1.0)}</strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('weightStandardRate')}</span>
              <strong className={styles.sbVal}>
                {formatWeight(profile.reviewWeightStandard)}
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('weightVerifiedRate')}</span>
              <strong className={`${styles.sbVal} ${styles.sbValGood}`}>
                {formatWeight(profile.reviewWeightVerified)}
              </strong>
            </div>
          </section>

          <section className={styles.card}>
            <h2 className={styles.sbTitle}>
              <span>{t('sidebarXpTitle')}</span>
            </h2>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceVerified')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.verifiedReviews, locale)} XP
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceExtension')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.extensionPrices, locale)} XP
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceHelpful')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.helpfulVotes, locale)} XP
              </strong>
            </div>
            <div className={styles.sbRow}>
              <span className={styles.sbLabel}>{t('xpSourceSpam')}</span>
              <strong className={styles.sbVal}>
                {formatNumber(profile.xpBreakdown.spamReports, locale)} XP
              </strong>
            </div>

            <div className={styles.sidebarLinks}>
              <IntentLink
                href="/rewards"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {t('linkRewards')}
              </IntentLink>
              <IntentLink
                href="/requests"
                className={`${styles.btn} ${styles.btnFull}`}
              >
                {t('linkRequests')}
              </IntentLink>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
