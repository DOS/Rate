'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';

export const MAX_SOCIAL_LINK_RESPONSE_BYTES = 65_536;

const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_SUBMIT_CODE_LENGTH = 128;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_SENTINEL = Symbol('social_link_aborted');

function noop(): void {}

export type SocialLinkFeedbackKey =
  | 'submitSuccess'
  | 'submitAuthRequired'
  | 'submitAccountAnonymous'
  | 'submitAccountUnconfirmed'
  | 'submitAccountTooNew'
  | 'submitAccountIneligible'
  | 'submitDuplicate'
  | 'submitRateLimited'
  | 'submitInvalidUrl'
  | 'submitNetworkError';

export interface SocialLinkSubmitOutcome {
  readonly kind: 'success' | 'error' | 'auth';
  readonly messageKey: SocialLinkFeedbackKey;
}

export interface SocialLinkSubmitPayload {
  readonly ok?: boolean;
  readonly code?: string;
}

export interface SocialLinkResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { readonly get?: (name: string) => string | null } | null;
  readonly body?: {
    readonly cancel?: () => unknown;
    readonly getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
  } | null;
  readonly text?: () => Promise<string>;
  readonly json?: () => Promise<unknown>;
}

export type SocialLinkFetchFn = (
  input: string,
  init?: RequestInit
) => Promise<SocialLinkResponseLike>;

export interface ExecuteSocialLinkSubmitOptions {
  readonly masterProductId: string;
  readonly url: string;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly fetchFn?: SocialLinkFetchFn;
}

export type SocialLinkSubmitExecutionResult =
  | { readonly status: 'aborted' }
  | { readonly status: 'stale' }
  | {
      readonly status: 'completed';
      readonly outcome: SocialLinkSubmitOutcome;
    };

export interface RunSocialLinkSubmitParams {
  readonly masterProductId: string;
  readonly url: string;
  readonly submittingRef: { current: boolean };
  readonly abortRef: { current: AbortController | null };
  readonly requestSeqRef: { current: number };
  readonly mountedRef: { current: boolean };
  readonly setSubmitting: (next: boolean) => void;
  readonly setFeedback: (
    next: { kind: 'success' | 'error' | 'auth'; message: string } | null
  ) => void;
  readonly clearUrl: () => void;
  readonly translate: (key: SocialLinkFeedbackKey) => string;
  readonly fetchFn?: SocialLinkFetchFn;
}

const NETWORK_ERROR_OUTCOME: SocialLinkSubmitOutcome = {
  kind: 'error',
  messageKey: 'submitNetworkError',
};

function isNoContentOrNotModifiedStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function isAbortError(err: unknown): boolean {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) {
    return false;
  }
  try {
    return (err as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function safeIsStale(isStale?: () => boolean): boolean {
  if (typeof isStale !== 'function') return false;
  try {
    return Boolean(isStale());
  } catch {
    return true;
  }
}

function readHeaderSafe(
  res: SocialLinkResponseLike,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const headers = res.headers;
    if (headers == null) {
      return { ok: true, value: null };
    }
    if (typeof headers.get !== 'function') {
      return { ok: false };
    }
    const raw = headers.get(name);
    if (raw === null || raw === undefined) {
      return { ok: true, value: null };
    }
    return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function isJsonContentType(res: SocialLinkResponseLike): boolean {
  const header = readHeaderSafe(res, 'content-type');
  if (!header.ok || header.value === null) return false;
  const raw = header.value;
  if (
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mime);
}

function isBoundedContentLength(
  res: SocialLinkResponseLike,
  maxBytes: number
): boolean {
  const header = readHeaderSafe(res, 'content-length');
  if (!header.ok) return false;
  if (header.value === null) return true;
  const trimmed = header.value.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  if (signal.aborted) {
    promise.then(noop, noop);
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_SENTINEL>((resolve) => {
    onAbort = () => resolve(ABORTED_SENTINEL);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.then(noop, noop);
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_SENTINEL || signal.aborted) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export function parseSubmitPayload(
  raw: unknown
): SocialLinkSubmitPayload | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  try {
    if (Object.hasOwn(raw, '__proto__')) {
      return null;
    }
    let ok: boolean | undefined;
    if (Object.hasOwn(raw, 'ok')) {
      const rawOk = raw.ok;
      if (typeof rawOk !== 'boolean') {
        return null;
      }
      ok = rawOk;
    }
    let code: string | undefined;
    if (Object.hasOwn(raw, 'code')) {
      const rawCode = raw.code;
      if (
        typeof rawCode === 'string' &&
        rawCode.length <= MAX_SUBMIT_CODE_LENGTH
      ) {
        code = rawCode.trim();
      }
    }
    return { ok, code };
  } catch {
    return null;
  }
}

export function mapSocialLinkSubmitResult(
  status: number,
  ok: boolean,
  payload: SocialLinkSubmitPayload | null
): SocialLinkSubmitOutcome {
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 200 ||
    status >= 600 ||
    isNoContentOrNotModifiedStatus(status) ||
    (status >= 300 && status < 400)
  ) {
    return NETWORK_ERROR_OUTCOME;
  }

  const safePayload =
    payload === null || payload === undefined
      ? null
      : parseSubmitPayload(payload);

  if (status === 401) {
    return { kind: 'auth', messageKey: 'submitAuthRequired' };
  }
  if (status === 403) {
    if (safePayload?.code === 'ACCOUNT_ANONYMOUS') {
      return { kind: 'auth', messageKey: 'submitAccountAnonymous' };
    }
    if (safePayload?.code === 'ACCOUNT_UNCONFIRMED') {
      return { kind: 'error', messageKey: 'submitAccountUnconfirmed' };
    }
    if (safePayload?.code === 'ACCOUNT_TOO_NEW') {
      return { kind: 'error', messageKey: 'submitAccountTooNew' };
    }
    if (safePayload?.code === 'ACCOUNT_INELIGIBLE') {
      return { kind: 'error', messageKey: 'submitAccountIneligible' };
    }
    return NETWORK_ERROR_OUTCOME;
  }
  if (status === 409 && safePayload?.code === 'DUPLICATE_LINK') {
    return { kind: 'error', messageKey: 'submitDuplicate' };
  }
  if (status === 429) {
    return { kind: 'error', messageKey: 'submitRateLimited' };
  }
  if (status === 400) {
    return { kind: 'error', messageKey: 'submitInvalidUrl' };
  }
  if (status >= 500) {
    return NETWORK_ERROR_OUTCOME;
  }
  if (ok !== true || status >= 300 || !safePayload || safePayload.ok !== true) {
    if (
      !safePayload ||
      (status >= 200 && status < 300 && safePayload.ok !== false)
    ) {
      return NETWORK_ERROR_OUTCOME;
    }
    return { kind: 'error', messageKey: 'submitInvalidUrl' };
  }
  return { kind: 'success', messageKey: 'submitSuccess' };
}

export async function resolveSocialLinkSubmitResponse(
  res: SocialLinkResponseLike,
  signal?: AbortSignal
): Promise<SocialLinkSubmitOutcome> {
  if (res === null || res === undefined || typeof res !== 'object') {
    return NETWORK_ERROR_OUTCOME;
  }
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return NETWORK_ERROR_OUTCOME;
  }

  let status: unknown;
  let ok: unknown;
  try {
    status = res.status;
    ok = res.ok;
  } catch {
    cancelUnreadResponseBody(res);
    return NETWORK_ERROR_OUTCOME;
  }

  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    typeof ok !== 'boolean'
  ) {
    cancelUnreadResponseBody(res);
    return NETWORK_ERROR_OUTCOME;
  }

  if (
    status < 200 ||
    status >= 600 ||
    isNoContentOrNotModifiedStatus(status) ||
    (status >= 300 && status < 400)
  ) {
    cancelUnreadResponseBody(res);
    return NETWORK_ERROR_OUTCOME;
  }
  if (status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', messageKey: 'submitAuthRequired' };
  }
  if (status === 429) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'submitRateLimited' };
  }
  if (!isJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return mapSocialLinkSubmitResult(status, ok, null);
  }
  if (!isBoundedContentLength(res, MAX_SOCIAL_LINK_RESPONSE_BYTES)) {
    cancelUnreadResponseBody(res);
    return NETWORK_ERROR_OUTCOME;
  }

  let hasReadableBody = false;
  try {
    hasReadableBody = typeof res.body?.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return NETWORK_ERROR_OUTCOME;
  }

  let raw: unknown = null;
  if (hasReadableBody) {
    const bounded = await readBoundedJsonResponse(
      res as unknown as Response,
      MAX_SOCIAL_LINK_RESPONSE_BYTES,
      signal
    );
    if (!bounded.ok) {
      if (bounded.reason === 'too_large' || bounded.reason === 'aborted') {
        cancelUnreadResponseBody(res);
        return NETWORK_ERROR_OUTCOME;
      }
      cancelUnreadResponseBody(res);
      raw = null;
    } else {
      raw = bounded.value;
    }
  } else {
    let textFn: (() => Promise<string>) | null = null;
    let jsonFn: (() => Promise<unknown>) | null = null;
    try {
      textFn = typeof res.text === 'function' ? res.text : null;
      jsonFn = typeof res.json === 'function' ? res.json : null;
    } catch {
      cancelUnreadResponseBody(res);
      return NETWORK_ERROR_OUTCOME;
    }

    if (textFn) {
      try {
        const raced = await raceWithSignal(
          Promise.resolve(textFn.call(res)),
          signal
        );
        if (raced.aborted) {
          cancelUnreadResponseBody(res);
          return NETWORK_ERROR_OUTCOME;
        }
        const rawText = raced.value;
        if (typeof rawText !== 'string') {
          cancelUnreadResponseBody(res);
          raw = null;
        } else if (
          rawText.length > MAX_SOCIAL_LINK_RESPONSE_BYTES ||
          utf8ByteLength(rawText) > MAX_SOCIAL_LINK_RESPONSE_BYTES
        ) {
          cancelUnreadResponseBody(res);
          return NETWORK_ERROR_OUTCOME;
        } else if (rawText.trim().length === 0) {
          cancelUnreadResponseBody(res);
          raw = null;
        } else {
          raw = JSON.parse(rawText) as unknown;
        }
      } catch {
        cancelUnreadResponseBody(res);
        raw = null;
      }
    } else if (jsonFn) {
      try {
        const raced = await raceWithSignal(
          Promise.resolve(jsonFn.call(res)),
          signal
        );
        if (raced.aborted) {
          cancelUnreadResponseBody(res);
          return NETWORK_ERROR_OUTCOME;
        }
        raw = raced.value;
      } catch {
        cancelUnreadResponseBody(res);
        raw = null;
      }
    } else {
      cancelUnreadResponseBody(res);
      raw = null;
    }
  }

  return mapSocialLinkSubmitResult(status, ok, parseSubmitPayload(raw));
}

