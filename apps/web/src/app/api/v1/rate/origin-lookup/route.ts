import { NextRequest, NextResponse } from 'next/server';
import { isRateDataUnavailableError } from '@/lib/isr-guards';
import { safeIsError } from '@/lib/client-guards';
import {
  lookupMasterProductByGtin,
  normalizeGtinQuery,
} from '@/lib/product-origin-profile';
import {
  BoundedSlidingWindowRateLimiter,
  PUBLIC_API_CORS_HEADERS,
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  inspectRateLimitResponse,
  inspectRateLimiter,
  jsonApiError,
  rateLimitExceededResponse,
  type RateLimitCheckResult,
} from '@/server/rate/api-handler';

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const MAX_QUERY_PARAMS = 16;
const FRESH_ORIGIN_LOOKUP_MAX_REQUESTS = 10;
const FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS = 60;

/**
 * Stricter per-IP, per-instance in-memory burst-limiter bucket for `?fresh=1`
 * requests that bypass edge CDN caching (DOS/Rate#4385, DOS/Rate#4390,
 * DOS/Rate#4395).
 *
 * Caveat: `BoundedSlidingWindowRateLimiter` holds state in process memory per
 * warm serverless instance rather than a globally synchronized store across
 * regions/instances. It provides a zero-dependency burst-protection guard in
 * front of live Supabase reads: applied only after GTIN input validation passes
 * (so malformed queries cannot burn live refresh quota) and checked before
 * `inspectRateLimiter` on valid `?fresh=1` requests (so `?fresh=1` 429 bursts
 * do not drain the client's 30 req/min cached lookup budget); sustained
 * distributed abuse is mitigated at the edge/WAF layer.
 */
const freshOriginLookupRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS * 1000,
  maxRequests: FRESH_ORIGIN_LOOKUP_MAX_REQUESTS,
  maxBuckets: 5_000,
});

function safeRequestHeaders(request: NextRequest | Request): Headers {
  try {
    const raw = (request as { headers?: unknown }).headers;
    if (raw instanceof Headers) return raw;
    return new Headers(raw as HeadersInit | undefined);
  } catch {
    return new Headers();
  }
}

function extractLookupParams(request: NextRequest | Request): {
  readonly code: string | null;
  readonly fresh: boolean;
} {
  try {
    const urlStr =
      typeof request.url === 'string' && request.url.length > 0
        ? request.url
        : '';
    const sp =
      'nextUrl' in request && request.nextUrl?.searchParams
        ? request.nextUrl.searchParams
        : urlStr
          ? new URL(urlStr, 'https://rate.vn').searchParams
          : new URLSearchParams();

    let count = 0;
    for (const _ of sp.keys()) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) return { code: null, fresh: false };
    }

    return {
      code: sp.get('code'),
      fresh: sp.get('fresh') === '1',
    };
  } catch {
    return { code: null, fresh: false };
  }
}

