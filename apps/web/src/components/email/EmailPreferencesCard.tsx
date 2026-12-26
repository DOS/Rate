'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate } from '@/lib/locale-format';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { cn } from '@/lib/utils';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
} from '@/lib/client-guards';

export type OnboardingEmailStatus =
  'sent' | 'pending' | 'sending' | 'failed' | 'unknown' | 'skipped';

export interface OnboardingEmailSummary {
  readonly status: OnboardingEmailStatus;
  readonly locale: string | null;
  readonly sentAt: string | null;
  readonly updatedAt: string | null;
}

export interface EmailPreferencesData {
  readonly schemaReady: boolean;
  readonly marketingOptIn: boolean | null;
  readonly marketingUnsubscribedAt: string | null;
  readonly updatedAt: string | null;
  readonly onboardingEmail: OnboardingEmailSummary | null;
  readonly activePriceAlerts: number | null;
}

export type EmailPreferencesViewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly data: EmailPreferencesData };

export type EmailPreferencesFeedback =
  | {
      readonly tone: 'success';
      readonly key: 'saveSuccessOn' | 'saveSuccessOff';
    }
  | {
      readonly tone: 'warning';
      readonly key: 'saveRateLimited' | 'saveRolloutUnavailable';
    }
  | { readonly tone: 'error'; readonly key: 'saveGenericError' };

export interface EmailPreferencesCardProps {
  readonly initialState?: EmailPreferencesViewState;
}

const PREFERENCES_API_PATH = '/api/v1/rate/email/preferences';
const MAX_ACTIVE_PRICE_ALERTS = 100_000;
const MAX_ISO_TIMESTAMP_LEN = 64;
export const MAX_EMAIL_PREFERENCES_RESPONSE_BYTES = 128 * 1024;
const MAX_CONTENT_TYPE_HEADER_LENGTH = 256;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const JSON_MEDIA_TYPE_RE = /^application\/(?:[a-z0-9][a-z0-9.+-]*\+)?json$/;
const STRICT_NON_NEGATIVE_INT_RE = /^\d+$/;
const ABORTED_EMAIL_PREFERENCES_READ = Symbol('aborted_email_preferences_read');

function noop(): void {}

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_ONBOARDING_STATUSES: ReadonlySet<string> = new Set([
  'sent',
  'pending',
  'sending',
  'failed',
  'unknown',
  'skipped',
]);

const VALID_LOCALE_RE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

function readOwnProp(source: unknown, key: string): unknown {
  if (!isPlainRecord(source) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(source, key) ? source[key] : undefined;
  } catch {
    return undefined;
  }
}

function hasOwnPropSafe(source: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_KEYS.has(key)) return false;
  try {
    return Object.hasOwn(source, key);
  } catch {
    return false;
  }
}

/**
 * Validates that a `2xx` `GET /api/v1/rate/email/preferences` envelope
 * explicitly confirms `{ ok: true }` on a plain own-property record.
 */
export function isValidEmailPreferencesOkEnvelope(
  raw: unknown
): raw is Record<string, unknown> {
  if (!isPlainRecord(raw)) return false;
  return readOwnProp(raw, 'ok') === true;
}

/**
 * Validates that a `2xx` `PATCH /api/v1/rate/email/preferences` envelope
 * explicitly confirms `{ ok: true }` and a persisted boolean `marketingOptIn`
 * (either inside `preferences.marketingOptIn` or top-level `marketingOptIn`)
 * before merging into UI state.
 */
export function isValidEmailPreferencesPatchEnvelope(
  raw: unknown
): raw is Record<string, unknown> {
  if (!isPlainRecord(raw)) return false;
  if (readOwnProp(raw, 'ok') !== true) return false;

  if (hasOwnPropSafe(raw, 'schemaReady')) {
    if (typeof readOwnProp(raw, 'schemaReady') !== 'boolean') return false;
  }

  if (hasOwnPropSafe(raw, 'preferences')) {
    const rawPrefs = readOwnProp(raw, 'preferences');
    if (!isPlainRecord(rawPrefs)) return false;
    return typeof readOwnProp(rawPrefs, 'marketingOptIn') === 'boolean';
  }

  return typeof readOwnProp(raw, 'marketingOptIn') === 'boolean';
}

function sanitizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ISO_TIMESTAMP_LEN) return null;
  if (/[\p{Cc}]/u.test(trimmed)) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  return trimmed;
}

function sanitizeLocaleTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16 || !VALID_LOCALE_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeAlertCount(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    Object.is(value, -0) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    return null;
  }
  return Math.min(MAX_ACTIVE_PRICE_ALERTS, value);
}

