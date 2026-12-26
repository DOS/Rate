import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_CLAIM_REVIEWED_BY_MAX,
  PLACE_CLAIM_REVIEW_NOTE_MAX,
  PLACE_CLAIM_REVIEW_STATUSES,
  PLACE_CLAIM_STATUSES,
  buildPlaceClaimsResponseHeaders,
  getPlaceClaimsAdminClient,
  listAdminPlaceClaims,
  reviewAdminPlaceClaim,
  verifyPlaceClaimAdminSecret,
  type PlaceClaimReviewStatus,
  type PlaceClaimStatus,
} from '@/server/rate/place-claims';
import {
  isValidUuid,
  sanitizePlacePhotoText,
} from '@/server/rate/place-photos';

const log = createLogger('api.admin.place-claims');

// DOS/Rate#4098: every exported handler runs inside a top-level try/catch so an
// unexpected throw (header building, params, auth, body read or DB client)
// returns a sanitized 500 with `Cache-Control: private, no-store`, never a raw
// error message or a cacheable framework error page.
const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
  });

function ensurePrivateNoStore<T extends Response>(response: T): T {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function internalErrorResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: { ...FALLBACK_NO_STORE_HEADERS } }
  );
}

async function handleOptions(request: NextRequest) {
  const { headers, origin, originAllowed } = buildPlaceClaimsResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

async function handleGet(request: NextRequest) {
  const { headers } = buildPlaceClaimsResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );

  const secretCheck = verifyPlaceClaimAdminSecret(request);
  if (!secretCheck.configured) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (!secretCheck.authorized) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
    );
  }

  const rawStatus = request.nextUrl.searchParams.get('status')?.trim() ?? '';
  let statusFilter: PlaceClaimStatus | null = null;
  if (rawStatus !== '') {
    if (!PLACE_CLAIM_STATUSES.includes(rawStatus as PlaceClaimStatus)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid status filter. Must be "pending", "verified", "rejected", or "revoked".',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }
    statusFilter = rawStatus as PlaceClaimStatus;
  }

  const rawLimit = Number.parseInt(
    request.nextUrl.searchParams.get('limit') ?? '50',
    10
  );
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(rawLimit, 100))
    : 50;

  const adminClient = getPlaceClaimsAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      { ok: true, data: { claims: [] } },
      { status: 200, headers }
    );
  }

  const result = await listAdminPlaceClaims(adminClient, {
    status: statusFilter,
    limit,
  });
  if (!result.ok) {
    if (result.status === 503 && result.code === 'schema_unavailable') {
      return NextResponse.json(
        { ok: true, data: { claims: [] } },
        { status: 200, headers }
      );
    }
    log.error('failed to query business claims queue', {
      code: result.code,
      status: result.status,
    });
    return NextResponse.json(
      { ok: false, error: result.error, code: result.code },
      { status: result.status, headers }
    );
  }

  return NextResponse.json(
    { ok: true, data: { claims: result.claims } },
    { status: 200, headers }
  );
}

async function handlePatch(request: NextRequest) {
  const { headers } = buildPlaceClaimsResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );

  const secretCheck = verifyPlaceClaimAdminSecret(request);
  if (!secretCheck.configured) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      },
      { status: 503, headers }
    );
  }
  if (!secretCheck.authorized) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      },
      { status: 401, headers }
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
  const claimId =
    typeof record.claim_id === 'string' ? record.claim_id.trim() : '';
  const status = typeof record.status === 'string' ? record.status.trim() : '';

  if (!isValidUuid(claimId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid claim_id', code: 'INVALID_CLAIM_ID' },
      { status: 400, headers }
    );
  }

  if (!PLACE_CLAIM_REVIEW_STATUSES.includes(status as PlaceClaimReviewStatus)) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid status. Must be "verified", "rejected", or "revoked".',
        code: 'INVALID_STATUS',
      },
      { status: 400, headers }
    );
  }

  const reviewedBy =
    typeof record.reviewed_by === 'string' && record.reviewed_by.trim()
      ? sanitizePlacePhotoText(record.reviewed_by, PLACE_CLAIM_REVIEWED_BY_MAX)
      : null;

  const note =
    typeof record.note === 'string' && record.note.trim()
      ? sanitizePlacePhotoText(record.note, PLACE_CLAIM_REVIEW_NOTE_MAX)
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
    const result = await reviewAdminPlaceClaim(adminClient, {
      claimId,
      status: status as PlaceClaimReviewStatus,
      reviewedBy,
      note,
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
    log.error('unexpected error reviewing place claim', {
      claimId,
      status,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function OPTIONS(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleOptions(request));
  } catch (error) {
    log.error('unexpected error handling admin place claims OPTIONS', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleGet(request));
  } catch (error) {
    log.error('unexpected error handling admin place claims GET', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function PATCH(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handlePatch(request));
  } catch (error) {
    log.error('unexpected error handling admin place claims PATCH', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}
