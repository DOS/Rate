'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';

export type UnsubscribeCardState =
  | 'ready'
  | 'submitting'
  | 'confirmed'
  | 'invalid'
  | 'rate_limited'
  | 'unavailable';

export type EmailUnsubscribeConfirmOutcome =
  'confirmed' | 'invalid' | 'rate_limited' | 'unavailable';

export interface EmailUnsubscribeConfirmEnvelope {
  readonly ok: true;
  readonly unsubscribed: true;
}

export interface ExecuteEmailUnsubscribeConfirmOptions {
  readonly signal?: AbortSignal;
  readonly isMounted?: () => boolean;
  readonly isAborted?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface EmailUnsubscribeLifecycleRefs {
  readonly mountedRef: { current: boolean };
  readonly submittingRef: { current: boolean };
  readonly abortControllerRef: { current: AbortController | null };
  readonly requestSeqRef: { current: number };
}

export interface RunEmailUnsubscribeConfirmParams {
  readonly token: string | undefined;
  readonly state: UnsubscribeCardState;
  readonly overrideLang?: 'cs';
  readonly refs: EmailUnsubscribeLifecycleRefs;
  readonly setState: (next: UnsubscribeCardState) => void;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface EmailUnsubscribeCardProps {
  initialState: 'ready' | 'confirmed' | 'invalid' | 'unavailable';
  token?: string;
  overrideLang?: 'cs';
}

const UNSUBSCRIBE_API_PATH = '/api/v1/rate/email/unsubscribe';
export const MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES = 65_536;
export const EMAIL_UNSUBSCRIBE_REQUEST_TIMEOUT_MS = 15_000;
const MAX_EMAIL_UNSUBSCRIBE_TIMEOUT_MS = 60_000;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ALLOWED_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'basic',
  'cors',
  'default',
]);
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const ABORTED_RACE = Symbol('aborted_race');

function noop(): void {}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined
): void {
  if (!controller) return;
  try {
    controller.abort();
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

function hasNonEmptyToken(token: unknown): token is string {
  return typeof token === 'string' && token.trim().length > 0;
}

function resolveEmailUnsubscribeTimeoutMs(rawTimeoutMs?: number): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_EMAIL_UNSUBSCRIBE_TIMEOUT_MS);
  }
  return EMAIL_UNSUBSCRIBE_REQUEST_TIMEOUT_MS;
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (isSignalAbortedSafe(signal)) {
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_RACE> | null = signal
    ? new Promise<typeof ABORTED_RACE>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          resolve(ABORTED_RACE);
          return;
        }
        onAbort = () => {
          resolve(ABORTED_RACE);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // Ignore non-standard AbortSignal implementations.
        }
      })
    : null;

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_RACE || isSignalAbortedSafe(signal)) {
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
        // Ignore non-standard AbortSignal implementations.
      }
    }
  }
}

interface ResponseMetaSnapshot {
  readonly ok: boolean;
  readonly status: number;
  readonly type: string | undefined;
}

