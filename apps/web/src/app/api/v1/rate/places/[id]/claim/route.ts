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
  PLACE_CLAIM_CREATE_RATE_LIMIT,
  PLACE_CLAIM_CREATE_WINDOW_SECONDS,
  PLACE_CLAIM_EVIDENCE_NOTE_MAX,
  PLACE_CLAIM_SUBMISSION_METHODS,
  PLACE_CLAIM_VERIFY_RATE_LIMIT,
  PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
  authenticatePlaceClaimUser,
  buildPlaceClaimsResponseHeaders,
  checkPlaceClaimCreateRateLimit,
  checkPlaceClaimVerifyRateLimit,
  createPendingPlaceClaim,
  getPlaceClaimStatus,
  getPlaceClaimsAdminClient,
  getPlaceClaimsReadClient,
  normalizeBusinessEmail,
  resolvePlaceClaimTarget,
  tryAuthenticateOptionalPlaceClaimUser,
  verifyOwnPendingDnsTxtClaim,
  type PlaceClaimSubmissionMethod,
} from '@/server/rate/place-claims';
import {
  isValidUuid,
  sanitizePlacePhotoText,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.claim');
const CLAIM_METHODS = 'GET, POST, PATCH, OPTIONS';
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

async function resolvePlaceIdParam(
  context: { params: Promise<{ id: string }> } | undefined
): Promise<
  { readonly ok: true; readonly placeId: string } | { readonly ok: false }
> {
  try {
    const resolved = await context?.params;
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      return { ok: false };
    }
    const rawId = Object.prototype.hasOwnProperty.call(resolved, 'id')
      ? (resolved as Record<string, unknown>).id
      : undefined;
    const placeId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!isValidUuid(placeId)) {
      return { ok: false };
    }
    return { ok: true, placeId };
  } catch {
    return { ok: false };
  }
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildPlaceClaimsResponseHeaders(request, CLAIM_METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    log.error('unexpected error handling place claim OPTIONS', {
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let placeId = '';

  try {
    const cors = buildPlaceClaimsResponseHeaders(request, CLAIM_METHODS);
    headers = cors.headers;

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const readClient = getPlaceClaimsReadClient();
    if (!readClient) {
      return NextResponse.json(
        {
          ok: true,
          data: {
            place_id: placeId,
            has_verified_owner: false,
            is_verified_owner: false,
            website_host: null,
            my_claim: null,
          },
        },
        { status: 200, headers }
      );
    }

    const targetResult = await resolvePlaceClaimTarget(readClient, placeId);
    if (!targetResult.ok) {
      if (
        targetResult.status === 503 &&
        targetResult.code === 'schema_unavailable'
      ) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              place_id: placeId,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: null,
              my_claim: null,
            },
          },
          { status: 200, headers }
        );
      }
      return NextResponse.json(
        { ok: false, error: targetResult.error, code: targetResult.code },
        { status: targetResult.status, headers }
      );
    }

    const optionalAuth = await tryAuthenticateOptionalPlaceClaimUser(
      request,
      headers
    );
    if (optionalAuth.kind === 'rejected') {
      return ensurePrivateNoStore(optionalAuth.response);
    }
    const viewerUserId =
      optionalAuth.kind === 'authenticated' ? optionalAuth.auth.userId : null;
    const userRateClient =
      optionalAuth.kind === 'authenticated'
        ? optionalAuth.auth.rateClient
        : null;

    const statusResult = await getPlaceClaimStatus(
      readClient,
      targetResult.target,
      viewerUserId,
      {
        userRateClient,
        adminClient: getPlaceClaimsAdminClient(),
      }
    );
    if (!statusResult.ok) {
      if (
        statusResult.status === 503 &&
        statusResult.code === 'schema_unavailable'
      ) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              place_id: placeId,
              has_verified_owner: false,
              is_verified_owner: false,
              website_host: targetResult.target.websiteHost,
              my_claim: null,
            },
          },
          { status: 200, headers }
        );
      }
      log.error('failed to read place claim status', {
        placeId,
        code: statusResult.code,
        status: statusResult.status,
      });
      return NextResponse.json(
        { ok: false, error: statusResult.error, code: statusResult.code },
        { status: statusResult.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: statusResult.data },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error reading place claim status', {
      placeId: placeId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let placeId = '';

  try {
    const cors = buildPlaceClaimsResponseHeaders(request, CLAIM_METHODS);
    headers = {
      ...cors.headers,
      ...buildPublicPolicyRateLimitHeaders(
        PLACE_CLAIM_CREATE_RATE_LIMIT,
        PLACE_CLAIM_CREATE_WINDOW_SECONDS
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

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const auth = await authenticatePlaceClaimUser(
      request,
      'submit place ownership claim',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkPlaceClaimCreateRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many ownership claim requests. Please wait before submitting again.',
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

    const bodyResult = await readBoundedJsonBody(request, 8_192);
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

    const record = payload as Record<string, unknown>;
    const ownMethod = Object.prototype.hasOwnProperty.call(
      record,
      'verification_method'
    )
      ? record.verification_method
      : undefined;
    const rawMethod = typeof ownMethod === 'string' ? ownMethod.trim() : '';
    if (
      !PLACE_CLAIM_SUBMISSION_METHODS.includes(
        rawMethod as PlaceClaimSubmissionMethod
      )
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid verification_method. Must be "domain_email", "dns_txt", or "manual_docs".',
          code: 'INVALID_VERIFICATION_METHOD',
        },
        { status: 400, headers }
      );
    }
    const verificationMethod = rawMethod as PlaceClaimSubmissionMethod;

    const ownBusinessEmail = Object.prototype.hasOwnProperty.call(
      record,
      'business_email'
    )
      ? record.business_email
      : undefined;
    const emailResult = normalizeBusinessEmail(ownBusinessEmail);
    if (!emailResult.ok) {
      return NextResponse.json(
        { ok: false, error: emailResult.error, code: emailResult.code },
        { status: 400, headers }
      );
    }

    const ownEvidenceNote = Object.prototype.hasOwnProperty.call(
      record,
      'evidence_note'
    )
      ? record.evidence_note
      : undefined;
    const evidenceNote =
      typeof ownEvidenceNote === 'string' && ownEvidenceNote.trim()
        ? sanitizePlacePhotoText(ownEvidenceNote, PLACE_CLAIM_EVIDENCE_NOTE_MAX)
        : null;

    const adminClient = getPlaceClaimsAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business claims service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const targetResult = await resolvePlaceClaimTarget(adminClient, placeId);
    if (!targetResult.ok) {
      return NextResponse.json(
        { ok: false, error: targetResult.error, code: targetResult.code },
        { status: targetResult.status, headers }
      );
    }

    const created = await createPendingPlaceClaim(
      adminClient,
      targetResult.target,
      auth.userId,
      {
        verificationMethod,
        businessEmail: emailResult.email,
        emailDomain: emailResult.domain,
        evidenceNote,
      }
    );

    if (!created.ok) {
      return NextResponse.json(
        { ok: false, error: created.error, code: created.code },
        { status: created.status, headers }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          claim: created.claim,
          ...(created.dnsTxtRecord
            ? { dns_txt_record: created.dnsTxtRecord }
            : {}),
        },
      },
      { status: 201, headers }
    );
  } catch (error) {
    log.error('unexpected error creating place ownership claim', {
      placeId: placeId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let placeId = '';

  try {
    const cors = buildPlaceClaimsResponseHeaders(request, CLAIM_METHODS);
    headers = {
      ...cors.headers,
      ...buildPublicPolicyRateLimitHeaders(
        PLACE_CLAIM_VERIFY_RATE_LIMIT,
        PLACE_CLAIM_VERIFY_WINDOW_SECONDS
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

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

    const auth = await authenticatePlaceClaimUser(
      request,
      'verify place ownership DNS TXT record',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkPlaceClaimVerifyRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many DNS TXT verification attempts. Please wait before trying again.',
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

    const adminClient = getPlaceClaimsAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Business claims service is not configured',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    const result = await verifyOwnPendingDnsTxtClaim(adminClient, {
      placeId,
      userId: auth.userId,
    });

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }

    return NextResponse.json(
      { ok: true, data: { claim: result.claim } },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error verifying place ownership DNS TXT claim', {
      placeId: placeId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
