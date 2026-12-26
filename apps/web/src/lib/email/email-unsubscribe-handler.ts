import { NextResponse } from 'next/server';
import {
  MAX_UNSUBSCRIBE_BODY_BYTES,
  isSafeUnsubscribeWebhookUrl,
  validatePublicWebhookUrl,
  type WebhookDnsLookupAllFn,
} from '@/lib/alert-unsubscribe-webhook';

export {
  validatePublicWebhookUrl,
  type WebhookDnsLookupAllFn,
  type WebhookDnsLookupAllFn as DnsLookupFn,
};
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { normalizeOpenApiServerOrigin } from '@/server/rate/openapi';
import {
  normalizeEmailUnsubscribeSecret,
  signEmailUnsubscribeWebhook,
  verifyEmailUnsubscribeToken,
  type EmailUnsubscribeTokenPayload,
} from './email-unsubscribe-token';
import { isPlainRecord } from '../client-guards';

const log = createLogger('api.email.unsubscribe');

export const EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
};

const MAX_CONTENT_TYPE_HEADER_LENGTH = 512;
const BODY_READ_TIMEOUT_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 8_000;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const DIGITS_ONLY_RE = /^\d{1,10}$/;
const PORT_DIGITS_RE = /^\d{1,5}$/;
const UNSAFE_HOST_CHARS_RE = /[\s\p{Cc}/\\@]/u;
const WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;
const MULTIPART_BOUNDARY_PRESENT_RE = /\bboundary\s*=/i;
const MULTIPART_BOUNDARY_NORMALIZE_RE = /\bboundary\s*=\s*/i;
const NEWLINE_GLOBAL_RE = /\n/g;
const VERCEL_PREVIEW_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const emailUnsubscribePostRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    maxBuckets: 5_000,
  });

export const emailUnsubscribeUidRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    maxBuckets: 5_000,
  });

export interface EmailUnsubscribeDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  dnsLookup?: WebhookDnsLookupAllFn;
  rateLimiter?: Pick<BoundedSlidingWindowRateLimiter, 'allow'> &
    Partial<Pick<BoundedSlidingWindowRateLimiter, 'peek'>>;
  uidRateLimiter?: Pick<BoundedSlidingWindowRateLimiter, 'allow'> &
    Partial<Pick<BoundedSlidingWindowRateLimiter, 'peek'>>;
  nowIso?: () => string;
}

function readEnvString(
  envSource: Record<string, string | undefined>,
  key: string
): string {
  const raw = Object.hasOwn(envSource, key) ? envSource[key] : undefined;
  return typeof raw === 'string' ? raw : '';
}

function safeHeaderGet(request: Request, name: string): string | null {
  try {
    const val = request.headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function readOwnProperty(
  record: Record<string, unknown>,
  key: string
): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function jsonNoStore(
  status: number,
  body: Record<string, unknown>
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
  });
}

function isLoopbackUrlHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
  );
}

function collectTrustedPreviewHosts(
  envSource: Record<string, string | undefined>
): string[] {
  const out: string[] = [];
  for (const candidate of [
    readEnvString(envSource, 'VERCEL_URL'),
    readEnvString(envSource, 'VERCEL_BRANCH_URL'),
  ]) {
    if (!candidate || HAS_LONE_SURROGATE_RE.test(candidate)) continue;
    const cleaned = candidate.trim().toLowerCase();
    if (cleaned && VERCEL_PREVIEW_HOST_RE.test(cleaned)) {
      out.push(cleaned);
    }
  }
  return out;
}