function snapshotResponseMeta(
  response: Response | null | undefined
): ResponseMetaSnapshot | null {
  if (
    response === null ||
    response === undefined ||
    typeof response !== 'object'
  ) {
    return null;
  }
  let ok: unknown;
  let status: unknown;
  let type: unknown;
  try {
    ok = response.ok;
    status = response.status;
    type = response.type;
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
  if (type !== undefined && typeof type !== 'string') {
    return null;
  }
  return { ok, status, type };
}

/**
 * Validates that a fetch response declares a strict JSON media type while
 * rejecting overlong, comma-joined, control-char, lone-surrogate, or throwing
 * `Content-Type` headers.
 */
export function isJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  if (
    response === null ||
    response === undefined ||
    typeof response !== 'object'
  ) {
    return false;
  }
  let raw: unknown;
  try {
    const headers = response.headers;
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
  if (typeof raw !== 'string') {
    return false;
  }
  if (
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

function isBoundedContentLengthAllowed(
  response: Response,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = response.headers;
    if (headers === null || headers === undefined) return true;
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

async function readJsonSafely(
  response: Response,
  signal?: AbortSignal,
  maxBytes: number = MAX_EMAIL_UNSUBSCRIBE_RESPONSE_BYTES
): Promise<unknown> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(response);
    return ABORTED_JSON_READ;
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(response);
    return null;
  }
  if (!isBoundedContentLengthAllowed(response, maxBytes)) {
    cancelUnreadResponseBody(response);
    return null;
  }

  let bodyIsNullish = false;
  let hasStreamBody = false;
  try {
    const body = response.body;
    bodyIsNullish = body == null;
    const rawGetReader = bodyIsNullish ? undefined : body?.getReader;
    if (
      !bodyIsNullish &&
      rawGetReader !== undefined &&
      typeof rawGetReader !== 'function'
    ) {
      cancelUnreadResponseBody(response);
      return null;
    }
    hasStreamBody = !bodyIsNullish && typeof rawGetReader === 'function';
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }

  let textFn: unknown;
  try {
    textFn = response.text;
  } catch {
    cancelUnreadResponseBody(response);
    return null;
  }
  const hasTextMethod = typeof textFn === 'function';

  if (hasStreamBody || (bodyIsNullish && hasTextMethod)) {
    const bounded = await readBoundedJsonResponse(response, maxBytes, signal);
    if (!bounded.ok) {
      cancelUnreadResponseBody(response);
      return bounded.aborted || isSignalAbortedSafe(signal)
        ? ABORTED_JSON_READ
        : null;
    }
    return bounded.value;
  }

  if (hasTextMethod) {
    try {
      const raced = await raceWithAbortSignal(
        () => (textFn as (this: unknown) => Promise<unknown>).call(response),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(response);
        return ABORTED_JSON_READ;
      }
      if (typeof raced.value !== 'string') {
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
      return isSignalAbortedSafe(signal) ? ABORTED_JSON_READ : null;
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
      return ABORTED_JSON_READ;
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
    return isSignalAbortedSafe(signal) ? ABORTED_JSON_READ : null;
  }
}

/**
 * Validates that a `2xx` `POST /api/v1/rate/email/unsubscribe` response body is
 * a plain own-property object explicitly confirming `{ ok: true, unsubscribed: true }`.
 */
export function isValidEmailUnsubscribeConfirmEnvelope(
  raw: unknown
): raw is EmailUnsubscribeConfirmEnvelope {
  if (!isPlainRecord(raw)) return false;
  return (
    readSafeOwnProp(raw, 'ok') === true &&
    readSafeOwnProp(raw, 'unsubscribed') === true
  );
}

/**
 * Executes `POST /api/v1/rate/email/unsubscribe` with `cache: 'no-store'`,
 * `credentials: 'same-origin'`, `redirect: 'error'`, and strict `2xx` UTF-8
 * byte-bounded JSON envelope validation so malformed, opaque, or oversized
 * responses fail closed into `'unavailable'` without destroying the
 * confirmation token.
 */
export async function executeEmailUnsubscribeConfirm(
  token: string,
  options?: ExecuteEmailUnsubscribeConfirmOptions
): Promise<EmailUnsubscribeConfirmOutcome | null> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const shouldIgnore = (): boolean => {
    try {
      if (isSignalAbortedSafe(options?.signal)) return true;
      if (options?.isAborted?.()) return true;
      if (options?.isMounted && !options.isMounted()) return true;
    } catch {
      return true;
    }
    return false;
  };

  if (shouldIgnore()) {
    return null;
  }

  if (!hasNonEmptyToken(token)) {
    return 'invalid';
  }

  let receivedResponse: Response | undefined;
  try {
    const fetchPromise = Promise.resolve(
      fetchFn(UNSUBSCRIBE_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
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

    if (shouldIgnore()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    const meta = snapshotResponseMeta(response);
    if (!meta) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    if (meta.type !== undefined && !ALLOWED_RESPONSE_TYPES.has(meta.type)) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    if (meta.ok && (meta.status < 200 || meta.status > 299)) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    if (meta.status === 400) {
      cancelUnreadResponseBody(response);
      return 'invalid';
    }

    if (meta.status === 429) {
      cancelUnreadResponseBody(response);
      return 'rate_limited';
    }

    if (
      !meta.ok ||
      meta.status < 200 ||
      meta.status > 299 ||
      meta.status === 204 ||
      meta.status === 205
    ) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    if (!isJsonContentType(response)) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    const payload = await readJsonSafely(response, options?.signal);
    if (payload === ABORTED_JSON_READ || shouldIgnore()) {
      cancelUnreadResponseBody(response);
      return null;
    }

    if (!isValidEmailUnsubscribeConfirmEnvelope(payload)) {
      cancelUnreadResponseBody(response);
      return 'unavailable';
    }

    return 'confirmed';
  } catch {
    if (receivedResponse) {
      cancelUnreadResponseBody(receivedResponse);
    }
    if (shouldIgnore()) {
      return null;
    }
    return 'unavailable';
  }
}

export function createEmailUnsubscribeLifecycleRefs(): EmailUnsubscribeLifecycleRefs {
  return {
    mountedRef: { current: true },
    submittingRef: { current: false },
    abortControllerRef: { current: null },
    requestSeqRef: { current: 0 },
  };
}

export function invalidateEmailUnsubscribeRequests(
  refs: EmailUnsubscribeLifecycleRefs
): void {
  refs.requestSeqRef.current += 1;
  refs.submittingRef.current = false;
  abortControllerBestEffort(refs.abortControllerRef.current);
  refs.abortControllerRef.current = null;
}

export async function runEmailUnsubscribeConfirm(
  params: RunEmailUnsubscribeConfirmParams
): Promise<void> {
  const { token, state, overrideLang, refs, setState, timeoutMs, fetchImpl } =
    params;

  if (
    !hasNonEmptyToken(token) ||
    !refs.mountedRef.current ||
    refs.submittingRef.current ||
    state === 'submitting' ||
    state === 'confirmed' ||
    state === 'invalid'
  ) {
    return;
  }

  const controller = new AbortController();
  const requestSeq = ++refs.requestSeqRef.current;
  let timedOut = false;

  refs.submittingRef.current = true;
  abortControllerBestEffort(refs.abortControllerRef.current);
  refs.abortControllerRef.current = controller;
  setState('submitting');

  const resolvedTimeoutMs = resolveEmailUnsubscribeTimeoutMs(timeoutMs);
  const timeoutId = setTimeout(() => {
    if (
      !refs.mountedRef.current ||
      refs.requestSeqRef.current !== requestSeq ||
      refs.abortControllerRef.current !== controller
    ) {
      return;
    }
    timedOut = true;
    abortControllerBestEffort(controller);
  }, resolvedTimeoutMs);

  try {
    const outcome = await executeEmailUnsubscribeConfirm(token, {
      signal: controller.signal,
      isMounted: () => refs.mountedRef.current,
      isAborted: () =>
        !refs.mountedRef.current ||
        isSignalAbortedSafe(controller.signal) ||
        refs.requestSeqRef.current !== requestSeq,
      fetchImpl,
    });

    if (!refs.mountedRef.current || refs.requestSeqRef.current !== requestSeq) {
      return;
    }

    if (timedOut) {
      setState('unavailable');
      return;
    }

    if (!outcome || isSignalAbortedSafe(controller.signal)) {
      return;
    }

    if (outcome === 'confirmed') {
      setState('confirmed');
      scrubTokenFromAddressBar(overrideLang);
      return;
    }

    setState(outcome);
  } catch {
    if (
      refs.mountedRef.current &&
      refs.requestSeqRef.current === requestSeq &&
      (timedOut || !isSignalAbortedSafe(controller.signal))
    ) {
      setState('unavailable');
    }
  } finally {
    clearTimeout(timeoutId);
    if (refs.abortControllerRef.current === controller) {
      refs.abortControllerRef.current = null;
    }
    if (refs.mountedRef.current && refs.requestSeqRef.current === requestSeq) {
      refs.submittingRef.current = false;
    }
  }
}

interface UnsubscribeCopy {
  badge: string;
  readyTitle: string;
  readyDescription: string;
  confirmButton: string;
  submittingButton: string;
  confirmedTitle: string;
  confirmedDescription: string;
  invalidTitle: string;
  invalidDescription: string;
  rateLimitedTitle: string;
  rateLimitedDescription: string;
  unavailableTitle: string;
  unavailableDescription: string;
  retryButton: string;
  dosIdNoteTitle: string;
  dosIdNoteBody: string;
  supportNote: string;
  managePreferencesButton: string;
  backHomeButton: string;
}

const CZECH_COPY: UnsubscribeCopy = {
  badge: 'E-maily Rate',
  readyTitle: 'Odhlásit se z uvítacích a produktových e-mailů Rate?',
  readyDescription:
    'Po potvrzení vám Rate (hi@rate.vn) přestane posílat uvítací a produktové novinky. Váš účet Rate ani uložená data zůstanou nedotčena.',
  confirmButton: 'Potvrdit odhlášení',
  submittingButton: 'Ukládáme nastavení...',
  confirmedTitle: 'Odhlášení bylo potvrzeno',
  confirmedDescription:
    'Z uvítacích a produktových e-mailů Rate jste úspěšně odhlášeni. Další e-maily tohoto typu z hi@rate.vn vám už posílat nebudeme.',
  invalidTitle: 'Odkaz pro odhlášení není platný',
  invalidDescription:
    'Tento odkaz pro odhlášení je neúplný nebo poškozený. Otevřete prosím původní odkaz přímo z e-mailu od Rate nebo nám napište.',
  rateLimitedTitle: 'Příliš mnoho pokusů za krátkou dobu',
  rateLimitedDescription:
    'Počkejte prosím přibližně minutu a zkuste potvrdit odhlášení znovu.',
  unavailableTitle: 'Nastavení se právě nepodařilo uložit',
  unavailableDescription:
    'Služba pro uložení odhlášení je dočasně nedostupná. Zkuste to prosím za chvíli znovu.',
  retryButton: 'Zkusit znovu',
  dosIdNoteTitle: 'Bezpečnostní e-maily DOS.ID zůstávají aktivní',
  dosIdNoteBody:
    'Odhlášení se týká pouze e-mailů Rate z adresy hi@rate.vn. Důležité bezpečnostní zprávy účtu DOS.ID (obnovení hesla, ověření a 2FA z no-reply@dos.me) budou chodit i nadále.',
  supportNote: 'Potřebujete pomoc? Napište nám na',
  managePreferencesButton: 'Spravovat nastavení e-mailů',
  backHomeButton: 'Zpět na Rate',
};

function useUnsubscribeCopy(overrideLang?: 'cs'): UnsubscribeCopy {
  const t = useTranslations('emailUnsubscribed');
  if (overrideLang === 'cs') {
    return CZECH_COPY;
  }
  return {
    badge: t('badge'),
    readyTitle: t('readyTitle'),
    readyDescription: t('readyDescription'),
    confirmButton: t('confirmButton'),
    submittingButton: t('submittingButton'),
    confirmedTitle: t('confirmedTitle'),
    confirmedDescription: t('confirmedDescription'),
    invalidTitle: t('invalidTitle'),
    invalidDescription: t('invalidDescription'),
    rateLimitedTitle: t('rateLimitedTitle'),
    rateLimitedDescription: t('rateLimitedDescription'),
    unavailableTitle: t('unavailableTitle'),
    unavailableDescription: t('unavailableDescription'),
    retryButton: t('retryButton'),
    dosIdNoteTitle: t('dosIdNoteTitle'),
    dosIdNoteBody: t('dosIdNoteBody'),
    supportNote: t('supportNote'),
    managePreferencesButton: t('managePreferencesButton'),
    backHomeButton: t('backHomeButton'),
  };
}

function scrubTokenFromAddressBar(overrideLang?: 'cs'): void {
  if (typeof window === 'undefined') return;
  try {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete('token');
    nextUrl.searchParams.set('status', 'confirmed');
    if (overrideLang === 'cs') {
      nextUrl.searchParams.set('lang', 'cs');
    }
    window.history.replaceState(
      null,
      '',
      `${nextUrl.pathname}${nextUrl.search}`
    );
  } catch {
    // Best-effort URL cleanup only.
  }
}

export function EmailUnsubscribeCard({
  initialState,
  token,
  overrideLang,
}: EmailUnsubscribeCardProps) {
  const copy = useUnsubscribeCopy(overrideLang);
  const [state, setState] = useState<UnsubscribeCardState>(initialState);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const prevPropsRef = useRef<{
    readonly initialState: EmailUnsubscribeCardProps['initialState'];
    readonly token: string | undefined;
  }>({ initialState, token });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      submittingRef.current = false;
      try {
        abortControllerRef.current?.abort();
      } catch {
        // Ignore abort errors on unmount.
      } finally {
        abortControllerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const prev = prevPropsRef.current;
    if (prev.initialState !== initialState || prev.token !== token) {
      prevPropsRef.current = { initialState, token };
      invalidateEmailUnsubscribeRequests({
        mountedRef,
        submittingRef,
        abortControllerRef,
        requestSeqRef,
      });
      setState(initialState);
    }
    return () => {
      invalidateEmailUnsubscribeRequests({
        mountedRef,
        submittingRef,
        abortControllerRef,
        requestSeqRef,
      });
    };
  }, [initialState, token]);

  async function handleConfirm() {
    if (
      !hasNonEmptyToken(token) ||
      submittingRef.current ||
      state === 'submitting' ||
      state === 'confirmed' ||
      state === 'invalid'
    ) {
      return;
    }

    await runEmailUnsubscribeConfirm({
      token,
      state,
      overrideLang,
      refs: {
        mountedRef,
        submittingRef,
        abortControllerRef,
        requestSeqRef,
      },
      setState,
      timeoutMs: EMAIL_UNSUBSCRIBE_REQUEST_TIMEOUT_MS,
    });
  }

  let title = copy.readyTitle;
  let description = copy.readyDescription;
  if (state === 'confirmed') {
    title = copy.confirmedTitle;
    description = copy.confirmedDescription;
  } else if (state === 'invalid') {
    title = copy.invalidTitle;
    description = copy.invalidDescription;
  } else if (state === 'rate_limited') {
    title = copy.rateLimitedTitle;
    description = copy.rateLimitedDescription;
  } else if (state === 'unavailable') {
    title = copy.unavailableTitle;
    description = copy.unavailableDescription;
  }

  const canSubmit =
    hasNonEmptyToken(token) &&
    (state === 'ready' ||
      state === 'submitting' ||
      state === 'rate_limited' ||
      state === 'unavailable');

  return (
    <section
      className="mx-auto w-full max-w-[640px] px-[16px] py-[48px] sm:py-[64px]"
      lang={overrideLang}
    >
      <Card className="border-border-subtle bg-surface shadow-sm">
        <CardContent className="space-y-6 p-6 sm:p-8">
          <div className="space-y-3">
            <Badge variant="outline" className="text-xs font-medium">
              {copy.badge}
            </Badge>
            <h1 className="text-2xl font-bold tracking-tight text-fg-primary">
              {title}
            </h1>
            <p className="text-[14px] leading-relaxed text-fg-secondary">
              {description}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {canSubmit ? (
              <Button
                type="button"
                variant="primary"
                onClick={() => void handleConfirm()}
                disabled={state === 'submitting'}
              >
                {state === 'submitting'
                  ? copy.submittingButton
                  : state === 'ready'
                    ? copy.confirmButton
                    : copy.retryButton}
              </Button>
            ) : null}

            <Button asChild variant="outline">
              <IntentLink href="/email/preferences">
                {copy.managePreferencesButton}
              </IntentLink>
            </Button>

            <Button asChild variant="outline">
              <IntentLink href="/">{copy.backHomeButton}</IntentLink>
            </Button>
          </div>

          <div className="space-y-1.5 rounded-[10px] border border-solid border-border-subtle bg-elevated p-4">
            <p className="text-xs font-semibold text-fg-primary">
              {copy.dosIdNoteTitle}
            </p>
            <p className="text-xs leading-relaxed text-fg-secondary">
              {copy.dosIdNoteBody}
            </p>
          </div>

          <p className="text-xs text-fg-secondary">
            {copy.supportNote}{' '}
            <a
              href="mailto:support@rate.vn"
              className="font-medium text-fg-primary underline underline-offset-4 hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              support@rate.vn
            </a>
          </p>
        </CardContent>
      </Card>
    </section>
  );
}
