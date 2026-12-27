import {
  isNonBuiltinRecord,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import type { OnboardingEmailLocale } from './onboarding-template';

export const BREVO_SMTP_EMAIL_URL = 'https://api.brevo.com/v3/smtp/email';
export const BREVO_DEFAULT_TIMEOUT_MS = 5_000;
export const BREVO_MIN_TIMEOUT_MS = 50;
export const BREVO_MAX_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BODY_BYTES = 4_096;
export const DEFAULT_ONBOARDING_EMAIL_FROM = 'Rate <hi@rate.vn>';
export const DEFAULT_ONBOARDING_EMAIL_REPLY_TO = 'hi@rate.vn';

export interface BrevoSendInput {
  apiKey: string;
  from?: string;
  replyTo?: string;
  toEmail: string;
  toName?: string | null;
  subject: string;
  htmlContent: string;
  textContent: string;
  unsubscribeUrl: string;
  locale: OnboardingEmailLocale;
}

export interface BrevoSendOptions {
  endpointUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type BrevoSendOutcome =
  | {
      status: 'sent';
      httpStatus: number;
      providerMessageId: string | null;
    }
  | {
      status: 'failed';
      errorCode: string;
      httpStatus?: number;
    }
  | {
      status: 'unknown';
      errorCode: string;
      httpStatus?: number;
    };

export interface ParsedEmailAddress {
  name: string;
  email: string;
}

const MAX_PROVIDER_MESSAGE_ID_LEN = 255;
const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const NAMED_ADDRESS_RE = /^([^<>]{1,120})<([^<>\s]+)>$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const SAFE_LOCALE_RE = /^[a-z0-9_-]{1,16}$/i;
const ABORTED_SIGNAL = Symbol('brevo_aborted');
const UTF8_ENCODER = new TextEncoder();

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PRE_SEND_DNS_CODES: ReadonlySet<string> = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
]);
const PRE_SEND_CONNECT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
]);
const PRE_SEND_TLS_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ABORT_ERR',
  'ETIMEDOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

function noop(): void {}

function safeHasOwnProto(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return !safeHasOwnProto(value);
}

function isSafeInputRecord(value: unknown): value is Record<string, unknown> {
  if (!isNonBuiltinRecord(value)) return false;
  return !safeHasOwnProto(value);
}

function readSafeOwnProperty(target: unknown, key: string): SafePropRead {
  if (
    target === null ||
    typeof target !== 'object' ||
    safeIsArray(target) ||
    UNSAFE_KEYS.has(key)
  ) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(target, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc) {
      return { ok: false };
    }
    if ('value' in desc) {
      return { ok: true, present: true, value: desc.value };
    }
    if (typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(target) };
    }
    // Reject write-only accessors (setter without getter).
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function safeIsDomException(value: unknown): boolean {
  if (typeof DOMException !== 'function') return false;
  try {
    return value instanceof DOMException;
  } catch {
    return false;
  }
}

