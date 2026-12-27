import { createHmac } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import {
  normalizeAlertUnsubscribeSecret,
  verifyAlertUnsubscribeToken,
  type AlertUnsubscribeTokenPayload,
} from '@/lib/alert-unsubscribe-token';
import {
  MAX_UNSUBSCRIBE_BODY_BYTES,
  isSafeUnsubscribeWebhookUrl,
  unsubscribePostRateLimiter,
  validatePublicWebhookUrl,
} from '@/lib/alert-unsubscribe-webhook';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import {
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { normalizeOpenApiServerOrigin } from '@/server/rate/openapi';
import {
  HAS_CONTROL_CHAR_RE,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  safeIsError,
  setOwnProperty,
} from '@/lib/client-guards';

const log = createLogger('api.watchlist.unsubscribe');

const MAX_CONTENT_TYPE_HEADER_LENGTH = 512;
const BODY_READ_TIMEOUT_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 8_000;

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
};

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const DIGITS_ONLY_RE = /^\d{1,10}$/;
const PORT_DIGITS_RE = /^\d{1,5}$/;
const UNSAFE_HOST_CHARS_RE = /[\s\p{Cc}/\\@]/u;
const WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;
const MULTIPART_BOUNDARY_PRESENT_RE = /\bboundary\s*=/i;
const MULTIPART_BOUNDARY_NORMALIZE_RE = /\bboundary\s*=\s*/i;
const NEWLINE_GLOBAL_RE = /\n/g;
const RESEND_AUDIENCE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VERCEL_PREVIEW_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UPSTREAM_FETCH_TIMED_OUT = Symbol(
  'watchlist_unsubscribe_upstream_timed_out'
);
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength'
)?.get;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface UpstreamResponseStatus {
  readonly accepted: boolean;
  readonly status: number | null;
  readonly canRetryConflict: boolean;
}

type UpstreamFetchResult =
  | { readonly ok: true; readonly response: unknown }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly error?: unknown;
    };

function noop(): void {}

function safeLogError(message: string, meta?: Record<string, unknown>): void {
  try {
    log.error(message, meta);
  } catch {
    // Ignore logger failure on adversarial error objects
  }
}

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

function safeIsResponse(value: unknown): value is Response {
  if (typeof Response !== 'function') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function safeIsUint8Array(value: unknown): value is Uint8Array {
  try {
    return value instanceof Uint8Array;
  } catch {
    return false;
  }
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
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(target) };
    }
    // Reject write-only accessors (setter without getter).
    return { ok: false };
  } catch {
    return { ok: false };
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
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(target) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function readEnvProp(
  key: string
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  let envObj: unknown;
  try {
    envObj = typeof process !== 'undefined' ? process.env : undefined;
  } catch {
    return { ok: false };
  }
  if (
    envObj === null ||
    typeof envObj !== 'object' ||
    safeIsArray(envObj) ||
    safeHasOwnProto(envObj)
  ) {
    return { ok: false };
  }
  const prop = readSafeOwnProperty(envObj, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === undefined) {
    return { ok: true, value: '' };
  }
  if (typeof prop.value !== 'string') {
    return { ok: false };
  }
  return { ok: true, value: prop.value };
}

function readEnvString(key: string): string {
  const prop = readEnvProp(key);
  return prop.ok ? prop.value : '';
}

function hasHttpHeaderControlChar(value: string): boolean {
  return HAS_CONTROL_CHAR_RE.test(value.replaceAll('\t', ' '));
}

function readOwnProperty(
  record: Record<string, unknown>,
  key: string
): unknown {
  if (!isStrictPlainRecord(record)) return undefined;
  const prop = readSafeOwnProperty(record, key);
  return prop.ok && prop.present ? prop.value : undefined;
}

function readUpstreamResponseStatus(res: unknown): UpstreamResponseStatus {
  try {
    if (
      res === null ||
      typeof res !== 'object' ||
      safeIsArray(res) ||
      safeHasOwnProto(res)
    ) {
      return { accepted: false, status: null, canRetryConflict: false };
    }
    const proto = Object.getPrototypeOf(res);
    const isNativeRes = safeIsResponse(res);
    if (!isNativeRes && proto !== Object.prototype && proto !== null) {
      return { accepted: false, status: null, canRetryConflict: false };
    }

    const responseProto =
      typeof Response === 'function' ? Response.prototype : undefined;
    const okProp = readOwnOrNativeProtoProp(
      res,
      'ok',
      isNativeRes,
      responseProto
    );
    const statusProp = readOwnOrNativeProtoProp(
      res,
      'status',
      isNativeRes,
      responseProto
    );
    if (
      !okProp.ok ||
      !okProp.present ||
      !statusProp.ok ||
      !statusProp.present
    ) {
      return { accepted: false, status: null, canRetryConflict: false };
    }

    const okVal = okProp.value;
    const statusVal = statusProp.value;
    if (typeof okVal !== 'boolean') {
      return { accepted: false, status: null, canRetryConflict: false };
    }
    if (
      typeof statusVal !== 'number' ||
      Object.is(statusVal, -0) ||
      !Number.isSafeInteger(statusVal) ||
      statusVal < 100 ||
      statusVal > 599
    ) {
      return { accepted: false, status: null, canRetryConflict: false };
    }

    const accepted =
      okVal === true &&
      statusVal >= 200 &&
      statusVal < 300 &&
      statusVal !== 205;
    const canRetryConflict =
      okVal === false && (statusVal === 409 || statusVal === 422);

    return { accepted, status: statusVal, canRetryConflict };
  } catch {
    return { accepted: false, status: null, canRetryConflict: false };
  } finally {
    cancelUnreadResponseBody(res as Response);
  }
}

async function fetchWithUpstreamTimeout(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  timeoutLabel: string
): Promise<UpstreamFetchResult> {
  const controller = new AbortController();
  let timedOut = false;
  let fetchWon = false;

  let resolveTimeout!: (value: typeof UPSTREAM_FETCH_TIMED_OUT) => void;
  const timeoutPromise = new Promise<typeof UPSTREAM_FETCH_TIMED_OUT>(
    (resolve) => {
      resolveTimeout = resolve;
    }
  );

  const timeoutId = setTimeout(() => {
    timedOut = true;
    try {
      const timeoutErr = new Error(`${timeoutLabel} timed out`);
      timeoutErr.name = 'TimeoutError';
      controller.abort(timeoutErr);
    } catch {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on custom or already-aborted controllers.
      }
    }
    resolveTimeout(UPSTREAM_FETCH_TIMED_OUT);
  }, UPSTREAM_TIMEOUT_MS);

  try {
    const fetchPromise = Promise.resolve(
      fetch(url, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      })
    );
    fetchPromise.then((lateRes) => {
      if (timedOut && !fetchWon) {
        cancelUnreadResponseBody(lateRes as Response);
      }
    }, noop);

    const raced: unknown = await Promise.race([fetchPromise, timeoutPromise]);
    if (
      raced === UPSTREAM_FETCH_TIMED_OUT ||
      timedOut ||
      controller.signal.aborted
    ) {
      if (raced !== UPSTREAM_FETCH_TIMED_OUT) {
        cancelUnreadResponseBody(raced as Response);
      }
      return { ok: false, timedOut: true };
    }
    fetchWon = true;
    return { ok: true, response: raced };
  } catch (err: unknown) {
    return { ok: false, timedOut, error: err };
  } finally {
    clearTimeout(timeoutId);
  }
}

