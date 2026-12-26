import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_PHOTO_BUCKET,
  PLACE_PHOTO_MODERATION_REASON_MAX,
  batchLookupPlaceSummaries,
  buildPlacePhotosResponseHeaders,
  getPlacePhotosAdminClient,
  isSchemaUnavailableError,
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  sanitizePlacePhotoText,
  toPlacePhotoApiItem,
  validatePlacePhotoPostgrestEnvelope,
  verifyPlacePhotoAdminSecret,
  type PlacePhotoApiItem,
} from '@/server/rate/place-photos';

const log = createLogger('api.admin.place-photos');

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
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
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
  const { headers } = buildPlacePhotosResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );

  const secretCheck = verifyPlacePhotoAdminSecret(request);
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

  try {
    const adminClient = getPlacePhotosAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        { ok: true, data: { photos: [] } },
        { status: 200, headers }
      );
    }

    const filterParam = request.nextUrl.searchParams.get('filter') ?? 'queue';
    const rawLimit = Number.parseInt(
      request.nextUrl.searchParams.get('limit') ?? '50',
      10
    );
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, 100))
      : 50;

    let query = adminClient
      .schema('rate')
      .from('place_photos')
      .select(
        'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, report_count, created_at'
      )
      .order('created_at', { ascending: true })
      .limit(limit);

    if (filterParam === 'pending') {
      query = query.eq('status', 'pending');
    } else if (filterParam === 'reported') {
      query = query.gt('report_count', 0);
    } else if (filterParam === 'approved') {
      query = query.eq('status', 'approved');
    } else if (filterParam === 'rejected') {
      query = query.eq('status', 'rejected');
    } else {
      query = query.or('status.eq.pending,report_count.gt.0');
    }

    const queueEnvelope = validatePlacePhotoPostgrestEnvelope(await query, {
      expectArray: true,
    });
    if (!queueEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(queueEnvelope)) {
        return NextResponse.json(
          { ok: true, data: { photos: [] } },
          { status: 200, headers }
        );
      }
      const failureStatus = placePhotoPostgrestFailureStatus(queueEnvelope);
      log.error('failed to query moderation queue for place photos', {
        ...(queueEnvelope.status !== null
          ? { status: queueEnvelope.status }
          : {}),
        error: serializeError(queueEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load moderation queue',
          code: 'QUERY_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const rawPhotos: PlacePhotoApiItem[] = [];
    for (const raw of queueEnvelope.data) {
      if (!raw || typeof raw !== 'object') continue;
      const item = toPlacePhotoApiItem(raw as Record<string, unknown>, {
        includeModeration: true,
      });
      if (item) {
        rawPhotos.push(item);
      }
    }

    const placeSummaries = await batchLookupPlaceSummaries(
      adminClient,
      'master_products',
      rawPhotos.map((photo) => photo.place_id)
    );

    const photos: PlacePhotoApiItem[] = rawPhotos.map((photo) => {
      const summary = placeSummaries.get(photo.place_id.trim().toLowerCase());
      return {
        ...photo,
        place_title: summary?.place_title ?? null,
        place_slug: summary?.place_slug ?? null,
      };
    });

    return NextResponse.json(
      { ok: true, data: { photos } },
      { status: 200, headers }
    );
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return NextResponse.json(
        { ok: true, data: { photos: [] } },
        { status: 200, headers }
      );
    }
    log.error('unexpected error while loading place photo moderation queue', {
      error: serializeError(error),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      },
      { status: 500, headers }
    );
  }
}

