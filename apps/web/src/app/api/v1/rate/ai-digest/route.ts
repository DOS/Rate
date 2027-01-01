import { NextRequest, NextResponse } from 'next/server';
import { buildAiDailyShortsPack } from '@/lib/ai-daily-shorts';
import {
  buildAiDigestPayload,
  formatAiDigestMarkdown,
  parseAiDigestCategoryStrict,
  parseAiDigestFormatStrict,
  parseAiDigestLimitStrict,
  parseAiDigestLocaleStrict,
  parseAiDigestMinTrustStrict,
  parseAiDigestOfficialOnlyStrict,
  parseAiDigestPlatformStrict,
} from '@/lib/ai-digest';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { prefersMarkdownAccept } from '@/lib/markdown-view';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  classifyHttpOutcome,
  extractRecordsFreshness,
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  rateLimitExceededResponse,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import { getCrossPlatformDealRadarWithStatus } from '@/server/rate/deals';

const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const ACCEPT_Q_VALUE_RE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_VALUE_LENGTH = 256;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 60;
const HEALTHY_CACHE_CONTROL =
  'public, s-maxage=300, stale-while-revalidate=600';

const TRANSIENT_GATEWAY_HTTP_STATUSES: ReadonlySet<number> = new Set([
  502, 503, 504,
]);

const TRANSIENT_OUTAGE_CODES: ReadonlySet<string> = new Set([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
  '57014',
  '53300',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'AbortError',
  'TimeoutError',
]);

const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:AbortError|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed|PGRST00[0-3]|57P0[1-3])\b/i;

const MAX_ERROR_CAUSE_DEPTH = 8;
const MAX_ERROR_CODE_LEN = 64;
const MAX_ERROR_NAME_LEN = 64;
const MAX_ERROR_MSG_LEN = 512;
const UNSAFE_ERROR_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const aiDigestRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_SECONDS * 1_000,
  maxRequests: RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: 5_000,
});

const PUBLIC_API_NOSNIFF_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'X-Content-Type-Options': 'nosniff',
};

const NO_STORE_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
};

type ExtractedSearchParams =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function safeRequestHeaders(request: unknown): Headers {
  if (request && typeof request === 'object') {
    try {
      const candidate = Reflect.get(request, 'headers', request);
      if (candidate instanceof Headers) {
        return candidate;
      }
    } catch {
      // Fallback to empty Headers when getter throws.
    }
  }
  return new Headers();
}

function splitUnquotedAccept(
  input: string,
  delimiter: string
): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '\\') {
        if (i + 1 >= input.length) return null;
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  if (inQuotes) return null;
  parts.push(input.slice(start));
  return parts;
}

function parseAcceptMediaQ(params: string[]): number | null {
  let q = 1;
  for (const rawParam of params) {
    const eqIdx = rawParam.indexOf('=');
    if (eqIdx === -1) continue;
    if (rawParam.slice(0, eqIdx).trim().toLowerCase() !== 'q') continue;
    const val = rawParam.slice(eqIdx + 1).trim();
    if (!ACCEPT_Q_VALUE_RE.test(val)) return null;
    q = Number(val);
  }
  return q;
}

function shouldNegotiateMarkdown(acceptHeader: string | null): boolean {
  if (
    !prefersMarkdownAccept(acceptHeader) ||
    typeof acceptHeader !== 'string'
  ) {
    return false;
  }
  if (!acceptHeader.toLowerCase().includes('application/json')) {
    return true;
  }
  const ranges = splitUnquotedAccept(acceptHeader, ',');
  if (ranges === null) {
    return false;
  }
  let markdownQ = -1;
  let jsonQ: number | null = null;
  for (const rawRange of ranges) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;
    const segments = splitUnquotedAccept(trimmed, ';');
    if (segments === null) {
      return false;
    }
    const [rawType, ...params] = segments;
    const mediaType = (rawType ?? '').trim().toLowerCase();
    if (mediaType !== 'text/markdown' && mediaType !== 'application/json') {
      continue;
    }
    const q = parseAcceptMediaQ(params);
    if (q === null) continue;
    if (mediaType === 'text/markdown') {
      markdownQ = Math.max(markdownQ, q);
    } else {
      jsonQ = jsonQ === null ? q : Math.max(jsonQ, q);
    }
  }
  if (markdownQ <= 0) return false;
  if (jsonQ !== null) return markdownQ > jsonQ;
  return true;
}

