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
import {
  HAS_CONTROL_CHAR_RE,
  isPlainRecord,
  safeIsArray,
} from '../client-guards';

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
const ISO_UTC_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const WEBHOOK_FETCH_TIMED_OUT = Symbol('email_unsubscribe_webhook_timed_out');
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength'
)?.get;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const EMAIL_UNSUBSCRIBE_IP_LIMIT = 120;
export const EMAIL_UNSUBSCRIBE_UID_LIMIT = 20;
export const EMAIL_UNSUBSCRIBE_WINDOW_SECONDS = 60;

export const emailUnsubscribePostRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: EMAIL_UNSUBSCRIBE_WINDOW_SECONDS * 1_000,
    maxRequests: EMAIL_UNSUBSCRIBE_IP_LIMIT,
    maxBuckets: 5_000,
  });

export const emailUnsubscribeUidRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: EMAIL_UNSUBSCRIBE_WINDOW_SECONDS * 1_000,
    maxRequests: EMAIL_UNSUBSCRIBE_UID_LIMIT,
    maxBuckets: 5_000,
  });

export interface EmailUnsubscribeDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  dnsLookup?: WebhookDnsLookupAllFn;
  validateWebhookUrl?: typeof validatePublicWebhookUrl;
  rateLimiter?: Pick<BoundedSlidingWindowRateLimiter, 'allow'> &
    Partial<Pick<BoundedSlidingWindowRateLimiter, 'peek'>>;
  uidRateLimiter?: Pick<BoundedSlidingWindowRateLimiter, 'allow'> &
    Partial<Pick<BoundedSlidingWindowRateLimiter, 'peek'>>;
  nowIso?: () => string;
}

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

interface ResolvedRateLimiter {
  allow: (key: string) => unknown;
  peek?: (key: string) => unknown;
}

interface ResolvedEmailUnsubscribeDeps {
  env: Record<string, string | undefined>;
  fetchImpl: typeof fetch;
  dnsLookup: WebhookDnsLookupAllFn | undefined;
  validateWebhookUrl: typeof validatePublicWebhookUrl;
  rateLimiter: ResolvedRateLimiter;
  uidRateLimiter: ResolvedRateLimiter;
  nowIso: (() => string) | undefined;
}

function noop(): void {}

