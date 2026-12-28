import { NextRequest, NextResponse } from 'next/server';
import {
  buildAiDigestPayload,
  formatAiDigestMarkdown,
  parseAiDigestCategoryStrict,
  parseAiDigestFormatStrict,
  parseAiDigestLimitStrict,
  parseAiDigestLocaleStrict,
} from '@/lib/ai-digest';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsError,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  extractRecordsFreshness,
} from '@/server/rate/agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  rateLimitExceededResponse,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import { getCrossPlatformDealRadarWithStatus } from '@/server/rate/deals';

const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7E]+$/;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_HEADER_VALUE_LENGTH = 256;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 60;
const HEALTHY_CACHE_CONTROL =
  'public, s-maxage=300, stale-while-revalidate=600';

const TRANSIENT_OUTAGE_CODES: ReadonlySet<string> = new Set([
  'PGRST000',
  'PGRST001',
  'PGRST002',
  'PGRST003',
  '57014',
  '53300',
  '08000',
  '08003',
  '08006',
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

function isTransientOutageError(error: unknown): boolean {
  if (isRateDataUnavailableError(error)) return true;
  if (!error || typeof error !== 'object') return false;
  try {
    if (Object.prototype.hasOwnProperty.call(error, 'code')) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && TRANSIENT_OUTAGE_CODES.has(code)) {
        return true;
      }
    }
  } catch {
    return false;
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
    },
  });
}

/**
 * GET /api/v1/rate/ai-digest?format=json|markdown&locale=vi|en&category=<slug>&limit=1..20
 * Lightweight, cacheable, machine-readable digest of verified genuine deals,
 * fake-sale traps, cross-platform price spreads, and category counts for RAG
 * pipelines and AI agents.
 */
export async function GET(request: NextRequest | Request) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientIp = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = aiDigestRateLimiter.check(clientIp);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 ai-digest requests per minute.',
        NO_STORE_CORS_HEADERS,
        RATE_LIMIT_WINDOW_SECONDS,
        rateLimitCheck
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
    const format = parseAiDigestFormatStrict(formatValues[0]);
    if (!format) {
      return buildErrorResponse(
        400,
        'Invalid format parameter. Expected json or markdown.',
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

    const radarResult = await getCrossPlatformDealRadarWithStatus({
      categorySlug: categoryResult.value,
      platform: 'all',
      limit,
    });

    if (!isPlainRecord(radarResult) || !isPlainRecord(radarResult.radar)) {
      return jsonApiError(500, 'Failed to load AI deal digest', undefined, {
        ...NO_STORE_CORS_HEADERS,
        ...withActiveRateLimitHeaders(rateLimitCheck),
      });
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
      }
    );

    const headers: Record<string, string> = {
      ...PUBLIC_API_NOSNIFF_HEADERS,
      ...withActiveRateLimitHeaders(rateLimitCheck),
      'Cache-Control': radarDegraded ? 'no-store' : HEALTHY_CACHE_CONTROL,
      [DATA_FRESHNESS_HEADER]: safeExtractRecordsFreshness(radarResult.radar),
    };

    if (format === 'markdown') {
      return new NextResponse(formatAiDigestMarkdown(digest), {
        status: 200,
        headers: {
          ...headers,
          'Content-Type': 'text/markdown; charset=utf-8',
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
      errorHeaders
    );
  }
}