function parseOnboardingEmailSummary(
  raw: unknown
): OnboardingEmailSummary | null {
  if (!isPlainRecord(raw)) return null;
  const rawStatus = readOwnProp(raw, 'status');
  if (typeof rawStatus !== 'string') return null;
  const normalizedStatus = rawStatus.trim().toLowerCase();
  if (!VALID_ONBOARDING_STATUSES.has(normalizedStatus)) return null;
  const sentAt =
    sanitizeIsoTimestamp(readOwnProp(raw, 'sentAt')) ??
    sanitizeIsoTimestamp(readOwnProp(raw, 'sent_at'));
  const updatedAt =
    sanitizeIsoTimestamp(readOwnProp(raw, 'updatedAt')) ??
    sanitizeIsoTimestamp(readOwnProp(raw, 'updated_at'));
  return {
    status: normalizedStatus as OnboardingEmailStatus,
    locale: sanitizeLocaleTag(readOwnProp(raw, 'locale')),
    sentAt,
    updatedAt,
  };
}

/**
 * Prototype-safe parser for `GET /api/v1/rate/email/preferences` responses.
 * Ignores any unexpected or PII fields and clamps counts strictly.
 */
export function parseEmailPreferencesPayload(
  raw: unknown
): EmailPreferencesData | null {
  if (!isPlainRecord(raw)) return null;
  const rawPrefs = readOwnProp(raw, 'preferences');
  if (!isPlainRecord(rawPrefs)) return null;

  const rawSchemaReady = readOwnProp(raw, 'schemaReady');
  const schemaReady =
    typeof rawSchemaReady === 'boolean' ? rawSchemaReady : true;
  const rawOptIn = readOwnProp(rawPrefs, 'marketingOptIn');
  const marketingOptIn: boolean | null =
    typeof rawOptIn === 'boolean' ? rawOptIn : null;

  const marketingUnsubscribedAt =
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketingUnsubscribedAt')) ??
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketing_unsubscribed_at'));
  const updatedAt =
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updatedAt')) ??
    sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updated_at'));

  return {
    schemaReady,
    marketingOptIn,
    marketingUnsubscribedAt,
    updatedAt,
    onboardingEmail: parseOnboardingEmailSummary(
      readOwnProp(raw, 'onboardingEmail')
    ),
    activePriceAlerts: sanitizeAlertCount(
      readOwnProp(raw, 'activePriceAlerts')
    ),
  };
}

/**
 * Merges a `PATCH /api/v1/rate/email/preferences` 200 payload into existing state
 * while preserving read-only onboarding and watchlist summaries if omitted.
 */
export function mergeEmailPreferencesPatchPayload(
  current: EmailPreferencesData,
  raw: unknown,
  requestedOptIn: boolean
): EmailPreferencesData {
  if (!isPlainRecord(raw)) {
    return {
      ...current,
      marketingOptIn: requestedOptIn,
    };
  }
  const rawSchemaReady = readOwnProp(raw, 'schemaReady');
  const schemaReady =
    typeof rawSchemaReady === 'boolean' ? rawSchemaReady : current.schemaReady;
  const rawPrefs = readOwnProp(raw, 'preferences');

  let marketingOptIn: boolean | null = requestedOptIn;
  let marketingUnsubscribedAt = current.marketingUnsubscribedAt;
  let updatedAt = current.updatedAt;

  if (isPlainRecord(rawPrefs)) {
    const nextOptIn = readOwnProp(rawPrefs, 'marketingOptIn');
    if (typeof nextOptIn === 'boolean') {
      marketingOptIn = nextOptIn;
    }
    const nextUnsub =
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketingUnsubscribedAt')) ??
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'marketing_unsubscribed_at'));
    if (
      Object.hasOwn(rawPrefs, 'marketingUnsubscribedAt') ||
      Object.hasOwn(rawPrefs, 'marketing_unsubscribed_at')
    ) {
      marketingUnsubscribedAt = nextUnsub;
    }
    const nextUpdated =
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updatedAt')) ??
      sanitizeIsoTimestamp(readOwnProp(rawPrefs, 'updated_at'));
    if (nextUpdated !== null) {
      updatedAt = nextUpdated;
    }
  } else {
    const topOptIn = readOwnProp(raw, 'marketingOptIn');
    if (typeof topOptIn === 'boolean') {
      marketingOptIn = topOptIn;
    }
  }

  const parsedOnboarding = Object.hasOwn(raw, 'onboardingEmail')
    ? parseOnboardingEmailSummary(readOwnProp(raw, 'onboardingEmail'))
    : current.onboardingEmail;

  const activePriceAlerts = hasOwnPropSafe(raw, 'activePriceAlerts')
    ? sanitizeAlertCount(readOwnProp(raw, 'activePriceAlerts'))
    : current.activePriceAlerts;

  return {
    schemaReady,
    marketingOptIn,
    marketingUnsubscribedAt,
    updatedAt,
    onboardingEmail: parsedOnboarding,
    activePriceAlerts,
  };
}

