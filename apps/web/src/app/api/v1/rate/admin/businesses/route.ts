import { NextRequest, NextResponse } from 'next/server';
import {
  ADMIN_BUSINESS_TRANSITION_STATUSES,
  ADMIN_LISTING_TRANSITION_STATUSES,
  isBusinessListingStatus,
  isBusinessVerificationStatus,
  type AdminBusinessTransitionStatus,
  type AdminListingTransitionStatus,
  type BusinessListingStatus,
  type BusinessVerificationStatus,
} from '@/lib/business-directory';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  buildBusinessApiResponseHeaders,
  getBusinessesAdminClient,
  listAdminBusinessListings,
  listAdminBusinesses,
  moderateAdminBusiness,
  moderateAdminBusinessListing,
  verifyBusinessAdminSecret,
} from '@/server/rate/businesses';
import { sanitizePlacePhotoText } from '@/server/rate/place-photos';

const log = createLogger('api.admin.businesses');
const METHODS = 'GET, PATCH, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildBusinessApiResponseHeaders(
    request,
    METHODS
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function GET(request: NextRequest) {
  const { headers } = buildBusinessApiResponseHeaders(request, METHODS);

  const secretCheck = verifyBusinessAdminSecret(request);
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

  const sp = request.nextUrl.searchParams;
  const entity = sp.get('entity')?.trim() || 'businesses';
  if (entity !== 'businesses' && entity !== 'listings') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid entity. Must be "businesses" or "listings".',
        code: 'INVALID_ENTITY',
      },
      { status: 400, headers }
    );
  }

  const rawLimit = Number.parseInt(sp.get('limit') ?? '50', 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(rawLimit, 100))
    : 50;
  const rawStatus = sp.get('status')?.trim() ?? '';

  const adminClient = getBusinessesAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: true,
        data: entity === 'businesses' ? { businesses: [] } : { listings: [] },
      },
      { status: 200, headers }
    );
  }

  if (entity === 'businesses') {
    let statusFilter: BusinessVerificationStatus | null = null;
    if (rawStatus) {
      if (!isBusinessVerificationStatus(rawStatus)) {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Invalid business status filter. Must be unverified, pending, verified, suspended, or revoked.',
            code: 'INVALID_STATUS',
          },
          { status: 400, headers }
        );
      }
      statusFilter = rawStatus;
    }

    const result = await listAdminBusinesses(adminClient, {
      status: statusFilter,
      limit,
    });
    if (!result.ok) {
      if (result.status === 503) {
        return NextResponse.json(
          { ok: true, data: { businesses: [] } },
          { status: 200, headers }
        );
      }
      return NextResponse.json(
        { ok: false, error: result.error, code: result.code },
        { status: result.status, headers }
      );
    }
    return NextResponse.json(
      { ok: true, data: { businesses: result.businesses } },
      { status: 200, headers }
    );
  }

  let listingStatus: BusinessListingStatus | null = null;
  if (rawStatus) {
    if (!isBusinessListingStatus(rawStatus)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid listing status filter. Must be draft, pending_review, approved, rejected, or archived.',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }
    listingStatus = rawStatus;
  }

  const result = await listAdminBusinessListings(adminClient, {
    status: listingStatus,
    limit,
  });
  if (!result.ok) {
    if (result.status === 503) {
      return NextResponse.json(
        { ok: true, data: { listings: [] } },
        { status: 200, headers }
      );
    }
    return NextResponse.json(
      { ok: false, error: result.error, code: result.code },
      { status: result.status, headers }
    );
  }
  return NextResponse.json(
    { ok: true, data: { listings: result.listings } },
    { status: 200, headers }
  );
}

export async function PATCH(request: NextRequest) {
  const { headers } = buildBusinessApiResponseHeaders(request, METHODS);

  const secretCheck = verifyBusinessAdminSecret(request);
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
  const entity = typeof record.entity === 'string' ? record.entity.trim() : '';
  if (entity !== 'business' && entity !== 'listing') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid entity. Must be "business" or "listing".',
        code: 'INVALID_ENTITY',
      },
      { status: 400, headers }
    );
  }

  const adminClient = getBusinessesAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Business moderation service is not configured yet.',
        code: 'schema_unavailable',
      },
      { status: 503, headers }
    );
  }

  const reviewedBy =
    typeof record.reviewed_by === 'string' && record.reviewed_by.trim()
      ? sanitizePlacePhotoText(record.reviewed_by, 120)
      : null;

  try {
    if (entity === 'business') {
      const businessId =
        typeof record.business_id === 'string' ? record.business_id.trim() : '';
      const status =
        typeof record.status === 'string' ? record.status.trim() : '';
      if (
        !(ADMIN_BUSINESS_TRANSITION_STATUSES as readonly string[]).includes(
          status
        )
      ) {
        return NextResponse.json(
          {
            ok: false,
            error:
              'Invalid status. Must be "verified", "suspended", or "revoked".',
            code: 'INVALID_STATUS',
          },
          { status: 400, headers }
        );
      }

      const result = await moderateAdminBusiness(adminClient, {
        businessId,
        status: status as AdminBusinessTransitionStatus,
        verifyDomain: record.verify_domain === true,
        reviewedBy,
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
    }

    const listingId =
      typeof record.listing_id === 'string' ? record.listing_id.trim() : '';
    const status =
      typeof record.status === 'string' ? record.status.trim() : '';
    if (
      !(ADMIN_LISTING_TRANSITION_STATUSES as readonly string[]).includes(status)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Invalid status. Must be "approved", "rejected", or "archived".',
          code: 'INVALID_STATUS',
        },
        { status: 400, headers }
      );
    }

    const moderationNote =
      typeof record.moderation_note === 'string'
        ? record.moderation_note
        : undefined;
    const itemId =
      typeof record.item_id === 'string' && record.item_id.trim()
        ? record.item_id.trim()
        : null;

    const result = await moderateAdminBusinessListing(adminClient, {
      listingId,
      status: status as AdminListingTransitionStatus,
      moderationNote,
      itemId,
      reviewedBy,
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
    log.error('unexpected error moderating business entity', {
      entity,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
