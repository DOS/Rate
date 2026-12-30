import { NextResponse } from 'next/server';
import { parseCookieHeader } from '@supabase/ssr';
import {
  isSafeUnsubscribeWebhookUrl,
  validatePublicWebhookUrl,
  type WebhookDnsLookupAllFn,
} from '@/lib/alert-unsubscribe-webhook';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { createLogger, serializeError } from '@/lib/logger';
import {
  hasSupabaseAuthCookie,
  type CookieRecord,
} from '@/lib/supabase/cookies';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { normalizeOpenApiServerOrigin } from '@/server/rate/openapi';
import {
  authenticateRateRequest,
  readBearerToken,
  readCookieAccessToken,
  type AuthenticatedRateRequest,
  type RejectedRateRequest,
} from '@/server/rate/request-auth';
import { emailUnsubscribeUidRateLimiter } from './email-unsubscribe-handler';
import {
  normalizeEmailUnsubscribeSecret,
  signEmailUnsubscribeWebhook,
} from './email-unsubscribe-token';
import type { OnboardingEmailLocale } from './onboarding-template';
import { isPlainRecord, safeIsArray, safeIsError } from '../client-guards';

const log = createLogger('api.email.preferences');

export const EMAIL_PREFERENCES_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store',
};

const MAX_PREFERENCES_BODY_BYTES = 2_048;
const MAX_CONTENT_TYPE_HEADER_LENGTH = 512;
const MAX_COOKIE_HEADER_LENGTH = 65_536;
const MAX_COOKIE_RECORDS = 256;
const BODY_READ_TIMEOUT_MS = 5_000;
const UPSTREAM_TIMEOUT_MS = 8_000;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const DIGITS_ONLY_RE = /^\d{1,10}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSAFE_HOST_CHARS_RE = /[\s\p{Cc}/\\@]/u;
const WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;
const VERCEL_PREVIEW_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const MISSING_SCHEMA_ERROR_CODES: ReadonlySet<string> = new Set([
  'PGRST202',
  'PGRST205',
  '42883',
  '42P01',
]);

const VALID_ONBOARDING_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'sent',
  'failed',
  'unknown',
  'skipped',
]);

const VALID_ONBOARDING_LOCALES: ReadonlySet<string> = new Set([
  'vi',
  'en',
  'cs',
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export type OnboardingEmailSummaryStatus =
  'pending' | 'sent' | 'failed' | 'unknown' | 'skipped';

export interface EmailPreferencesState {
  marketingOptIn: boolean | null;
  marketingUnsubscribedAt: string | null;
  updatedAt: string | null;
}

export interface OnboardingEmailSummary {
  status: OnboardingEmailSummaryStatus;
  locale: OnboardingEmailLocale;
  sentAt: string | null;
  updatedAt: string | null;
}

export interface EmailPreferencesDbError {
  code?: string | null;
  message?: string | null;
  status?: number | null;
}

export interface EmailPreferencesQueryResult<T = unknown> {
  data: T | null;
  error: EmailPreferencesDbError | null;
  status?: number | null;
}

export interface EmailPreferencesCountResult {
  count: number | null;
  error: EmailPreferencesDbError | null;
  status?: number | null;
}

export interface UserEmailPreferencesRow {
  marketing_unsubscribed_at?: string | null;
  updated_at?: string | null;
}

export interface UserOnboardingEmailRow {
  status?: string | null;
  locale?: string | null;
  sent_at?: string | null;
  updated_at?: string | null;
}

export interface SetEmailPreferencesRpcRow {
  marketing_opt_in?: boolean | null;
  marketing_unsubscribed_at?: string | null;
  updated_at?: string | null;
}

/**
 * Explicit local TypeScript interfaces for `rate.user_email_preferences`,
 * `rate.user_onboarding_emails`, `rate.price_alerts`, and
 * `rate.set_email_preferences` so `apps/web` has zero compile-time dependency
 * on `packages/shared-data/src/database.types.ts`.
 */
export interface EmailPreferencesSingleQuery<TRow> {
  eq(column: string, value: string): EmailPreferencesSingleQuery<TRow>;
  maybeSingle(): PromiseLike<EmailPreferencesQueryResult<TRow>>;
}

export interface PriceAlertsCountQuery {
  eq(
    column: string,
    value: string | boolean
  ): PriceAlertsCountQuery & PromiseLike<EmailPreferencesCountResult>;
}

export interface EmailPreferencesRateClient {
  from(table: 'user_email_preferences'): {
    select(
      columns: 'marketing_unsubscribed_at, updated_at'
    ): EmailPreferencesSingleQuery<UserEmailPreferencesRow>;
  };
  from(table: 'user_onboarding_emails'): {
    select(
      columns: 'status, locale, sent_at, updated_at'
    ): EmailPreferencesSingleQuery<UserOnboardingEmailRow>;
  };
  from(table: 'price_alerts'): {
    select(
      columns: 'id',
      options: { count: 'exact'; head: true }
    ): PriceAlertsCountQuery;
  };
  rpc(
    fn: 'set_email_preferences',
    args: { p_marketing_opt_in: boolean }
  ): PromiseLike<
    EmailPreferencesQueryResult<
      SetEmailPreferencesRpcRow | SetEmailPreferencesRpcRow[]
    >
  >;
}

export type EmailPreferencesRateLimiter = Pick<
  BoundedSlidingWindowRateLimiter,
  'allow'
> &
  Partial<Pick<BoundedSlidingWindowRateLimiter, 'check'>>;

export interface EmailPreferencesDeps {
  authenticate?: (
    request: Request,
    action: string,
    headers?: Record<string, string>
  ) => Promise<AuthenticatedRateRequest | RejectedRateRequest>;
  preAuthIpRateLimiter?: EmailPreferencesRateLimiter;
  getRateLimiter?: EmailPreferencesRateLimiter;
  patchRateLimiter?: EmailPreferencesRateLimiter;
  webhookUidRateLimiter?: EmailPreferencesRateLimiter;
  fetchImpl?: typeof fetch;
  dnsLookup?: WebhookDnsLookupAllFn;
  env?: Record<string, string | undefined>;
  nowIso?: () => string;
}

export const emailPreferencesPreAuthIpRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    maxBuckets: 5_000,
  });

export const emailPreferencesGetRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
    maxBuckets: 5_000,
  });

export const emailPreferencesPatchRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    maxBuckets: 5_000,
  });

const DEFAULT_EMAIL_PREFERENCES: EmailPreferencesState = {
  marketingOptIn: true,
  marketingUnsubscribedAt: null,
  updatedAt: null,
};