function safeIsResponse(value: unknown): value is Response {
  if (typeof Response !== 'function') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function safeIsHeaders(value: unknown): value is Headers {
  if (typeof Headers !== 'function') return false;
  try {
    return value instanceof Headers;
  } catch {
    return false;
  }
}

function safeIsReadableStream(value: unknown): value is ReadableStream {
  if (typeof ReadableStream !== 'function') return false;
  try {
    return value instanceof ReadableStream;
  } catch {
    return false;
  }
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function stripLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function isValidPlainEmail(email: string): boolean {
  return (
    email.length >= 3 &&
    email.length <= 254 &&
    !CONTROL_CHARS_RE.test(email) &&
    !HAS_LONE_SURROGATE_RE.test(email) &&
    SIMPLE_EMAIL_RE.test(email)
  );
}

/**
 * Parses `Rate <hi@rate.vn>` or `hi@rate.vn` safely without allowing
 * CR/LF header injection.
 */
export function parseEmailAddress(
  raw: unknown,
  defaultName = 'Rate'
): ParsedEmailAddress | null {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHARS_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320) return null;

  const named = NAMED_ADDRESS_RE.exec(trimmed);
  if (named) {
    const name = named[1]!.replace(/^["']|["']$/g, '').trim();
    const email = named[2]!.trim().toLowerCase();
    if (!isValidPlainEmail(email)) return null;
    return { name: name || defaultName, email };
  }

  const email = trimmed.toLowerCase();
  if (!isValidPlainEmail(email)) return null;
  return { name: defaultName, email };
}

function isValidHttpsUnsubscribeUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    /[\s<>]/.test(trimmed) ||
    CONTROL_CHARS_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function isValidHttpsEndpointUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  if (
    rawUrl.length === 0 ||
    rawUrl.length > 2048 ||
    !/^https:\/\//i.test(rawUrl) ||
    /[\s<>\\]/.test(rawUrl) ||
    CONTROL_CHARS_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return false;
  }
  const afterScheme = rawUrl.slice(8);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (!authority || authority.includes('@')) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function resolveTimeoutMs(rawTimeoutMs: unknown): number {
  if (
    typeof rawTimeoutMs !== 'number' ||
    !Number.isFinite(rawTimeoutMs) ||
    rawTimeoutMs <= 0
  ) {
    return BREVO_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    BREVO_MAX_TIMEOUT_MS,
    Math.max(BREVO_MIN_TIMEOUT_MS, Math.floor(rawTimeoutMs))
  );
}

function sanitizeProviderMessageId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_PROVIDER_MESSAGE_ID_LEN);
}

/**
 * Extracts and sanitizes `messageId` from a parsed JSON response value.
 * Rejects non-plain records, own `__proto__`, prototype-chain lookups,
 * throwing getters, and write-only accessors.
 *
 * @internal Exported for unit tests.
 */
export function extractBrevoMessageIdFromPayload(
  parsed: unknown
): string | null {
  if (!isStrictPlainRecord(parsed)) {
    return null;
  }
  const messageIdProp = readSafeOwnProperty(parsed, 'messageId');
  if (!messageIdProp.ok || !messageIdProp.present) {
    return null;
  }
  return sanitizeProviderMessageId(messageIdProp.value);
}

function extractBrevoMessageIdFromJson(text: string): string | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return extractBrevoMessageIdFromPayload(parsed);
  } catch {
    return null;
  }
}

function readOwnOrNativeProtoProp(
  target: unknown,
  key: string,
  isNativeInstance: boolean,
  nativeProto: object | undefined
): SafePropRead {
  const own = readSafeOwnProperty(target, key);
  if (!own.ok || own.present) {
    return own;
  }
  if (!isNativeInstance || !nativeProto) {
    return { ok: true, present: false, value: undefined };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(nativeProto, key);
    if (!desc) {
      return { ok: true, present: false, value: undefined };
    }
    if ('value' in desc) {
      return { ok: true, present: true, value: desc.value };
    }
    if (typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(target) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

type ContentLengthCheck = 'allowed' | 'empty' | 'rejected';

function checkResponseContentLength(
  res: Response,
  maxBytes: number
): ContentLengthCheck {
  const responseProto =
    typeof Response === 'function' ? Response.prototype : undefined;
  const headersProp = readOwnOrNativeProtoProp(
    res,
    'headers',
    safeIsResponse(res),
    responseProto
  );
  if (!headersProp.ok) return 'rejected';
  const headers = headersProp.present ? headersProp.value : undefined;
  if (headers === null || headers === undefined) {
    return 'allowed';
  }
  if (typeof headers !== 'object' || safeIsArray(headers)) {
    return 'rejected';
  }
  const headersProto =
    typeof Headers === 'function' ? Headers.prototype : undefined;
  const getProp = readOwnOrNativeProtoProp(
    headers,
    'get',
    safeIsHeaders(headers),
    headersProto
  );
  if (!getProp.ok || !getProp.present || typeof getProp.value !== 'function') {
    return 'rejected';
  }
  let raw: unknown;
  try {
    raw = (getProp.value as (name: string) => unknown).call(
      headers,
      'content-length'
    );
  } catch {
    return 'rejected';
  }
  if (raw === null || raw === undefined) {
    return 'allowed';
  }
  if (typeof raw !== 'string') {
    return 'rejected';
  }
  if (CONTROL_CHARS_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return 'rejected';
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return 'allowed';
  }
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) {
    return 'rejected';
  }
  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared) || declared > maxBytes) {
    return 'rejected';
  }
  if (declared === 0) {
    return 'empty';
  }
  return 'allowed';
}