function safeHeaderGet(request: Request, name: string): string | null {
  try {
    const val = request.headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function jsonNoStore(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): NextResponse {
  const safeExtra = Object.create(null) as Record<string, string>;
  if (isPlainRecord(extraHeaders)) {
    for (const key of Object.keys(extraHeaders)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const val = readOwnProperty(extraHeaders, key);
      if (typeof val === 'string') {
        setOwnProperty(safeExtra, key, val);
      }
    }
  }
  return NextResponse.json(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...safeExtra,
    },
  });
}

function isLoopbackUrlHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
  );
}

function collectTrustedPreviewHosts(): string[] {
  const out: string[] = [];
  for (const candidate of [
    readEnvString('VERCEL_URL'),
    readEnvString('VERCEL_BRANCH_URL'),
  ]) {
    if (!candidate || HAS_LONE_SURROGATE_RE.test(candidate)) {
      continue;
    }
    const cleaned = candidate.trim().toLowerCase();
    if (cleaned && VERCEL_PREVIEW_HOST_RE.test(cleaned)) {
      appendItem(out, cleaned);
    }
  }
  return out;
}

function resolveSafeRedirectOrigin(request: Request): string {
  const configuredOrigin = normalizeOpenApiServerOrigin(
    readEnvString('APP_PUBLIC_URL') || 'https://rate.vn'
  );
  try {
    const reqUrl = new URL(request.url);
    if (
      isLoopbackUrlHostname(reqUrl.hostname) &&
      (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') &&
      !reqUrl.username &&
      !reqUrl.password &&
      (reqUrl.port === '' || PORT_DIGITS_RE.test(reqUrl.port))
    ) {
      return reqUrl.origin;
    }
    const reqHostLower = reqUrl.host.toLowerCase();
    for (const previewHost of collectTrustedPreviewHosts()) {
      if (reqUrl.protocol === 'https:' && reqHostLower === previewHost) {
        return `https://${previewHost}`;
      }
    }
  } catch {
    // Fall back to configured canonical origin
  }
  return configuredOrigin;
}

function canonicalizeHostHeaderOrigin(
  protocol: string,
  rawHost: string | null | undefined
): string | null {
  if (typeof rawHost !== 'string' || HAS_LONE_SURROGATE_RE.test(rawHost)) {
    return null;
  }
  const trimmed = rawHost.trim();
  if (
    !trimmed ||
    trimmed.length > 255 ||
    UNSAFE_HOST_CHARS_RE.test(trimmed) ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..')
  ) {
    return null;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    if (parsed.username || parsed.password || parsed.origin === 'null') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Verifies same-origin browser requests without trusting spoofed `X-Forwarded-Host`
 * outside Vercel, enforcing scheme matching (`http:` vs `https:`), `Sec-Fetch-Site`
 * (`same-origin` when present), and default-port normalization (`:443` / `:80`).
 */
function isTrustedSameOriginPost(request: Request): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null && HAS_LONE_SURROGATE_RE.test(rawSecFetchSite)) {
    return false;
  }
  const secFetchSite = rawSecFetchSite?.trim().toLowerCase() ?? '';
  if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
    return false;
  }

  const rawOrigin = safeHeaderGet(request, 'origin');
  if (
    typeof rawOrigin !== 'string' ||
    !rawOrigin ||
    rawOrigin.length > 2048 ||
    HAS_LONE_SURROGATE_RE.test(rawOrigin) ||
    WHITESPACE_OR_CONTROL_RE.test(rawOrigin)
  ) {
    return false;
  }

  let parsedOrigin: URL;
  let reqUrl: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
    reqUrl = new URL(request.url);
  } catch {
    return false;
  }

  if (
    (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
    parsedOrigin.username !== '' ||
    parsedOrigin.password !== '' ||
    parsedOrigin.origin === 'null'
  ) {
    return false;
  }

  const trustedOrigins = new Set<string>([
    normalizeOpenApiServerOrigin(
      readEnvString('APP_PUBLIC_URL') || 'https://rate.vn'
    ),
  ]);
  if (
    isLoopbackUrlHostname(reqUrl.hostname) &&
    (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:') &&
    !reqUrl.username &&
    !reqUrl.password
  ) {
    trustedOrigins.add(reqUrl.origin);
  }
  for (const previewHost of collectTrustedPreviewHosts()) {
    trustedOrigins.add(`https://${previewHost}`);
  }

  if (!trustedOrigins.has(parsedOrigin.origin)) {
    return false;
  }

  const proto = reqUrl.protocol === 'http:' ? 'http:' : 'https:';
  const forwardedHost = safeHeaderGet(request, 'x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const forwardedOrigin = canonicalizeHostHeaderOrigin(proto, forwardedHost);
  const directOrigin = canonicalizeHostHeaderOrigin(
    proto,
    safeHeaderGet(request, 'host') ?? reqUrl.host
  );

  // Only prefer X-Forwarded-Host when set by Vercel or when it already resolves
  // to an allowlisted canonical origin (e.g. `rate.vn:443` behind an ingress proxy).
  const effectiveOrigin =
    readEnvString('VERCEL') === '1'
      ? (forwardedOrigin ?? directOrigin)
      : forwardedOrigin && trustedOrigins.has(forwardedOrigin)
        ? forwardedOrigin
        : directOrigin;

  return effectiveOrigin !== null && parsedOrigin.origin === effectiveOrigin;
}

function isCrossSiteFetchMetadata(request: Request): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null && HAS_LONE_SURROGATE_RE.test(rawSecFetchSite)) {
    return true;
  }
  const secFetchSite = rawSecFetchSite?.trim().toLowerCase() ?? '';
  if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
    return true;
  }
  if (safeHeaderGet(request, 'origin') !== null) {
    return !isTrustedSameOriginPost(request);
  }
  return false;
}