const UNKNOWN_EMAIL_PREFERENCES: EmailPreferencesState = {
  marketingOptIn: null,
  marketingUnsubscribedAt: null,
  updatedAt: null,
};

function jsonPrivateNoStore(
  status: number,
  body: Record<string, unknown>
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: EMAIL_PREFERENCES_HEADERS,
  });
}

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  try {
    if (response.headers.get('cache-control') !== 'private, no-store') {
      response.headers.set('Cache-Control', 'private, no-store');
    }
  } catch {
    // Ignore immutable header errors on synthetic test responses.
  }
  return response;
}

function safeHeaderGet(request: Request, name: string): string | null {
  try {
    const val = request.headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function hasCookieHeader(request: Request): boolean {
  const cookie = safeHeaderGet(request, 'cookie');
  return typeof cookie === 'string' && cookie.trim().length > 0;
}

function readSafeCookies(request: Request): CookieRecord[] {
  const rawCookieHeader = safeHeaderGet(request, 'cookie');
  if (
    !rawCookieHeader ||
    rawCookieHeader.length > MAX_COOKIE_HEADER_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawCookieHeader)
  ) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = parseCookieHeader(rawCookieHeader);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const safeCookies: CookieRecord[] = [];
  for (
    let i = 0;
    i < parsed.length && safeCookies.length < MAX_COOKIE_RECORDS;
    i += 1
  ) {
    const item: unknown = parsed[i];
    if (!isPlainRecord(item)) continue;
    const name = readOwnProperty(item, 'name');
    if (
      typeof name !== 'string' ||
      !name ||
      /\p{Cc}/u.test(name) ||
      HAS_LONE_SURROGATE_RE.test(name)
    ) {
      continue;
    }
    const rawValue = readOwnProperty(item, 'value');
    const value =
      typeof rawValue === 'string' && !HAS_LONE_SURROGATE_RE.test(rawValue)
        ? rawValue
        : '';
    safeCookies.push({ name, value });
  }
  return safeCookies;
}

function isAllowedSameOriginCookieGet(
  request: Request,
  envSource: Record<string, string | undefined>
): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null) {
    if (
      rawSecFetchSite.length > 128 ||
      HAS_LONE_SURROGATE_RE.test(rawSecFetchSite) ||
      /\p{Cc}/u.test(rawSecFetchSite)
    ) {
      return false;
    }
    const secFetchSite = rawSecFetchSite.trim().toLowerCase();
    if (
      secFetchSite !== '' &&
      secFetchSite !== 'same-origin' &&
      secFetchSite !== 'none'
    ) {
      return false;
    }
  }
  if (safeHeaderGet(request, 'origin') !== null) {
    return isTrustedSameOriginPatch(request, envSource);
  }
  return true;
}

function extractClientIpKeySafe(request: Request): string {
  try {
    return extractClientRateLimitKey(request.headers);
  } catch {
    return 'unknown';
  }
}

function readEnvRaw(
  envSource: Record<string, string | undefined>,
  key: string
): string | undefined {
  return Object.hasOwn(envSource, key) ? envSource[key] : undefined;
}

function readEnvString(
  envSource: Record<string, string | undefined>,
  key: string
): string {
  const raw = readEnvRaw(envSource, key);
  if (typeof raw !== 'string') return '';
  if (HAS_LONE_SURROGATE_RE.test(raw) || /\p{Cc}/u.test(raw)) return '';
  return raw.trim();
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

type ParsedDbErrorCode =
  { readonly ok: true; readonly code: string } | { readonly ok: false };

function isMalformedErrorValue(error: unknown): boolean {
  return !isPlainRecord(error) && !safeIsError(error);
}

function readDbErrorCode(error: unknown): ParsedDbErrorCode {
  if (isMalformedErrorValue(error)) {
    return { ok: true, code: '' };
  }
  let raw: unknown;
  try {
    raw = Object.hasOwn(error as object, 'code')
      ? (error as Record<string, unknown>).code
      : undefined;
  } catch {
    return { ok: false };
  }
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return { ok: true, code: '' };
  }
  return {
    ok: true,
    code: raw
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toUpperCase()
      .slice(0, 64),
  };
}

function normalizeDbErrorCode(error: unknown): string {
  const read = readDbErrorCode(error);
  return read.ok ? read.code : '';
}

type OwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

type ParsedPostgrestStatus =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false };

function readOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
): OwnPropRead {
  if (UNSAFE_KEYS.has(key)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parsePostgrestHttpStatus(raw: unknown): ParsedPostgrestStatus {
  if (raw === undefined) {
    return { ok: true, status: undefined };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { ok: false };
  }
  if (Object.is(raw, -0)) {
    return { ok: false };
  }
  if (raw === 0) {
    return { ok: true, status: 0 };
  }
  if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
    return { ok: false };
  }
  return { ok: true, status: raw };
}

function readErrorHttpStatus(value: unknown): ParsedPostgrestStatus {
  if (isMalformedErrorValue(value)) {
    return { ok: true, status: undefined };
  }
  try {
    if (!Object.hasOwn(value as object, 'status')) {
      return { ok: true, status: undefined };
    }
    return parsePostgrestHttpStatus((value as Record<string, unknown>).status);
  } catch {
    return { ok: false };
  }
}

function isValidPostgrest2xxStatus(status: number | undefined): boolean {
  if (status === undefined) {
    return true;
  }
  return status >= 200 && status < 300 && status !== 204 && status !== 205;
}

function isValidPostgrestHeadCountStatus(status: number | undefined): boolean {
  return status === undefined || status === 200 || status === 206;
}

function isExplicitNon2xxStatus(status: number | undefined): status is number {
  return status !== undefined && !isValidPostgrest2xxStatus(status);
}

function isContradictory2xxErrorStatus(status: number | undefined): boolean {
  return status !== undefined && status >= 200 && status < 300;
}

function isValidWebhookSuccessResponse(
  ok: unknown,
  status: unknown
): status is number {
  return (
    ok === true &&
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status < 300 &&
    status !== 205
  );
}

function isMissingSchemaAllowedStatus(status: number | undefined): boolean {
  return status === undefined || status === 400 || status === 404;
}

function isMissingSchemaError(
  code: string,
  error?: unknown,
  responseStatus?: number
): boolean {
  if (error !== undefined && isMalformedErrorValue(error)) {
    return false;
  }
  if (!isMissingSchemaAllowedStatus(responseStatus)) {
    return false;
  }
  const errStatus = readErrorHttpStatus(error);
  if (!errStatus.ok || !isMissingSchemaAllowedStatus(errStatus.status)) {
    return false;
  }
  return Boolean(code) && MISSING_SCHEMA_ERROR_CODES.has(code);
}

function isForbiddenAllowedStatus(status: number | undefined): boolean {
  return status === undefined || status === 403;
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 64 ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    /\p{Cc}/u.test(trimmed)
  ) {
    return null;
  }
  if (Number.isNaN(Date.parse(trimmed))) return null;
  return trimmed;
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
 * Strict same-origin / CSRF validator for cookie-authenticated `PATCH`
 * requests. Mirrors `isTrustedSameOriginPost` from `email-unsubscribe-handler.ts`:
 * rejects cross-site/same-site `Sec-Fetch-Site`, requires an `Origin` header
 * belonging to the trusted origin set (APP_PUBLIC_URL, Vercel preview hosts,
 * or loopback), and verifies `Origin` matches the effective request host origin.
 */
export function isTrustedSameOriginPatch(
  request: Request,
  envSource: Record<string, string | undefined>
): boolean {
  const rawSecFetchSite = safeHeaderGet(request, 'sec-fetch-site');
  if (rawSecFetchSite !== null) {
    if (
      rawSecFetchSite.length > 128 ||
      HAS_LONE_SURROGATE_RE.test(rawSecFetchSite) ||
      /\p{Cc}/u.test(rawSecFetchSite)
    ) {
      return false;
    }
    const secFetchSite = rawSecFetchSite.trim().toLowerCase();
    if (secFetchSite !== '' && secFetchSite !== 'same-origin') {
      return false;
    }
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

function buildUserIpRateLimitKey(request: Request, userId: string): string {
  return `${userId}:${extractClientIpKeySafe(request)}`;
}

function enforceRateLimit(
  limiter: EmailPreferencesRateLimiter,
  key: string,
  defaultLimit: number,
  message: string
): NextResponse | null {
  if (typeof limiter.check === 'function') {
    const result = limiter.check(key);
    if (!result.allowed) {
      return rateLimitExceededResponse(
        message,
        EMAIL_PREFERENCES_HEADERS,
        result.resetSeconds,
        {
          limit: result.limit,
          resetSeconds: result.resetSeconds,
          windowSeconds: 60,
        }
      );
    }
    return null;
  }
  if (!limiter.allow(key)) {
    return rateLimitExceededResponse(message, EMAIL_PREFERENCES_HEADERS, 60, {
      limit: defaultLimit,
      resetSeconds: 60,
      windowSeconds: 60,
    });
  }
  return null;
}

async function readBoundedRawBody(
  request: Request,
  maxBytes = MAX_PREFERENCES_BODY_BYTES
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

type ParsedPatchBody =
  { ok: true; marketingOptIn: boolean } | { ok: false; response: NextResponse };

async function parsePatchPreferencesBody(
  request: Request
): Promise<ParsedPatchBody> {
  // Check oversized Content-Length before Content-Type so >2,048-byte payloads
  // always receive 413 PAYLOAD_TOO_LARGE.
  const rawLength = safeHeaderGet(request, 'content-length')?.trim() ?? '';
  if (rawLength !== '' && DIGITS_ONLY_RE.test(rawLength)) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (
      Number.isSafeInteger(parsedLength) &&
      parsedLength > MAX_PREFERENCES_BODY_BYTES
    ) {
      return {
        ok: false,
        response: payloadTooLargeResponse(EMAIL_PREFERENCES_HEADERS),
      };
    }
  }

  const rawContentType = safeHeaderGet(request, 'content-type') ?? '';
  if (
    rawContentType.length > MAX_CONTENT_TYPE_HEADER_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawContentType) ||
    /\p{Cc}/u.test(rawContentType)
  ) {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error: 'Malformed Content-Type header.',
      }),
    };
  }
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error: 'Content-Type must be application/json.',
      }),
    };
  }

  const bodyRead = await readBoundedRawBody(
    request,
    MAX_PREFERENCES_BODY_BYTES
  );
  if (bodyRead.kind === 'too_large') {
    return {
      ok: false,
      response: payloadTooLargeResponse(EMAIL_PREFERENCES_HEADERS),
    };
  }
  if (bodyRead.kind === 'malformed' || bodyRead.bytes.byteLength === 0) {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  let jsonText: string;
  try {
    jsonText = UTF8_FATAL_DECODER.decode(bodyRead.bytes);
  } catch {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  if (!jsonText || HAS_LONE_SURROGATE_RE.test(jsonText)) {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  let sawForbiddenKey = false;
  let parsedMemberCount = 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText, (key, value) => {
      if (key !== '') {
        parsedMemberCount += 1;
      }
      if (UNSAFE_KEYS.has(key)) {
        sawForbiddenKey = true;
        return undefined;
      }
      return value;
    });
  } catch {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  if (sawForbiddenKey || parsedMemberCount !== 1 || !isPlainRecord(parsed)) {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'marketingOptIn') {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  const marketingOptIn = readOwnProperty(parsed, 'marketingOptIn');
  if (typeof marketingOptIn !== 'boolean') {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  // Reject duplicate keys (e.g. {"marketingOptIn":true,"marketingOptIn":false})
  // that JSON.parse collapses silently before invoking the reviver.
  if (
    jsonText.replace(/[\t\n\r ]+/g, '') !== JSON.stringify({ marketingOptIn })
  ) {
    return {
      ok: false,
      response: jsonPrivateNoStore(400, {
        ok: false,
        code: 'INVALID_BODY',
        error:
          'Request body must be a JSON object with only { marketingOptIn: boolean }.',
      }),
    };
  }

  return { ok: true, marketingOptIn };
}

function parsePreferencesRow(data: unknown): EmailPreferencesState | null {
  if (data === null) {
    return { ...DEFAULT_EMAIL_PREFERENCES };
  }
  if (!isPlainRecord(data)) {
    return null;
  }
  const unsubProp = readOwnEnvelopeProp(data, 'marketing_unsubscribed_at');
  const updatedProp = readOwnEnvelopeProp(data, 'updated_at');
  if (!unsubProp.ok || !updatedProp.ok || !unsubProp.present) {
    return null;
  }
  let marketingUnsubscribedAt: string | null = null;
  if (unsubProp.value !== null) {
    const normalizedUnsub = normalizeTimestamp(unsubProp.value);
    if (normalizedUnsub === null) {
      return null;
    }
    marketingUnsubscribedAt = normalizedUnsub;
  }
  let updatedAt: string | null = null;
  if (updatedProp.present && updatedProp.value !== null) {
    const normalizedUpdated = normalizeTimestamp(updatedProp.value);
    if (normalizedUpdated === null) {
      return null;
    }
    updatedAt = normalizedUpdated;
  }
  return {
    marketingOptIn: marketingUnsubscribedAt === null,
    marketingUnsubscribedAt,
    updatedAt,
  };
}

function parseOnboardingEmailRow(data: unknown): OnboardingEmailSummary | null {
  if (!isPlainRecord(data)) {
    return null;
  }
  const statusProp = readOwnEnvelopeProp(data, 'status');
  const localeProp = readOwnEnvelopeProp(data, 'locale');
  const sentAtProp = readOwnEnvelopeProp(data, 'sent_at');
  const updatedAtProp = readOwnEnvelopeProp(data, 'updated_at');
  if (!statusProp.ok || !localeProp.ok || !sentAtProp.ok || !updatedAtProp.ok) {
    return null;
  }
  const rawStatus = statusProp.value;
  if (
    typeof rawStatus !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(rawStatus) ||
    !VALID_ONBOARDING_STATUSES.has(rawStatus.trim())
  ) {
    return null;
  }
  const status = rawStatus.trim() as OnboardingEmailSummaryStatus;

  const rawLocale = localeProp.value;
  const trimmedLocale =
    typeof rawLocale === 'string' && !HAS_LONE_SURROGATE_RE.test(rawLocale)
      ? rawLocale.trim().toLowerCase()
      : '';
  const locale: OnboardingEmailLocale = VALID_ONBOARDING_LOCALES.has(
    trimmedLocale
  )
    ? (trimmedLocale as OnboardingEmailLocale)
    : 'vi';

  const sentAt = normalizeTimestamp(sentAtProp.value);
  const updatedAt = normalizeTimestamp(updatedAtProp.value);

  return {
    status,
    locale,
    sentAt,
    updatedAt,
  };
}

function parseSetPreferencesRpcRow(
  data: unknown,
  fallbackNowIso: string
): EmailPreferencesState | null {
  let row: unknown = data;
  if (safeIsArray(data)) {
    let len: number;
    try {
      len = data.length;
    } catch {
      return null;
    }
    if (len !== 1) {
      return null;
    }
    try {
      if (!Object.hasOwn(data, '0')) {
        return null;
      }
      row = data[0];
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(row)) {
    return null;
  }
  const optInProp = readOwnEnvelopeProp(row, 'marketing_opt_in');
  const unsubProp = readOwnEnvelopeProp(row, 'marketing_unsubscribed_at');
  const updatedProp = readOwnEnvelopeProp(row, 'updated_at');
  if (
    !optInProp.ok ||
    !unsubProp.ok ||
    !updatedProp.ok ||
    !optInProp.present ||
    typeof optInProp.value !== 'boolean'
  ) {
    return null;
  }
  const marketingOptIn = optInProp.value;
  let rawUnsubAt: string | null = null;
  if (unsubProp.present && unsubProp.value !== null) {
    const normalizedUnsub = normalizeTimestamp(unsubProp.value);
    if (normalizedUnsub === null) {
      return null;
    }
    rawUnsubAt = normalizedUnsub;
  }
  let rawUpdatedAt: string | null = null;
  if (updatedProp.present && updatedProp.value !== null) {
    const normalizedUpdated = normalizeTimestamp(updatedProp.value);
    if (normalizedUpdated === null) {
      return null;
    }
    rawUpdatedAt = normalizedUpdated;
  }
  const marketingUnsubscribedAt = marketingOptIn
    ? null
    : (rawUnsubAt ?? fallbackNowIso);
  const updatedAt = rawUpdatedAt ?? fallbackNowIso;

  return {
    marketingOptIn,
    marketingUnsubscribedAt,
    updatedAt,
  };
}

async function queryUserEmailPreferences(
  rateClient: EmailPreferencesRateClient,
  userId: string
): Promise<
  | { kind: 'ok'; preferences: EmailPreferencesState }
  | { kind: 'missing_schema'; code: string }
  | { kind: 'error'; code: string; httpStatus: 500 | 503 }
> {
  try {
    const res = await rateClient
      .from('user_email_preferences')
      .select('marketing_unsubscribed_at, updated_at')
      .eq('user_id', userId)
      .maybeSingle();
    if (!isPlainRecord(res)) {
      return {
        kind: 'error',
        code: 'PREFERENCES_MALFORMED_RESPONSE',
        httpStatus: 503,
      };
    }
    const statusProp = readOwnEnvelopeProp(res, 'status');
    const errorProp = readOwnEnvelopeProp(res, 'error');
    const dataProp = readOwnEnvelopeProp(res, 'data');
    if (
      !statusProp.ok ||
      !errorProp.ok ||
      !dataProp.ok ||
      (!dataProp.present && !errorProp.present)
    ) {
      return {
        kind: 'error',
        code: 'PREFERENCES_MALFORMED_RESPONSE',
        httpStatus: 503,
      };
    }
    const parsedStatus = parsePostgrestHttpStatus(
      statusProp.present ? statusProp.value : undefined
    );
    if (!parsedStatus.ok) {
      return {
        kind: 'error',
        code: 'PREFERENCES_INVALID_STATUS',
        httpStatus: 503,
      };
    }
    const resStatus = parsedStatus.status;
    const resError = errorProp.present ? errorProp.value : null;
    const hasError = resError !== null && resError !== undefined;
    if (hasError) {
      const malformedError = isMalformedErrorValue(resError);
      const codeRead = readDbErrorCode(resError);
      const code = codeRead.ok ? codeRead.code : '';
      if (
        !malformedError &&
        codeRead.ok &&
        isMissingSchemaError(code, resError, resStatus)
      ) {
        return { kind: 'missing_schema', code };
      }
      const errStatus = readErrorHttpStatus(resError);
      const isOutage =
        malformedError ||
        !codeRead.ok ||
        isExplicitNon2xxStatus(resStatus) ||
        isContradictory2xxErrorStatus(resStatus) ||
        !errStatus.ok ||
        isExplicitNon2xxStatus(errStatus.status) ||
        isContradictory2xxErrorStatus(errStatus.status);
      return {
        kind: 'error',
        code:
          code || (isOutage ? 'UPSTREAM_OUTAGE' : 'PREFERENCES_QUERY_ERROR'),
        httpStatus: isOutage ? 503 : 500,
      };
    }
    if (isExplicitNon2xxStatus(resStatus)) {
      return {
        kind: 'error',
        code: `HTTP_${resStatus}`,
        httpStatus: 503,
      };
    }
    if (!dataProp.present) {
      return {
        kind: 'error',
        code: 'PREFERENCES_MALFORMED_DATA',
        httpStatus: 503,
      };
    }
    const preferences = parsePreferencesRow(dataProp.value);
    if (!preferences) {
      return {
        kind: 'error',
        code: 'PREFERENCES_MALFORMED_DATA',
        httpStatus: 503,
      };
    }
    return {
      kind: 'ok',
      preferences,
    };
  } catch (err: unknown) {
    const malformedError = isMalformedErrorValue(err);
    const codeRead = readDbErrorCode(err);
    const code = codeRead.ok ? codeRead.code : '';
    if (!malformedError && codeRead.ok && isMissingSchemaError(code, err)) {
      return { kind: 'missing_schema', code };
    }
    const errStatus = readErrorHttpStatus(err);
    const isOutage =
      malformedError ||
      !codeRead.ok ||
      !errStatus.ok ||
      isExplicitNon2xxStatus(errStatus.status) ||
      isContradictory2xxErrorStatus(errStatus.status);
    return {
      kind: 'error',
      code: code || (isOutage ? 'UPSTREAM_OUTAGE' : 'PREFERENCES_QUERY_THREW'),
      httpStatus: isOutage ? 503 : 500,
    };
  }
}

async function queryOnboardingEmailSummary(
  rateClient: EmailPreferencesRateClient,
  userId: string
): Promise<
  | { kind: 'ok'; summary: OnboardingEmailSummary | null }
  | { kind: 'missing_schema'; code: string }
  | { kind: 'error'; code: string }
> {
  try {
    const res = await rateClient
      .from('user_onboarding_emails')
      .select('status, locale, sent_at, updated_at')
      .eq('user_id', userId)
      .maybeSingle();
    if (!isPlainRecord(res)) {
      return { kind: 'error', code: 'ONBOARDING_MALFORMED_RESPONSE' };
    }
    const statusProp = readOwnEnvelopeProp(res, 'status');
    const errorProp = readOwnEnvelopeProp(res, 'error');
    const dataProp = readOwnEnvelopeProp(res, 'data');
    if (
      !statusProp.ok ||
      !errorProp.ok ||
      !dataProp.ok ||
      (!dataProp.present && !errorProp.present)
    ) {
      return { kind: 'error', code: 'ONBOARDING_MALFORMED_RESPONSE' };
    }
    const parsedStatus = parsePostgrestHttpStatus(
      statusProp.present ? statusProp.value : undefined
    );
    if (!parsedStatus.ok) {
      return { kind: 'error', code: 'ONBOARDING_INVALID_STATUS' };
    }
    const resStatus = parsedStatus.status;
    const resError = errorProp.present ? errorProp.value : null;
    const hasError = resError !== null && resError !== undefined;
    if (hasError) {
      const malformedError = isMalformedErrorValue(resError);
      const codeRead = readDbErrorCode(resError);
      const code = codeRead.ok ? codeRead.code : '';
      if (
        !malformedError &&
        codeRead.ok &&
        isMissingSchemaError(code, resError, resStatus)
      ) {
        return { kind: 'missing_schema', code };
      }
      return { kind: 'error', code: code || 'ONBOARDING_QUERY_ERROR' };
    }
    if (isExplicitNon2xxStatus(resStatus)) {
      return { kind: 'error', code: `HTTP_${resStatus}` };
    }
    if (!dataProp.present) {
      return { kind: 'error', code: 'ONBOARDING_MALFORMED_DATA' };
    }
    if (dataProp.value === null) {
      return { kind: 'ok', summary: null };
    }
    const summary = parseOnboardingEmailRow(dataProp.value);
    if (!summary) {
      return { kind: 'error', code: 'ONBOARDING_MALFORMED_DATA' };
    }
    return {
      kind: 'ok',
      summary,
    };
  } catch (err: unknown) {
    const malformedError = isMalformedErrorValue(err);
    const codeRead = readDbErrorCode(err);
    const code = codeRead.ok ? codeRead.code : '';
    if (!malformedError && codeRead.ok && isMissingSchemaError(code, err)) {
      return { kind: 'missing_schema', code };
    }
    return { kind: 'error', code: code || 'ONBOARDING_QUERY_THREW' };
  }
}

async function queryActivePriceAlertsCount(
  rateClient: EmailPreferencesRateClient,
  userId: string
): Promise<number | null> {
  try {
    const res = await rateClient
      .from('price_alerts')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('is_active', true);
    if (!isPlainRecord(res)) {
      log.warn('Malformed active price alerts response for email preferences', {
        code: 'PRICE_ALERTS_MALFORMED_RESPONSE',
      });
      return null;
    }
    const statusProp = readOwnEnvelopeProp(res, 'status');
    const errorProp = readOwnEnvelopeProp(res, 'error');
    const countProp = readOwnEnvelopeProp(res, 'count');
    if (
      !statusProp.ok ||
      !errorProp.ok ||
      !countProp.ok ||
      (!countProp.present && !errorProp.present)
    ) {
      log.warn('Malformed active price alerts response for email preferences', {
        code: 'PRICE_ALERTS_MALFORMED_RESPONSE',
      });
      return null;
    }
    const parsedStatus = parsePostgrestHttpStatus(
      statusProp.present ? statusProp.value : undefined
    );
    if (!parsedStatus.ok) {
      log.warn('Invalid status for active price alerts count', {
        code: 'PRICE_ALERTS_INVALID_STATUS',
      });
      return null;
    }
    const resStatus = parsedStatus.status;
    const resError = errorProp.present ? errorProp.value : null;
    const hasError = resError !== null && resError !== undefined;
    const hasUnexpectedStatus = !isValidPostgrestHeadCountStatus(resStatus);
    if (hasError || hasUnexpectedStatus) {
      const code = normalizeDbErrorCode(resError);
      log.warn('Failed to count active price alerts for email preferences', {
        code:
          code ||
          (hasUnexpectedStatus && resStatus !== undefined
            ? `HTTP_${resStatus}`
            : 'PRICE_ALERTS_COUNT_ERROR'),
      });
      return null;
    }
    if (!countProp.present) {
      log.warn('Missing count in active price alerts response', {
        code: 'PRICE_ALERTS_MALFORMED_COUNT',
      });
      return null;
    }
    const rawCount = countProp.value;
    if (
      typeof rawCount !== 'number' ||
      Object.is(rawCount, -0) ||
      !Number.isSafeInteger(rawCount) ||
      rawCount < 0
    ) {
      log.warn('Malformed count in active price alerts response', {
        code: 'PRICE_ALERTS_MALFORMED_COUNT',
      });
      return null;
    }
    return rawCount;
  } catch (err: unknown) {
    const code = normalizeDbErrorCode(err);
    log.warn('Active price alerts count query threw', {
      code: code || 'PRICE_ALERTS_COUNT_THREW',
    });
    return null;
  }
}

function schemaNotReadyResponse(): NextResponse {
  return jsonPrivateNoStore(503, {
    ok: false,
    code: 'SCHEMA_NOT_READY',
    schemaReady: false,
    error:
      'Email preference updates are temporarily unavailable while cloud sync rolls out.',
  });
}

async function tryWebhookUnsubscribeFallback(
  userId: string,
  envSource: Record<string, string | undefined>,
  deps?: EmailPreferencesDeps
): Promise<NextResponse> {
  const secret = normalizeEmailUnsubscribeSecret(
    readEnvRaw(envSource, 'RATE_EMAIL_UNSUBSCRIBE_SECRET')
  );
  const rawWebhookUrl = readEnvString(
    envSource,
    'RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL'
  );
  const cleanUid = userId.trim().toLowerCase();

  if (
    !secret ||
    !rawWebhookUrl ||
    !isSafeUnsubscribeWebhookUrl(rawWebhookUrl) ||
    !UUID_RE.test(cleanUid)
  ) {
    return schemaNotReadyResponse();
  }

  // Enforce the shared account-level unsubscribe webhook egress budget across
  // both POST /email/unsubscribe and PATCH /email/preferences fallback calls
  // before pre-flight DNS resolution so rate-limited callers never trigger
  // outbound DNS lookups.
  const uidLimiter =
    deps?.webhookUidRateLimiter ?? emailUnsubscribeUidRateLimiter;
  const uidLimited = enforceRateLimit(
    uidLimiter,
    cleanUid,
    20,
    'Rate limit exceeded for email unsubscribe webhook updates.'
  );
  if (uidLimited) {
    return uidLimited;
  }

  const dnsValidated = await validatePublicWebhookUrl(
    rawWebhookUrl,
    deps?.dnsLookup ? { lookup: deps.dnsLookup } : undefined
  );
  if (!dnsValidated.ok) {
    log.warn(
      'Email preferences webhook fallback failed pre-flight DNS/IP check',
      {
        reason: dnsValidated.reason,
      }
    );
    return schemaNotReadyResponse();
  }

  const unsubscribedAt = deps?.nowIso
    ? deps.nowIso()
    : new Date().toISOString();
  let signed: ReturnType<typeof signEmailUnsubscribeWebhook>;
  try {
    signed = signEmailUnsubscribeWebhook(
      {
        uid: cleanUid,
        purpose: 'marketing',
        unsubscribedAt,
      },
      secret
    );
  } catch {
    return schemaNotReadyResponse();
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  let res: Response | undefined;
  try {
    res = await fetchImpl(dnsValidated.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rate-Unsubscribe-Signature': signed.signatureHeader,
      },
      body: signed.body,
      redirect: 'error',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (res === null || typeof res !== 'object') {
      log.error(
        'Email preferences webhook fallback returned malformed response'
      );
      return jsonPrivateNoStore(502, {
        ok: false,
        code: 'PERSIST_FAILED',
        schemaReady: false,
        error: 'Could not persist email preference update.',
      });
    }
    let ok: unknown;
    let status: unknown;
    try {
      ok = res.ok;
      status = res.status;
    } catch (err: unknown) {
      log.error(
        'Email preferences webhook fallback failed reading response status',
        {
          error: serializeError(err),
        }
      );
      return jsonPrivateNoStore(502, {
        ok: false,
        code: 'PERSIST_FAILED',
        schemaReady: false,
        error: 'Could not persist email preference update.',
      });
    }
    if (!isValidWebhookSuccessResponse(ok, status)) {
      log.error('Email preferences webhook fallback returned non-2xx', {
        status:
          typeof status === 'number' && Number.isFinite(status)
            ? status
            : undefined,
      });
      return jsonPrivateNoStore(502, {
        ok: false,
        code: 'PERSIST_FAILED',
        schemaReady: false,
        error: 'Could not persist email preference update.',
      });
    }
  } catch (err: unknown) {
    log.error('Email preferences webhook fallback request threw', {
      error: serializeError(err),
    });
    return jsonPrivateNoStore(502, {
      ok: false,
      code: 'PERSIST_FAILED',
      schemaReady: false,
      error: 'Could not persist email preference update.',
    });
  } finally {
    if (res !== undefined) {
      cancelUnreadResponseBody(res);
    }
  }

  return jsonPrivateNoStore(200, {
    ok: true,
    schemaReady: false,
    persistedVia: 'webhook',
    preferences: {
      marketingOptIn: false,
      marketingUnsubscribedAt: unsubscribedAt,
      updatedAt: unsubscribedAt,
    },
  });
}

/**
 * Authenticates `GET /api/v1/rate/email/preferences` for both Bearer API
 * clients and signed-in same-origin browsers.
 *
 * Same-origin browser `GET` fetches normally omit the `Origin` header, which
 * would cause `authenticateRateRequest`'s write-oriented `isSameOriginRequest`
 * check to reject with `403 CROSS_SITE`. For cookie-authenticated `GET`s we
 * verify `Sec-Fetch-Site` (allowing `same-origin` / `none` / absent) and any
 * present `Origin` header, then validate the extracted Supabase session JWT
 * via `authenticateRateRequest` so RLS and `auth.uid()` stay enforced.
 */
async function authenticateEmailPreferencesGet(
  request: Request,
  envSource: Record<string, string | undefined>,
  deps?: EmailPreferencesDeps
): Promise<AuthenticatedRateRequest | RejectedRateRequest> {
  const authenticate = deps?.authenticate ?? authenticateRateRequest;
  const bearer = readBearerToken(request);
  if (bearer) {
    return authenticate(
      request,
      'view email preferences',
      EMAIL_PREFERENCES_HEADERS
    );
  }

  const cookies = readSafeCookies(request);
  const hasAuthCookie = hasSupabaseAuthCookie(cookies);
  if (hasAuthCookie && !isAllowedSameOriginCookieGet(request, envSource)) {
    return {
      ok: false,
      response: jsonPrivateNoStore(403, {
        ok: false,
        code: 'CROSS_SITE',
        error: 'Cross-site request rejected.',
      }),
    };
  }

  const cookieToken = hasAuthCookie
    ? await readCookieAccessToken(cookies)
    : null;
  if (cookieToken) {
    const authRequest = new Request(
      'https://rate.vn/api/v1/rate/email/preferences',
      {
        headers: { authorization: `Bearer ${cookieToken}` },
      }
    );
    return authenticate(
      authRequest,
      'view email preferences',
      EMAIL_PREFERENCES_HEADERS
    );
  }

  if (deps?.authenticate) {
    const auth = await deps.authenticate(
      request,
      'view email preferences',
      EMAIL_PREFERENCES_HEADERS
    );
    if (auth.ok && !isAllowedSameOriginCookieGet(request, envSource)) {
      return {
        ok: false,
        response: jsonPrivateNoStore(403, {
          ok: false,
          code: 'CROSS_SITE',
          error: 'Cross-site request rejected.',
        }),
      };
    }
    return auth;
  }

  if (hasAuthCookie) {
    return {
      ok: false,
      response: jsonPrivateNoStore(401, {
        ok: false,
        code: 'AUTH_INVALID',
        error: 'Invalid or expired authentication token',
      }),
    };
  }

  return {
    ok: false,
    response: jsonPrivateNoStore(401, {
      ok: false,
      code: 'AUTH_REQUIRED',
      error: 'Authentication required to view email preferences',
    }),
  };
}

/**
 * Authenticated `GET /api/v1/rate/email/preferences` handler.
 * Reads the caller's Rate email preferences, onboarding email summary
 * (never selecting `claim_nonce` or `provider_message_id`), and active price
 * alert count with zero PII in responses or logs. Fails open with
 * `schemaReady: false` (and `preferences.marketingOptIn: null` when
 * `rate.user_email_preferences` is not yet deployed).
 */
export async function handleEmailPreferencesGet(
  request: Request,
  deps?: EmailPreferencesDeps
): Promise<NextResponse> {
  const envSource = deps?.env ?? process.env;
  const preAuthLimiter =
    deps?.preAuthIpRateLimiter ?? emailPreferencesPreAuthIpRateLimiter;
  const preAuthLimited = enforceRateLimit(
    preAuthLimiter,
    `get:${extractClientIpKeySafe(request)}`,
    120,
    'Rate limit exceeded for email preferences requests.'
  );
  if (preAuthLimited) {
    return preAuthLimited;
  }

  const auth = await authenticateEmailPreferencesGet(request, envSource, deps);
  if (!auth.ok) {
    return ensurePrivateNoStore(auth.response);
  }

  const limiter = deps?.getRateLimiter ?? emailPreferencesGetRateLimiter;
  const rateKey = buildUserIpRateLimitKey(request, auth.userId);
  const limited = enforceRateLimit(
    limiter,
    rateKey,
    60,
    'Rate limit exceeded for reading email preferences.'
  );
  if (limited) {
    return limited;
  }

  const rateClient = auth.rateClient as unknown as EmailPreferencesRateClient;
  const [prefsResult, onboardingResult, activePriceAlerts] = await Promise.all([
    queryUserEmailPreferences(rateClient, auth.userId),
    queryOnboardingEmailSummary(rateClient, auth.userId),
    queryActivePriceAlertsCount(rateClient, auth.userId),
  ]);

  if (prefsResult.kind === 'error') {
    log.warn('Failed to load user email preferences', {
      code: prefsResult.code,
    });
    return jsonPrivateNoStore(prefsResult.httpStatus, {
      ok: false,
      code: 'PREFERENCES_LOAD_FAILED',
      error: 'Failed to load email preferences.',
    });
  }

  if (onboardingResult.kind === 'error') {
    log.warn('Failed to load onboarding email summary', {
      code: onboardingResult.code,
    });
  }

  const missingSchema =
    prefsResult.kind === 'missing_schema' ||
    onboardingResult.kind === 'missing_schema';
  if (missingSchema) {
    log.warn('Email preferences schema unavailable (fail-open)', {
      prefsCode:
        prefsResult.kind === 'missing_schema' ? prefsResult.code : undefined,
      onboardingCode:
        onboardingResult.kind === 'missing_schema'
          ? onboardingResult.code
          : undefined,
    });
  }

  const preferences =
    prefsResult.kind === 'ok'
      ? prefsResult.preferences
      : { ...UNKNOWN_EMAIL_PREFERENCES };
  const onboardingEmail =
    onboardingResult.kind === 'ok' ? onboardingResult.summary : null;

  return jsonPrivateNoStore(200, {
    ok: true,
    schemaReady: !missingSchema,
    preferences,
    onboardingEmail,
    activePriceAlerts,
  });
}

/**
 * Authenticated `PATCH /api/v1/rate/email/preferences` handler.
 * Enforces strict same-origin / CSRF validation on cookie-authenticated
 * requests (allowing Bearer API requests), bounded prototype-safe JSON body
 * parsing (`{ marketingOptIn: boolean }`), RPC-first persistence via
 * `rate.set_email_preferences`, and signed webhook fallback for opt-out when
 * the RPC is not yet deployed.
 */
export async function handleEmailPreferencesPatch(
  request: Request,
  deps?: EmailPreferencesDeps
): Promise<NextResponse> {
  const envSource = deps?.env ?? process.env;
  const preAuthLimiter =
    deps?.preAuthIpRateLimiter ?? emailPreferencesPreAuthIpRateLimiter;
  const preAuthLimited = enforceRateLimit(
    preAuthLimiter,
    `patch:${extractClientIpKeySafe(request)}`,
    120,
    'Rate limit exceeded for email preferences requests.'
  );
  if (preAuthLimited) {
    return preAuthLimited;
  }

  const hasBearer = readBearerToken(request) !== '';

  // Reject cross-site cookie requests before hitting Supabase auth.
  if (
    !hasBearer &&
    hasCookieHeader(request) &&
    !isTrustedSameOriginPatch(request, envSource)
  ) {
    return jsonPrivateNoStore(403, {
      ok: false,
      code: 'CROSS_SITE',
      error: 'Cross-site request rejected.',
    });
  }

  const authenticate = deps?.authenticate ?? authenticateRateRequest;
  const auth = await authenticate(
    request,
    'update email preferences',
    EMAIL_PREFERENCES_HEADERS
  );
  if (!auth.ok) {
    return ensurePrivateNoStore(auth.response);
  }

  // Enforce strict same-origin / Sec-Fetch-Site validation for every
  // non-Bearer (cookie-authenticated) PATCH request.
  if (!hasBearer && !isTrustedSameOriginPatch(request, envSource)) {
    return jsonPrivateNoStore(403, {
      ok: false,
      code: 'CROSS_SITE',
      error: 'Cross-site request rejected.',
    });
  }

  const limiter = deps?.patchRateLimiter ?? emailPreferencesPatchRateLimiter;
  const rateKey = buildUserIpRateLimitKey(request, auth.userId);
  const limited = enforceRateLimit(
    limiter,
    rateKey,
    20,
    'Rate limit exceeded for updating email preferences.'
  );
  if (limited) {
    return limited;
  }

  const parsedBody = await parsePatchPreferencesBody(request);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const { marketingOptIn } = parsedBody;

  const rateClient = auth.rateClient as unknown as EmailPreferencesRateClient;
  let rpcRes: EmailPreferencesQueryResult<
    SetEmailPreferencesRpcRow | SetEmailPreferencesRpcRow[]
  >;
  try {
    rpcRes = await rateClient.rpc('set_email_preferences', {
      p_marketing_opt_in: marketingOptIn,
    });
  } catch (err: unknown) {
    const malformedError = isMalformedErrorValue(err);
    const codeRead = readDbErrorCode(err);
    const code = codeRead.ok ? codeRead.code : '';
    if (!malformedError && codeRead.ok && isMissingSchemaError(code, err)) {
      log.warn('set_email_preferences RPC unavailable (threw)', { code });
      if (marketingOptIn === false) {
        return tryWebhookUnsubscribeFallback(auth.userId, envSource, deps);
      }
      return schemaNotReadyResponse();
    }
    const errStatus = readErrorHttpStatus(err);
    const isOutage =
      malformedError ||
      !codeRead.ok ||
      !errStatus.ok ||
      isExplicitNon2xxStatus(errStatus.status) ||
      isContradictory2xxErrorStatus(errStatus.status);
    log.warn('set_email_preferences RPC threw', {
      code: code || (isOutage ? 'UPSTREAM_OUTAGE' : 'RPC_THREW'),
    });
    return jsonPrivateNoStore(isOutage ? 503 : 500, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  if (!isPlainRecord(rpcRes)) {
    log.warn('set_email_preferences RPC returned malformed response', {
      code: 'RPC_MALFORMED_RESPONSE',
    });
    return jsonPrivateNoStore(503, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  const rpcStatusProp = readOwnEnvelopeProp(rpcRes, 'status');
  const rpcErrorProp = readOwnEnvelopeProp(rpcRes, 'error');
  const rpcDataProp = readOwnEnvelopeProp(rpcRes, 'data');
  if (
    !rpcStatusProp.ok ||
    !rpcErrorProp.ok ||
    !rpcDataProp.ok ||
    (!rpcDataProp.present && !rpcErrorProp.present)
  ) {
    log.warn('set_email_preferences RPC returned malformed response', {
      code: 'RPC_MALFORMED_RESPONSE',
    });
    return jsonPrivateNoStore(503, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  const parsedRpcStatus = parsePostgrestHttpStatus(
    rpcStatusProp.present ? rpcStatusProp.value : undefined
  );
  if (!parsedRpcStatus.ok) {
    log.warn('set_email_preferences RPC returned invalid status', {
      code: 'RPC_INVALID_STATUS',
    });
    return jsonPrivateNoStore(503, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  const rpcStatus = parsedRpcStatus.status;
  const rpcError = rpcErrorProp.present ? rpcErrorProp.value : null;
  const hasRpcError = rpcError !== null && rpcError !== undefined;
  if (hasRpcError) {
    const malformedError = isMalformedErrorValue(rpcError);
    const codeRead = readDbErrorCode(rpcError);
    const code = codeRead.ok ? codeRead.code : '';
    if (
      !malformedError &&
      codeRead.ok &&
      isMissingSchemaError(code, rpcError, rpcStatus)
    ) {
      log.warn('set_email_preferences RPC unavailable', { code });
      if (marketingOptIn === false) {
        return tryWebhookUnsubscribeFallback(auth.userId, envSource, deps);
      }
      return schemaNotReadyResponse();
    }
    const errStatus = readErrorHttpStatus(rpcError);
    if (
      !malformedError &&
      codeRead.ok &&
      code === '42501' &&
      isForbiddenAllowedStatus(rpcStatus) &&
      errStatus.ok &&
      isForbiddenAllowedStatus(errStatus.status)
    ) {
      log.warn('set_email_preferences RPC permission denied', { code });
      return jsonPrivateNoStore(403, {
        ok: false,
        code: 'FORBIDDEN',
        error: 'Not authorized to update email preferences.',
      });
    }
    const isOutage =
      malformedError ||
      !codeRead.ok ||
      isExplicitNon2xxStatus(rpcStatus) ||
      isContradictory2xxErrorStatus(rpcStatus) ||
      !errStatus.ok ||
      isExplicitNon2xxStatus(errStatus.status) ||
      isContradictory2xxErrorStatus(errStatus.status);
    log.warn('set_email_preferences RPC returned error', {
      code: code || (isOutage ? 'UPSTREAM_OUTAGE' : 'RPC_ERROR'),
      ...(rpcStatus !== undefined ? { status: rpcStatus } : {}),
    });
    return jsonPrivateNoStore(isOutage ? 503 : 500, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  if (isExplicitNon2xxStatus(rpcStatus)) {
    log.warn('set_email_preferences RPC returned error-less non-2xx status', {
      status: rpcStatus,
    });
    return jsonPrivateNoStore(503, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  if (!rpcDataProp.present) {
    log.warn('set_email_preferences RPC omitted data property', {
      code: 'RPC_MALFORMED_DATA',
    });
    return jsonPrivateNoStore(503, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  const fallbackNowIso = deps?.nowIso
    ? deps.nowIso()
    : new Date().toISOString();
  const preferences = parseSetPreferencesRpcRow(
    rpcDataProp.value,
    fallbackNowIso
  );
  if (!preferences) {
    log.warn('set_email_preferences RPC returned empty or malformed data', {
      code: 'RPC_MALFORMED_DATA',
    });
    return jsonPrivateNoStore(503, {
      ok: false,
      code: 'PREFERENCES_UPDATE_FAILED',
      error: 'Failed to update email preferences.',
    });
  }

  return jsonPrivateNoStore(200, {
    ok: true,
    schemaReady: true,
    persistedVia: 'rpc',
    preferences,
  });
}