function readSafeHttpStatus(res: unknown): number | null {
  if (res === null || typeof res !== 'object' || safeIsArray(res)) {
    return null;
  }
  try {
    Object.getPrototypeOf(res);
  } catch {
    return null;
  }
  if (safeHasOwnProto(res)) return null;
  const responseProto =
    typeof Response === 'function' ? Response.prototype : undefined;
  const statusProp = readOwnOrNativeProtoProp(
    res,
    'status',
    safeIsResponse(res),
    responseProto
  );
  if (!statusProp.ok || !statusProp.present) return null;
  const status = statusProp.value;
  if (
    typeof status !== 'number' ||
    Object.is(status, -0) ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    return null;
  }
  return status;
}

/**
 * Reads and parses the Brevo response `messageId` under a strict UTF-8 byte
 * cap (`MAX_RESPONSE_BODY_BYTES = 4_096`) raced against `signal`, cancelling
 * unread, aborted, or oversized streams.
 *
 * @internal Exported for unit tests.
 */
export async function readBrevoMessageId(
  res: Response,
  signal?: AbortSignal
): Promise<string | null> {
  if (isSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return null;
  }

  const lengthCheck = checkResponseContentLength(res, MAX_RESPONSE_BODY_BYTES);
  if (lengthCheck !== 'allowed') {
    cancelUnreadResponseBody(res);
    return null;
  }

  const responseProto =
    typeof Response === 'function' ? Response.prototype : undefined;
  const bodyProp = readOwnOrNativeProtoProp(
    res,
    'body',
    safeIsResponse(res),
    responseProto
  );
  if (!bodyProp.ok) {
    cancelUnreadResponseBody(res);
    return null;
  }
  const body = bodyProp.present ? bodyProp.value : null;

  if (body !== null && body !== undefined) {
    if (typeof body !== 'object' || safeIsArray(body)) {
      cancelUnreadResponseBody(res);
      return null;
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const streamProto =
        typeof ReadableStream === 'function'
          ? ReadableStream.prototype
          : undefined;
      const getReaderProp = readOwnOrNativeProtoProp(
        body,
        'getReader',
        safeIsReadableStream(body),
        streamProto
      );
      if (
        !getReaderProp.ok ||
        !getReaderProp.present ||
        typeof getReaderProp.value !== 'function'
      ) {
        cancelUnreadResponseBody(res);
        return null;
      }
      const candidate = (getReaderProp.value as () => unknown).call(body);
      if (
        candidate === null ||
        typeof candidate !== 'object' ||
        typeof (candidate as { read?: unknown }).read !== 'function'
      ) {
        cancelStreamReaderBestEffort(
          candidate as { cancel?: () => unknown } | null
        );
        releaseStreamReaderLockBestEffort(
          candidate as { releaseLock?: () => unknown } | null
        );
        cancelUnreadResponseBody(res);
        return null;
      }
      reader = candidate as ReadableStreamDefaultReader<Uint8Array>;
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(res);
      return null;
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    const abortPromise: Promise<typeof ABORTED_SIGNAL> | null = signal
      ? new Promise<typeof ABORTED_SIGNAL>((resolve) => {
          if (isSignalAborted(signal)) {
            cancelOnce();
            resolve(ABORTED_SIGNAL);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_SIGNAL);
          };
          try {
            signal.addEventListener('abort', onAbort, { once: true });
          } catch {
            cancelOnce();
            resolve(ABORTED_SIGNAL);
          }
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        if (isSignalAborted(signal)) {
          cancelOnce();
          return null;
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noop, noop);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === ABORTED_SIGNAL || isSignalAborted(signal)) {
          cancelOnce();
          return null;
        }
        if (raced === null || typeof raced !== 'object' || safeIsArray(raced)) {
          cancelOnce();
          return null;
        }
        const step = raced as { done?: unknown; value?: unknown };
        if (step.done === true) break;
        const chunk = step.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return null;
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return null;
        }
        totalBytes += chunkLen;
        if (totalBytes > MAX_RESPONSE_BODY_BYTES) {
          cancelOnce();
          return null;
        }
        if (chunkLen > 0) {
          const copy = new Uint8Array(chunkLen);
          copy.set(chunk);
          chunks.push(copy);
        }
      }
    } catch {
      cancelOnce();
      return null;
    } finally {
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore listener removal errors on custom signals.
        }
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (isSignalAborted(signal) || totalBytes === 0) {
      return null;
    }

    try {
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
        combined
      );
      return extractBrevoMessageIdFromJson(decoded);
    } catch {
      return null;
    }
  }

  let onAbortText: (() => void) | null = null;
  const abortTextPromise: Promise<typeof ABORTED_SIGNAL> | null = signal
    ? new Promise<typeof ABORTED_SIGNAL>((resolve) => {
        if (isSignalAborted(signal)) {
          resolve(ABORTED_SIGNAL);
          return;
        }
        onAbortText = () => {
          resolve(ABORTED_SIGNAL);
        };
        try {
          signal.addEventListener('abort', onAbortText, { once: true });
        } catch {
          resolve(ABORTED_SIGNAL);
        }
      })
    : null;

  let text: string;
  try {
    const textProp = readOwnOrNativeProtoProp(
      res,
      'text',
      safeIsResponse(res),
      responseProto
    );
    if (
      !textProp.ok ||
      !textProp.present ||
      typeof textProp.value !== 'function'
    ) {
      return null;
    }
    const textPromise = Promise.resolve(
      (textProp.value as () => unknown).call(res)
    );
    if (abortTextPromise) {
      textPromise.then(noop, noop);
    }
    const raced = abortTextPromise
      ? await Promise.race([textPromise, abortTextPromise])
      : await textPromise;
    if (
      raced === ABORTED_SIGNAL ||
      isSignalAborted(signal) ||
      typeof raced !== 'string'
    ) {
      return null;
    }
    text = raced;
  } catch {
    return null;
  } finally {
    if (signal && onAbortText) {
      try {
        signal.removeEventListener('abort', onAbortText);
      } catch {
        // Ignore listener removal errors on custom signals.
      }
    }
  }

  if (text.length === 0 || text.length > MAX_RESPONSE_BODY_BYTES) {
    return null;
  }
  if (UTF8_ENCODER.encode(text).byteLength > MAX_RESPONSE_BODY_BYTES) {
    return null;
  }

  return extractBrevoMessageIdFromJson(text);
}