function resolveLocalizedWatchlistPath(
  rawLocale: string | null | undefined
): '/watchlist' | '/vi/watchlist' | '/en/watchlist' {
  if (typeof rawLocale !== 'string' || HAS_LONE_SURROGATE_RE.test(rawLocale)) {
    return '/watchlist';
  }
  const cleaned = rawLocale.trim().toLowerCase();
  if (cleaned === 'vi') return '/vi/watchlist';
  if (cleaned === 'en') return '/en/watchlist';
  return '/watchlist';
}

async function readBoundedRawBody(
  request: Request,
  maxBytes = MAX_UNSUBSCRIBE_BODY_BYTES
): Promise<
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'too_large' }
  | { kind: 'malformed' }
> {
  const safeMaxBytes =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
      ? normalizeZero(Math.floor(maxBytes))
      : MAX_UNSUBSCRIBE_BODY_BYTES;
  const rawLength = safeHeaderGet(request, 'content-length');
  let declaredLength: number | null = null;
  if (rawLength !== null) {
    if (
      HAS_LONE_SURROGATE_RE.test(rawLength) ||
      hasHttpHeaderControlChar(rawLength)
    ) {
      return { kind: 'malformed' };
    }
    const trimmedLength = rawLength.trim();
    if (trimmedLength !== '') {
      if (!DIGITS_ONLY_RE.test(trimmedLength)) {
        return { kind: 'malformed' };
      }
      const declared = Number.parseInt(trimmedLength, 10);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        return { kind: 'malformed' };
      }
      if (declared > safeMaxBytes) {
        return { kind: 'too_large' };
      }
      declaredLength = declared;
    }
  }

  let body: ReadableStream<Uint8Array> | null;
  try {
    const rawBody: unknown = request?.body;
    if (rawBody === null || rawBody === undefined) {
      body = null;
    } else if (typeof rawBody === 'object' && !safeIsArray(rawBody)) {
      body = rawBody as ReadableStream<Uint8Array>;
    } else {
      return { kind: 'malformed' };
    }
  } catch {
    return { kind: 'malformed' };
  }

  if (body === null) {
    if (declaredLength !== null && declaredLength > 0) {
      return { kind: 'malformed' };
    }
    return { kind: 'ok', bytes: new Uint8Array(0) };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  let candidate: unknown = null;
  try {
    if (typeof body.getReader !== 'function') {
      return { kind: 'malformed' };
    }
    candidate = body.getReader();
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      safeIsArray(candidate) ||
      typeof (candidate as { read?: unknown }).read !== 'function'
    ) {
      cancelStreamReaderBestEffort(
        candidate as { cancel?: () => unknown } | null
      );
      releaseStreamReaderLockBestEffort(
        candidate as { releaseLock?: () => unknown } | null
      );
      return { kind: 'malformed' };
    }
    reader = candidate as ReadableStreamDefaultReader<Uint8Array>;
  } catch {
    if (candidate !== null && typeof candidate === 'object') {
      cancelStreamReaderBestEffort(
        candidate as { cancel?: () => unknown } | null
      );
      releaseStreamReaderLockBestEffort(
        candidate as { releaseLock?: () => unknown } | null
      );
    }
    return { kind: 'malformed' };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ done: true; value: undefined }>(
    (resolve) => {
      timerId = setTimeout(() => {
        timedOut = true;
        resolve({ done: true, value: undefined });
        cancelStreamReaderBestEffort(reader);
      }, BODY_READ_TIMEOUT_MS);
    }
  );

  try {
    for (;;) {
      const readPromise = Promise.resolve(reader.read());
      void readPromise.catch(() => {});
      const step: unknown = await Promise.race([readPromise, timeoutPromise]);
      if (timedOut) {
        return { kind: 'malformed' };
      }
      if (!isStrictPlainRecord(step)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const doneProp = readSafeOwnProperty(step, 'done');
      if (
        !doneProp.ok ||
        !doneProp.present ||
        typeof doneProp.value !== 'boolean'
      ) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      if (doneProp.value) break;
      const valueProp = readSafeOwnProperty(step, 'value');
      if (!valueProp.ok || !valueProp.present) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const value = valueProp.value;
      if (!safeIsUint8Array(value)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const chunkLen =
        typeof TYPED_ARRAY_BYTE_LENGTH_GETTER === 'function'
          ? TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value)
          : value.byteLength;
      if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      size += chunkLen;
      if (size > safeMaxBytes) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'too_large' };
      }
      if (chunkLen > 0) {
        const copy = new Uint8Array(chunkLen);
        copy.set(value);
        appendItem(chunks, copy);
      }
    }
  } catch {
    if (!timedOut) {
      cancelStreamReaderBestEffort(reader);
    }
    return { kind: 'malformed' };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
    releaseStreamReaderLockBestEffort(reader);
  }

  try {
    const combined = new Uint8Array(size);
    let offset = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (!chunk) continue;
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== size) {
      return { kind: 'malformed' };
    }
    return { kind: 'ok', bytes: combined };
  } catch {
    return { kind: 'malformed' };
  }
}