function safeLogError(message: string, meta?: Record<string, unknown>): void {
  try {
    log.error(message, meta);
  } catch {
    // Ignore logger failures on adversarial error payloads.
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

function isAllowedEnvSource(
  value: unknown
): value is Record<string, string | undefined> {
  if (value === process.env) {
    return !safeHasOwnProto(value);
  }
  return isStrictPlainRecord(value);
}

function safeIsResponse(value: unknown): value is Response {
  if (typeof Response !== 'function') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function safeIsRateLimiterInstance(
  value: unknown
): value is BoundedSlidingWindowRateLimiter {
  try {
    return value instanceof BoundedSlidingWindowRateLimiter;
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

function resolveRateLimiter(rawLimiter: unknown): ResolvedRateLimiter | null {
  if (
    rawLimiter === null ||
    typeof rawLimiter !== 'object' ||
    safeIsArray(rawLimiter)
  ) {
    return null;
  }
  try {
    Object.getPrototypeOf(rawLimiter);
  } catch {
    return null;
  }
  if (safeHasOwnProto(rawLimiter)) {
    return null;
  }

  const isNativeLimiter = safeIsRateLimiterInstance(rawLimiter);
  if (!isNativeLimiter && !isPlainRecord(rawLimiter)) {
    return null;
  }

  const limiterProto = BoundedSlidingWindowRateLimiter.prototype;
  const allowProp = readOwnOrNativeProtoProp(
    rawLimiter,
    'allow',
    isNativeLimiter,
    limiterProto
  );
  if (
    !allowProp.ok ||
    !allowProp.present ||
    typeof allowProp.value !== 'function'
  ) {
    return null;
  }

  const peekProp = readOwnOrNativeProtoProp(
    rawLimiter,
    'peek',
    isNativeLimiter,
    limiterProto
  );
  if (!peekProp.ok) {
    return null;
  }
  let peekFn: ((key: string) => unknown) | undefined;
  if (peekProp.present && peekProp.value !== undefined) {
    if (typeof peekProp.value !== 'function') {
      return null;
    }
    const rawPeekFn = peekProp.value as (key: string) => unknown;
    peekFn = (key: string) => rawPeekFn.call(rawLimiter, key);
  }

  const rawAllowFn = allowProp.value as (key: string) => unknown;
  return {
    allow: (key: string) => rawAllowFn.call(rawLimiter, key),
    peek: peekFn,
  };
}

function resolveEmailUnsubscribeDeps(
  deps: unknown
): ResolvedEmailUnsubscribeDeps | null {
  const defaultPostLimiter = resolveRateLimiter(
    emailUnsubscribePostRateLimiter
  );
  const defaultUidLimiter = resolveRateLimiter(emailUnsubscribeUidRateLimiter);
  if (!defaultPostLimiter || !defaultUidLimiter) {
    return null;
  }

  if (deps === undefined) {
    return {
      env: process.env,
      fetchImpl: fetch,
      dnsLookup: undefined,
      validateWebhookUrl: validatePublicWebhookUrl,
      rateLimiter: defaultPostLimiter,
      uidRateLimiter: defaultUidLimiter,
      nowIso: undefined,
    };
  }

  if (!isStrictPlainRecord(deps)) {
    return null;
  }

  const envProp = readSafeOwnProperty(deps, 'env');
  if (!envProp.ok) return null;
  let env: Record<string, string | undefined> = process.env;
  if (envProp.present && envProp.value !== undefined) {
    if (!isAllowedEnvSource(envProp.value)) return null;
    env = envProp.value;
  }

  const fetchProp = readSafeOwnProperty(deps, 'fetchImpl');
  if (!fetchProp.ok) return null;
  let fetchImpl: typeof fetch = fetch;
  if (fetchProp.present && fetchProp.value !== undefined) {
    if (typeof fetchProp.value !== 'function') return null;
    fetchImpl = fetchProp.value as typeof fetch;
  }

  const dnsProp = readSafeOwnProperty(deps, 'dnsLookup');
  if (!dnsProp.ok) return null;
  let dnsLookup: WebhookDnsLookupAllFn | undefined;
  if (dnsProp.present && dnsProp.value !== undefined) {
    if (typeof dnsProp.value !== 'function') return null;
    dnsLookup = dnsProp.value as WebhookDnsLookupAllFn;
  }

  const validateWebhookProp = readSafeOwnProperty(deps, 'validateWebhookUrl');
  if (!validateWebhookProp.ok) return null;
  let validateWebhookUrl: typeof validatePublicWebhookUrl =
    validatePublicWebhookUrl;
  if (validateWebhookProp.present && validateWebhookProp.value !== undefined) {
    if (typeof validateWebhookProp.value !== 'function') return null;
    validateWebhookUrl =
      validateWebhookProp.value as typeof validatePublicWebhookUrl;
  }

  const rateLimiterProp = readSafeOwnProperty(deps, 'rateLimiter');
  if (!rateLimiterProp.ok) return null;
  let rateLimiter: ResolvedRateLimiter = defaultPostLimiter;
  if (rateLimiterProp.present && rateLimiterProp.value !== undefined) {
    const resolved = resolveRateLimiter(rateLimiterProp.value);
    if (!resolved) return null;
    rateLimiter = resolved;
  }

  const uidRateLimiterProp = readSafeOwnProperty(deps, 'uidRateLimiter');
  if (!uidRateLimiterProp.ok) return null;
  let uidRateLimiter: ResolvedRateLimiter = defaultUidLimiter;
  if (uidRateLimiterProp.present && uidRateLimiterProp.value !== undefined) {
    const resolved = resolveRateLimiter(uidRateLimiterProp.value);
    if (!resolved) return null;
    uidRateLimiter = resolved;
  }

  const nowIsoProp = readSafeOwnProperty(deps, 'nowIso');
  if (!nowIsoProp.ok) return null;
  let nowIso: (() => string) | undefined;
  if (nowIsoProp.present && nowIsoProp.value !== undefined) {
    if (typeof nowIsoProp.value !== 'function') return null;
    nowIso = nowIsoProp.value as () => string;
  }

  return {
    env,
    fetchImpl,
    dnsLookup,
    validateWebhookUrl,
    rateLimiter,
    uidRateLimiter,
    nowIso,
  };
}

function safeLimiterAllow(limiter: ResolvedRateLimiter, key: string): boolean {
  try {
    return limiter.allow(key) === true;
  } catch {
    return false;
  }
}

function safeLimiterPeekAllowed(
  limiter: ResolvedRateLimiter,
  key: string
): boolean {
  if (!limiter.peek) {
    return true;
  }
  try {
    const result: unknown = limiter.peek(key);
    if (!isStrictPlainRecord(result)) {
      return false;
    }
    const allowedProp = readSafeOwnProperty(result, 'allowed');
    return allowedProp.ok && allowedProp.present && allowedProp.value === true;
  } catch {
    return false;
  }
}

function isValidStrictIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (
    value.length === 0 ||
    value.length > 64 ||
    value !== value.trim() ||
    HAS_CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value)
  ) {
    return false;
  }
  const match = ISO_UTC_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [
    31,
    isLeapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const maxDay = daysInMonth[month - 1]!;
  if (day < 1 || day > maxDay) {
    return false;
  }
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }
  const parsedMs = Date.parse(value);
  return Number.isFinite(parsedMs);
}

function readEnvString(
  envSource: Record<string, string | undefined>,
  key: string
): string {
  if (!isAllowedEnvSource(envSource)) return '';
  const prop = readSafeOwnProperty(envSource, key);
  return prop.ok && prop.present && typeof prop.value === 'string'
    ? prop.value
    : '';
}

function safeRequestHeaders(request: Request): Pick<Headers, 'get'> | null {
  try {
    const headers: unknown = request?.headers;
    if (
      headers === null ||
      typeof headers !== 'object' ||
      safeIsArray(headers)
    ) {
      return null;
    }
    return headers as Pick<Headers, 'get'>;
  } catch {
    return null;
  }
}

function safeHeaderGet(request: Request, name: string): string | null {
  try {
    const headers = safeRequestHeaders(request);
    if (!headers || typeof headers.get !== 'function') {
      return null;
    }
    const val: unknown = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function safeClientRateLimitKey(request: Request): string {
  try {
    const headers = safeRequestHeaders(request);
    if (!headers) return 'anon';
    const key = extractClientRateLimitKey(headers);
    return typeof key === 'string' && key.length > 0 ? key : 'anon';
  } catch {
    return 'anon';
  }
}

function safeRequestUrl(request: Request): string | null {
  try {
    const url: unknown = request?.url;
    if (
      typeof url !== 'string' ||
      url.length === 0 ||
      HAS_LONE_SURROGATE_RE.test(url) ||
      HAS_CONTROL_CHAR_RE.test(url)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function hasHttpHeaderControlChar(value: string): boolean {
  return HAS_CONTROL_CHAR_RE.test(value.replaceAll('\t', ' '));
}

function readOwnProperty(record: unknown, key: string): unknown {
  if (!isStrictPlainRecord(record)) return undefined;
  const prop = readSafeOwnProperty(record, key);
  return prop.ok && prop.present ? prop.value : undefined;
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
  const rawUrl = safeRequestUrl(request);
  if (!rawUrl) {
    return configuredOrigin;
  }
  try {
    const reqUrl = new URL(rawUrl);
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
  if (
    rawSecFetchSite !== null &&
    (HAS_LONE_SURROGATE_RE.test(rawSecFetchSite) ||
      hasHttpHeaderControlChar(rawSecFetchSite))
  ) {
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

  const rawRequestUrl = safeRequestUrl(request);
  if (!rawRequestUrl) {
    return false;
  }

  let parsedOrigin: URL;
  let reqUrl: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
    reqUrl = new URL(rawRequestUrl);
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
  if (
    HAS_LONE_SURROGATE_RE.test(rawSecFetchSite) ||
    hasHttpHeaderControlChar(rawSecFetchSite)
  ) {
    return true;
  }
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
  if (
    rawSecFetchSite !== null &&
    (HAS_LONE_SURROGATE_RE.test(rawSecFetchSite) ||
      hasHttpHeaderControlChar(rawSecFetchSite))
  ) {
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
      if (declared > maxBytes) {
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
  try {
    if (typeof body.getReader !== 'function') {
      return { kind: 'malformed' };
    }
    const candidate: unknown = body.getReader();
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
      if (step === null || typeof step !== 'object' || safeIsArray(step)) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'malformed' };
      }
      const { done, value } = step as { done?: unknown; value?: unknown };
      if (done === true) break;
      if (!(value instanceof Uint8Array)) {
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
      if (size > maxBytes) {
        cancelStreamReaderBestEffort(reader);
        return { kind: 'too_large' };
      }
      if (chunkLen > 0) {
        const copy = new Uint8Array(chunkLen);
        copy.set(value);
        chunks.push(copy);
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
    for (const chunk of chunks) {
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
  const rawRequestUrl = safeRequestUrl(request);
  if (rawRequestUrl) {
    try {
      queryToken =
        new URL(rawRequestUrl).searchParams.get('token')?.trim() ?? '';
    } catch {
      queryToken = '';
    }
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

    if (sawForbiddenKey || !isStrictPlainRecord(parsed)) {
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
  deps: ResolvedEmailUnsubscribeDeps
): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let fetchWon = false;

  try {
    const rawNowIso: unknown = deps.nowIso
      ? deps.nowIso()
      : new Date().toISOString();
    if (!isValidStrictIsoTimestamp(rawNowIso)) {
      safeLogError(
        'Email unsubscribe webhook rejected invalid nowIso timestamp'
      );
      return false;
    }

    const signed = signEmailUnsubscribeWebhook(
      {
        uid: verified.uid,
        purpose: verified.purpose,
        unsubscribedAt: rawNowIso,
      },
      secret
    );

    const controller = new AbortController();
    let resolveTimeout!: (value: typeof WEBHOOK_FETCH_TIMED_OUT) => void;
    const timeoutPromise = new Promise<typeof WEBHOOK_FETCH_TIMED_OUT>(
      (resolve) => {
        resolveTimeout = resolve;
      }
    );

    timeoutId = setTimeout(() => {
      timedOut = true;
      try {
        const timeoutErr = new Error(
          'Email unsubscribe webhook request timed out'
        );
        timeoutErr.name = 'TimeoutError';
        controller.abort(timeoutErr);
      } catch {
        try {
          controller.abort();
        } catch {
          // Ignore abort errors on custom environments.
        }
      }
      resolveTimeout(WEBHOOK_FETCH_TIMED_OUT);
    }, UPSTREAM_TIMEOUT_MS);

    const fetchPromise = Promise.resolve(
      deps.fetchImpl(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Unsubscribe-Signature': signed.signatureHeader,
        },
        body: signed.body,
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
    if (raced === WEBHOOK_FETCH_TIMED_OUT || timedOut) {
      if (raced !== WEBHOOK_FETCH_TIMED_OUT) {
        cancelUnreadResponseBody(raced as Response);
      }
      safeLogError('Email unsubscribe webhook request timed out');
      return false;
    }
    fetchWon = true;

    let okVal: unknown;
    let statusVal: unknown;
    let validShape = false;
    try {
      if (
        raced !== null &&
        typeof raced === 'object' &&
        !safeIsArray(raced) &&
        !safeHasOwnProto(raced)
      ) {
        Object.getPrototypeOf(raced);
        const responseProto =
          typeof Response === 'function' ? Response.prototype : undefined;
        const isNativeRes = safeIsResponse(raced);
        const okProp = readOwnOrNativeProtoProp(
          raced,
          'ok',
          isNativeRes,
          responseProto
        );
        const statusProp = readOwnOrNativeProtoProp(
          raced,
          'status',
          isNativeRes,
          responseProto
        );
        if (
          okProp.ok &&
          okProp.present &&
          statusProp.ok &&
          statusProp.present
        ) {
          okVal = okProp.value;
          statusVal = statusProp.value;
          validShape = true;
        }
      }
    } finally {
      cancelUnreadResponseBody(raced as Response);
    }

    if (
      !validShape ||
      okVal !== true ||
      typeof statusVal !== 'number' ||
      Object.is(statusVal, -0) ||
      !Number.isInteger(statusVal) ||
      statusVal < 200 ||
      statusVal > 299 ||
      statusVal === 205
    ) {
      safeLogError('Email unsubscribe webhook returned non-2xx', {
        status:
          typeof statusVal === 'number' && Number.isInteger(statusVal)
            ? statusVal
            : null,
      });
      return false;
    }
    return true;
  } catch (err: unknown) {
    safeLogError('Email unsubscribe webhook request threw', {
      error: serializeError(err),
    });
    return false;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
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
  const resolvedDeps = resolveEmailUnsubscribeDeps(deps);
  if (!resolvedDeps) {
    return jsonNoStore(503, {
      ok: false,
      code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      error: 'Email unsubscribe verification is not configured',
    });
  }

  const envSource = resolvedDeps.env;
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

  const rawRequestUrl = safeRequestUrl(request);
  if (!rawRequestUrl) {
    return jsonNoStore(400, {
      ok: false,
      code: 'MALFORMED_TOKEN',
      error: 'Malformed request URL',
    });
  }

  let searchParams: URLSearchParams;
  try {
    searchParams = new URL(rawRequestUrl).searchParams;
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
  const resolvedDeps = resolveEmailUnsubscribeDeps(deps);
  if (!resolvedDeps) {
    return jsonNoStore(503, {
      ok: false,
      code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      error: 'Email unsubscribe verification is not configured',
    });
  }

  const envSource = resolvedDeps.env;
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
    !HAS_LONE_SURROGATE_RE.test(rawContentType) &&
    !hasHttpHeaderControlChar(rawContentType);
  const mediaType = contentTypeSafe
    ? (rawContentType.split(';')[0]?.trim().toLowerCase() ?? '')
    : '';
  const isFormMediaType =
    mediaType === 'application/x-www-form-urlencoded' ||
    mediaType === 'multipart/form-data';

  let queryToken = '';
  const rawRequestUrl = safeRequestUrl(request);
  if (rawRequestUrl) {
    try {
      queryToken =
        new URL(rawRequestUrl).searchParams.get('token')?.trim() ?? '';
    } catch {
      queryToken = '';
    }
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

  const ipLimiter = resolvedDeps.rateLimiter;
  const uidLimiter = resolvedDeps.uidRateLimiter;
  const clientKey = safeClientRateLimitKey(request);
  const ipRateLimitExceeded = () =>
    rateLimitExceededResponse(
      `Rate limit exceeded. Maximum ${EMAIL_UNSUBSCRIBE_IP_LIMIT} unverified unsubscribe requests per minute per client IP.`,
      EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      EMAIL_UNSUBSCRIBE_WINDOW_SECONDS,
      {
        limit: EMAIL_UNSUBSCRIBE_IP_LIMIT,
        windowSeconds: EMAIL_UNSUBSCRIBE_WINDOW_SECONDS,
      }
    );
  const checkIpRateLimit = (): NextResponse | null => {
    if (!safeLimiterAllow(ipLimiter, clientKey)) {
      return ipRateLimitExceeded();
    }
    return null;
  };

  if (preVerifiedQuery?.ok) {
    if (!safeLimiterPeekAllowed(ipLimiter, clientKey)) {
      return ipRateLimitExceeded();
    }
    if (!safeLimiterPeekAllowed(uidLimiter, preVerifiedQuery.payload.uid)) {
      return rateLimitExceededResponse(
        `Rate limit exceeded. Maximum ${EMAIL_UNSUBSCRIBE_UID_LIMIT} unsubscribe requests per minute per account.`,
        EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
        EMAIL_UNSUBSCRIBE_WINDOW_SECONDS,
        {
          limit: EMAIL_UNSUBSCRIBE_UID_LIMIT,
          windowSeconds: EMAIL_UNSUBSCRIBE_WINDOW_SECONDS,
        }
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

  if (!safeLimiterAllow(uidLimiter, verified.payload.uid)) {
    return rateLimitExceededResponse(
      `Rate limit exceeded. Maximum ${EMAIL_UNSUBSCRIBE_UID_LIMIT} unsubscribe requests per minute per account.`,
      EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      EMAIL_UNSUBSCRIBE_WINDOW_SECONDS,
      {
        limit: EMAIL_UNSUBSCRIBE_UID_LIMIT,
        windowSeconds: EMAIL_UNSUBSCRIBE_WINDOW_SECONDS,
      }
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

  let dnsValidated: unknown;
  try {
    dnsValidated = await resolvedDeps.validateWebhookUrl(
      rawWebhook,
      resolvedDeps.dnsLookup ? { lookup: resolvedDeps.dnsLookup } : undefined
    );
  } catch (err: unknown) {
    safeLogError('Email unsubscribe webhook validation threw', {
      error: serializeError(err),
    });
    return jsonNoStore(502, {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not persist unsubscribe preference',
    });
  }

  if (!isStrictPlainRecord(dnsValidated)) {
    safeLogError(
      'Email unsubscribe webhook validation returned invalid result'
    );
    return jsonNoStore(502, {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not persist unsubscribe preference',
    });
  }

  const dnsOkProp = readSafeOwnProperty(dnsValidated, 'ok');
  if (
    !dnsOkProp.ok ||
    !dnsOkProp.present ||
    typeof dnsOkProp.value !== 'boolean'
  ) {
    safeLogError(
      'Email unsubscribe webhook validation returned invalid ok field'
    );
    return jsonNoStore(502, {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not persist unsubscribe preference',
    });
  }

  if (!dnsOkProp.value) {
    const reasonProp = readSafeOwnProperty(dnsValidated, 'reason');
    const errorProp = readSafeOwnProperty(dnsValidated, 'error');
    const reason =
      reasonProp.ok &&
      reasonProp.present &&
      typeof reasonProp.value === 'string'
        ? reasonProp.value
        : 'dns_error';
    safeLogError('Email unsubscribe webhook failed pre-flight DNS/IP check', {
      reason,
    });
    if (reason === 'invalid_url' || reason === 'private_ip') {
      const safeError =
        errorProp.ok &&
        errorProp.present &&
        typeof errorProp.value === 'string' &&
        errorProp.value.trim().length > 0 &&
        !HAS_CONTROL_CHAR_RE.test(errorProp.value) &&
        !HAS_LONE_SURROGATE_RE.test(errorProp.value)
          ? errorProp.value
          : 'Unsubscribe webhook URL must be a public https:// endpoint';
      return jsonNoStore(503, {
        ok: false,
        code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
        error: safeError,
      });
    }
    return jsonNoStore(502, {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not persist unsubscribe preference',
    });
  }

  const validatedUrlProp = readSafeOwnProperty(dnsValidated, 'url');
  if (
    !validatedUrlProp.ok ||
    !validatedUrlProp.present ||
    typeof validatedUrlProp.value !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(validatedUrlProp.value) ||
    !isSafeUnsubscribeWebhookUrl(validatedUrlProp.value)
  ) {
    safeLogError('Email unsubscribe webhook validation returned unsafe url');
    return jsonNoStore(502, {
      ok: false,
      code: 'PERSIST_FAILED',
      error: 'Could not persist unsubscribe preference',
    });
  }

  const persisted = await forwardSignedUnsubscribeWebhook(
    validatedUrlProp.value,
    verified.payload,
    secret,
    resolvedDeps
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