function extractBoundedSearchParams(request: unknown): ExtractedSearchParams {
  if (!request || typeof request !== 'object') {
    return { kind: 'invalid_url' };
  }
  let rawUrl: unknown;
  try {
    rawUrl = Reflect.get(request, 'url', request);
  } catch {
    return { kind: 'invalid_url' };
  }
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawUrl) ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    !HTTP_ORIGIN_PREFIX_RE.test(rawUrl)
  ) {
    return { kind: 'invalid_url' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { kind: 'invalid_url' };
  }
  let count = 0;
  for (const _ of parsed.searchParams.entries()) {
    count += 1;
    if (count > MAX_QUERY_PARAMS) {
      return { kind: 'invalid_url' };
    }
  }
  return { kind: 'ok', params: parsed.searchParams };
}

function withActiveRateLimitHeaders(
  rateLimitCheck: RateLimitCheckResult | null
): Record<string, string> {
  if (rateLimitCheck) {
    return {
      ...buildRateLimitHeaders(rateLimitCheck),
      'RateLimit-Policy': `${rateLimitCheck.limit};w=${RATE_LIMIT_WINDOW_SECONDS}`,
    };
  }
  return buildPublicPolicyRateLimitHeaders(
    RATE_LIMIT_MAX_REQUESTS,
    RATE_LIMIT_WINDOW_SECONDS
  );
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_HEADER_VALUE_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
  );
}