function resolveSafeRedirectOrigin(
  request: Request,
  envSource: Record<string, string | undefined>
): string {
  const configuredOrigin = normalizeOpenApiServerOrigin(
    readEnvString(envSource, 'APP_PUBLIC_URL') || 'https://rate.vn'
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
    for (const previewHost of collectTrustedPreviewHosts(envSource)) {
      if (reqUrl.protocol === 'https:' && reqHostLower === previewHost) {
        return `https://${previewHost}`;
      }
    }
  } catch {
    // Fall back to canonical public origin.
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

function isTrustedSameOriginPost(
  request: Request,
  envSource: Record<string, string | undefined>
): boolean {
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
      readEnvString(envSource, 'APP_PUBLIC_URL') || 'https://rate.vn'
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
  for (const previewHost of collectTrustedPreviewHosts(envSource)) {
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

  const effectiveOrigin =
    readEnvString(envSource, 'VERCEL') === '1'
      ? (forwardedOrigin ?? directOrigin)
      : forwardedOrigin && trustedOrigins.has(forwardedOrigin)
        ? forwardedOrigin
        : directOrigin;

  return effectiveOrigin !== null && parsedOrigin.origin === effectiveOrigin;
}

function isExplicitCrossSiteFetchMetadata(request: Request): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite === null) return false;
  if (HAS_LONE_SURROGATE_RE.test(rawSecFetchSite)) return true;
  const values = rawSecFetchSite
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  return values.includes('cross-site');
}

function isCrossSiteFetchMetadata(
  request: Request,
  envSource: Record<string, string | undefined>
): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null && HAS_LONE_SURROGATE_RE.test(rawSecFetchSite)) {
    return true;
  }
  const secFetchSite = rawSecFetchSite?.trim().toLowerCase() ?? '';
  if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
    return true;
  }
  if (safeHeaderGet(request, 'origin') !== null) {
    return !isTrustedSameOriginPost(request, envSource);
  }
  return false;
}

function resolveUnsubscribedRedirectTarget(
  origin: string,
  rawLocale: string | null | undefined,
  token: string
): string {
  const cleaned =
    typeof rawLocale === 'string' && !HAS_LONE_SURROGATE_RE.test(rawLocale)
      ? rawLocale.trim().toLowerCase()
      : '';
  let path = '/email/unsubscribed';
  let extraLang: string | null = null;
  if (cleaned === 'vi') {
    path = '/vi/email/unsubscribed';
  } else if (cleaned === 'en') {
    path = '/en/email/unsubscribed';
  } else if (cleaned === 'cs') {
    path = '/email/unsubscribed';
    extraLang = 'cs';
  }

  const url = new URL(path, origin);
  url.searchParams.set('token', token);
  if (extraLang) {
    url.searchParams.set('lang', extraLang);
  }
  return url.toString();
}

async function readBoundedRawBody(
  request: Request,
  maxBytes = MAX_UNSUBSCRIBE_BODY_BYTES
): Promise<
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'too_large' }
  | { kind: 'malformed' }
> {
  const rawLength = safeHeaderGet(request, 'content-length');
  if (rawLength !== null && rawLength.trim() !== '') {
    const trimmedLength = rawLength.trim();
    if (!DIGITS_ONLY_RE.test(trimmedLength)) {
      return { kind: 'malformed' };
    }
    const declared = Number.parseInt(trimmedLength, 10);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      return { kind: 'malformed' };
    }
    if (declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }
  if (!request.body) {
    return { kind: 'ok', bytes: new Uint8Array(0) };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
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
      if (step === null || typeof step !== 'object' || Array.isArray(step)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const { done, value } = step as { done?: unknown; value?: unknown };
      if (done === true) break;
      if (!(value instanceof Uint8Array)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const chunkLen = value.byteLength;
      if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      size += chunkLen;
      if (size > maxBytes) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'too_large' };
      }
      chunks.push(value);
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

  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'ok', bytes: combined };
}