function hasCaseInsensitiveOneClickPair(
  entries: Iterable<[string, FormDataEntryValue | string]>
): boolean {
  let matchCount = 0;
  let matchedOneClick = false;
  try {
    for (const [key, val] of entries) {
      if (typeof key !== 'string' || HAS_LONE_SURROGATE_RE.test(key)) {
        continue;
      }
      if (key.trim().toLowerCase() === 'list-unsubscribe') {
        matchCount += 1;
        if (
          typeof val === 'string' &&
          !HAS_LONE_SURROGATE_RE.test(val) &&
          val.trim().toLowerCase() === 'one-click'
        ) {
          matchedOneClick = true;
        }
      }
    }
  } catch {
    return false;
  }
  return matchCount === 1 && matchedOneClick;
}

async function parseMultipartOneClick(
  rawContentType: string,
  bytes: Uint8Array
): Promise<boolean> {
  if (
    HAS_LONE_SURROGATE_RE.test(rawContentType) ||
    !MULTIPART_BOUNDARY_PRESENT_RE.test(rawContentType)
  ) {
    return false;
  }
  const normalizedContentType = rawContentType.replace(
    MULTIPART_BOUNDARY_NORMALIZE_RE,
    'boundary='
  );
  const tryParse = async (payload: Uint8Array): Promise<boolean> => {
    const synthetic = new Request('http://localhost/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': normalizedContentType },
      body: Buffer.from(payload),
    });
    const formData = await synthetic.formData();
    return hasCaseInsensitiveOneClickPair(formData.entries());
  };

  try {
    return await tryParse(bytes);
  } catch {
    try {
      const text = UTF8_FATAL_DECODER.decode(bytes);
      if (!text.includes('\r\n') && text.includes('\n')) {
        const crlfBytes = new TextEncoder().encode(
          text.replace(NEWLINE_GLOBAL_RE, '\r\n')
        );
        return await tryParse(crlfBytes);
      }
    } catch {
      return false;
    }
    return false;
  }
}