function safeExtractRecordsFreshness(radar: unknown): string {
  try {
    const freshness = extractRecordsFreshness(radar);
    if (isSafeHeaderValue(freshness)) {
      const trimmed = freshness.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  } catch {
    // Fall back to unknown when freshness extraction throws.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

function safeReadErrorProp(obj: unknown, key: string): unknown {
  if (
    !obj ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    UNSAFE_ERROR_KEYS.has(key)
  ) {
    return undefined;
  }
  try {
    if (Object.hasOwn(obj, key)) {
      return (obj as Record<string, unknown>)[key];
    }
    let cur = Object.getPrototypeOf(obj) as object | null;
    let depth = 0;
    while (cur !== null && cur !== Object.prototype && depth < 8) {
      const desc = Object.getOwnPropertyDescriptor(cur, key);
      if (desc) {
        if ('value' in desc) return desc.value;
        if (typeof desc.get === 'function') {
          return Reflect.get(obj, key, obj);
        }
        return undefined;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
      depth += 1;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseHttpStatus(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.trunc(raw) : 0;
  }
  if (typeof raw === 'string') {
    const trimmed = sanitizeLoneSurrogates(raw)
      .replace(HAS_CONTROL_CHAR_RE, '')
      .trim();
    if (/^\d{3}$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
  }
  return 0;
}

function isTransientOutageError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<object>();
  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (current === null || current === undefined) return false;
    if (isRateDataUnavailableError(current)) return true;
    if (typeof current === 'string') {
      const text = sanitizeLoneSurrogates(current).slice(0, MAX_ERROR_MSG_LEN);
      return TRANSIENT_NETWORK_MESSAGE_RE.test(text);
    }
    if (typeof current !== 'object' || safeIsArray(current)) return false;
    if (seen.has(current)) return false;
    seen.add(current);

    const status = parseHttpStatus(
      safeReadErrorProp(current, 'status') ??
        safeReadErrorProp(current, 'statusCode')
    );
    if (status >= 400 && status < 500) {
      return false;
    }
    if (TRANSIENT_GATEWAY_HTTP_STATUSES.has(status)) {
      return true;
    }

    const rawCode = safeReadErrorProp(current, 'code');
    if (typeof rawCode === 'string') {
      const code = sanitizeLoneSurrogates(rawCode)
        .replace(HAS_CONTROL_CHAR_RE, '')
        .trim()
        .toUpperCase()
        .slice(0, MAX_ERROR_CODE_LEN);
      if (TRANSIENT_OUTAGE_CODES.has(code)) {
        return true;
      }
    }

    const rawName = safeReadErrorProp(current, 'name');
    if (typeof rawName === 'string') {
      const name = sanitizeLoneSurrogates(rawName)
        .replace(HAS_CONTROL_CHAR_RE, '')
        .trim()
        .slice(0, MAX_ERROR_NAME_LEN);
      if (TRANSIENT_ERROR_NAMES.has(name)) {
        return true;
      }
    }

    const rawMsg = safeReadErrorProp(current, 'message');
    if (typeof rawMsg === 'string') {
      const msg = sanitizeLoneSurrogates(rawMsg)
        .replace(HAS_CONTROL_CHAR_RE, ' ')
        .slice(0, MAX_ERROR_MSG_LEN);
      if (TRANSIENT_NETWORK_MESSAGE_RE.test(msg)) {
        return true;
      }
    }

    current = safeReadErrorProp(current, 'cause');
  }
  return false;
}

function buildErrorResponse(
  status: number,
  error: string,
  code: string,
  rateLimitCheck: RateLimitCheckResult | null
) {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  return NextResponse.json(body, {
    status,
    headers: {
      ...NO_STORE_CORS_HEADERS,
      ...withActiveRateLimitHeaders(rateLimitCheck),
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_NOSNIFF_HEADERS,
      'Access-Control-Expose-Headers': PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
      'Content-Signal': 'ai-train=yes, search=yes, ai-input=yes',
      ...buildPublicPolicyRateLimitHeaders(
        RATE_LIMIT_MAX_REQUESTS,
        RATE_LIMIT_WINDOW_SECONDS
      ),
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    },
  });
}

/**
 * GET /api/v1/rate/ai-digest?format=json|markdown|shorts&locale=vi|en&category=<slug>&limit=1..20&officialOnly=true|false&platform=<slug|all>&minTrust=0..100
 * Lightweight, cacheable, machine-readable digest of verified genuine deals,
 * fake-sale traps, cross-platform price spreads, and category counts for RAG
 * pipelines and AI agents.
 */
async function handleAiDigestGet(
  request: NextRequest | Request
): Promise<NextResponse> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = aiDigestRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 ai-digest requests per minute.',
        NO_STORE_CORS_HEADERS,
        RATE_LIMIT_WINDOW_SECONDS,
        {
          ...rateLimitCheck,
          windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
        }
      );
    }

    const extracted = extractBoundedSearchParams(request);
    if (extracted.kind !== 'ok') {
      return buildErrorResponse(
        400,
        'Invalid ai-digest query',
        'INVALID_QUERY',
        rateLimitCheck
      );
    }

    const formatValues = extracted.params.getAll('format');
    if (formatValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate format query parameter',
        'INVALID_FORMAT',
        rateLimitCheck
      );
    }
    const format =
      formatValues.length === 0
        ? shouldNegotiateMarkdown(safeRequestHeaders(request).get('accept'))
          ? 'markdown'
          : 'json'
        : parseAiDigestFormatStrict(formatValues[0]);
    if (!format) {
      return buildErrorResponse(
        400,
        'Invalid format parameter. Expected json, markdown, or shorts.',
        'INVALID_FORMAT',
        rateLimitCheck
      );
    }

    const localeValues = extracted.params.getAll('locale');
    if (localeValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate locale query parameter',
        'INVALID_LOCALE',
        rateLimitCheck
      );
    }
    const locale = parseAiDigestLocaleStrict(localeValues[0]);
    if (!locale) {
      return buildErrorResponse(
        400,
        'Invalid locale parameter. Expected vi or en.',
        'INVALID_LOCALE',
        rateLimitCheck
      );
    }

    const categoryValues = extracted.params.getAll('category');
    if (categoryValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate category query parameter',
        'INVALID_CATEGORY',
        rateLimitCheck
      );
    }
    const categoryResult = parseAiDigestCategoryStrict(categoryValues[0]);
    if (!categoryResult.ok) {
      return buildErrorResponse(
        400,
        'Invalid category parameter. Expected a canonical category slug.',
        'INVALID_CATEGORY',
        rateLimitCheck
      );
    }

    const limitValues = extracted.params.getAll('limit');
    if (limitValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate limit query parameter',
        'INVALID_LIMIT',
        rateLimitCheck
      );
    }
    const limit = parseAiDigestLimitStrict(limitValues[0]);
    if (limit === null) {
      return buildErrorResponse(
        400,
        'Invalid limit parameter. Expected an integer between 1 and 20.',
        'INVALID_LIMIT',
        rateLimitCheck
      );
    }

    const officialOnlyValues = extracted.params.getAll('officialOnly');
    if (officialOnlyValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate officialOnly query parameter',
        'INVALID_OFFICIAL_ONLY',
        rateLimitCheck
      );
    }
    const officialOnly = parseAiDigestOfficialOnlyStrict(officialOnlyValues[0]);
    if (officialOnly === null) {
      return buildErrorResponse(
        400,
        'Invalid officialOnly parameter. Expected true or false.',
        'INVALID_OFFICIAL_ONLY',
        rateLimitCheck
      );
    }

    const platformValues = extracted.params.getAll('platform');
    if (platformValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate platform query parameter',
        'INVALID_PLATFORM',
        rateLimitCheck
      );
    }
    const platform = parseAiDigestPlatformStrict(platformValues[0]);
    if (platform === null) {
      return buildErrorResponse(
        400,
        'Invalid platform parameter. Expected an allowlisted platform slug or all.',
        'INVALID_PLATFORM',
        rateLimitCheck
      );
    }

    const minTrustValues = extracted.params.getAll('minTrust');
    if (minTrustValues.length > 1) {
      return buildErrorResponse(
        400,
        'Duplicate minTrust query parameter',
        'INVALID_MIN_TRUST',
        rateLimitCheck
      );
    }
    const minTrust = parseAiDigestMinTrustStrict(minTrustValues[0]);
    if (minTrust === null) {
      return buildErrorResponse(
        400,
        'Invalid minTrust parameter. Expected a finite number between 0 and 100 (up to 1 decimal place).',
        'INVALID_MIN_TRUST',
        rateLimitCheck
      );
    }

    const radarResult = await getCrossPlatformDealRadarWithStatus({
      categorySlug: categoryResult.value,
      platform,
      limit,
      officialOnly,
      minTrust,
    });

    if (!isPlainRecord(radarResult) || !isPlainRecord(radarResult.radar)) {
      return jsonApiError(
        500,
        'Failed to load AI deal digest',
        undefined,
        {
          ...NO_STORE_CORS_HEADERS,
          ...withActiveRateLimitHeaders(rateLimitCheck),
        },
        'INTERNAL_ERROR'
      );
    }

    const radarDegraded =
      radarResult.degraded === true ||
      radarResult.categoryMapDegraded === true ||
      radarResult.itemLinksDegraded === true;

    const digest = buildAiDigestPayload(
      radarResult.radar as Parameters<typeof buildAiDigestPayload>[0],
      {
        locale,
        category: categoryResult.value,
        limit,
        officialOnly,
        platform,
        minTrust,
      }
    );

    const headers: Record<string, string> = {
      ...PUBLIC_API_NOSNIFF_HEADERS,
      'Access-Control-Expose-Headers': PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
      'Content-Signal': 'ai-train=yes, search=yes, ai-input=yes',
      Vary: 'Accept',
      ...(radarDegraded
        ? withActiveRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(
            RATE_LIMIT_MAX_REQUESTS,
            RATE_LIMIT_WINDOW_SECONDS
          )),
      'Cache-Control': radarDegraded ? 'no-store' : HEALTHY_CACHE_CONTROL,
      [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(radarResult.radar),
    };

    if (format === 'markdown') {
      const safeBody = sanitizeLoneSurrogates(formatAiDigestMarkdown(digest));
      const tokenEstimate = Math.max(1, Math.ceil(safeBody.length / 4));
      return new NextResponse(safeBody, {
        status: 200,
        headers: {
          ...headers,
          'Content-Type': 'text/markdown; charset=utf-8',
          'X-Markdown-Tokens': String(tokenEstimate),
          'X-Robots-Tag': 'noindex',
        },
      });
    }

    if (format === 'shorts') {
      const shortsPack = buildAiDailyShortsPack(digest);
      return NextResponse.json(shortsPack, {
        status: 200,
        headers: {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8',
        },
      });
    }

    const body = Object.create(null) as Record<string, unknown>;
    setOwnProperty(body, 'ok', true);
    setOwnProperty(body, 'data', digest);

    return NextResponse.json(body, {
      status: 200,
      headers,
    });
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...NO_STORE_CORS_HEADERS,
      ...withActiveRateLimitHeaders(rateLimitCheck),
    };
    if (isTransientOutageError(error)) {
      return buildErrorResponse(
        503,
        'AI deal digest is temporarily unavailable',
        'SERVICE_UNAVAILABLE',
        rateLimitCheck
      );
    }
    return jsonApiError(
      500,
      'Failed to load AI deal digest',
      safeIsError(error) ? error : undefined,
      errorHeaders,
      'INTERNAL_ERROR'
    );
  }
}

