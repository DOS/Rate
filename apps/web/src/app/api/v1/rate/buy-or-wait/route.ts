import { NextRequest, NextResponse } from 'next/server';
import {
  formatBuyOrWaitMarkdown,
  parseBuyOrWaitFormatStrict,
  type BuyOrWaitResult,
} from '@/lib/buy-or-wait';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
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
  extractRequestUserAgent,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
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
  type RateLimitCheckResult,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import {
  executeBuyOrWaitAdvice,
  isBuyOrWaitTransientOutageError,
  parseBuyOrWaitLocaleStrict,
  parseBuyOrWaitSlug,
} from '@/server/rate/buy-or-wait';

const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const ACCEPT_Q_VALUE_RE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 60;

const buyOrWaitRateLimiter = new BoundedSlidingWindowRateLimiter({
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

function safeResolveBuyOrWaitFreshness(data: unknown): string {
  try {
    if (isPlainRecord(data) && Object.hasOwn(data, 'observedAt')) {
      const freshness = resolveNewestFreshnessIso([data.observedAt]);
      if (typeof freshness === 'string' && freshness.trim().length > 0) {
        return freshness.trim();
      }
    }
  } catch {
    // Fall back to unknown when freshness resolution throws.
  }
  return DATA_FRESHNESS_UNKNOWN;
}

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
 * GET /api/v1/rate/buy-or-wait?slug=<slug>&locale=vi|en&format=json|markdown
 * Deterministic AI Buy-or-Wait timing advisor combining EU Omnibus 30-day
 * prior floor, 90-day cycle percentile, genuine-deal audit, review trust,
 * and verified stock coverage.
 */
async function handleBuyOrWaitGet(
  request: NextRequest | Request
): Promise<NextResponse> {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = buyOrWaitRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 buy-or-wait requests per minute.',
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
        'Invalid buy-or-wait query',
        'INVALID_QUERY',
        rateLimitCheck
      );
    }

    const slugValues = extracted.params.getAll('slug');
    if (slugValues.length !== 1) {
      return buildErrorResponse(
        400,
        'Missing or duplicate slug query parameter',
        'INVALID_SLUG',
        rateLimitCheck
      );
    }
    const cleanSlug = parseBuyOrWaitSlug(slugValues[0]);
    if (!cleanSlug) {
      return buildErrorResponse(
        400,
        'Invalid product slug',
        'INVALID_SLUG',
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
    const locale = parseBuyOrWaitLocaleStrict(localeValues[0]);
    if (!locale) {
      return buildErrorResponse(
        400,
        'Invalid locale parameter. Expected vi or en.',
        'INVALID_LOCALE',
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
        : parseBuyOrWaitFormatStrict(formatValues[0]);
    if (!format) {
      return buildErrorResponse(
        400,
        'Invalid format parameter. Expected json or markdown.',
        'INVALID_FORMAT',
        rateLimitCheck
      );
    }

    const result = await executeBuyOrWaitAdvice({
      slug: cleanSlug,
      locale,
    });

    if (!isPlainRecord(result) || result.ok !== true) {
      if (isPlainRecord(result) && result.code === 'NOT_FOUND') {
        return buildErrorResponse(
          404,
          'Product not found',
          'NOT_FOUND',
          rateLimitCheck
        );
      }
      return buildErrorResponse(
        400,
        isPlainRecord(result) && typeof result.error === 'string'
          ? result.error
          : 'Invalid buy-or-wait query',
        'INVALID_QUERY',
        rateLimitCheck
      );
    }

    const rateLimitHeaders = result.degraded
      ? withActiveRateLimitHeaders(rateLimitCheck)
      : buildPublicPolicyRateLimitHeaders(
          RATE_LIMIT_MAX_REQUESTS,
          RATE_LIMIT_WINDOW_SECONDS
        );

    const headers: Record<string, string> = {
      ...PUBLIC_API_NOSNIFF_HEADERS,
      'Access-Control-Expose-Headers': PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
      'Content-Signal': 'ai-train=yes, search=yes, ai-input=yes',
      Vary: 'Accept',
      ...rateLimitHeaders,
      'Cache-Control': result.degraded
        ? 'no-store'
        : 'public, s-maxage=120, stale-while-revalidate=300',
      [DATA_FRESHNESS_HEADER]:
        result.freshnessSource === 'cache_snapshot'
          ? DATA_FRESHNESS_UNKNOWN
          : safeResolveBuyOrWaitFreshness(result.data),
    };

    if (format === 'markdown') {
      const safeBody = sanitizeLoneSurrogates(
        formatBuyOrWaitMarkdown(result.data as BuyOrWaitResult)
      );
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

    const body = Object.create(null) as Record<string, unknown>;
    setOwnProperty(body, 'ok', true);
    setOwnProperty(body, 'data', result.data);

    return NextResponse.json(body, {
      status: 200,
      headers,
    });
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...NO_STORE_CORS_HEADERS,
      ...withActiveRateLimitHeaders(rateLimitCheck),
    };
    if (
      isRateDataUnavailableError(error) ||
      isBuyOrWaitTransientOutageError(error)
    ) {
      return buildErrorResponse(
        503,
        'Buy-or-wait advisor is temporarily unavailable',
        'SERVICE_UNAVAILABLE',
        rateLimitCheck
      );
    }
    return jsonApiError(
      500,
      'Failed to compute buy-or-wait advice',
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
    response = await handleBuyOrWaitGet(request);
  } catch (error) {
    if (
      isRateDataUnavailableError(error) ||
      isBuyOrWaitTransientOutageError(error)
    ) {
      response = buildErrorResponse(
        503,
        'Buy-or-wait advisor is temporarily unavailable',
        'SERVICE_UNAVAILABLE',
        null
      );
    } else {
      response = jsonApiError(
        500,
        'Failed to compute buy-or-wait advice',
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
      endpoint: '/api/v1/rate/buy-or-wait',
      userAgent,
      outcome: classifyHttpOutcome(status),
      durationMs: readElapsedMs(),
    });
  } catch {
    // Telemetry failures must never reject API responses.
  }

  return response;
}