type ExtractedPostToken =
  { ok: true; token: string } | { ok: false; response: NextResponse };

async function extractPostUnsubscribeToken(
  request: Request
): Promise<ExtractedPostToken> {
  const rawContentType = safeHeaderGet(request, 'content-type') ?? '';
  if (
    rawContentType.length > MAX_CONTENT_TYPE_HEADER_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawContentType) ||
    hasHttpHeaderControlChar(rawContentType)
  ) {
    return {
      ok: false,
      response: jsonNoStore(400, {
        ok: false,
        code: 'UNSUPPORTED_CONTENT_TYPE',
        error: 'Malformed Content-Type header',
      }),
    };
  }
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  let queryToken = '';
  try {
    queryToken = new URL(request.url).searchParams.get('token')?.trim() ?? '';
  } catch {
    queryToken = '';
  }
  const queryTokenHasLoneSurrogate = HAS_LONE_SURROGATE_RE.test(queryToken);

  if (mediaType === 'application/json') {
    if (!isTrustedSameOriginPost(request)) {
      return {
        ok: false,
        response: jsonNoStore(403, {
          ok: false,
          code: 'CROSS_SITE',
          error: 'Cross-site unsubscribe request rejected',
        }),
      };
    }

    const bodyRead = await readBoundedRawBody(request);
    if (bodyRead.kind === 'too_large') {
      return {
        ok: false,
        response: payloadTooLargeResponse(NO_STORE_HEADERS),
      };
    }
    if (bodyRead.kind === 'malformed' || bodyRead.bytes.byteLength === 0) {
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_BODY',
          error: 'Invalid JSON request body',
        }),
      };
    }

    let sawForbiddenKey = false;
    let parsed: unknown;
    try {
      const jsonText = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
      parsed = JSON.parse(jsonText, (key, value) => {
        if (UNSAFE_KEYS.has(key)) {
          sawForbiddenKey = true;
          return undefined;
        }
        return value;
      });
    } catch {
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_BODY',
          error: 'Invalid JSON request body',
        }),
      };
    }

    if (sawForbiddenKey || !isPlainRecord(parsed)) {
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_BODY',
          error: 'Invalid JSON request body',
        }),
      };
    }

    const rawBodyToken = readOwnProperty(parsed, 'token');
    const bodyToken =
      typeof rawBodyToken === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(rawBodyToken)
        ? rawBodyToken.trim()
        : '';
    if (
      !bodyToken ||
      queryTokenHasLoneSurrogate ||
      (queryToken && queryToken !== bodyToken)
    ) {
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_TOKEN',
          error: 'Missing or mismatched unsubscribe token',
        }),
      };
    }
    return { ok: true, token: bodyToken };
  }

  if (
    mediaType === 'application/x-www-form-urlencoded' ||
    mediaType === 'multipart/form-data'
  ) {
    const bodyRead = await readBoundedRawBody(request);
    if (bodyRead.kind === 'too_large') {
      return {
        ok: false,
        response: payloadTooLargeResponse(NO_STORE_HEADERS),
      };
    }
    if (bodyRead.kind === 'malformed') {
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_ONE_CLICK_BODY',
          error: 'Malformed form request body',
        }),
      };
    }

    let hasOneClick = false;
    if (mediaType === 'application/x-www-form-urlencoded') {
      try {
        const text = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
        const params = new URLSearchParams(text);
        hasOneClick = hasCaseInsensitiveOneClickPair(params.entries());
      } catch {
        hasOneClick = false;
      }
    } else {
      hasOneClick = await parseMultipartOneClick(
        rawContentType,
        bodyRead.bytes
      );
    }

    if (!hasOneClick) {
      if (isCrossSiteFetchMetadata(request)) {
        return {
          ok: false,
          response: jsonNoStore(403, {
            ok: false,
            code: 'CROSS_SITE',
            error:
              'Cross-site form POST without List-Unsubscribe=One-Click rejected',
          }),
        };
      }
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_ONE_CLICK_BODY',
          error: 'RFC 8058 form POST requires List-Unsubscribe=One-Click',
        }),
      };
    }

    if (!queryToken || queryTokenHasLoneSurrogate) {
      return {
        ok: false,
        response: jsonNoStore(400, {
          ok: false,
          code: 'INVALID_TOKEN',
          error: 'Missing unsubscribe token query parameter',
        }),
      };
    }
    return { ok: true, token: queryToken };
  }

  const rawLength = safeHeaderGet(request, 'content-length')?.trim() ?? '';
  if (DIGITS_ONLY_RE.test(rawLength)) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (
      Number.isSafeInteger(parsedLength) &&
      parsedLength > MAX_UNSUBSCRIBE_BODY_BYTES
    ) {
      return {
        ok: false,
        response: payloadTooLargeResponse(NO_STORE_HEADERS),
      };
    }
  }
  if (isCrossSiteFetchMetadata(request)) {
    return {
      ok: false,
      response: jsonNoStore(403, {
        ok: false,
        code: 'CROSS_SITE',
        error: 'Cross-site unsubscribe request rejected',
      }),
    };
  }
  return {
    ok: false,
    response: jsonNoStore(400, {
      ok: false,
      code: 'UNSUPPORTED_CONTENT_TYPE',
      error:
        'Expected application/json or RFC 8058 List-Unsubscribe=One-Click form body',
    }),
  };
}

