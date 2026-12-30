import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { PUBLIC_API_CORS_HEADERS } from '@/server/rate/api-handler';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import { handleChainBranchesGet } from '@/server/rate/chain-branches-api';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from '@/lib/client-guards';

const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_SLUG_INPUT_LENGTH = 512;
const MAX_LOCALE_PARAM_LENGTH = 64;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const UNSAFE_CHAIN_SLUGS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'null',
  'undefined',
  'nan',
  'none',
]);
const SAFE_CHAIN_PATH_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const NEGATIVE_ZERO_TEXT_RE = /^-0(?:\.0+)?$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;

const ALLOWED_QUERY_KEYS: readonly string[] = [
  'locale',
  'province',
  'district',
  'sort',
  'limit',
  'offset',
];

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function safeIsRateDataUnavailableError(error: unknown): boolean {
  try {
    return isRateDataUnavailableError(error) === true;
  } catch {
    return false;
  }
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  if (code !== undefined) {
    setOwnProperty(body, 'code', code);
  }
  return body;
}

function safeIsRequestInstance(value: unknown): value is Request {
  try {
    return value instanceof Request;
  } catch {
    return false;
  }
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  try {
    let cur: object | null = obj;
    while (cur !== null && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) {
        return true;
      }
      cur = Object.getPrototypeOf(cur);
    }
    return false;
  } catch {
    return false;
  }
}

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (isUnsafeKey(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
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

function copyBoundedSearchParams(rawParams: unknown): URLSearchParams | null {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return null;
  }
  if (!hasNonObjectProtoProp(rawParams, 'entries')) {
    return null;
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return null;
  }
  if (typeof entriesFn !== 'function') {
    return null;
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
      return null;
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return null;
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return null;
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return null;
      }
      if (
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return null;
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return null;
      }
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return null;
  }
  return clean;
}

function parseValidatedRequestUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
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
  if (copyBoundedSearchParams(parsed.searchParams) === null) {
    return null;
  }
  return parsed;
}

function extractValidatedRequestUrl(request: unknown): URL | null {
  const isRequestObj = safeIsRequestInstance(request);
  if (!isRequestObj && !isPlainRecord(request)) {
    return null;
  }
  const reqObj = request as object;

  let parsedFromNextUrl: URL | null = null;
  let copiedNextUrlParams: URLSearchParams | null = null;
  let validatedNextUrlHref: string | null = null;
  if (hasNonObjectProtoProp(reqObj, 'nextUrl')) {
    let nextUrl: unknown;
    try {
      nextUrl = (reqObj as { nextUrl?: unknown }).nextUrl;
    } catch {
      return null;
    }
    if (nextUrl !== undefined) {
      if (
        nextUrl === null ||
        typeof nextUrl !== 'object' ||
        safeIsArray(nextUrl)
      ) {
        return null;
      }
      if (hasNonObjectProtoProp(nextUrl, 'href')) {
        let href: unknown;
        try {
          href = (nextUrl as { href?: unknown }).href;
        } catch {
          return null;
        }
        if (href !== undefined) {
          if (typeof href !== 'string') return null;
          const parsedHref = parseValidatedRequestUrl(href);
          if (!parsedHref) return null;
          validatedNextUrlHref = href;
          parsedFromNextUrl = parsedHref;
        }
      }
      if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
        let rawSp: unknown;
        try {
          rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
        } catch {
          return null;
        }
        if (rawSp !== undefined) {
          const copied = copyBoundedSearchParams(rawSp);
          if (copied === null) {
            return null;
          }
          copiedNextUrlParams = copied;
        }
      }
    }
  }

  let parsedFromUrl: URL | null = null;
  if (hasNonObjectProtoProp(reqObj, 'url')) {
    let rawUrl: unknown;
    try {
      rawUrl = (reqObj as { url?: unknown }).url;
    } catch {
      return null;
    }
    if (rawUrl !== undefined) {
      if (typeof rawUrl !== 'string') return null;
      if (validatedNextUrlHref !== null && rawUrl === validatedNextUrlHref) {
        parsedFromUrl = parsedFromNextUrl;
      } else {
        const parsed = parseValidatedRequestUrl(rawUrl);
        if (!parsed) return null;
        parsedFromUrl = parsed;
      }
    }
  }

  const baseUrl = parsedFromNextUrl ?? parsedFromUrl;
  if (!baseUrl) {
    return null;
  }
  if (copiedNextUrlParams !== null) {
    const resolved = new URL(`${baseUrl.origin}${baseUrl.pathname}`);
    for (const [k, v] of URLSearchParams.prototype.entries.call(
      copiedNextUrlParams
    )) {
      URLSearchParams.prototype.append.call(resolved.searchParams, k, v);
    }
    return resolved;
  }
  return baseUrl;
}

