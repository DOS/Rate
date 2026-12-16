import { NextRequest, NextResponse } from 'next/server';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import {
  PublicApiError,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  jsonApiError,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
  checkIntentMatchDeploymentQuota,
  matchShoppingIntent,
  resolveShoppingIntentOriginHeaders,
  validateIntentMatchRequest,
  type IntentMatchQuotaCheckResult,
} from '@/server/rate/shopping-intent';

const MAX_INTENT_MATCH_BODY_BYTES = 16_384;
const EXPOSED_INTENT_MATCH_HEADERS =
  'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness';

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

function safeIsRateDataUnavailableError(
  value: unknown
): value is RateDataUnavailableError {
  try {
    return (
      value instanceof RateDataUnavailableError ||
      (typeof value === 'object' &&
        value !== null &&
        (value as { name?: unknown }).name === 'RateDataUnavailableError')
    );
  } catch {
    return false;
  }
}

function ensureFreshnessHeader(response: NextResponse): NextResponse {
  if (!response.headers.has(DATA_FRESHNESS_HEADER)) {
    response.headers.set(DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  }
  response.headers.set(
    'Access-Control-Expose-Headers',
    EXPOSED_INTENT_MATCH_HEADERS
  );
  return response;
}

export async function OPTIONS(request?: NextRequest) {
  try {
    const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
    if (cors.origin !== null && !cors.originAllowed) {
      return ensureFreshnessHeader(
        NextResponse.json(
          {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          },
          {
            status: 403,
            headers: {
              ...cors.headers,
              [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
            },
          }
        )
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
 * POST /api/v1/rate/watchlist/intent-match
 * Enforces allowed first-party web Origin policy and a per-client (`20/min`) +
 * deployment budget (`240/min` via shared Runtime Cache or `60/min` degraded
 * single-instance budget when unconfigured locally; failing closed with HTTP 503
 * if a configured quota store fails), validates typed `ShoppingIntentCriteria`,
 * and executes zero-token live catalog matching under a bounded cached read budget.
 */
export async function POST(request: NextRequest) {
  let rateLimitCheck: IntentMatchQuotaCheckResult | null = null;
  let baseNoStoreHeaders: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = resolveShoppingIntentOriginHeaders(request, 'POST, OPTIONS');
    baseNoStoreHeaders = cors.headers;

    if (cors.origin !== null && !cors.originAllowed) {
      return ensureFreshnessHeader(
        NextResponse.json(
          {
            ok: false,
            error: 'Origin not allowed',
            code: 'ORIGIN_NOT_ALLOWED',
          },
          {
            status: 403,
            headers: {
              ...baseNoStoreHeaders,
              [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
            },
          }
        )
      );
    }

    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    rateLimitCheck = await checkIntentMatchDeploymentQuota(clientKey);
    if (!rateLimitCheck.allowed) {
      if (rateLimitCheck.quotaStoreUnavailable) {
        return ensureFreshnessHeader(
          jsonApiError(
            503,
            'Shopping intent quota store temporarily unavailable',
            undefined,
            {
              ...baseNoStoreHeaders,
              ...buildRateLimitHeaders(rateLimitCheck),
              'Retry-After': String(rateLimitCheck.resetSeconds),
              [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
            }
          )
        );
      }
      return ensureFreshnessHeader(
        rateLimitExceededResponse(
          `Rate limit exceeded. Maximum ${INTENT_MATCH_CLIENT_LIMIT_PER_MIN} shopping intent match requests per minute.`,
          {
            ...baseNoStoreHeaders,
            [DATA_FRESHNESS_HEADER]: DATA_FRESHNESS_UNKNOWN,
          },
          60,
          rateLimitCheck
        )
      );
    }

    const rlHeaders = buildRateLimitHeaders(rateLimitCheck);
    const errorBaseHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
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
          ...baseNoStoreHeaders,
          ...rlHeaders,
          [DATA_FRESHNESS_HEADER]: freshness,
        },
      }
    );
  } catch (error) {
    const errorHeaders: Record<string, string> = {
      ...baseNoStoreHeaders,
      ...(rateLimitCheck
        ? buildRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(
            INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
            60
          )),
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
    if (safeIsRateDataUnavailableError(error)) {
      return ensureFreshnessHeader(
        jsonApiError(
          503,
          'Catalog or live offer data temporarily unavailable',
          undefined,
          {
            ...errorHeaders,
            'Retry-After': '5',
          }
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
