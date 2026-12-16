import { NextRequest, NextResponse } from 'next/server';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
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
  matchShoppingIntent,
  validateIntentMatchRequest,
} from '@/server/rate/shopping-intent';

const MAX_INTENT_MATCH_BODY_BYTES = 16_384;

const intentMatchRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxBuckets: 5_000,
});

const INTENT_MATCH_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const INTENT_MATCH_NO_STORE_HEADERS: Record<string, string> = {
  ...INTENT_MATCH_CORS_HEADERS,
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

function ensureFreshnessHeader(response: NextResponse): NextResponse {
  if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  return response;
}

export async function OPTIONS() {
  try {
    return new NextResponse(null, {
      status: 204,
      headers: INTENT_MATCH_CORS_HEADERS,
    });
  } catch {
    return new NextResponse(null, { status: 204 });
  }
}

/**
 * POST /api/v1/rate/watchlist/intent-match
 * Validates typed `ShoppingIntentCriteria` and runs zero-token live catalog matching
 * across Rate master products, 22-platform offers, DOSafe merchant trust, and
 * Deal Radar genuine-deal verdicts. Returns 5-star ratings and `X-Rate-Data-Freshness`.
 */
export async function POST(request: NextRequest) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  try {
    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = intentMatchRateLimiter.check(clientKey);
    if (!rateLimitCheck.allowed) {
      return ensureFreshnessHeader(
        rateLimitExceededResponse(
          'Rate limit exceeded. Maximum 60 shopping intent match requests per minute.',
          {
            ...INTENT_MATCH_NO_STORE_HEADERS,
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
          60,
          rateLimitCheck
        )
      );
    }

    const rlHeaders = buildRateLimitHeaders(rateLimitCheck);
    const errorBaseHeaders: Record<string, string> = {
      ...INTENT_MATCH_NO_STORE_HEADERS,
      ...rlHeaders,
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    };

    const bodyRead = await readBoundedJsonBody(
      request,
      MAX_INTENT_MATCH_BODY_BYTES
    );
    if (bodyRead.tooLarge) {
      return ensureFreshnessHeader(payloadTooLargeResponse(errorBaseHeaders));
    }
    if (bodyRead.value === null) {
      return ensureFreshnessHeader(
        jsonApiError(
          400,
          'Invalid JSON request body',
          undefined,
          errorBaseHeaders
        )
      );
    }

    const validated = validateIntentMatchRequest(bodyRead.value);
    const result = await matchShoppingIntent(validated);
    const freshness =
      typeof result.freshness === 'string' && result.freshness.trim() !== ''
        ? result.freshness
        : DATA_FRESHNESS_UNKNOWN;

    return NextResponse.json(
      {
        ok: true,
        data: result,
      },
      {
        status: 200,
        headers: {
          ...INTENT_MATCH_NO_STORE_HEADERS,
          ...rlHeaders,
          [DATA_FRESHNESS_HEADER]: freshness,
        },
      }
    );
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...INTENT_MATCH_NO_STORE_HEADERS,
      ...(rateLimitCheck
        ? buildRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(60, 60)),
      [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
    };
    if (safeIsPublicApiError(error)) {
      return ensureFreshnessHeader(
        jsonApiError(
          400,
          'Invalid shopping intent match request',
          error,
          errorHeaders
        )
      );
    }
    return ensureFreshnessHeader(
      jsonApiError(
        500,
        'Failed to match shopping intent against catalog',
        undefined,
        errorHeaders
      )
    );
  }
}