async function safeResolveChainSlug(context: unknown): Promise<string | null> {
  if (!isPlainRecord(context)) return null;
  const rawParams = safeGetOwn(context, 'params');
  if (rawParams === null || rawParams === undefined) return null;
  let resolvedParams: unknown;
  try {
    resolvedParams = await Promise.resolve(rawParams);
  } catch {
    return null;
  }
  if (!isPlainRecord(resolvedParams)) return null;
  const rawSlug = safeGetOwn(resolvedParams, 'slug');
  if (typeof rawSlug !== 'string' || rawSlug.length > MAX_SLUG_INPUT_LENGTH) {
    return null;
  }
  const cleaned = sanitizeLoneSurrogates(rawSlug)
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
  if (
    !cleaned ||
    cleaned.length > 120 ||
    !SAFE_CHAIN_PATH_SLUG_RE.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.') ||
    UNSAFE_CHAIN_SLUGS.has(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function sanitizeChainBranchesUrl(parsed: URL): URL {
  const cleanUrl = new URL(`${parsed.origin}${parsed.pathname}`);
  for (let i = 0; i < ALLOWED_QUERY_KEYS.length; i += 1) {
    const key = ALLOWED_QUERY_KEYS[i];
    if (!key) continue;
    const rawVal = URLSearchParams.prototype.get.call(parsed.searchParams, key);
    if (rawVal === null) continue;
    let sanitized = sanitizeLoneSurrogates(rawVal);
    if (key === 'locale') {
      sanitized = sliceUtf16Safe(sanitized, MAX_LOCALE_PARAM_LENGTH);
    } else if (key === 'limit' || key === 'offset') {
      const trimmed = sanitized.replace(CONTROL_CHAR_RE, '').trim();
      if (NEGATIVE_ZERO_TEXT_RE.test(trimmed)) {
        sanitized = '0';
      } else if (RADIX_PREFIX_RE.test(trimmed)) {
        // Keep non-decimal radix intact so downstream validator returns 400.
        sanitized = trimmed;
      }
    }
    URLSearchParams.prototype.set.call(cleanUrl.searchParams, key, sanitized);
  }
  return cleanUrl;
}

type RouteContext = {
  params: Promise<{ slug: string }>;
};

export async function OPTIONS() {
  const response = new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_NOSNIFF_HEADERS,
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
  });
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

/**
 * GET /api/v1/rate/chains/[slug]/branches?province=&district=&sort=&limit=&offset=
 * Returns paginated, province/district-filterable published Place branches for a Chain Brand Item.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const readElapsedMs = startMonotonicTimer();

  let userAgent: string | null = null;
  try {
    const rawUa = extractRequestUserAgent(request);
    userAgent = typeof rawUa === 'string' ? rawUa : null;
  } catch {
    userAgent = null;
  }

  let response: NextResponse;
  try {
    response = await handleChainBranchesRouteGet(request, context);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      response = NextResponse.json(
        buildNullProtoErrorBody(
          'Chain branches are temporarily unavailable',
          'SERVICE_UNAVAILABLE'
        ),
        { status: 503, headers: PUBLIC_API_ERROR_HEADERS }
      );
    } else {
      response = NextResponse.json(
        buildNullProtoErrorBody('Failed to load chain branches'),
        { status: 500, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement break a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/chains/[slug]/branches',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}

async function handleChainBranchesRouteGet(
  request: NextRequest,
  context: RouteContext
): Promise<NextResponse> {
  try {
    const cleanSlug = await safeResolveChainSlug(context);
    if (!cleanSlug) {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid chain slug', 'INVALID_QUERY'),
        { status: 400, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }

    const parsedUrl = extractValidatedRequestUrl(request);
    if (!parsedUrl) {
      return NextResponse.json(
        buildNullProtoErrorBody('Invalid request URL', 'INVALID_QUERY'),
        { status: 400, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }
    const cleanUrl = sanitizeChainBranchesUrl(parsedUrl);

    const sanitizedParams = Object.create(null) as { slug: string };
    setOwnProperty(sanitizedParams, 'slug', cleanSlug);
    const sanitizedContext = Object.create(null) as RouteContext;
    setOwnProperty(
      sanitizedContext,
      'params',
      Promise.resolve(sanitizedParams)
    );

    const sanitizedRequest = new Request(cleanUrl.toString());

    return await handleChainBranchesGet(sanitizedRequest, sanitizedContext);
  } catch (error) {
    if (safeIsRateDataUnavailableError(error)) {
      return NextResponse.json(
        buildNullProtoErrorBody(
          'Chain branches are temporarily unavailable',
          'SERVICE_UNAVAILABLE'
        ),
        { status: 503, headers: PUBLIC_API_ERROR_HEADERS }
      );
    }
    return NextResponse.json(
      buildNullProtoErrorBody('Failed to load chain branches'),
      { status: 500, headers: PUBLIC_API_ERROR_HEADERS }
    );
  }
}
