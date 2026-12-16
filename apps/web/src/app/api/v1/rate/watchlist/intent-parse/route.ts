import { NextRequest, NextResponse } from 'next/server';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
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
  validateIntentParseRequest,
} from '@/server/rate/shopping-intent';

const MAX_INTENT_PARSE_BODY_BYTES = 8_192;

const intentParseRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

const INTENT_PARSE_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const INTENT_PARSE_NO_STORE_HEADERS: Record<string, string> = {
  ...INTENT_PARSE_CORS_HEADERS,
  'Cache-Control': 'no-store',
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

export async function OPTIONS() {
  try {
    return new NextResponse(null, {
      status: 204,
      headers: INTENT_PARSE_CORS_HEADERS,
    });
  } catch {
    return new NextResponse(null, { status: 204 });
  }
}

/**
 * POST /api/v1/rate/watchlist/intent-parse
 * Deterministically parses a Vietnamese, English, or Czech natural-language
 * shopping goal into typed `ShoppingIntentCriteria` and localized summary chips
 * at zero LLM token cost.
 */
export async function POST(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = intentParseRateLimiter.check(clientKey);
    if (!rateLimitCheck.allowed) {
      return rateLimitExceededResponse(
        'Rate limit exceeded. Maximum 60 shopping intent parse requests per minute.',
        INTENT_PARSE_NO_STORE_HEADERS,
        60,
        rateLimitCheck
      );
    }

    const rlHeaders = buildRateLimitHeaders(rateLimitCheck);
    const responseHeaders: Record<string, string> = {
      ...INTENT_PARSE_NO_STORE_HEADERS,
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
      ...INTENT_PARSE_NO_STORE_HEADERS,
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
