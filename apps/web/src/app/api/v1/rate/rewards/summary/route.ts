import { NextRequest, NextResponse } from 'next/server';
import { parseCookieHeader } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@repo/shared-data';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import {
  readBearerToken,
  readCookieAccessToken,
} from '@/server/rate/request-auth';
import {
  getRewardsHubSummary,
  type RewardsSchemaReader,
} from '@/server/rate/rewards-hub';
import {
  hasSupabaseAuthCookie,
  type CookieRecord,
} from '@/lib/supabase/cookies';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const MAX_AUTH_HEADER_LENGTH = 8_192;
const MAX_BEARER_TOKEN_LENGTH = 4_096;
const MAX_COOKIE_HEADER_LENGTH = 65_536;
const MAX_COOKIE_RECORDS = 256;
const MAX_ENV_VALUE_LENGTH = 4_096;
const MAX_SUPABASE_URL_LENGTH = 2_048;

const REWARDS_SUMMARY_MAX_REQUESTS = 60;
const REWARDS_SUMMARY_WINDOW_SECONDS = 60;
const REWARDS_SUMMARY_RATE_LIMIT_POLICY = `${REWARDS_SUMMARY_MAX_REQUESTS};w=${REWARDS_SUMMARY_WINDOW_SECONDS}`;
const REWARDS_SUMMARY_429_EXPOSE_HEADERS =
  'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy';

const rewardsSummaryRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: REWARDS_SUMMARY_WINDOW_SECONDS * 1000,
  maxRequests: REWARDS_SUMMARY_MAX_REQUESTS,
});

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function isUnsafeKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const lower = name.toLowerCase();
  const existingKeys = Object.keys(headers);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const existingKey = existingKeys[i]!;
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete headers[existingKey];
    }
  }
  setOwnProperty(headers, name, value);
}

function copySanitizedHeadersInto(
  target: Record<string, string>,
  source: unknown
): void {
  if (source === null || typeof source !== 'object' || safeIsArray(source)) {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (isUnsafeKey(key) || !HTTP_HEADER_NAME_RE.test(key)) continue;
    let val: unknown;
    try {
      if (!Object.hasOwn(source, key)) continue;
      val = (source as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (
      typeof val === 'string' &&
      !HAS_CONTROL_CHAR_RE.test(val) &&
      !HAS_LONE_SURROGATE_RE.test(val)
    ) {
      setHeaderCaseInsensitive(target, key, val);
    }
  }
}

function buildNullProtoHeaders(
  base: Record<string, string>,
  extra?: Record<string, string>
): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  copySanitizedHeadersInto(headers, base);
  if (extra) {
    copySanitizedHeadersInto(headers, extra);
  }
  return headers;
}

function buildNullProtoErrorBody(
  error: string,
  code: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function applyPrivateSecurityHeaders(
  headers: Record<string, string>,
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    rateLimitCheck ? rateLimitCheck.limit : REWARDS_SUMMARY_MAX_REQUESTS,
    REWARDS_SUMMARY_WINDOW_SECONDS
  );
  copySanitizedHeadersInto(headers, policyHeaders);
  if (rateLimitCheck) {
    copySanitizedHeadersInto(headers, buildRateLimitHeaders(rateLimitCheck));
  }
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Policy',
    Object.hasOwn(policyHeaders, 'RateLimit-Policy') &&
      typeof policyHeaders['RateLimit-Policy'] === 'string'
      ? policyHeaders['RateLimit-Policy']
      : REWARDS_SUMMARY_RATE_LIMIT_POLICY
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'private, no-store');
  setHeaderCaseInsensitive(headers, 'Vary', 'Cookie, Authorization');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  return headers;
}

function buildRewardsGetHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  const headers = buildNullProtoHeaders(PUBLIC_API_CORS_HEADERS);
  return applyPrivateSecurityHeaders(headers, rateLimitCheck);
}

function buildRewardsErrorResponse(
  status: number,
  message: string,
  code: string,
  rateLimitCheck: RateLimitCheckResult | null
): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody(message, code),
    buildNullProtoResponseInit(status, buildRewardsGetHeaders(rateLimitCheck))
  );
}