function parseFormEntries(
  entries: Iterable<[string, FormDataEntryValue | string]>
): { hasOneClick: boolean; formToken: string } {
  let oneClickCount = 0;
  let matchedOneClick = false;
  let formToken = '';

  try {
    for (const [key, val] of entries) {
      if (typeof key !== 'string' || HAS_LONE_SURROGATE_RE.test(key)) continue;
      const lowerKey = key.trim().toLowerCase();
      if (lowerKey === 'list-unsubscribe') {
        oneClickCount += 1;
        if (
          typeof val === 'string' &&
          !HAS_LONE_SURROGATE_RE.test(val) &&
          val.trim().toLowerCase() === 'one-click'
        ) {
          matchedOneClick = true;
        }
      } else if (lowerKey === 'token' && typeof val === 'string') {
        if (!HAS_LONE_SURROGATE_RE.test(val)) {
          formToken = val.trim();
        }
      }
    }
  } catch {
    return { hasOneClick: false, formToken: '' };
  }

  return {
    hasOneClick: oneClickCount === 1 && matchedOneClick,
    formToken,
  };
}

async function parseMultipartForm(
  rawContentType: string,
  bytes: Uint8Array
): Promise<{ hasOneClick: boolean; formToken: string }> {
  if (
    HAS_LONE_SURROGATE_RE.test(rawContentType) ||
    !MULTIPART_BOUNDARY_PRESENT_RE.test(rawContentType)
  ) {
    return { hasOneClick: false, formToken: '' };
  }
  const normalizedContentType = rawContentType.replace(
    MULTIPART_BOUNDARY_NORMALIZE_RE,
    'boundary='
  );
  const tryParse = async (payload: Uint8Array) => {
    const synthetic = new Request('http://localhost/email-unsubscribe', {
      method: 'POST',
      headers: { 'content-type': normalizedContentType },
      body: Buffer.from(payload),
    });
    const formData = await synthetic.formData();
    return parseFormEntries(formData.entries());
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
      return { hasOneClick: false, formToken: '' };
    }
    return { hasOneClick: false, formToken: '' };
  }
}

type ExtractedPostToken =
  { ok: true; token: string } | { ok: false; response: NextResponse };