export async function GET(request: NextRequest | Request) {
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
    response = await handleAiDigestGet(request);
  } catch (error) {
    if (isTransientOutageError(error)) {
      response = buildErrorResponse(
        503,
        'AI deal digest is temporarily unavailable',
        'SERVICE_UNAVAILABLE',
        null
      );
    } else {
      response = jsonApiError(
        500,
        'Failed to load AI deal digest',
        safeIsError(error) ? error : undefined,
        {
          ...NO_STORE_CORS_HEADERS,
          ...buildPublicPolicyRateLimitHeaders(
            RATE_LIMIT_MAX_REQUESTS,
            RATE_LIMIT_WINDOW_SECONDS
          ),
        },
        'INTERNAL_ERROR'
      );
    }
  }

  try {
    if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
      response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
    }
  } catch {
    // Never let freshness header enforcement reject a built response.
  }

  try {
    const existingNosniff = response.headers.get('X-Content-Type-Options');
    if (
      typeof existingNosniff !== 'string' ||
      existingNosniff.trim().toLowerCase() !== 'nosniff'
    ) {
      response.headers.set('X-Content-Type-Options', 'nosniff');
    }
  } catch {
    // Never let nosniff header enforcement reject a built response.
  }

  try {
    const status = typeof response.status === 'number' ? response.status : 500;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/ai-digest',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
