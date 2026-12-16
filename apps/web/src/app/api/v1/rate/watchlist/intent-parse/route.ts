import { NextRequest, NextResponse } from 'next/server';
import {
  BoundedSlidingWindowRateLimiter,
  PublicApiError,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';
import {
  parseShoppingIntent,
  resolveShoppingIntentOriginHeaders,
  validateIntentParseRequest,
} from '@/server/rate/shopping-intent';

const MAX_INTENT_PARSE_BODY_BYTES = 8_192;

const intentParseRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

const FALLBACK_NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Vary: 'Origin',
};

function safeRequestHeaders(request: NextRequest | Request): Headers {
  try {
    const headers = request.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed or revoked request objects.
  }
  return new Headers();
}

function safeIsPublicApiError(value: unknown): value is PublicApiError {
  try {
    return value instanceof PublicApiError;
  } catch {
    return false;
  }
}

export async function OPTIONS(request?: NextRequest) {
  try {
    const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Origin not allowed',
          code: 'ORIGIN_NOT_ALLOWED',
        },
        { status: 403, headers: cors.headers }
      );
    }
    return new NextResponse(null, {
      status: 204,
      headers: cors.headers,
    });
  } catch {
    return new NextResponse(null, {
      status: 204,
      headers: FALLBACK_NO_STORE_HEADERS,
    });
  }
}

/**
 * POST /api/v1/rate/watchlist/intent-parse
 * Deterministically parses a Vietnamese, English, or Czech natural-language
 * shopping goal into typed `ShoppingIntentCriteria` and localized summary chips
 * at zero LLM token cost. Rejects untrusted cross-origin browser requests and
 * unsupported non-VND currencies.
 */
export async function POST(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  let baseNoStoreHeaders: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
    baseNoStoreHeaders = cors.headers;

    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Origin not allowed',
          code: 'ORIGIN_NOT_ALLOWED',
        },
        { status: 403, headers: baseNoStoreHeaders }
      );
    }

    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = intentParseRateLimiter.check(clientKey);
    if (!rateLimitCheck.allowed) {
      const rlRes = rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 shopping intent parse requests per minute.',
        baseNoStoreHeaders,
        60,
        rateLimitCheck
      );
      rlRes.headers.set(
        'Access-Control-Expose-Headers',
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After'
      );
      return rlRes;
    }

    const rlHeaders = buildRateLimitHeaders(rateLimitCheck);
    const responseHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
      ...rlHeaders,
    };

    const bodyRead = await readBoundedJsonBody(
      request,
      MAX_INTENT_PARSE_BODY_BYTES
    );
    if (bodyRead.tooLarge) {
      return payloadTooLargeResponse(responseHeaders);
    }
    if (bodyRead.value === null) {
      return jsonApiError(
        400,
        'Invalid JSON request body',
        undefined,
        responseHeaders
      );
    }

    const validated = validateIntentParseRequest(bodyRead.value);
    const data = parseShoppingIntent(validated.query, validated.locale);

    return NextResponse.json(
      {
        ok: true,
        data,
      },
      {
        status: 200,
        headers: responseHeaders,
      }
    );
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
      ...(rateLimitCheck
        ? buildRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(60, 60)),
    };
    if (safeIsPublicApiError(error)) {
      return jsonApiError(
        400,
        'Invalid shopping intent parse request',
        error,
        errorHeaders
      );
    }
    return jsonApiError(
      500,
      'Failed to parse shopping intent',
      undefined,
      errorHeaders
    );
  }
}