async function extractPostUnsubscribeToken(
  request: Request,
  envSource: Record<string, string | undefined>
): Promise<ExtractedPostToken> {
  const rawContentType = safeHeaderGet(request, 'content-type') ?? '';
  if (
    rawContentType.length > MAX_CONTENT_TYPE_HEADER_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawContentType)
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
    if (!isTrustedSameOriginPost(request, envSource)) {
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
        response: payloadTooLargeResponse(EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS),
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
    if (isExplicitCrossSiteFetchMetadata(request)) {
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
        response: payloadTooLargeResponse(EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS),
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

    let parsedForm: { hasOneClick: boolean; formToken: string };
    if (mediaType === 'application/x-www-form-urlencoded') {
      try {
        const text = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
        parsedForm = parseFormEntries(new URLSearchParams(text).entries());
      } catch {
        parsedForm = { hasOneClick: false, formToken: '' };
      }
    } else {
      parsedForm = await parseMultipartForm(rawContentType, bodyRead.bytes);
    }

    if (parsedForm.hasOneClick) {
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

    // Same-origin browser form submission with explicit `token` field.
    if (parsedForm.formToken && isTrustedSameOriginPost(request, envSource)) {
      if (
        queryTokenHasLoneSurrogate ||
        (queryToken && queryToken !== parsedForm.formToken)
      ) {
        return {
          ok: false,
          response: jsonNoStore(400, {
            ok: false,
            code: 'INVALID_TOKEN',
            error: 'Mismatched unsubscribe token',
          }),
        };
      }
      return { ok: true, token: parsedForm.formToken };
    }

    if (isCrossSiteFetchMetadata(request, envSource)) {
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

  const rawLength = safeHeaderGet(request, 'content-length')?.trim() ?? '';
  if (DIGITS_ONLY_RE.test(rawLength)) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (
      Number.isSafeInteger(parsedLength) &&
      parsedLength > MAX_UNSUBSCRIBE_BODY_BYTES
    ) {
      return {
        ok: false,
        response: payloadTooLargeResponse(EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS),
      };
    }
  }
  if (isCrossSiteFetchMetadata(request, envSource)) {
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

async function forwardSignedUnsubscribeWebhook(
  webhookUrl: string,
  verified: EmailUnsubscribeTokenPayload,
  secret: string,
  deps?: EmailUnsubscribeDeps
): Promise<boolean> {
  const signed = signEmailUnsubscribeWebhook(
    {
      uid: verified.uid,
      purpose: verified.purpose,
      unsubscribedAt: deps?.nowIso ? deps.nowIso() : new Date().toISOString(),
    },
    secret
  );
  const fetchImpl = deps?.fetchImpl ?? fetch;

  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rate-Unsubscribe-Signature': signed.signatureHeader,
      },
      body: signed.body,
      redirect: 'error',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const ok = res.ok;
    const status = res.status;
    cancelUnreadResponseBody(res);
    if (!ok) {
      log.error('Email unsubscribe webhook returned non-2xx', { status });
      return false;
    }
    return true;
  } catch (err: unknown) {
    log.error('Email unsubscribe webhook request threw', {
      error: serializeError(err),
    });
    return false;
  }
}

/**
 * Scanner-safe GET handler: verifies HMAC token signature without mutating any
 * state and redirects (303) to the localized confirmation page.
 */
export async function handleEmailUnsubscribeGet(
  request: Request,
  deps?: EmailUnsubscribeDeps
): Promise<NextResponse> {
  const envSource = deps?.env ?? process.env;
  const secret = normalizeEmailUnsubscribeSecret(
    readEnvString(envSource, 'RATE_EMAIL_UNSUBSCRIBE_SECRET')
  );
  if (!secret) {
    return jsonNoStore(503, {
      ok: false,
      code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      error: 'Email unsubscribe verification is not configured',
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

  const verified = verifyEmailUnsubscribeToken(rawToken, secret);
  if (!verified.ok) {
    return jsonNoStore(400, {
      ok: false,
      code: verified.code,
      error: verified.error,
    });
  }

  const origin = resolveSafeRedirectOrigin(request, envSource);
  const location = resolveUnsubscribedRedirectTarget(
    origin,
    searchParams.get('locale'),
    rawToken
  );

  return new NextResponse(null, {
    status: 303,
    headers: {
      ...EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      Location: location,
    },
  });
}

/**
 * RFC 8058 One-Click + web confirmation POST handler: verifies token signature,
 * signs a `rate-email-unsub-webhook-v1.` payload, and forwards it to
 * `RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL` (failing closed when unconfigured).
 */
export async function handleEmailUnsubscribePost(
  request: Request,
  deps?: EmailUnsubscribeDeps
): Promise<NextResponse> {
  const envSource = deps?.env ?? process.env;
  const secret = normalizeEmailUnsubscribeSecret(
    readEnvString(envSource, 'RATE_EMAIL_UNSUBSCRIBE_SECRET')
  );
  if (!secret) {
    return jsonNoStore(503, {
      ok: false,
      code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      error: 'Email unsubscribe verification is not configured',
    });
  }

  const rawContentType = safeHeaderGet(request, 'content-type') ?? '';
  const contentTypeSafe =
    rawContentType.length <= MAX_CONTENT_TYPE_HEADER_LENGTH &&
    !HAS_LONE_SURROGATE_RE.test(rawContentType);
  const mediaType = contentTypeSafe
    ? (rawContentType.split(';')[0]?.trim().toLowerCase() ?? '')
    : '';
  const isFormMediaType =
    mediaType === 'application/x-www-form-urlencoded' ||
    mediaType === 'multipart/form-data';

  let queryToken = '';
  try {
    queryToken = new URL(request.url).searchParams.get('token')?.trim() ?? '';
  } catch {
    queryToken = '';
  }

  // RFC 8058 One-Click mail-provider POSTs carry the signed token in the query
  // string and share small egress IP pools (Gmail, Yahoo, Apple Mail) that do
  // not retry 429. Verify the query token before reading the body:
  // - Verified form POSTs (not explicit cross-site) never increment the per-IP
  //   limiter on valid requests. Non-mutating peeks reject already-exhausted
  //   IPs and already-exhausted UIDs pre-body, while charging uidLimiter is
  //   deferred until token extraction succeeds so malformed bodies cannot burn
  //   a victim account's quota.
  // - If token extraction fails on a pre-verified query-token request, charge
  //   the per-IP limiter (returning 429 if exceeded) without touching uidLimiter.
  // - All other POSTs enforce the per-IP limiter before reading the body so
  //   throttled IPs never spend CPU/memory parsing request payloads.
  const preVerifiedQuery =
    isFormMediaType &&
    !isExplicitCrossSiteFetchMetadata(request) &&
    queryToken &&
    !HAS_LONE_SURROGATE_RE.test(queryToken)
      ? verifyEmailUnsubscribeToken(queryToken, secret)
      : null;

  const ipLimiter = deps?.rateLimiter ?? emailUnsubscribePostRateLimiter;
  const uidLimiter = deps?.uidRateLimiter ?? emailUnsubscribeUidRateLimiter;
  const clientKey = extractClientRateLimitKey(request.headers);
  const ipRateLimitExceeded = () =>
    rateLimitExceededResponse(
      'Rate limit exceeded. Maximum 120 unverified unsubscribe requests per minute per client IP.',
      EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      60
    );
  const checkIpRateLimit = (): NextResponse | null => {
    if (!ipLimiter.allow(clientKey)) {
      return ipRateLimitExceeded();
    }
    return null;
  };

  if (preVerifiedQuery?.ok) {
    if (
      typeof ipLimiter.peek === 'function' &&
      !ipLimiter.peek(clientKey).allowed
    ) {
      return ipRateLimitExceeded();
    }
    if (
      typeof uidLimiter.peek === 'function' &&
      !uidLimiter.peek(preVerifiedQuery.payload.uid).allowed
    ) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 20 unsubscribe requests per minute per account.',
        EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
        60
      );
    }
  } else {
    const ipLimitResponse = checkIpRateLimit();
    if (ipLimitResponse) {
      return ipLimitResponse;
    }
  }

  const extracted = await extractPostUnsubscribeToken(request, envSource);
  if (!extracted.ok) {
    if (preVerifiedQuery?.ok) {
      const ipLimitResponse = checkIpRateLimit();
      if (ipLimitResponse) {
        return ipLimitResponse;
      }
    }
    return extracted.response;
  }

  const verified =
    preVerifiedQuery?.ok && extracted.token === queryToken
      ? preVerifiedQuery
      : verifyEmailUnsubscribeToken(extracted.token, secret);
  if (!verified.ok) {
    if (preVerifiedQuery?.ok) {
      const ipLimitResponse = checkIpRateLimit();
      if (ipLimitResponse) {
        return ipLimitResponse;
      }
    }
    return jsonNoStore(400, {
      ok: false,
      code: verified.code,
      error: verified.error,
    });
  }

  if (!uidLimiter.allow(verified.payload.uid)) {
    return rateLimitExceededResponse(
      'Rate limit exceeded. Maximum 20 unsubscribe requests per minute per account.',
      EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      60
    );
  }

  const rawWebhook = readEnvString(
    envSource,
    'RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL'
  ).trim();
  if (!rawWebhook) {
    return jsonNoStore(503, {
      ok: false,
      code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      error: 'Unsubscribe persistence is not configured',
    });
  }

  if (
    HAS_LONE_SURROGATE_RE.test(rawWebhook) ||
    !isSafeUnsubscribeWebhookUrl(rawWebhook)
  ) {
    return jsonNoStore(503, {
      ok: false,
      code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      error: 'Unsubscribe webhook URL must be a public https:// endpoint',
    });
  }

  const dnsValidated = await validatePublicWebhookUrl(
    rawWebhook,
    deps?.dnsLookup ? { lookup: deps.dnsLookup } : undefined
  );
  if (!dnsValidated.ok) {
    log.error('Email unsubscribe webhook failed pre-flight DNS/IP check', {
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

  const persisted = await forwardSignedUnsubscribeWebhook(
    dnsValidated.url,
    verified.payload,
    secret,
    deps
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
    purpose: verified.payload.purpose,
  });
}