export async function executeSocialLinkSubmit({
  masterProductId,
  url,
  signal,
  isStale,
  fetchFn,
}: ExecuteSocialLinkSubmitOptions): Promise<SocialLinkSubmitExecutionResult> {
  if (signal?.aborted) {
    return { status: 'aborted' };
  }
  if (safeIsStale(isStale)) {
    return { status: 'stale' };
  }
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed) {
    return {
      status: 'completed',
      outcome: { kind: 'error', messageKey: 'submitInvalidUrl' },
    };
  }
  const fetchImpl =
    fetchFn ??
    (typeof globalThis.fetch === 'function'
      ? (globalThis.fetch as unknown as SocialLinkFetchFn)
      : null);
  if (typeof fetchImpl !== 'function') {
    return { status: 'completed', outcome: NETWORK_ERROR_OUTCOME };
  }

  let res: SocialLinkResponseLike | null = null;
  try {
    const fetchPromise = Promise.resolve(
      fetchImpl(
        `/api/v1/rate/products/${encodeURIComponent(masterProductId)}/social-link`,
        {
          method: 'POST',
          credentials: 'include',
          redirect: 'error',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: trimmed }),
          ...(signal ? { signal } : {}),
        }
      )
    );
    const raced = await raceWithSignal(fetchPromise, signal);
    if (raced.aborted) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noop);
      return { status: 'aborted' };
    }
    res = raced.value;

    if (signal?.aborted) {
      cancelUnreadResponseBody(res);
      return { status: 'aborted' };
    }
    if (safeIsStale(isStale)) {
      cancelUnreadResponseBody(res);
      return { status: 'stale' };
    }

    const outcome = await resolveSocialLinkSubmitResponse(res, signal);
    if (signal?.aborted) {
      cancelUnreadResponseBody(res);
      return { status: 'aborted' };
    }
    if (safeIsStale(isStale)) {
      cancelUnreadResponseBody(res);
      return { status: 'stale' };
    }
    return { status: 'completed', outcome };
  } catch (err) {
    if (res) {
      cancelUnreadResponseBody(res);
    }
    if (signal?.aborted || isAbortError(err)) {
      return { status: 'aborted' };
    }
    if (safeIsStale(isStale)) {
      return { status: 'stale' };
    }
    return { status: 'completed', outcome: NETWORK_ERROR_OUTCOME };
  }
}

export async function runSocialLinkSubmit({
  masterProductId,
  url,
  submittingRef,
  abortRef,
  requestSeqRef,
  mountedRef,
  setSubmitting,
  setFeedback,
  clearUrl,
  translate,
  fetchFn,
}: RunSocialLinkSubmitParams): Promise<SocialLinkSubmitExecutionResult | null> {
  if (!mountedRef.current || submittingRef.current) {
    return null;
  }
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed) {
    return null;
  }

  submittingRef.current = true;
  const seq = requestSeqRef.current + 1;
  requestSeqRef.current = seq;
  let controller: AbortController | null = null;
  const isStale = (): boolean =>
    !mountedRef.current || requestSeqRef.current !== seq;

  try {
    try {
      abortRef.current?.abort();
    } catch {
      // Ignore abort errors from previous controller.
    }
    controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current = controller;
    setSubmitting(true);
    setFeedback(null);

    const result = await executeSocialLinkSubmit({
      masterProductId,
      url: trimmed,
      signal: controller?.signal,
      isStale,
      fetchFn,
    });
    if (result.status !== 'completed' || isStale()) {
      return result;
    }
    if (result.outcome.kind === 'success') {
      clearUrl();
    }
    setFeedback({
      kind: result.outcome.kind,
      message: translate(result.outcome.messageKey),
    });
    return result;
  } catch {
    if (isStale()) {
      return { status: 'stale' };
    }
    setFeedback({
      kind: 'error',
      message: translate('submitNetworkError'),
    });
    return { status: 'completed', outcome: NETWORK_ERROR_OUTCOME };
  } finally {
    if (abortRef.current === controller) {
      abortRef.current = null;
    }
    if (requestSeqRef.current === seq) {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }
}