function readSafeErrorName(
  target: object
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  const ownName = readSafeOwnProperty(target, 'name');
  if (!ownName.ok) return { ok: false };
  if (ownName.present) {
    if (
      typeof ownName.value === 'string' &&
      !CONTROL_CHARS_RE.test(ownName.value) &&
      !HAS_LONE_SURROGATE_RE.test(ownName.value)
    ) {
      return { ok: true, value: ownName.value };
    }
    return { ok: true, value: '' };
  }
  if (safeIsDomException(target)) {
    try {
      const desc = Object.getOwnPropertyDescriptor(
        DOMException.prototype,
        'name'
      );
      const val =
        desc && typeof desc.get === 'function'
          ? desc.get.call(target)
          : undefined;
      if (
        typeof val === 'string' &&
        !CONTROL_CHARS_RE.test(val) &&
        !HAS_LONE_SURROGATE_RE.test(val)
      ) {
        return { ok: true, value: val };
      }
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: '' };
}

/**
 * Classifies network exceptions thrown by `fetchImpl` without reading
 * prototype-chain fields or letting hostile getters / write-only accessors
 * throw.
 *
 * @internal Exported for unit tests.
 */
export function classifyNetworkException(err: unknown): {
  status: 'failed' | 'unknown';
  errorCode: string;
} {
  let current: unknown = err;
  const seen = new Set<object>();
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current !== 'object' || safeIsArray(current)) {
      break;
    }
    try {
      Object.getPrototypeOf(current);
    } catch {
      break;
    }
    if (safeHasOwnProto(current) || seen.has(current)) {
      break;
    }
    seen.add(current);

    const nameProp = readSafeErrorName(current);
    const codeProp = readSafeOwnProperty(current, 'code');
    if (!nameProp.ok || !codeProp.ok) {
      return { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' };
    }

    const name = nameProp.value;
    const rawCode = codeProp.present ? codeProp.value : undefined;
    const code =
      typeof rawCode === 'string' &&
      !CONTROL_CHARS_RE.test(rawCode) &&
      !HAS_LONE_SURROGATE_RE.test(rawCode)
        ? rawCode.trim().toUpperCase()
        : '';

    if (
      name === 'TimeoutError' ||
      name === 'AbortError' ||
      TIMEOUT_CODES.has(code)
    ) {
      return { status: 'unknown', errorCode: 'TIMEOUT' };
    }
    if (PRE_SEND_DNS_CODES.has(code)) {
      return { status: 'failed', errorCode: 'DNS_ERROR' };
    }
    if (PRE_SEND_CONNECT_CODES.has(code)) {
      return { status: 'failed', errorCode: 'CONNECT_REFUSED' };
    }
    if (PRE_SEND_TLS_CODES.has(code)) {
      return { status: 'failed', errorCode: 'TLS_ERROR' };
    }
    if (code === 'ERR_INVALID_URL') {
      return { status: 'failed', errorCode: 'INVALID_ENDPOINT' };
    }

    const causeProp = readSafeOwnProperty(current, 'cause');
    if (!causeProp.ok || !causeProp.present) {
      break;
    }
    current = causeProp.value;
  }
  return { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' };
}

/**
 * Sends a Rate onboarding email via Brevo `/v3/smtp/email` with strict
 * at-most-once outcome classification:
 * - `2xx` (excluding `205`) -> `sent` (with normalized `providerMessageId`, or `null` on `204`)
 * - `4xx` or pre-request validation / pre-send DNS/connect/TLS error -> `failed`
 * - `205`, `1xx`, `3xx`, `5xx`, invalid/unreadable response, timeout, or ambiguous
 *   socket/network abort -> `unknown` (never auto-retried)
 *
 * Returns zero PII in error codes or outcomes.
 */
export async function sendBrevoOnboardingEmail(
  input: BrevoSendInput,
  options?: BrevoSendOptions
): Promise<BrevoSendOutcome> {
  if (!isSafeInputRecord(input)) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }

  const apiKeyProp = readSafeOwnProperty(input, 'apiKey');
  if (
    !apiKeyProp.ok ||
    !apiKeyProp.present ||
    typeof apiKeyProp.value !== 'string'
  ) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }
  const apiKey = apiKeyProp.value.trim();
  if (
    !apiKey ||
    /[\s\p{Cc}]/u.test(apiKey) ||
    HAS_LONE_SURROGATE_RE.test(apiKey)
  ) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }

  const fromProp = readSafeOwnProperty(input, 'from');
  const replyToProp = readSafeOwnProperty(input, 'replyTo');
  if (!fromProp.ok || !replyToProp.ok) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }
  const rawFrom =
    fromProp.present && fromProp.value !== undefined
      ? fromProp.value
      : DEFAULT_ONBOARDING_EMAIL_FROM;
  const rawReplyTo =
    replyToProp.present && replyToProp.value !== undefined
      ? replyToProp.value
      : DEFAULT_ONBOARDING_EMAIL_REPLY_TO;
  const sender = parseEmailAddress(rawFrom, 'Rate');
  const replyTo = parseEmailAddress(rawReplyTo, 'Rate Support');
  if (!sender || !replyTo) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }

  const toEmailProp = readSafeOwnProperty(input, 'toEmail');
  if (
    !toEmailProp.ok ||
    !toEmailProp.present ||
    typeof toEmailProp.value !== 'string'
  ) {
    return { status: 'failed', errorCode: 'INVALID_RECIPIENT' };
  }
  const recipientEmail = toEmailProp.value.trim().toLowerCase();
  if (!isValidPlainEmail(recipientEmail)) {
    return { status: 'failed', errorCode: 'INVALID_RECIPIENT' };
  }

  const unsubscribeProp = readSafeOwnProperty(input, 'unsubscribeUrl');
  if (
    !unsubscribeProp.ok ||
    !unsubscribeProp.present ||
    !isValidHttpsUnsubscribeUrl(unsubscribeProp.value)
  ) {
    return { status: 'failed', errorCode: 'INVALID_UNSUBSCRIBE_URL' };
  }
  const unsubscribeUrl = unsubscribeProp.value.trim();

  const subjectProp = readSafeOwnProperty(input, 'subject');
  const htmlProp = readSafeOwnProperty(input, 'htmlContent');
  const textProp = readSafeOwnProperty(input, 'textContent');
  if (
    !subjectProp.ok ||
    !subjectProp.present ||
    typeof subjectProp.value !== 'string' ||
    !htmlProp.ok ||
    !htmlProp.present ||
    typeof htmlProp.value !== 'string' ||
    !htmlProp.value ||
    !textProp.ok ||
    !textProp.present ||
    typeof textProp.value !== 'string' ||
    !textProp.value
  ) {
    return { status: 'failed', errorCode: 'INVALID_CONTENT' };
  }
  const cleanSubject = stripLoneSurrogates(subjectProp.value)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleanSubject) {
    return { status: 'failed', errorCode: 'INVALID_CONTENT' };
  }
  const htmlContent = htmlProp.value;
  const textContent = textProp.value;

  const toNameProp = readSafeOwnProperty(input, 'toName');
  if (!toNameProp.ok) {
    return { status: 'failed', errorCode: 'INVALID_RECIPIENT' };
  }
  const cleanToName =
    toNameProp.present && typeof toNameProp.value === 'string'
      ? stripLoneSurrogates(toNameProp.value)
          .replace(CONTROL_CHARS_GLOBAL_RE, '')
          .trim()
          .slice(0, 80)
      : '';

  const localeProp = readSafeOwnProperty(input, 'locale');
  if (
    !localeProp.ok ||
    !localeProp.present ||
    typeof localeProp.value !== 'string' ||
    CONTROL_CHARS_RE.test(localeProp.value) ||
    HAS_LONE_SURROGATE_RE.test(localeProp.value) ||
    !SAFE_LOCALE_RE.test(localeProp.value)
  ) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }
  const locale = localeProp.value;

  let endpointUrl = BREVO_SMTP_EMAIL_URL;
  let timeoutMs = BREVO_DEFAULT_TIMEOUT_MS;
  let fetchImpl: typeof fetch = fetch;

  if (options !== undefined) {
    if (!isSafeInputRecord(options)) {
      return { status: 'failed', errorCode: 'INVALID_CONFIG' };
    }

    const endpointProp = readSafeOwnProperty(options, 'endpointUrl');
    if (!endpointProp.ok) {
      return { status: 'failed', errorCode: 'INVALID_ENDPOINT' };
    }
    if (endpointProp.present && endpointProp.value !== undefined) {
      if (!isValidHttpsEndpointUrl(endpointProp.value)) {
        return { status: 'failed', errorCode: 'INVALID_ENDPOINT' };
      }
      endpointUrl = endpointProp.value;
    }

    const timeoutProp = readSafeOwnProperty(options, 'timeoutMs');
    if (!timeoutProp.ok) {
      return { status: 'failed', errorCode: 'INVALID_CONFIG' };
    }
    timeoutMs = resolveTimeoutMs(
      timeoutProp.present ? timeoutProp.value : undefined
    );

    const fetchProp = readSafeOwnProperty(options, 'fetchImpl');
    if (!fetchProp.ok) {
      return { status: 'failed', errorCode: 'INVALID_CONFIG' };
    }
    if (fetchProp.present && fetchProp.value !== undefined) {
      if (typeof fetchProp.value !== 'function') {
        return { status: 'failed', errorCode: 'INVALID_CONFIG' };
      }
      fetchImpl = fetchProp.value as typeof fetch;
    }
  }

  if (typeof fetchImpl !== 'function') {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }

  const payload = {
    sender: {
      name: sender.name,
      email: sender.email,
    },
    to: [
      cleanToName
        ? { email: recipientEmail, name: cleanToName }
        : { email: recipientEmail },
    ],
    replyTo: {
      email: replyTo.email,
    },
    subject: cleanSubject,
    htmlContent,
    textContent,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    tags: ['rate-onboarding', `locale-${locale}`],
  };

  const serializedBody = JSON.stringify(payload);
  const controller = new AbortController();
  let timedOut = false;
  let fetchWon = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    try {
      const timeoutErr = new Error('Brevo request timed out');
      timeoutErr.name = 'TimeoutError';
      controller.abort(timeoutErr);
    } catch {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on custom environments.
      }
    }
  }, timeoutMs);

  let onFetchAbort: (() => void) | null = null;
  try {
    const abortFetchPromise = new Promise<typeof ABORTED_SIGNAL>((resolve) => {
      if (isSignalAborted(controller.signal)) {
        resolve(ABORTED_SIGNAL);
        return;
      }
      onFetchAbort = () => {
        resolve(ABORTED_SIGNAL);
      };
      controller.signal.addEventListener('abort', onFetchAbort, { once: true });
    });

    let res: unknown;
    try {
      const fetchPromise = Promise.resolve(
        fetchImpl(endpointUrl, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'api-key': apiKey,
          },
          body: serializedBody,
          redirect: 'error',
          signal: controller.signal,
        })
      );
      fetchPromise.then((lateRes) => {
        if (timedOut && !fetchWon) {
          cancelUnreadResponseBody(lateRes as Response);
        }
      }, noop);

      const raced = await Promise.race([fetchPromise, abortFetchPromise]);
      if (raced === ABORTED_SIGNAL || timedOut) {
        if (raced !== ABORTED_SIGNAL) {
          cancelUnreadResponseBody(raced as Response);
        }
        return { status: 'unknown', errorCode: 'TIMEOUT' };
      }
      fetchWon = true;
      res = raced;
    } catch (err: unknown) {
      if (timedOut) {
        return { status: 'unknown', errorCode: 'TIMEOUT' };
      }
      return classifyNetworkException(err);
    } finally {
      if (onFetchAbort) {
        try {
          controller.signal.removeEventListener('abort', onFetchAbort);
        } catch {
          // Ignore listener removal errors.
        }
        onFetchAbort = null;
      }
    }

    const httpStatus = readSafeHttpStatus(res);
    if (httpStatus === null) {
      cancelUnreadResponseBody(res as Response);
      return {
        status: 'unknown',
        errorCode: 'INVALID_RESPONSE',
      };
    }

    if (httpStatus === 204) {
      cancelUnreadResponseBody(res as Response);
      return {
        status: 'sent',
        httpStatus: 204,
        providerMessageId: null,
      };
    }

    if (httpStatus >= 200 && httpStatus < 300 && httpStatus !== 205) {
      const providerMessageId = await readBrevoMessageId(
        res as Response,
        controller.signal
      );
      return {
        status: 'sent',
        httpStatus,
        providerMessageId,
      };
    }

    // Never read or log error / 205 / 1xx / 3xx / 5xx response bodies that may echo recipient PII.
    cancelUnreadResponseBody(res as Response);

    if (httpStatus >= 400 && httpStatus < 500) {
      return {
        status: 'failed',
        httpStatus,
        errorCode: `HTTP_${httpStatus}`,
      };
    }

    return {
      status: 'unknown',
      httpStatus,
      errorCode: `HTTP_${httpStatus}`,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
