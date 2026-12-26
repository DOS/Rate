import { NextRequest, NextResponse } from 'next/server';
import {
  isBusinessListingStatus,
  type BusinessListingStatus,
} from '@/lib/business-directory';
import { createLogger, serializeError } from '@/lib/logger';
import {
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  BUSINESS_LISTING_MUTATION_RATE_LIMIT,
  BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
  authenticateBusinessUser,
  buildBusinessApiResponseHeaders,
  checkBusinessListingMutationRateLimit,
  createOwnerBusinessListing,
  getBusinessesAdminClient,
  listOwnerBusinessListings,
  updateOwnerBusinessListing,
} from '@/server/rate/businesses';

const log = createLogger('api.business.listings');
const METHODS = 'GET, POST, PATCH, OPTIONS';
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildBusinessApiResponseHeaders(request, METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    log.error('unexpected error handling business listings OPTIONS', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function GET(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    headers = buildBusinessApiResponseHeaders(request, METHODS).headers;

    const auth = await authenticateBusinessUser(
      request,
      'list business listings',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const sp = request.nextUrl.searchParams;
    const businessId = sp.get('business_id')?.trim() ?? '';
    if (!businessId) {
      return NextResponse.json(
        {
          ok: false,
          error: 'business_id query parameter is required',
          code: 'INVALID_BUSINESS_ID',
        },
        { status: 400, headers }
      );
    }

    const rawStatus = sp.get('status')?.trim() ?? '';
    let statusFilter: BusinessListingStatus | null = null;
    if (rawStatus) {
      if (!isBusinessListingStatus(rawStatus)) {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Invalid status filter. Must be draft, pending_review, approved, rejected, or archived.',
            code: 'INVALID_STATUS',
          },
          { status: 400, headers }
        );
      }
      statusFilter = rawStatus;
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business listings service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const result = await listOwnerBusinessListings(adminClient, auth.userId, {
      businessId,
      status: statusFilter,
    });
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { listings: result.listings } },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error listing business listings', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function POST(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildBusinessApiResponseHeaders(request, METHODS);
    headers = {
      ...cors.headers,
      ...buildPublicPolicyRateLimitHeaders(
        BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        BUSINESS_LISTING_MUTATION_WINDOW_SECONDS
      ),
      'Access-Control-Expose-Headers':
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
    };
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }

    const auth = await authenticateBusinessUser(
      request,
      'create business listing',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkBusinessListingMutationRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many listing requests. Please wait before trying again.',
          headers,
          limit.retryAfterSeconds,
          limit
        )
      );
    }
    headers = {
      ...headers,
      ...buildRateLimitHeaders(limit),
    };

    const bodyResult = await readBoundedJsonBody(request, 16_384);
    if (bodyResult.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers));
    }

    const payload = bodyResult.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
        { status: 400, headers }
      );
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business listings service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const rec = payload as Record<string, unknown>;
    const result = await createOwnerBusinessListing(adminClient, auth.userId, {
      business_id: rec.business_id,
      item_id: rec.item_id,
      item_slug: rec.item_slug,
      listing_kind: rec.listing_kind,
      relationship_role: rec.relationship_role,
      title: rec.title,
      category_slug: rec.category_slug,
      summary: rec.summary,
      website_url: rec.website_url,
      address: rec.address,
      province: rec.province,
      price_vnd: rec.price_vnd,
      submit_for_review: rec.submit_for_review,
    });

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { listing: result.listing } },
      { status: 201, headers }
    );
  } catch (error) {
    log.error('unexpected error creating business listing', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function PATCH(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildBusinessApiResponseHeaders(request, METHODS);
    headers = {
      ...cors.headers,
      ...buildPublicPolicyRateLimitHeaders(
        BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        BUSINESS_LISTING_MUTATION_WINDOW_SECONDS
      ),
      'Access-Control-Expose-Headers':
        'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy',
    };
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }

    const auth = await authenticateBusinessUser(
      request,
      'update business listing',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkBusinessListingMutationRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many listing updates. Please wait before trying again.',
          headers,
          limit.retryAfterSeconds,
          limit
        )
      );
    }
    headers = {
      ...headers,
      ...buildRateLimitHeaders(limit),
    };

    const bodyResult = await readBoundedJsonBody(request, 16_384);
    if (bodyResult.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers));
    }

    const payload = bodyResult.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
        { status: 400, headers }
      );
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business listings service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const rec = payload as Record<string, unknown>;
    const result = await updateOwnerBusinessListing(adminClient, auth.userId, {
      listing_id: rec.listing_id,
      action: rec.action,
      listing_kind: rec.listing_kind,
      relationship_role: rec.relationship_role,
      title: rec.title,
      category_slug: rec.category_slug,
      summary: rec.summary,
      website_url: rec.website_url,
      address: rec.address,
      province: rec.province,
      price_vnd: rec.price_vnd,
    });

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { listing: result.listing } },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error updating business listing', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