export function isSchemaNotReadyErrorPayload(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  const code = readOwnProp(raw, 'code');
  if (
    typeof code === 'string' &&
    code.trim().toUpperCase() === 'SCHEMA_NOT_READY'
  ) {
    return true;
  }
  return readOwnProp(raw, 'schemaReady') === false;
}

export function formatPreferenceTimestamp(
  iso: string | null,
  locale: string
): string | null {
  const safeIso = sanitizeIsoTimestamp(iso);
  if (!safeIso) return null;
  const formatted = formatDate(safeIso, locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return formatted && formatted !== 'Invalid Date' ? formatted : null;
}

export function resolveMarketingBadgeVariant(
  marketingOptIn: boolean | null
): BadgeProps['variant'] {
  if (marketingOptIn === true) return 'success';
  if (marketingOptIn === false) return 'secondary';
  return 'info';
}

export function resolveOnboardingBadgeVariant(
  status: OnboardingEmailStatus | null
): BadgeProps['variant'] {
  switch (status) {
    case 'sent':
      return 'success';
    case 'pending':
    case 'sending':
      return 'info';
    case 'failed':
      return 'danger';
    case 'skipped':
    case 'unknown':
    case null:
    default:
      return 'secondary';
  }
}

function resolveOnboardingStatusKey(
  status: OnboardingEmailStatus | null
):
  | 'onboardingStatusSent'
  | 'onboardingStatusPending'
  | 'onboardingStatusSending'
  | 'onboardingStatusFailed'
  | 'onboardingStatusSkipped'
  | 'onboardingStatusNone' {
  switch (status) {
    case 'sent':
      return 'onboardingStatusSent';
    case 'pending':
      return 'onboardingStatusPending';
    case 'sending':
      return 'onboardingStatusSending';
    case 'failed':
      return 'onboardingStatusFailed';
    case 'skipped':
      return 'onboardingStatusSkipped';
    case 'unknown':
    case null:
    default:
      return 'onboardingStatusNone';
  }
}

export function isValidEmailPreferences2xxStatus(status: unknown): boolean {
  return (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 299 &&
    status !== 204 &&
    status !== 205
  );
}

function readResponseHeaderSafe(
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

function hasExplicitNonJsonContentType(response: unknown): boolean {
  const header = readResponseHeaderSafe(response, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_CONTENT_TYPE_HEADER_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedContentLength(
  response: unknown,
  maxBytes: number
): boolean {
  const header = readResponseHeaderSafe(response, 'content-length');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_CONTENT_LENGTH_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const parts = trimmed.split(',');
  for (const part of parts) {
    const token = part.trim();
    if (!STRICT_NON_NEGATIVE_INT_RE.test(token)) return true;
    const declared = Number(token);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return true;
    }
  }
  return false;
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (signal?.aborted) {
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_EMAIL_PREFERENCES_READ> | null =
    signal
      ? new Promise<typeof ABORTED_EMAIL_PREFERENCES_READ>((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED_EMAIL_PREFERENCES_READ);
            return;
          }
          onAbort = () => {
            resolve(ABORTED_EMAIL_PREFERENCES_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_EMAIL_PREFERENCES_READ || signal?.aborted) {
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (signal?.aborted) {
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function readJsonSafely(
  response: Response,
  signal?: AbortSignal,
  maxBytes: number = MAX_EMAIL_PREFERENCES_RESPONSE_BYTES
): Promise<unknown> {
  if (!response || typeof response !== 'object') {
    return null;
  }
  if (signal?.aborted) {
    cancelUnreadResponseBody(response);
    return null;
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(response);
    return null;
  }

  let status: unknown;
  try {
    status = response.status;
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }
  if (status === 204 || status === 205 || status === 304) {
    cancelUnreadResponseBody(response);
    return null;
  }

  if (
    hasExplicitNonJsonContentType(response) ||
    hasInvalidOrOversizedContentLength(response, maxBytes)
  ) {
    cancelUnreadResponseBody(response);
    return null;
  }

  let hasStreamBody = false;
  try {
    const body = response.body;
    hasStreamBody = body != null && typeof body.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }

  if (hasStreamBody) {
    const bounded = await readBoundedJsonResponse(response, maxBytes, signal);
    if (!bounded.ok) {
      cancelUnreadResponseBody(response);
      return null;
    }
    return bounded.value;
  }

  let textFn: unknown;
  try {
    textFn = response.text;
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }

  if (typeof textFn === 'function') {
    try {
      const raced = await raceWithAbortSignal(
        () => (textFn as (this: unknown) => Promise<unknown>).call(response),
        signal
      );
      if (raced.aborted || typeof raced.value !== 'string') {
        cancelUnreadResponseBody(response);
        return null;
      }
      const rawText = raced.value;
      if (
        rawText.length > maxBytes ||
        new TextEncoder().encode(rawText).byteLength > maxBytes
      ) {
        cancelUnreadResponseBody(response);
        return null;
      }
      return JSON.parse(rawText) as unknown;
    } catch {
      cancelUnreadResponseBody(response);
      return null;
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = response.json;
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }

  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(response);
    return null;
  }

  try {
    const raced = await raceWithAbortSignal(
      () => (jsonFn as (this: unknown) => Promise<unknown>).call(response),
      signal
    );
    if (raced.aborted) {
      cancelUnreadResponseBody(response);
      return null;
    }
    const value = raced.value;
    if (value !== undefined) {
      const serialized = JSON.stringify(value);
      if (
        typeof serialized === 'string' &&
        (serialized.length > maxBytes ||
          new TextEncoder().encode(serialized).byteLength > maxBytes)
      ) {
        cancelUnreadResponseBody(response);
        return null;
      }
    }
    return value;
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }
}

export interface EmailPreferencesGetResult {
  readonly view: EmailPreferencesViewState;
}

export interface EmailPreferencesPatchResult {
  readonly view?: EmailPreferencesViewState;
  readonly feedback?: EmailPreferencesFeedback;
}

/**
 * Executes `GET /api/v1/rate/email/preferences` with `cache: 'no-store'` and
 * strict `2xx`/envelope/body-bound checks so stale caches, `204`/`205` replies,
 * or malformed/oversized `2xx` payloads fail closed into the error recovery
 * view instead of masking preference state.
 */
export async function executeEmailPreferencesGet(options?: {
  readonly signal?: AbortSignal;
  readonly isAborted?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}): Promise<EmailPreferencesGetResult | null> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const isAborted = () =>
    Boolean(options?.isAborted?.()) || Boolean(options?.signal?.aborted);

  if (isAborted()) {
    return null;
  }

  let receivedResponse: Response | undefined;
  try {
    const fetchPromise = Promise.resolve().then(() =>
      fetchFn(PREFERENCES_API_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: options?.signal,
      })
    );
    fetchPromise.then(noop, noop);

    const racedFetch = await raceWithAbortSignal(
      () => fetchPromise,
      options?.signal
    );
    if (racedFetch.aborted) {
      fetchPromise.then((lateResponse) => {
        cancelUnreadResponseBody(lateResponse);
      }, noop);
      return null;
    }

    const response = racedFetch.value;
    receivedResponse = response;
    if (!response || typeof response !== 'object') {
      return { view: { kind: 'error' } };
    }

    if (isAborted()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    if (response.status === 401) {
      cancelUnreadResponseBody(response);
      return { view: { kind: 'signed_out' } };
    }

    if (
      response.ok !== true ||
      !isValidEmailPreferences2xxStatus(response.status)
    ) {
      cancelUnreadResponseBody(response);
      return { view: { kind: 'error' } };
    }

    const payload = await readJsonSafely(response, options?.signal);
    if (isAborted()) return null;

    if (!isValidEmailPreferencesOkEnvelope(payload)) {
      return { view: { kind: 'error' } };
    }

    const parsed = parseEmailPreferencesPayload(payload);
    if (!parsed) {
      return { view: { kind: 'error' } };
    }

    return { view: { kind: 'ready', data: parsed } };
  } catch {
    if (receivedResponse) {
      cancelUnreadResponseBody(receivedResponse);
    }
    if (isAborted()) return null;
    return { view: { kind: 'error' } };
  }
}

/**
 * Executes `PATCH /api/v1/rate/email/preferences` with abort support, strict
 * `2xx` (`204`/`205` rejected) and bounded JSON validation, and unread-body
 * cancellation on non-503 error responses before merging into local UI state.
 */
export async function executeEmailPreferencesPatch(
  currentData: EmailPreferencesData,
  nextOptIn: boolean,
  options?: {
    readonly signal?: AbortSignal;
    readonly isMounted?: () => boolean;
    readonly isAborted?: () => boolean;
    readonly fetchImpl?: typeof fetch;
  }
): Promise<EmailPreferencesPatchResult | null> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const isAborted = () =>
    Boolean(options?.isAborted?.()) ||
    Boolean(options?.signal?.aborted) ||
    (options?.isMounted ? !options.isMounted() : false);

  if (isAborted()) {
    return null;
  }

  let receivedResponse: Response | undefined;
  try {
    const fetchPromise = Promise.resolve().then(() =>
      fetchFn(PREFERENCES_API_PATH, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ marketingOptIn: nextOptIn }),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: options?.signal,
      })
    );
    fetchPromise.then(noop, noop);

    const racedFetch = await raceWithAbortSignal(
      () => fetchPromise,
      options?.signal
    );
    if (racedFetch.aborted) {
      fetchPromise.then((lateResponse) => {
        cancelUnreadResponseBody(lateResponse);
      }, noop);
      return null;
    }

    const response = racedFetch.value;
    receivedResponse = response;
    if (!response || typeof response !== 'object') {
      return { feedback: { tone: 'error', key: 'saveGenericError' } };
    }

    if (isAborted()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    if (response.status === 401) {
      cancelUnreadResponseBody(response);
      return { view: { kind: 'signed_out' } };
    }

    if (response.status === 429) {
      cancelUnreadResponseBody(response);
      return { feedback: { tone: 'warning', key: 'saveRateLimited' } };
    }

    if (response.status === 503) {
      const payload = await readJsonSafely(response, options?.signal);
      if (isAborted()) return null;

      if (isSchemaNotReadyErrorPayload(payload)) {
        return {
          view: {
            kind: 'ready',
            data: { ...currentData, schemaReady: false },
          },
          feedback: { tone: 'warning', key: 'saveRolloutUnavailable' },
        };
      }
      return { feedback: { tone: 'error', key: 'saveGenericError' } };
    }

    if (
      response.ok !== true ||
      !isValidEmailPreferences2xxStatus(response.status)
    ) {
      cancelUnreadResponseBody(response);
      return { feedback: { tone: 'error', key: 'saveGenericError' } };
    }

    const payload = await readJsonSafely(response, options?.signal);
    if (isAborted()) return null;

    if (!isValidEmailPreferencesPatchEnvelope(payload)) {
      return { feedback: { tone: 'error', key: 'saveGenericError' } };
    }

    const updated = mergeEmailPreferencesPatchPayload(
      currentData,
      payload,
      nextOptIn
    );
    return {
      view: { kind: 'ready', data: updated },
      feedback: {
        tone: 'success',
        key:
          (updated.marketingOptIn ?? nextOptIn)
            ? 'saveSuccessOn'
            : 'saveSuccessOff',
      },
    };
  } catch {
    if (receivedResponse) {
      cancelUnreadResponseBody(receivedResponse);
    }
    if (isAborted()) return null;
    return { feedback: { tone: 'error', key: 'saveGenericError' } };
  }
}

export interface EmailPreferencesLifecycleRefs {
  readonly mountedRef: { current: boolean };
  readonly loadAbortRef: { current: AbortController | null };
  readonly patchAbortRef: { current: AbortController | null };
  readonly savingRef: { current: boolean };
  readonly requestGenerationRef: { current: number };
}

export function createEmailPreferencesLifecycleRefs(): EmailPreferencesLifecycleRefs {
  return {
    mountedRef: { current: true },
    loadAbortRef: { current: null },
    patchAbortRef: { current: null },
    savingRef: { current: false },
    requestGenerationRef: { current: 0 },
  };
}

export function cleanupEmailPreferencesLifecycle(
  refs: EmailPreferencesLifecycleRefs
): void {
  refs.mountedRef.current = false;
  refs.requestGenerationRef.current += 1;
  refs.loadAbortRef.current?.abort();
  refs.loadAbortRef.current = null;
  refs.patchAbortRef.current?.abort();
  refs.patchAbortRef.current = null;
  refs.savingRef.current = false;
}

export async function runEmailPreferencesLoad(params: {
  readonly refs: EmailPreferencesLifecycleRefs;
  readonly setView: (next: EmailPreferencesViewState) => void;
  readonly setFeedback: (next: EmailPreferencesFeedback | null) => void;
  readonly setSaving: (next: boolean) => void;
  readonly fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const { refs, setView, setFeedback, setSaving, fetchImpl } = params;
  if (!refs.mountedRef.current) {
    return false;
  }

  const generation = ++refs.requestGenerationRef.current;
  refs.loadAbortRef.current?.abort();
  refs.patchAbortRef.current?.abort();
  refs.patchAbortRef.current = null;
  refs.savingRef.current = false;

  const controller = new AbortController();
  refs.loadAbortRef.current = controller;

  try {
    if (refs.mountedRef.current) {
      setSaving(false);
      setView({ kind: 'loading' });
      setFeedback(null);
    }

    const result = await executeEmailPreferencesGet({
      signal: controller.signal,
      isAborted: () =>
        !refs.mountedRef.current ||
        controller.signal.aborted ||
        refs.requestGenerationRef.current !== generation,
      fetchImpl,
    });
    if (
      !result ||
      !refs.mountedRef.current ||
      controller.signal.aborted ||
      refs.requestGenerationRef.current !== generation
    ) {
      return false;
    }
    setView(result.view);
    return true;
  } finally {
    if (refs.loadAbortRef.current === controller) {
      refs.loadAbortRef.current = null;
    }
  }
}

export async function runEmailPreferencesUpdate(params: {
  readonly refs: EmailPreferencesLifecycleRefs;
  readonly view: EmailPreferencesViewState;
  readonly nextOptIn: boolean;
  readonly setView: (next: EmailPreferencesViewState) => void;
  readonly setFeedback: (next: EmailPreferencesFeedback | null) => void;
  readonly setSaving: (next: boolean) => void;
  readonly fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const { refs, view, nextOptIn, setView, setFeedback, setSaving, fetchImpl } =
    params;
  if (
    view.kind !== 'ready' ||
    refs.savingRef.current ||
    !refs.mountedRef.current
  ) {
    return false;
  }

  refs.savingRef.current = true;
  const generation = ++refs.requestGenerationRef.current;
  let controller: AbortController | null = null;

  try {
    refs.loadAbortRef.current?.abort();
    refs.loadAbortRef.current = null;
    refs.patchAbortRef.current?.abort();
    controller = new AbortController();
    refs.patchAbortRef.current = controller;
    const activeController = controller;
    const currentData = view.data;

    setSaving(true);
    setFeedback(null);

    const result = await executeEmailPreferencesPatch(currentData, nextOptIn, {
      signal: activeController.signal,
      isMounted: () => refs.mountedRef.current,
      isAborted: () =>
        !refs.mountedRef.current ||
        activeController.signal.aborted ||
        refs.requestGenerationRef.current !== generation,
      fetchImpl,
    });
    if (
      !result ||
      !refs.mountedRef.current ||
      activeController.signal.aborted ||
      refs.requestGenerationRef.current !== generation
    ) {
      return false;
    }
    if (result.view) {
      setView(result.view);
    }
    if (result.feedback) {
      setFeedback(result.feedback);
    }
    return true;
  } finally {
    if (controller !== null && refs.patchAbortRef.current === controller) {
      refs.patchAbortRef.current = null;
    }
    if (refs.requestGenerationRef.current === generation) {
      refs.savingRef.current = false;
      if (refs.mountedRef.current) {
        setSaving(false);
      }
    }
  }
}

function DosIdSeparationCallout({
  title,
  body,
}: {
  readonly title: string;
  readonly body: string;
}) {
  return (
    <div
      data-testid="email-preferences-dosid-note"
      className="space-y-1.5 rounded-[10px] border border-solid border-border-subtle bg-elevated p-4"
    >
      <p className="text-[13px] font-semibold text-fg-primary">{title}</p>
      <p className="text-[13px] leading-relaxed text-fg-secondary">{body}</p>
    </div>
  );
}

function SupportFooter({
  supportNote,
  backHomeButton,
}: {
  readonly supportNote: string;
  readonly backHomeButton: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-solid border-border-subtle pt-4">
      <p className="text-[13px] text-fg-secondary">
        {supportNote}{' '}
        <a
          href="mailto:support@rate.vn"
          className="font-medium text-fg-primary underline underline-offset-4 hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        >
          support@rate.vn
        </a>
      </p>
      <Button asChild variant="outline" size="sm" wrap>
        <IntentLink href="/">{backHomeButton}</IntentLink>
      </Button>
    </div>
  );
}

export function EmailPreferencesCard({
  initialState,
}: EmailPreferencesCardProps) {
  const t = useTranslations('emailPreferences');
  const locale = useLocale();
  const marketingLabelId = useId();
  const marketingDescId = useId();

  const [view, setView] = useState<EmailPreferencesViewState>(
    initialState ?? { kind: 'loading' }
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<EmailPreferencesFeedback | null>(
    null
  );
  const mountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);
  const patchAbortRef = useRef<AbortController | null>(null);
  const savingRef = useRef(false);
  const requestGenerationRef = useRef(0);

  const loadPreferences = useCallback(async () => {
    await runEmailPreferencesLoad({
      refs: {
        mountedRef,
        loadAbortRef,
        patchAbortRef,
        savingRef,
        requestGenerationRef,
      },
      setView,
      setFeedback,
      setSaving,
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!initialState) {
      void loadPreferences();
    }
    return () => {
      cleanupEmailPreferencesLifecycle({
        mountedRef,
        loadAbortRef,
        patchAbortRef,
        savingRef,
        requestGenerationRef,
      });
    };
  }, [initialState, loadPreferences]);

  async function handleUpdateMarketing(nextOptIn: boolean) {
    if (view.kind !== 'ready' || savingRef.current) return;
    await runEmailPreferencesUpdate({
      refs: {
        mountedRef,
        loadAbortRef,
        patchAbortRef,
        savingRef,
        requestGenerationRef,
      },
      view,
      nextOptIn,
      setView,
      setFeedback,
      setSaving,
    });
  }

  return (
    <section className="mx-auto w-full max-w-[640px] px-[16px] py-[48px] sm:py-[64px]">
      <Card className="bg-surface shadow-xs">
        <CardContent className="space-y-6 p-6 sm:p-8">
          {view.kind === 'loading' ? (
            <div
              aria-busy="true"
              aria-live="polite"
              data-testid="email-preferences-loading"
              className="space-y-5"
            >
              <span className="sr-only">{t('loadingLabel')}</span>
              <div className="space-y-3">
                <Skeleton className="h-6 w-28" />
                <Skeleton className="h-8 w-3/4" />
                <Skeleton className="h-4 w-full" />
              </div>
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : view.kind === 'signed_out' ? (
            <>
              <div className="space-y-3">
                <Badge variant="outline" className="text-xs font-medium">
                  {t('badge')}
                </Badge>
                <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
                  {t('signedOutTitle')}
                </h1>
                <p className="text-[14px] leading-relaxed text-fg-secondary">
                  {t('signedOutDescription')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Button asChild variant="primary" wrap>
                  <IntentLink href="/login?callbackUrl=%2Femail%2Fpreferences">
                    {t('signInButton')}
                  </IntentLink>
                </Button>
                <Button asChild variant="outline" wrap>
                  <IntentLink href="/watchlist">
                    {t('watchlistManageButton')}
                  </IntentLink>
                </Button>
              </div>

              <DosIdSeparationCallout
                title={t('dosIdNoteTitle')}
                body={t('dosIdNoteBody')}
              />

              <SupportFooter
                supportNote={t('supportNote')}
                backHomeButton={t('backHomeButton')}
              />
            </>
          ) : view.kind === 'error' ? (
            <>
              <div className="space-y-3">
                <Badge variant="outline" className="text-xs font-medium">
                  {t('badge')}
                </Badge>
                <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
                  {t('loadErrorTitle')}
                </h1>
                <p className="text-[14px] leading-relaxed text-fg-secondary">
                  {t('loadErrorDescription')}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="primary"
                  wrap
                  onClick={() => void loadPreferences()}
                >
                  {t('retryButton')}
                </Button>
              </div>

              <DosIdSeparationCallout
                title={t('dosIdNoteTitle')}
                body={t('dosIdNoteBody')}
              />

              <SupportFooter
                supportNote={t('supportNote')}
                backHomeButton={t('backHomeButton')}
              />
            </>
          ) : (
            (() => {
              const { data } = view;
              const isMarketingUnknown = data.marketingOptIn === null;
              const isMarketingOptedIn = data.marketingOptIn === true;
              const formattedUpdatedAt = formatPreferenceTimestamp(
                data.updatedAt,
                locale
              );
              const onboardingStatus = data.onboardingEmail?.status ?? null;
              const formattedOnboardingSentAt = formatPreferenceTimestamp(
                data.onboardingEmail?.sentAt ?? null,
                locale
              );
              return (
                <>
                  <div className="space-y-3">
                    <Badge variant="outline" className="text-xs font-medium">
                      {t('badge')}
                    </Badge>
                    <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
                      {t('title')}
                    </h1>
                    <p className="text-[14px] leading-relaxed text-fg-secondary">
                      {t('subtitle')}
                    </p>
                  </div>

                  {data.schemaReady === false ? (
                    <div
                      role="status"
                      data-testid="email-preferences-rollout-banner"
                      className="space-y-1 rounded-[10px] border border-solid border-status-info-fg/25 bg-status-info-bg p-4 text-status-info-fg"
                    >
                      <p className="text-[13px] font-semibold">
                        {t('rolloutNoticeTitle')}
                      </p>
                      <p className="text-[13px] leading-relaxed">
                        {t('rolloutNoticeBody')}
                      </p>
                    </div>
                  ) : null}

                  <div className="space-y-3 rounded-[10px] border border-solid border-border-subtle bg-elevated p-4">
                    <div
                      className={cn(
                        'flex gap-4',
                        isMarketingUnknown
                          ? 'flex-col sm:flex-row sm:items-start sm:justify-between'
                          : 'items-start justify-between'
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            id={marketingLabelId}
                            className="text-[15px] font-semibold text-fg-primary"
                          >
                            {t('marketingTitle')}
                          </h2>
                          <Badge
                            data-testid="email-preferences-marketing-status"
                            variant={resolveMarketingBadgeVariant(
                              data.marketingOptIn
                            )}
                            className="text-xs font-medium"
                          >
                            {saving
                              ? t('marketingSaving')
                              : data.marketingOptIn === true
                                ? t('marketingStatusOn')
                                : data.marketingOptIn === false
                                  ? t('marketingStatusOff')
                                  : t('marketingStatusUnavailable')}
                          </Badge>
                        </div>
                        <p
                          id={marketingDescId}
                          className="text-[13px] leading-relaxed text-fg-secondary"
                        >
                          {t('marketingDescription')}
                        </p>
                        {isMarketingUnknown ? (
                          <p
                            data-testid="email-preferences-marketing-unknown-note"
                            className="text-[12px] leading-relaxed text-fg-secondary"
                          >
                            {t('marketingUnknownNote')}
                          </p>
                        ) : null}
                        {formattedUpdatedAt ? (
                          <p className="text-[12px] text-fg-secondary">
                            {t('marketingUpdatedAt', {
                              date: formattedUpdatedAt,
                            })}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex min-h-11 shrink-0 items-center">
                        {isMarketingUnknown ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            wrap
                            disabled={saving}
                            data-testid="email-preferences-opt-out-button"
                            aria-describedby={marketingDescId}
                            onClick={() => void handleUpdateMarketing(false)}
                          >
                            {saving
                              ? t('marketingSaving')
                              : t('marketingOptOutButton')}
                          </Button>
                        ) : (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={isMarketingOptedIn}
                            aria-labelledby={marketingLabelId}
                            aria-describedby={marketingDescId}
                            disabled={saving}
                            onClick={() =>
                              void handleUpdateMarketing(!isMarketingOptedIn)
                            }
                            className={cn(
                              'relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border-2 border-solid transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none',
                              isMarketingOptedIn
                                ? 'border-brand bg-brand'
                                : 'border-border-strong bg-border-strong'
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                'pointer-events-none block h-5 w-5 rounded-full bg-brand-fg shadow-xs transition-transform motion-reduce:transition-none',
                                isMarketingOptedIn
                                  ? 'translate-x-5'
                                  : 'translate-x-0.5'
                              )}
                            />
                          </button>
                        )}
                      </div>
                    </div>

                    {feedback ? (
                      <div
                        role={feedback.tone === 'success' ? 'status' : 'alert'}
                        aria-live="polite"
                        data-testid="email-preferences-feedback"
                        className={cn(
                          'rounded-[8px] border border-solid px-3.5 py-2.5 text-[13px] leading-relaxed',
                          feedback.tone === 'success' &&
                            'border-status-good-fg/25 bg-status-good-bg text-status-good-fg',
                          feedback.tone === 'warning' &&
                            'border-status-warn-fg/25 bg-status-warn-bg text-status-warn-fg',
                          feedback.tone === 'error' &&
                            'border-status-bad-fg/25 bg-status-bad-bg text-status-bad-fg'
                        )}
                      >
                        {t(feedback.key)}
                      </div>
                    ) : null}
                  </div>

                  <div
                    data-testid="email-preferences-onboarding"
                    className="space-y-2 rounded-[10px] border border-solid border-border-subtle bg-surface p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-[15px] font-semibold text-fg-primary">
                        {t('onboardingTitle')}
                      </h2>
                      <Badge
                        variant={resolveOnboardingBadgeVariant(
                          onboardingStatus
                        )}
                        className="text-xs font-medium"
                      >
                        {t(resolveOnboardingStatusKey(onboardingStatus))}
                      </Badge>
                    </div>
                    <p className="text-[13px] leading-relaxed text-fg-secondary">
                      {t('onboardingDescription')}
                    </p>
                    {formattedOnboardingSentAt ? (
                      <p className="text-[12px] font-medium text-fg-secondary">
                        {t('onboardingSentAt', {
                          date: formattedOnboardingSentAt,
                        })}
                      </p>
                    ) : null}
                  </div>

                  <div
                    data-testid="email-preferences-watchlist"
                    className="flex flex-col gap-3 rounded-[10px] border border-solid border-border-subtle bg-surface p-4 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-[15px] font-semibold text-fg-primary">
                          {t('watchlistTitle')}
                        </h2>
                        {data.activePriceAlerts !== null ? (
                          <Badge
                            data-testid="email-preferences-watchlist-count"
                            variant="outline"
                            className="text-xs font-medium"
                          >
                            {t('watchlistActiveCount', {
                              count: data.activePriceAlerts,
                            })}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="text-[13px] leading-relaxed text-fg-secondary">
                        {t('watchlistDescription')}
                      </p>
                    </div>

                    <div className="shrink-0">
                      <Button asChild variant="outline" size="sm" wrap>
                        <IntentLink href="/watchlist">
                          {t('watchlistManageButton')}
                        </IntentLink>
                      </Button>
                    </div>
                  </div>

                  <DosIdSeparationCallout
                    title={t('dosIdNoteTitle')}
                    body={t('dosIdNoteBody')}
                  />

                  <SupportFooter
                    supportNote={t('supportNote')}
                    backHomeButton={t('backHomeButton')}
                  />
                </>
              );
            })()
          )}
        </CardContent>
      </Card>
    </section>
  );
}
