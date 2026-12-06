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
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import {
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { normalizeOpenApiServerOrigin } from '@/server/rate/openapi';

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
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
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
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
  ]) {
    if (
      typeof candidate !== 'string' ||
      HAS_LONE_SURROGATE_RE.test(candidate)
    ) {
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
    process.env.APP_PUBLIC_URL || 'https://rate.vn'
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
      process.env.APP_PUBLIC_URL || 'https://rate.vn'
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
    process.env.VERCEL === '1'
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
): '/watchlist' | '/vi/watchlist' | '/en/watchlist' | '/cs/watchlist' {
  if (typeof rawLocale !== 'string' || HAS_LONE_SURROGATE_RE.test(rawLocale)) {
    return '/watchlist';
  }
  const cleaned = rawLocale.trim().toLowerCase();
  if (cleaned === 'vi') return '/vi/watchlist';
  if (cleaned === 'en') return '/en/watchlist';
  if (cleaned === 'cs') return '/cs/watchlist';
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
  if (rawLength !== null && rawLength.trim() !== '') {
    const trimmedLength = rawLength.trim();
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
  }
  if (!request.body) {
    return { kind: 'ok', bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ done: true; value: undefined }>(
    (resolve) => {
      timerId = setTimeout(() => {
        timedOut = true;
        void reader.cancel().catch(() => undefined);
        resolve({ done: true, value: undefined });
      }, BODY_READ_TIMEOUT_MS);
    }
  );

  try {
    for (;;) {
      const { done, value } = await Promise.race([
        reader.read(),
        timeoutPromise,
      ]);
      if (timedOut) {
        return { kind: 'malformed' };
      }
      if (done) break;
      if (!safeIsUint8Array(value)) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'malformed' };
      }
      const chunkLen = value.byteLength;
      if (!Number.isSafeInteger(chunkLen) || chunkLen < 0) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'malformed' };
      }
      size += chunkLen;
      if (size > safeMaxBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'too_large' };
      }
      appendItem(chunks, value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { kind: 'malformed' };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }

  const combined = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'ok', bytes: combined };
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
  const resendKeyRaw = process.env.RESEND_API_KEY?.trim() ?? '';
  const resendAudienceRaw = process.env.RESEND_AUDIENCE_ID?.trim() ?? '';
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

  const rawWebhook = process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL?.trim() ?? '';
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
    webhookUrl = new URL(rawWebhook).toString();
  }

  if (!resend && !webhookUrl) {
    return {
      ok: false,
      error: 'Unsubscribe persistence is not configured',
    };
  }

  return { ok: true, config: { resend, webhookUrl } };
}

async function upsertResendUnsubscribedContact(
  apiKey: string,
  audienceId: string,
  email: string
): Promise<boolean> {
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  const baseContactsUrl = `https://api.resend.com/audiences/${encodeURIComponent(audienceId)}/contacts`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  try {
    const createRes = await fetch(baseContactsUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, unsubscribed: true }),
      redirect: 'error',
      signal,
    });
    const createOk = createRes.ok;
    const createStatus = createRes.status;
    cancelUnreadResponseBody(createRes);
    if (createOk) {
      return true;
    }

    if (createStatus === 409 || createStatus === 422) {
      const patchRes = await fetch(
        `${baseContactsUrl}/${encodeURIComponent(email)}`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ unsubscribed: true }),
          redirect: 'error',
          signal,
        }
      );
      const patchOk = patchRes.ok;
      const patchStatus = patchRes.status;
      cancelUnreadResponseBody(patchRes);
      if (patchOk) {
        return true;
      }
      log.error('Resend unsubscribe contact PATCH fallback failed', {
        status: patchStatus,
      });
      return false;
    }

    log.error('Resend unsubscribe contact POST failed', {
      status: createStatus,
    });
    return false;
  } catch (err: unknown) {
    log.error('Resend unsubscribe request threw', {
      error: serializeError(err),
    });
    return false;
  }
}

async function persistUnsubscribeSuppression(
  verified: AlertUnsubscribeTokenPayload,
  secret: string,
  config: PersistenceConfig
): Promise<boolean> {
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

  if (config.webhookUrl) {
    const webhookPayload = Object.create(null) as Record<string, unknown>;
    setOwnProperty(webhookPayload, 'event', 'price_alert.unsubscribed');
    if (isPlainRecord(verified)) {
      for (const key of Object.keys(verified)) {
        if (UNSAFE_KEYS.has(key)) continue;
        setOwnProperty(webhookPayload, key, readOwnProperty(verified, key));
      }
    }
    setOwnProperty(webhookPayload, 'unsubscribedAt', new Date().toISOString());
    const webhookBody = JSON.stringify(webhookPayload);
    const sigHex = createHmac('sha256', secret)
      .update(webhookBody, 'utf8')
      .digest('hex');
    const targetUrl = config.webhookUrl;
    appendItem(
      tasks,
      fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Unsubscribe-Signature': `sha256=${sigHex}`,
        },
        body: webhookBody,
        redirect: 'error',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
        .then((res) => {
          const ok = res.ok;
          const status = res.status;
          cancelUnreadResponseBody(res);
          if (!ok) {
            log.error('Unsubscribe webhook returned non-2xx', {
              status,
            });
            return false;
          }
          return true;
        })
        .catch((err: unknown) => {
          log.error('Unsubscribe webhook request threw', {
            error: serializeError(err),
          });
          return false;
        })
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
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET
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
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET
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
        log.error('Unsubscribe webhook failed pre-flight DNS/IP check', {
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
