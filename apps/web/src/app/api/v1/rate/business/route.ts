import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  buildPublicPolicyRateLimitHeaders,
  buildRateLimitHeaders,
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  BUSINESS_MUTATION_RATE_LIMIT,
  BUSINESS_MUTATION_WINDOW_SECONDS,
  authenticateBusinessUser,
  buildBusinessApiResponseHeaders,
  checkBusinessMutationRateLimit,
  createOwnerBusiness,
  getBusinessesAdminClient,
  getOwnerBusinessWorkspace,
  updateOwnerBusiness,
} from '@/server/rate/businesses';

const log = createLogger('api.business');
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
    log.error('unexpected error handling business OPTIONS', {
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
      'view business workspace',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const adminClient = getBusinessesAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business profiles service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const result = await getOwnerBusinessWorkspace(adminClient, auth.userId);
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          businesses: result.businesses,
          legacy_claims: result.legacy_claims,
          reviews: result.reviews,
          ...(result.reviews_degraded ? { reviews_degraded: true } : {}),
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error loading business workspace', {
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
        BUSINESS_MUTATION_RATE_LIMIT,
        BUSINESS_MUTATION_WINDOW_SECONDS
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
      'create business profile',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkBusinessMutationRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many business profile requests. Please wait before trying again.',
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
          error: 'Business profiles service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const rec = payload as Record<string, unknown>;
    const result = await createOwnerBusiness(adminClient, auth.userId, {
      name: rec.name,
      legal_name: rec.legal_name,
      primary_type: rec.primary_type,
      business_roles: rec.business_roles,
      website_url: rec.website_url,
      country_code: rec.country_code,
      contact_email: rec.contact_email,
      contact_phone: rec.contact_phone,
      tax_id: rec.tax_id,
      description: rec.description,
      logo_url: rec.logo_url,
    });

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { business: result.business } },
      { status: 201, headers }
    );
  } catch (error) {
    log.error('unexpected error creating business profile', {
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
        BUSINESS_MUTATION_RATE_LIMIT,
        BUSINESS_MUTATION_WINDOW_SECONDS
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
      'update business profile',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkBusinessMutationRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many business profile updates. Please wait before trying again.',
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
          error: 'Business profiles service is not configured yet.',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const rec = payload as Record<string, unknown>;
    const result = await updateOwnerBusiness(adminClient, auth.userId, {
      business_id: rec.business_id,
      name: rec.name,
      legal_name: rec.legal_name,
      primary_type: rec.primary_type,
      business_roles: rec.business_roles,
      website_url: rec.website_url,
      country_code: rec.country_code,
      contact_email: rec.contact_email,
      contact_phone: rec.contact_phone,
      tax_id: rec.tax_id,
      description: rec.description,
      logo_url: rec.logo_url,
    });

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { business: result.business } },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error updating business profile', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