function invalidGtinResponse(
  reason: string,
  rateLimitCheck: RateLimitCheckResult
): NextResponse {
  const isImei = reason === 'imei_rejected';
  const errorMessage = isImei
    ? 'IMEI and serial numbers are verified locally in your browser only and are never accepted by this catalog lookup endpoint.'
    : 'Invalid GTIN code. Provide a valid 8, 12, 13, or 14-digit EAN/UPC/GTIN retail barcode with a valid GS1 check digit.';

  return NextResponse.json(
    {
      ok: false,
      code: isImei ? 'IMEI_NOT_ALLOWED' : 'INVALID_GTIN',
      reason,
      error: errorMessage,
    },
    {
      status: 400,
      headers: {
        ...PUBLIC_API_ERROR_HEADERS,
        ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
        ...buildRateLimitHeaders(rateLimitCheck),
      },
    }
  );
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...PUBLIC_API_CORS_HEADERS,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * GET /api/v1/rate/origin-lookup?code=<gtin>
 *
 * Lightweight read-only GTIN/EAN/UPC catalog lookup endpoint (DOS/Rate#4334).
 * - Accepts strictly digits-only 8/12/13/14-digit GS1 barcodes with valid
 *   Mod-10 checksum.
 * - Strictly rejects 15-digit IMEI, 16-digit IMEISV, and arbitrary serial
 *   numbers with HTTP 400 (privacy-by-design: IMEIs never leave the browser).
 * - Returns ratings strictly on the 5-star scale (zero 10-point scores).
 * - Pre-rollout resilient: returns `{ matched: false, schemaReady: false }`
 *   with HTTP 200 when `rate.product_identifiers` has not yet rolled out.
 */
export async function GET(request: NextRequest | Request) {
  let rateLimitCheck: RateLimitCheckResult | null = null;
  let bypassEdgeCache = false;
  try {
    const clientKey = extractClientRateLimitKey(safeRequestHeaders(request));
    const lookupParams = extractLookupParams(request);
    const rawCode = lookupParams.code;
    bypassEdgeCache = lookupParams.fresh;

    let validation: ReturnType<typeof normalizeGtinQuery>;

    if (bypassEdgeCache) {
      // Validate GTIN first so malformed/IMEI ?fresh=1 queries never touch the
      // 10 req/min live bucket, and check freshOriginLookupRateLimiter before
      // charging inspectRateLimiter so ?fresh=1 429 bursts do not drain the
      // client's 30 req/min normal cached lookup budget (DOS/Rate#4395).
      validation = normalizeGtinQuery(rawCode ?? '');

      if (!validation.ok) {
        const inspectCheck = inspectRateLimiter.check(clientKey);
        rateLimitCheck = inspectCheck;
        if (!inspectCheck.allowed) {
          return inspectRateLimitResponse(
            PUBLIC_API_ERROR_HEADERS,
            inspectCheck
          );
        }
        return invalidGtinResponse(validation.reason, inspectCheck);
      }

      const inspectPreview = inspectRateLimiter.peek(clientKey);
      if (!inspectPreview.allowed) {
        rateLimitCheck = inspectPreview;
        return inspectRateLimitResponse(
          PUBLIC_API_ERROR_HEADERS,
          inspectPreview
        );
      }

      const freshCheck = freshOriginLookupRateLimiter.check(clientKey);
      if (!freshCheck.allowed) {
        rateLimitCheck = freshCheck;
        return rateLimitExceededResponse(
          'Rate limit exceeded. Maximum 10 live origin lookups per minute.',
          PUBLIC_API_ERROR_HEADERS,
          FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS,
          freshCheck
        );
      }

      const inspectCheck = inspectRateLimiter.check(clientKey);
      if (!inspectCheck.allowed) {
        rateLimitCheck = inspectCheck;
        return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS, inspectCheck);
      }

      rateLimitCheck =
        inspectCheck.remaining < freshCheck.remaining
          ? inspectCheck
          : freshCheck;
    } else {
      const inspectCheck = inspectRateLimiter.check(clientKey);
      rateLimitCheck = inspectCheck;
      if (!inspectCheck.allowed) {
        return inspectRateLimitResponse(PUBLIC_API_ERROR_HEADERS, inspectCheck);
      }

      validation = normalizeGtinQuery(rawCode ?? '');

      if (!validation.ok) {
        return invalidGtinResponse(validation.reason, inspectCheck);
      }
    }

    let lookupCacheable = true;
    const result = await lookupMasterProductByGtin(validation.normalized, {
      onCacheability: (cacheable) => {
        lookupCacheable = cacheable;
      },
    });
    if (!result) {
      return NextResponse.json(
        {
          ok: false,
          code: 'INVALID_GTIN',
          reason: 'invalid_checksum',
          error:
            'Invalid GTIN code. Provide a valid 8, 12, 13, or 14-digit EAN/UPC/GTIN retail barcode.',
        },
        {
          status: 400,
          headers: {
            ...PUBLIC_API_ERROR_HEADERS,
            ...buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60),
            ...buildRateLimitHeaders(rateLimitCheck),
          },
        }
      );
    }

    const hasCertifications =
      result.matched && result.match.certifications.length > 0;
    const hasAttestation =
      result.matched &&
      result.match.attestation !== null &&
      result.match.attestation !== undefined;
    const cacheControl =
      bypassEdgeCache || !lookupCacheable
        ? 'no-store'
        : !result.schemaReady
          ? 'public, s-maxage=60, stale-while-revalidate=120'
          : hasCertifications || hasAttestation
            ? 'public, s-maxage=60, stale-while-revalidate=60'
            : 'public, s-maxage=300, stale-while-revalidate=900';

    const rateLimitHeaders = bypassEdgeCache
      ? {
          ...buildPublicPolicyRateLimitHeaders(
            rateLimitCheck.limit,
            FRESH_ORIGIN_LOOKUP_WINDOW_SECONDS
          ),
          ...buildRateLimitHeaders(rateLimitCheck),
        }
      : buildPublicPolicyRateLimitHeaders(rateLimitCheck.limit, 60);

    return NextResponse.json(
      {
        ok: true,
        data: result,
      },
      {
        status: 200,
        headers: {
          ...PUBLIC_API_CORS_HEADERS,
          ...rateLimitHeaders,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
        },
      }
    );
  } catch (error) {
    const errorHeaders = {
      ...PUBLIC_API_ERROR_HEADERS,
      ...(rateLimitCheck
        ? buildRateLimitHeaders(rateLimitCheck)
        : buildPublicPolicyRateLimitHeaders(
            bypassEdgeCache ? FRESH_ORIGIN_LOOKUP_MAX_REQUESTS : 30,
            60
          )),
    };
    if (isRateDataUnavailableError(error)) {
      return jsonApiError(
        503,
        'Product origin lookup is temporarily unavailable',
        error,
        errorHeaders
      );
    }
    return jsonApiError(
      500,
      'Failed to look up product origin identifier',
      safeIsError(error) ? error : undefined,
      errorHeaders
    );
  }
}