interface PersistenceConfig {
  resend: { apiKey: string; audienceId: string } | null;
  webhookUrl: string | null;
}

function resolvePersistenceConfig():
  { ok: true; config: PersistenceConfig } | { ok: false; error: string } {
  const resendKeyProp = readEnvProp('RESEND_API_KEY');
  const resendAudienceProp = readEnvProp('RESEND_AUDIENCE_ID');
  const webhookProp = readEnvProp('RATE_UNSUBSCRIBE_WEBHOOK_URL');
  if (!resendKeyProp.ok || !resendAudienceProp.ok || !webhookProp.ok) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is misconfigured',
    };
  }

  const resendKeyRaw = resendKeyProp.value.trim();
  const resendAudienceRaw = resendAudienceProp.value.trim();
  let resend: { apiKey: string; audienceId: string } | null = null;
  if (resendAudienceRaw && !resendKeyRaw) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is not configured',
    };
  }
  if (resendKeyRaw && resendAudienceRaw) {
    if (
      HAS_LONE_SURROGATE_RE.test(resendKeyRaw) ||
      HAS_LONE_SURROGATE_RE.test(resendAudienceRaw) ||
      WHITESPACE_OR_CONTROL_RE.test(resendKeyRaw) ||
      !RESEND_AUDIENCE_ID_RE.test(resendAudienceRaw)
    ) {
      return {
        ok: false,
        error: 'Unsubscribe persistence is misconfigured',
      };
    }
    resend = { apiKey: resendKeyRaw, audienceId: resendAudienceRaw };
  }

  const rawWebhook = webhookProp.value.trim();
  let webhookUrl: string | null = null;
  if (rawWebhook) {
    if (
      HAS_LONE_SURROGATE_RE.test(rawWebhook) ||
      !isSafeUnsubscribeWebhookUrl(rawWebhook)
    ) {
      return {
        ok: false,
        error: 'Unsubscribe webhook URL must be a public https:// endpoint',
      };
    }
    try {
      webhookUrl = new URL(rawWebhook).toString();
    } catch {
      return {
        ok: false,
        error: 'Unsubscribe webhook URL must be a public https:// endpoint',
      };
    }
  }

  if (!resend && !webhookUrl) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is not configured',
    };
  }

  return { ok: true, config: { resend, webhookUrl } };
}

function serializeWebhookPayload(
  verified: AlertUnsubscribeTokenPayload
): string | null {
  if (!isStrictPlainRecord(verified)) {
    return null;
  }
  const webhookPayload = Object.create(null) as Record<string, unknown>;
  setOwnProperty(webhookPayload, 'event', 'price_alert.unsubscribed');
  let verifiedKeys: string[];
  try {
    verifiedKeys = Object.keys(verified);
  } catch {
    return null;
  }
  for (let i = 0; i < verifiedKeys.length; i += 1) {
    const key = verifiedKeys[i]!;
    if (UNSAFE_KEYS.has(key) || key === 'event' || key === 'unsubscribedAt') {
      continue;
    }
    const prop = readSafeOwnProperty(verified, key);
    if (!prop.ok || !prop.present) {
      return null;
    }
    setOwnProperty(webhookPayload, key, prop.value);
  }
  setOwnProperty(webhookPayload, 'unsubscribedAt', new Date().toISOString());

  let payloadKeys: string[];
  try {
    payloadKeys = Object.keys(webhookPayload);
  } catch {
    return null;
  }
  for (let i = 0; i < payloadKeys.length; i += 1) {
    const key = payloadKeys[i]!;
    if (UNSAFE_KEYS.has(key)) return null;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(webhookPayload, key);
    } catch {
      return null;
    }
    if (!desc || !Object.hasOwn(desc, 'value')) {
      return null;
    }
  }

  try {
    const serialized = JSON.stringify(webhookPayload);
    return typeof serialized === 'string' && serialized.length > 0
      ? serialized
      : null;
  } catch {
    return null;
  }
}

