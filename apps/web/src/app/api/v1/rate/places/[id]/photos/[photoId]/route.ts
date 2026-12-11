import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_PHOTO_BUCKET,
  authenticatePlacePhotoUser,
  buildPlacePhotosResponseHeaders,
  getPlacePhotosAdminClient,
  isSchemaUnavailableError,
  isValidUuid,
  isVerifiedPlaceOwner,
  toPlacePhotoApiItem,
  verifyPlacePhotoAdminSecret,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos.item');

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'PATCH, DELETE, OPTIONS'
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string; photoId: string }> }
) {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'PATCH, DELETE, OPTIONS'
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  const { id, photoId } = await context.params;
  const placeId = typeof id === 'string' ? id.trim() : '';
  const cleanPhotoId = typeof photoId === 'string' ? photoId.trim() : '';

  if (!isValidUuid(placeId) || !isValidUuid(cleanPhotoId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid place or photo ID', code: 'INVALID_ID' },
      { status: 400, headers }
    );
  }

  const auth = await authenticatePlacePhotoUser(
    request,
    'update place photo',
    headers
  );
  if (!auth.ok) {
    return auth.response;
  }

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

  const isOwner = await isVerifiedPlaceOwner(adminClient, placeId, auth.userId);
  if (!isOwner) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Only verified owners of this place can set the primary photo.',
        code: 'OWNER_VERIFICATION_REQUIRED',
      },
      { status: 403, headers }
    );
  }

  const bodyResult = await readBoundedJsonBody(request, 8_192);
  if (bodyResult.tooLarge) {
    return payloadTooLargeResponse(headers);
  }

  const payload = bodyResult.value;
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    typeof (payload as Record<string, unknown>).is_primary !== 'boolean'
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Field "is_primary" (boolean) is required.',
        code: 'INVALID_BODY',
      },
      { status: 400, headers }
    );
  }
  const setPrimary = (payload as Record<string, unknown>).is_primary === true;

  const { data: existing, error: fetchError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .select('id, place_id, status, is_primary')
    .eq('id', cleanPhotoId)
    .eq('place_id', placeId)
    .maybeSingle();

  if (fetchError) {
    if (isSchemaUnavailableError(fetchError)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    log.error('failed to fetch place photo for PATCH', {
      placeId,
      photoId: cleanPhotoId,
      error: serializeError(fetchError),
    });
    return NextResponse.json(
      { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
      { status: 500, headers }
    );
  }

  if (!existing) {
    return NextResponse.json(
      { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
      { status: 404, headers }
    );
  }

  if (setPrimary && existing.status !== 'approved') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Only approved photos can be set as primary.',
        code: 'PHOTO_NOT_APPROVED',
      },
      { status: 400, headers }
    );
  }

  if (setPrimary) {
    const { error: clearError } = await adminClient
      .schema('rate')
      .from('place_photos')
      .update({ is_primary: false, updated_at: new Date().toISOString() })
      .eq('place_id', placeId)
      .eq('is_primary', true);

    if (clearError) {
      log.error('failed to clear existing primary place photo', {
        placeId,
        error: serializeError(clearError),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not update primary photo',
          code: 'UPDATE_FAILED',
        },
        { status: 500, headers }
      );
    }
  }

  const { data: updated, error: updateError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .update({ is_primary: setPrimary, updated_at: new Date().toISOString() })
    .eq('id', cleanPhotoId)
    .eq('place_id', placeId)
    .select(
      'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
    )
    .single();

  if (updateError) {
    log.error('failed to set primary place photo', {
      placeId,
      photoId: cleanPhotoId,
      error: serializeError(updateError),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not update primary photo',
        code: 'UPDATE_FAILED',
      },
      { status: 500, headers }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      data: {
        photo: toPlacePhotoApiItem(updated as Record<string, unknown>, {
          viewerUserId: auth.userId,
        }),
      },
    },
    { status: 200, headers }
  );
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string; photoId: string }> }
) {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'PATCH, DELETE, OPTIONS'
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }

  const { id, photoId } = await context.params;
  const placeId = typeof id === 'string' ? id.trim() : '';
  const cleanPhotoId = typeof photoId === 'string' ? photoId.trim() : '';

  if (!isValidUuid(placeId) || !isValidUuid(cleanPhotoId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid place or photo ID', code: 'INVALID_ID' },
      { status: 400, headers }
    );
  }

  const adminAuth = verifyPlacePhotoAdminSecret(request);
  let callerUserId: string | null = null;
  if (!adminAuth.authorized) {
    const auth = await authenticatePlacePhotoUser(
      request,
      'delete place photo',
      headers
    );
    if (!auth.ok) {
      return auth.response;
    }
    callerUserId = auth.userId;
  }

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

  const { data: existing, error: fetchError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .select('id, place_id, uploader_id, storage_path, thumb_storage_path')
    .eq('id', cleanPhotoId)
    .eq('place_id', placeId)
    .maybeSingle();

  if (fetchError) {
    if (isSchemaUnavailableError(fetchError)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    log.error('failed to fetch place photo for DELETE', {
      placeId,
      photoId: cleanPhotoId,
      error: serializeError(fetchError),
    });
    return NextResponse.json(
      { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
      { status: 500, headers }
    );
  }

  if (!existing) {
    return NextResponse.json(
      { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
      { status: 404, headers }
    );
  }

  if (!adminAuth.authorized && existing.uploader_id !== callerUserId) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Only the uploader or an administrator can delete this photo.',
        code: 'FORBIDDEN',
      },
      { status: 403, headers }
    );
  }

  const { error: deleteError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .delete()
    .eq('id', cleanPhotoId)
    .eq('place_id', placeId);

  if (deleteError) {
    log.error('failed to delete place photo row', {
      placeId,
      photoId: cleanPhotoId,
      error: serializeError(deleteError),
    });
    return NextResponse.json(
      { ok: false, error: 'Could not delete photo', code: 'DELETE_FAILED' },
      { status: 500, headers }
    );
  }

  const pathsToRemove = [
    existing.storage_path,
    existing.thumb_storage_path,
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  if (pathsToRemove.length > 0) {
    const { error: storageError } = await adminClient.storage
      .from(PLACE_PHOTO_BUCKET)
      .remove(pathsToRemove);
    if (storageError) {
      log.warn('deleted place_photos row but storage cleanup reported error', {
        placeId,
        photoId: cleanPhotoId,
        error: serializeError(storageError),
      });
    }
  }

  return NextResponse.json(
    {
      ok: true,
      data: {
        deleted: true,
        id: cleanPhotoId,
      },
    },
    { status: 200, headers }
  );
}