function buildRewardsRateLimitResponse(
  rateLimitCheck: RateLimitCheckResult
): NextResponse {
  const effectiveResetSeconds =
    typeof rateLimitCheck.resetSeconds === 'number' &&
    Number.isFinite(rateLimitCheck.resetSeconds) &&
    rateLimitCheck.resetSeconds >= 1
      ? Math.min(86_400, Math.ceil(rateLimitCheck.resetSeconds))
      : REWARDS_SUMMARY_WINDOW_SECONDS;
  const effectiveLimit =
    typeof rateLimitCheck.limit === 'number' &&
    Number.isFinite(rateLimitCheck.limit) &&
    rateLimitCheck.limit >= 1
      ? Math.min(100_000, Math.floor(rateLimitCheck.limit))
      : REWARDS_SUMMARY_MAX_REQUESTS;
  const rlHeaders = buildRateLimitHeaders({
    limit: effectiveLimit,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });
  const policyHeaders = buildPublicPolicyRateLimitHeaders(
    effectiveLimit,
    REWARDS_SUMMARY_WINDOW_SECONDS
  );

  const headers = buildNullProtoHeaders(PUBLIC_API_CORS_HEADERS);
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Limit',
    rlHeaders['RateLimit-Limit'] ?? String(effectiveLimit)
  );
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Remaining',
    rlHeaders['RateLimit-Remaining'] ?? '0'
  );
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Reset',
    rlHeaders['RateLimit-Reset'] ?? String(effectiveResetSeconds)
  );
  setHeaderCaseInsensitive(
    headers,
    'RateLimit-Policy',
    Object.hasOwn(policyHeaders, 'RateLimit-Policy') &&
      typeof policyHeaders['RateLimit-Policy'] === 'string'
      ? policyHeaders['RateLimit-Policy']
      : REWARDS_SUMMARY_RATE_LIMIT_POLICY
  );
  setHeaderCaseInsensitive(
    headers,
    'Retry-After',
    String(effectiveResetSeconds)
  );
  setHeaderCaseInsensitive(
    headers,
    'Access-Control-Expose-Headers',
    REWARDS_SUMMARY_429_EXPOSE_HEADERS
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'private, no-store');
  setHeaderCaseInsensitive(headers, 'Vary', 'Cookie, Authorization');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');

  return NextResponse.json(
    buildNullProtoErrorBody(
      'Rate limit exceeded. Maximum 60 requests per minute.',
      'RATE_LIMIT_EXCEEDED'
    ),
    buildNullProtoResponseInit(429, headers)
  );
}

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function parseBoundedUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  if (!isRelative && !HTTP_ORIGIN_PREFIX_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  return parsed;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      if (!rawKey || isUnsafeKey(rawKey)) continue;
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

function safeValidateRequestUrl(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  let hasNextUrl = false;
  try {
    Object.getPrototypeOf(request);
    hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
  } catch {
    return { kind: 'invalid_url' };
  }

  let nextUrlParams: URLSearchParams | null = null;
  let validatedHref: string | null = null;
  if (hasNextUrl) {
    let nextUrl: unknown;
    try {
      nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    } catch {
      return { kind: 'invalid_url' };
    }
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return { kind: 'invalid_url' };
      }
      try {
        Object.getPrototypeOf(nextUrl);
      } catch {
        return { kind: 'invalid_url' };
      }
      let parsedHrefParams: URLSearchParams | null = null;
      try {
        if (hasNonObjectProtoProp(nextUrl, 'href')) {
          const href = (nextUrl as { href?: unknown }).href;
          if (href !== undefined) {
            if (typeof href !== 'string') {
              return { kind: 'invalid_url' };
            }
            const parsedHref = parseBoundedUrl(href);
            if (parsedHref === null) {
              return { kind: 'invalid_url' };
            }
            const copiedHref = copyBoundedSearchParams(parsedHref.searchParams);
            if (copiedHref.kind !== 'ok') {
              return { kind: 'invalid_url' };
            }
            validatedHref = href;
            parsedHrefParams = copiedHref.params;
          }
        }
      } catch {
        // Continue to searchParams or request.url fallback if nextUrl.href throws.
      }
      try {
        if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
          const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
          if (rawSp !== undefined) {
            const copied = copyBoundedSearchParams(rawSp);
            if (copied.kind === 'invalid_url') {
              return copied;
            }
            if (copied.kind === 'ok') {
              nextUrlParams = copied.params;
            }
          }
        }
      } catch {
        // Fall back to parsedHrefParams or request.url below.
      }
      if (nextUrlParams === null && parsedHrefParams !== null) {
        nextUrlParams = parsedHrefParams;
      }
    }
  }

  let hasUrl = false;
  try {
    hasUrl = hasNonObjectProtoProp(request, 'url');
  } catch {
    return { kind: 'invalid_url' };
  }

  if (hasUrl) {
    let rawUrl: unknown;
    try {
      rawUrl = (request as { url?: unknown }).url;
    } catch {
      return nextUrlParams !== null
        ? { kind: 'ok', params: nextUrlParams }
        : { kind: 'invalid_url' };
    }
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (validatedHref !== null && rawUrl === validatedHref) {
        return {
          kind: 'ok',
          params: nextUrlParams ?? new URLSearchParams(),
        };
      }
      const parsed = parseBoundedUrl(rawUrl);
      if (!parsed) {
        return { kind: 'invalid_url' };
      }
      const copied = copyBoundedSearchParams(parsed.searchParams);
      if (copied.kind !== 'ok') {
        return { kind: 'invalid_url' };
      }
      return nextUrlParams !== null
        ? { kind: 'ok', params: nextUrlParams }
        : copied;
    }
  }

  if (nextUrlParams !== null) {
    return { kind: 'ok', params: nextUrlParams };
  }

  return { kind: 'invalid_url' };
}

