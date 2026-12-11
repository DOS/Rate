import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_CLAIM_EVIDENCE_NOTE_MAX,
  PLACE_CLAIM_SUBMISSION_METHODS,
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

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildPlaceClaimsResponseHeaders(
    request,
    CLAIM_METHODS
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { headers } = buildPlaceClaimsResponseHeaders(request, CLAIM_METHODS);
  const { id } = await context.params;
  const placeId = typeof id === 'string' ? id.trim() : '';

  if (!isValidUuid(placeId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
      { status: 400, headers }
    );
  }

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
    if (targetResult.status === 503) {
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
    if (!optionalAuth.response.headers.get('cache-control')) {
      optionalAuth.response.headers.set('Cache-Control', 'private, no-store');
    }
    return optionalAuth.response;
  }
  const viewerUserId =
    optionalAuth.kind === 'authenticated' ? optionalAuth.auth.userId : null;
  const userRateClient =
    optionalAuth.kind === 'authenticated' ? optionalAuth.auth.rateClient : null;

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
    if (statusResult.status === 503) {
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
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { headers, origin, originAllowed } = buildPlaceClaimsResponseHeaders(
    request,
    CLAIM_METHODS
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  const { id } = await context.params;
  const placeId = typeof id === 'string' ? id.trim() : '';
  if (!isValidUuid(placeId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
      { status: 400, headers }
    );
  }

  const auth = await authenticatePlaceClaimUser(
    request,
    'submit place ownership claim',
    headers
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkPlaceClaimCreateRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many ownership claim requests. Please wait before submitting again.',
      headers,
      limit.retryAfterSeconds
    );
  }

  const bodyResult = await readBoundedJsonBody(request, 8_192);
  if (bodyResult.tooLarge) {
    return payloadTooLargeResponse(headers);
  }

  const payload = bodyResult.value;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
      { status: 400, headers }
    );
  }

  const record = payload as Record<string, unknown>;
  const rawMethod =
    typeof record.verification_method === 'string'
      ? record.verification_method.trim()
      : '';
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

  const emailResult = normalizeBusinessEmail(record.business_email);
  if (!emailResult.ok) {
    return NextResponse.json(
      { ok: false, error: emailResult.error, code: emailResult.code },
      { status: 400, headers }
    );
  }

  const evidenceNote =
    typeof record.evidence_note === 'string' && record.evidence_note.trim()
      ? sanitizePlacePhotoText(
          record.evidence_note,
          PLACE_CLAIM_EVIDENCE_NOTE_MAX
        )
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

  try {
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
      placeId,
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
  const { headers, origin, originAllowed } = buildPlaceClaimsResponseHeaders(
    request,
    CLAIM_METHODS
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  const { id } = await context.params;
  const placeId = typeof id === 'string' ? id.trim() : '';
  if (!isValidUuid(placeId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
      { status: 400, headers }
    );
  }

  const auth = await authenticatePlaceClaimUser(
    request,
    'verify place ownership DNS TXT record',
    headers
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkPlaceClaimVerifyRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many DNS TXT verification attempts. Please wait before trying again.',
      headers,
      limit.retryAfterSeconds
    );
  }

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

  try {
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
      placeId,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