export function cleanupSocialLinkSubmitSession({
  mountedRef,
  requestSeqRef,
  abortRef,
  submittingRef,
}: {
  readonly mountedRef: { current: boolean };
  readonly requestSeqRef: { current: number };
  readonly abortRef: { current: AbortController | null };
  readonly submittingRef: { current: boolean };
}): void {
  mountedRef.current = false;
  requestSeqRef.current += 1;
  const controller = abortRef.current;
  abortRef.current = null;
  try {
    controller?.abort();
  } catch {
    // Ignore abort errors during cleanup.
  }
  submittingRef.current = false;
}

export default function SocialLinkSubmitPanel({
  masterProductId,
  onClose,
}: {
  masterProductId: string;
  onClose: () => void;
}) {
  const t = useTranslations('socialSignals');
  const [url, setUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const prevMasterProductIdRef = useRef(masterProductId);

  useEffect(() => {
    mountedRef.current = true;
    if (prevMasterProductIdRef.current !== masterProductId) {
      prevMasterProductIdRef.current = masterProductId;
      setSubmitting(false);
      setFeedback(null);
      setUrl('');
    }
    return () => {
      cleanupSocialLinkSubmitSession({
        mountedRef,
        requestSeqRef,
        abortRef,
        submittingRef,
      });
    };
  }, [masterProductId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || submitting) return;
    const submittedUrl = url;
    await runSocialLinkSubmit({
      masterProductId,
      url: submittedUrl,
      submittingRef,
      abortRef,
      requestSeqRef,
      mountedRef,
      setSubmitting,
      setFeedback,
      clearUrl: () => setUrl((cur) => (cur === submittedUrl ? '' : cur)),
      translate: (key) => t(key),
    });
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      data-testid="social-link-submit-form"
      className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-canvas p-[12px]"
    >
      <label
        htmlFor={`social-link-input-${masterProductId}`}
        className="mb-[6px] block text-[12px] font-medium text-fg-secondary"
      >
        {t('submitLabel')}
      </label>
      <div className="flex flex-wrap items-center gap-[8px]">
        <input
          id={`social-link-input-${masterProductId}`}
          type="url"
          required
          maxLength={1000}
          placeholder={t('submitPlaceholder')}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          className="min-w-[220px] flex-1 rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[10px] py-[7px] text-[13px] text-fg-primary"
        />
        <button
          type="submit"
          disabled={submitting}
          data-testid="social-link-submit-btn"
          className="cursor-pointer rounded-[8px] border-0 bg-brand px-[12px] py-[7px] text-[12px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-50"
        >
          {submitting ? t('submitting') : t('submitAction')}
        </button>
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          className="cursor-pointer rounded-[8px] border-[1px] border-solid border-border-strong bg-transparent px-[10px] py-[7px] text-[12px] text-fg-primary hover:bg-elevated"
        >
          {t('cancel')}
        </button>
      </div>
      <p className="mt-[6px]! mb-0! text-[13px]! text-fg-muted!">
        {t('submitHint')}
      </p>
      {feedback && (
        <div
          role="status"
          data-testid="social-link-feedback"
          className={
            feedback.kind === 'success'
              ? 'mt-[8px] rounded-[8px] border-[1px] border-solid border-status-good-fg/40 bg-status-good-bg px-[10px] py-[6px] text-[12px] text-fg-primary'
              : 'mt-[8px] rounded-[8px] border-[1px] border-solid border-status-bad-fg/40 bg-status-bad-bg px-[10px] py-[6px] text-[12px] text-fg-primary'
          }
        >
          <span>{feedback.message}</span>
          {feedback.kind === 'auth' && (
            <span className="ml-[8px]">
              <IntentLink
                href={`/login?callbackUrl=${encodeURIComponent(
                  typeof window !== 'undefined'
                    ? `${window.location.pathname}${window.location.search}`
                    : '/'
                )}`}
                className="font-semibold text-brand underline"
              >
                {t('signInCta')}
              </IntentLink>
            </span>
          )}
        </div>
      )}
    </form>
  );
}