function safeRequestHeaders(request: NextRequest | Request): Headers {
  try {
    if (
      request === null ||
      request === undefined ||
      typeof request !== 'object' ||
      safeIsArray(request)
    ) {
      return new Headers();
    }
    if (!hasNonObjectProtoProp(request, 'headers')) {
      return new Headers();
    }
    const headers = (request as { headers?: unknown }).headers;
    if (
      headers !== null &&
      typeof headers === 'object' &&
      !safeIsArray(headers) &&
      hasNonObjectProtoProp(headers, 'get') &&
      typeof (headers as { get?: unknown }).get === 'function'
    ) {
      return headers as Headers;
    }
  } catch {
    // Fall back to empty headers when request.headers is revoked or throws.
  }
  return new Headers();
}

function safeReadHeader(headers: Headers, name: string): string | null {
  try {
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function safeReadOwnProp(
  target: unknown,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!isPlainRecord(target) || isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(target, key);
    return {
      ok: true,
      present,
      value: present ? target[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function safeReadEnv(key: string): string {
  if (typeof process !== 'object' || process === null) return '';
  let env: unknown;
  try {
    env = process.env;
  } catch {
    return '';
  }
  if (env === null || typeof env !== 'object') return '';
  let raw: unknown;
  try {
    if (!Object.prototype.hasOwnProperty.call(env, key)) return '';
    raw = (env as Record<string, unknown>)[key];
  } catch {
    return '';
  }
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_ENV_VALUE_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return '';
  }
  return raw.trim();
}

function isValidSupabaseUrl(rawUrl: string): boolean {
  if (
    !rawUrl ||
    rawUrl.length > MAX_SUPABASE_URL_LENGTH ||
    /[\s\p{Cc}]/u.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function isValidAnonKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= MAX_ENV_VALUE_LENGTH &&
    !/[\s\p{Cc}]/u.test(key) &&
    !HAS_LONE_SURROGATE_RE.test(key)
  );
}

function isValidAccessToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= MAX_BEARER_TOKEN_LENGTH &&
    !/[\s\p{Cc}]/u.test(token) &&
    !HAS_LONE_SURROGATE_RE.test(token) &&
    !/^(?:null|undefined|nan|true|false|0+)$/i.test(token)
  );
}

function parseBoundedCookies(rawCookie: string): CookieRecord[] {
  if (
    rawCookie.length === 0 ||
    rawCookie.length > MAX_COOKIE_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawCookie) ||
    HAS_LONE_SURROGATE_RE.test(rawCookie)
  ) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = parseCookieHeader(rawCookie);
  } catch {
    return [];
  }
  const cookies: CookieRecord[] = [];
  forEachOwnArrayEntry(parsed, MAX_COOKIE_RECORDS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const nameProp = safeReadOwnProp(entry, 'name');
    const valueProp = safeReadOwnProp(entry, 'value');
    if (
      !nameProp.ok ||
      !nameProp.present ||
      typeof nameProp.value !== 'string' ||
      !valueProp.ok ||
      !valueProp.present ||
      typeof valueProp.value !== 'string'
    ) {
      return;
    }
    const name = nameProp.value;
    const value = valueProp.value;
    if (
      name.length === 0 ||
      HAS_CONTROL_CHAR_RE.test(name) ||
      HAS_LONE_SURROGATE_RE.test(name) ||
      HAS_CONTROL_CHAR_RE.test(value) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return;
    }
    const record = Object.create(null) as CookieRecord;
    setOwnProperty(record, 'name', name);
    setOwnProperty(record, 'value', value);
    appendItem(cookies, record);
  });
  return cookies;
}