async function upsertResendUnsubscribedContact(
  apiKey: string,
  audienceId: string,
  email: string
): Promise<boolean> {
  const baseContactsUrl = `https://api.resend.com/audiences/${encodeURIComponent(audienceId)}/contacts`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const createFetch = await fetchWithUpstreamTimeout(
    baseContactsUrl,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, unsubscribed: true }),
      redirect: 'error',
    },
    'Resend unsubscribe POST'
  );
  if (!createFetch.ok) {
    safeLogError(
      createFetch.timedOut
        ? 'Resend unsubscribe POST timed out'
        : 'Resend unsubscribe request threw',
      createFetch.error !== undefined
        ? { error: serializeError(createFetch.error) }
        : undefined
    );
    return false;
  }

  const createOutcome = readUpstreamResponseStatus(createFetch.response);
  if (createOutcome.accepted) {
    return true;
  }

  if (createOutcome.canRetryConflict) {
    const patchFetch = await fetchWithUpstreamTimeout(
      `${baseContactsUrl}/${encodeURIComponent(email)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ unsubscribed: true }),
        redirect: 'error',
      },
      'Resend unsubscribe PATCH'
    );
    if (!patchFetch.ok) {
      safeLogError(
        patchFetch.timedOut
          ? 'Resend unsubscribe PATCH fallback timed out'
          : 'Resend unsubscribe PATCH fallback threw',
        patchFetch.error !== undefined
          ? { error: serializeError(patchFetch.error) }
          : undefined
      );
      return false;
    }

    const patchOutcome = readUpstreamResponseStatus(patchFetch.response);
    if (patchOutcome.accepted) {
      return true;
    }
    safeLogError('Resend unsubscribe contact PATCH fallback failed', {
      status: patchOutcome.status,
    });
    return false;
  }

  safeLogError('Resend unsubscribe contact POST failed', {
    status: createOutcome.status,
  });
  return false;
}

async function persistUnsubscribeSuppression(
  verified: AlertUnsubscribeTokenPayload,
  secret: string,
  config: PersistenceConfig
): Promise<boolean> {
  let webhookBody: string | null = null;
  let webhookSigHex = '';
  if (config.webhookUrl) {
    webhookBody = serializeWebhookPayload(verified);
    if (webhookBody === null) {
      safeLogError('Unsubscribe webhook payload serialization failed');
      return false;
    }
    webhookSigHex = createHmac('sha256', secret)
      .update(webhookBody, 'utf8')
      .digest('hex');
  }

  const tasks: Promise<boolean>[] = [];

  if (config.resend) {
    appendItem(
      tasks,
      upsertResendUnsubscribedContact(
        config.resend.apiKey,
        config.resend.audienceId,
        verified.email
      )
    );
  }

  if (config.webhookUrl && webhookBody !== null) {
    const targetUrl = config.webhookUrl;
    const bodyToSend = webhookBody;
    const sigHex = webhookSigHex;
    appendItem(
      tasks,
      (async (): Promise<boolean> => {
        const hookFetch = await fetchWithUpstreamTimeout(
          targetUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Unsubscribe-Signature': `sha256=${sigHex}`,
            },
            body: bodyToSend,
            redirect: 'error',
          },
          'Unsubscribe webhook POST'
        );
        if (!hookFetch.ok) {
          safeLogError(
            hookFetch.timedOut
              ? 'Unsubscribe webhook request timed out'
              : 'Unsubscribe webhook request threw',
            hookFetch.error !== undefined
              ? { error: serializeError(hookFetch.error) }
              : undefined
          );
          return false;
        }
        const hookOutcome = readUpstreamResponseStatus(hookFetch.response);
        if (!hookOutcome.accepted) {
          safeLogError('Unsubscribe webhook returned non-2xx', {
            status: hookOutcome.status,
          });
          return false;
        }
        return true;
      })()
    );
  }

  const outcomes = await Promise.all(tasks);
  return outcomes.length > 0 && outcomes.every((item) => item === true);
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...NO_STORE_HEADERS,
      Allow: 'GET, POST, OPTIONS',
    },
  });
}

/**
 * GET /api/v1/rate/watchlist/unsubscribe?token=<token>
 * RFC 8058 Section 3.1 mail-scanner safe landing handler: never mutates state
 * on GET. Validates token signature and expiration, then redirects (303) to the
 * localized /watchlist confirmation banner.
 */
export async function GET(request: NextRequest) {
  try {
    const secret = normalizeAlertUnsubscribeSecret(
      readEnvString('RATE_ALERT_UNSUBSCRIBE_SECRET')
    );
    if (!secret) {
      return jsonNoStore(503, {
        ok: false,
        code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
        error: 'Unsubscribe verification is not configured',
      });
    }

    let searchParams: URLSearchParams;
    try {
      searchParams = new URL(request.url).searchParams;
    } catch {
      return jsonNoStore(400, {
        ok: false,
        code: 'MALFORMED_TOKEN',
        error: 'Malformed request URL',
      });
    }

    const rawToken = searchParams.get('token')?.trim() ?? '';
    if (HAS_LONE_SURROGATE_RE.test(rawToken)) {
      return jsonNoStore(400, {
        ok: false,
        code: 'MALFORMED_TOKEN',
        error: 'Malformed unsubscribe token',
      });
    }
    const verified = verifyAlertUnsubscribeToken(rawToken, secret);
    if (!verified.ok) {
      return jsonNoStore(400, {
        ok: false,
        code: verified.code,
        error: verified.error,
      });
    }

    const origin = resolveSafeRedirectOrigin(request);
    const path = resolveLocalizedWatchlistPath(searchParams.get('locale'));
    const redirectUrl = new URL(path, origin);
    redirectUrl.searchParams.set('unsubscribe', rawToken);

    return new NextResponse(null, {
      status: 303,
      headers: {
        ...NO_STORE_HEADERS,
        Location: redirectUrl.toString(),
      },
    });
  } catch (error) {
    try {
      log.error('GET /watchlist/unsubscribe failed', {
        error: serializeError(safeIsError(error) ? error : error),
      });
    } catch {
      // Ignore logger failure on adversarial error objects
    }
    return jsonNoStore(500, {
      ok: false,
      code: 'INTERNAL_ERROR',
      error: 'Internal server error',
    });
  }
}

/**
 * POST /api/v1/rate/watchlist/unsubscribe
 * Executes RFC 8058 one-click email suppression (`List-Unsubscribe=One-Click`
 * form body + `?token=<token>`) or same-origin browser JSON confirmation
 * (`{ "token": "<token>" }`), failing closed when persistence is unconfigured.
 */
export async function POST(request: NextRequest) {
  try {
    const clientKey = extractClientRateLimitKey(request.headers);
    if (!unsubscribePostRateLimiter.allow(clientKey)) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 20 unsubscribe requests per minute.',
        NO_STORE_HEADERS,
        60
      );
    }

    const secret = normalizeAlertUnsubscribeSecret(
      readEnvString('RATE_ALERT_UNSUBSCRIBE_SECRET')
    );
    if (!secret) {
      return jsonNoStore(503, {
        ok: false,
        code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
        error: 'Unsubscribe verification is not configured',
      });
    }

    const extracted = await extractPostUnsubscribeToken(request);
    if (!extracted.ok) {
      return extracted.response;
    }

    const verified = verifyAlertUnsubscribeToken(extracted.token, secret);
    if (!verified.ok) {
      return jsonNoStore(400, {
        ok: false,
        code: verified.code,
        error: verified.error,
      });
    }

    const persistence = resolvePersistenceConfig();
    if (!persistence.ok) {
      return jsonNoStore(503, {
        ok: false,
        code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
        error: persistence.error,
      });
    }

    if (persistence.config.webhookUrl) {
      const dnsValidated = await validatePublicWebhookUrl(
        persistence.config.webhookUrl
      );
      if (!dnsValidated.ok) {
        safeLogError('Unsubscribe webhook failed pre-flight DNS/IP check', {
          reason: dnsValidated.reason,
        });
        if (dnsValidated.reason === 'dns_error') {
          return jsonNoStore(502, {
            ok: false,
            code: 'PERSIST_FAILED',
            error: 'Could not persist unsubscribe preference',
          });
        }
        return jsonNoStore(503, {
          ok: false,
          code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
          error: dnsValidated.error,
        });
      }
      persistence.config.webhookUrl = dnsValidated.url;
    }

    const persisted = await persistUnsubscribeSuppression(
      verified.payload,
      secret,
      persistence.config
    );
    if (!persisted) {
      return jsonNoStore(502, {
        ok: false,
        code: 'PERSIST_FAILED',
        error: 'Could not persist unsubscribe preference',
      });
    }

    return jsonNoStore(200, {
      ok: true,
      unsubscribed: true,
    });
  } catch (error) {
    try {
      log.error('POST /watchlist/unsubscribe failed', {
        error: serializeError(safeIsError(error) ? error : error),
      });
    } catch {
      // Ignore logger failure on adversarial error objects
    }
    return jsonNoStore(500, {
      ok: false,
      code: 'INTERNAL_ERROR',
      error: 'Internal server error',
    });
  }
}