async function handlePatch(request: NextRequest) {
  const { headers } = buildPlacePhotosResponseHeaders(
    request,
    'GET, PATCH, OPTIONS'
  );

  const secretCheck = verifyPlacePhotoAdminSecret(request);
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
  const photoId =
    typeof record.photo_id === 'string' ? record.photo_id.trim() : '';
  const action = typeof record.action === 'string' ? record.action.trim() : '';

  if (!isValidUuid(photoId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid photo_id', code: 'INVALID_PHOTO_ID' },
      { status: 400, headers }
    );
  }

  if (action !== 'approve' && action !== 'reject' && action !== 'delete') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid action. Must be "approve", "reject", or "delete".',
        code: 'INVALID_ACTION',
      },
      { status: 400, headers }
    );
  }

  const moderationReason =
    typeof record.moderation_reason === 'string' &&
    record.moderation_reason.trim()
      ? sanitizePlacePhotoText(
          record.moderation_reason,
          PLACE_PHOTO_MODERATION_REASON_MAX
        )
      : null;

  const adminClient = getPlacePhotosAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Place photos service is not configured',
        code: 'schema_unavailable',
      },
      { status: 503, headers }
    );
  }

  const fetchEnvelope = validatePlacePhotoPostgrestEnvelope(
    await adminClient
      .schema('rate')
      .from('place_photos')
      .select('id, place_id, storage_path, thumb_storage_path')
      .eq('id', photoId)
      .maybeSingle(),
    { expectArray: false }
  );

  if (!fetchEnvelope.ok) {
    if (isSchemaUnavailablePlacePhotoFailure(fetchEnvelope)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    const failureStatus = placePhotoPostgrestFailureStatus(fetchEnvelope);
    log.error('failed to fetch place photo for moderation', {
      photoId,
      ...(fetchEnvelope.status !== null
        ? { status: fetchEnvelope.status }
        : {}),
      error: serializeError(fetchEnvelope.error),
    });
    return NextResponse.json(
      { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
      { status: failureStatus, headers }
    );
  }

  const existing = fetchEnvelope.data;
  if (!existing) {
    return NextResponse.json(
      { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
      { status: 404, headers }
    );
  }

  if (action === 'delete') {
    const deleteEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .delete()
        .eq('id', photoId),
      { expectArray: null }
    );

    if (!deleteEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(deleteEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = placePhotoPostgrestFailureStatus(deleteEnvelope);
      log.error('admin failed to delete place photo', {
        photoId,
        ...(deleteEnvelope.status !== null
          ? { status: deleteEnvelope.status }
          : {}),
        error: serializeError(deleteEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not delete photo',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'DELETE_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const pathsToRemove = [
      existing.storage_path,
      existing.thumb_storage_path,
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (pathsToRemove.length > 0) {
      await adminClient.storage
        .from(PLACE_PHOTO_BUCKET)
        .remove(pathsToRemove)
        .catch(() => undefined);
    }

    return NextResponse.json(
      { ok: true, data: { deleted: true, id: photoId } },
      { status: 200, headers }
    );
  }

  const nowIso = new Date().toISOString();
  const updateFields =
    action === 'approve'
      ? {
          status: 'approved',
          moderation_reason: null,
          moderated_by: 'admin',
          moderated_at: nowIso,
          updated_at: nowIso,
        }
      : {
          status: 'rejected',
          is_primary: false,
          moderation_reason: moderationReason ?? 'Rejected by moderator',
          moderated_by: 'admin',
          moderated_at: nowIso,
          updated_at: nowIso,
        };

  const updateEnvelope = validatePlacePhotoPostgrestEnvelope(
    await adminClient
      .schema('rate')
      .from('place_photos')
      .update(updateFields)
      .eq('id', photoId)
      .select(
        'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, report_count, created_at'
      )
      .single(),
    { expectArray: false }
  );

  if (!updateEnvelope.ok) {
    if (isSchemaUnavailablePlacePhotoFailure(updateEnvelope)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    const failureStatus = placePhotoPostgrestFailureStatus(updateEnvelope);
    log.error('admin failed to moderate place photo', {
      photoId,
      action,
      ...(updateEnvelope.status !== null
        ? { status: updateEnvelope.status }
        : {}),
      error: serializeError(updateEnvelope.error),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not moderate photo',
        code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
      },
      { status: failureStatus, headers }
    );
  }

  const photoItem = updateEnvelope.data
    ? toPlacePhotoApiItem(updateEnvelope.data, {
        includeModeration: true,
      })
    : null;
  if (!photoItem) {
    log.error('admin moderation update returned invalid place photo row', {
      photoId,
      action,
    });
    return NextResponse.json(
      { ok: false, error: 'Could not moderate photo', code: 'QUERY_FAILED' },
      { status: 503, headers }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      data: {
        photo: photoItem,
      },
    },
    { status: 200, headers }
  );
}

export async function OPTIONS(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleOptions(request));
  } catch (error) {
    log.error('unexpected error handling admin place photos OPTIONS', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleGet(request));
  } catch (error) {
    log.error('unexpected error handling admin place photos GET', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}

export async function PATCH(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handlePatch(request));
  } catch (error) {
    log.error('unexpected error handling admin place photos PATCH', {
      error: serializeError(error),
    });
    return internalErrorResponse();
  }
}