function extractVerifiedAuthUserId(rawAuthRes: unknown): string | null {
  if (!isPlainRecord(rawAuthRes)) {
    return null;
  }
  const errorProp = safeReadOwnProp(rawAuthRes, 'error');
  const dataProp = safeReadOwnProp(rawAuthRes, 'data');
  if (!errorProp.ok || !dataProp.ok) {
    return null;
  }
  if (
    errorProp.present &&
    errorProp.value !== null &&
    errorProp.value !== undefined
  ) {
    return null;
  }
  if (!dataProp.present || !isPlainRecord(dataProp.value)) {
    return null;
  }
  const userProp = safeReadOwnProp(dataProp.value, 'user');
  if (!userProp.ok || !userProp.present || !isPlainRecord(userProp.value)) {
    return null;
  }
  const idProp = safeReadOwnProp(userProp.value, 'id');
  if (!idProp.ok || !idProp.present || typeof idProp.value !== 'string') {
    return null;
  }
  return UUID_RE.test(idProp.value) ? idProp.value : null;
}

interface OptionalAuthResult {
  readonly userId: string | null;
  readonly rateClient: RewardsSchemaReader | null;
  readonly hadAuthAttempt: boolean;
}

async function resolveOptionalAuth(
  headers: Headers
): Promise<OptionalAuthResult> {
  const rawAuthHeader = safeReadHeader(headers, 'authorization');
  let bearer = '';
  if (
    rawAuthHeader !== null &&
    rawAuthHeader.length > 0 &&
    rawAuthHeader.length <= MAX_AUTH_HEADER_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(rawAuthHeader) &&
    !HAS_LONE_SURROGATE_RE.test(rawAuthHeader)
  ) {
    const authHeaders = Object.create(null) as {
      get: (name: string) => string | null;
    };
    setOwnProperty(authHeaders, 'get', (name: string) =>
      typeof name === 'string' && name.toLowerCase() === 'authorization'
        ? rawAuthHeader
        : null
    );
    const headerReq = Object.create(null) as { headers: typeof authHeaders };
    setOwnProperty(headerReq, 'headers', authHeaders);
    const parsedBearer = readBearerToken(headerReq as unknown as Request);
    if (isValidAccessToken(parsedBearer)) {
      bearer = parsedBearer;
    }
  }

  const rawCookie = safeReadHeader(headers, 'cookie') ?? '';
  const cookies = parseBoundedCookies(rawCookie);
  const hasCookie = hasSupabaseAuthCookie(cookies);
  const hadAuthAttempt = Boolean(bearer || hasCookie);

  if (!hadAuthAttempt) {
    return { userId: null, rateClient: null, hadAuthAttempt: false };
  }

  const supabaseUrl =
    safeReadEnv('NEXT_PUBLIC_SUPABASE_URL') || safeReadEnv('SUPABASE_URL');
  const anonKey =
    safeReadEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY') ||
    safeReadEnv('SUPABASE_ANON_KEY');

  if (!isValidSupabaseUrl(supabaseUrl) || !isValidAnonKey(anonKey)) {
    return { userId: null, rateClient: null, hadAuthAttempt: true };
  }

  let candidateToken = bearer;
  if (!candidateToken) {
    try {
      const cookieToken = await readCookieAccessToken(cookies);
      if (typeof cookieToken === 'string') {
        candidateToken = cookieToken;
      }
    } catch {
      candidateToken = '';
    }
  }
  if (!isValidAccessToken(candidateToken)) {
    return { userId: null, rateClient: null, hadAuthAttempt: true };
  }

  try {
    const client = createClient<Database>(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${candidateToken}` } },
    });
    const rawAuthRes: unknown = await client.auth.getUser(candidateToken);
    const userId = extractVerifiedAuthUserId(rawAuthRes);
    if (!userId) {
      return { userId: null, rateClient: null, hadAuthAttempt: true };
    }
    const rateClient = client.schema('rate');
    if (
      !rateClient ||
      typeof rateClient !== 'object' ||
      safeIsArray(rateClient)
    ) {
      return { userId: null, rateClient: null, hadAuthAttempt: true };
    }
    // Probe prototype to reject revoked Proxy schema clients before passing them downstream.
    Object.getPrototypeOf(rateClient);
    return {
      userId,
      rateClient: rateClient as unknown as RewardsSchemaReader,
      hadAuthAttempt: true,
    };
  } catch {
    return { userId: null, rateClient: null, hadAuthAttempt: true };
  }
}

export async function OPTIONS() {
  const headers = buildNullProtoHeaders(
    PUBLIC_API_CORS_HEADERS,
    buildPublicPolicyRateLimitHeaders(
      REWARDS_SUMMARY_MAX_REQUESTS,
      REWARDS_SUMMARY_WINDOW_SECONDS
    )
  );
  setHeaderCaseInsensitive(headers, 'Cache-Control', 'no-store');
  setHeaderCaseInsensitive(headers, 'X-Content-Type-Options', 'nosniff');
  setHeaderCaseInsensitive(headers, 'Vary', 'Origin');

  const response = new NextResponse(
    null,
    buildNullProtoResponseInit(204, headers)
  );
  try {
    const existing = response.headers.get('X-Content-Type-Options');
    if (
      typeof existing !== 'string' ||
      existing.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Preserve 204 preflight response if header mutation fails.
  }
  return response;
}

export async function GET(request: NextRequest | Request) {
  const urlValidation = safeValidateRequestUrl(request);
  if (urlValidation.kind === 'invalid_url') {
    return buildRewardsErrorResponse(
      400,
      'Invalid request query',
      'INVALID_QUERY',
      null
    );
  }

  const headers = safeRequestHeaders(request);
  const rateLimitCheck = rewardsSummaryRateLimiter.check(
    extractClientRateLimitKey(headers)
  );
  if (!rateLimitCheck.allowed) {
    return buildRewardsRateLimitResponse(rateLimitCheck);
  }

  try {
    const auth = await resolveOptionalAuth(headers);
    const summary = await getRewardsHubSummary({
      userId: auth.userId,
      rateClient: auth.rateClient,
    });

    return NextResponse.json(
      summary,
      buildNullProtoResponseInit(200, buildRewardsGetHeaders(rateLimitCheck))
    );
  } catch {
    try {
      const fallback = await getRewardsHubSummary({
        userId: null,
        rateClient: null,
        publicClient: null,
      });
      return NextResponse.json(
        fallback,
        buildNullProtoResponseInit(200, buildRewardsGetHeaders(rateLimitCheck))
      );
    } catch {
      return buildRewardsErrorResponse(
        503,
        'Rewards summary is temporarily unavailable',
        'SERVICE_UNAVAILABLE',
        rateLimitCheck
      );
    }
  }
}
