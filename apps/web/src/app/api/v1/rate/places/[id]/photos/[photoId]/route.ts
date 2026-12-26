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
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  toPlacePhotoApiItem,
  validatePlacePhotoPostgrestEnvelope,
  verifyPlacePhotoAdminSecret,
  verifyVerifiedPlaceOwner,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos.item');
const PHOTO_ITEM_METHODS = 'PATCH, DELETE, OPTIONS';
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

async function resolvePhotoRouteParams(
  context: { params: Promise<{ id: string; photoId: string }> } | undefined
): Promise<
  | { readonly ok: true; readonly placeId: string; readonly photoId: string }
  | { readonly ok: false }
> {
  try {
    const resolved = await context?.params;
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
      return { ok: false };
    }
    const rawId = Object.prototype.hasOwnProperty.call(resolved, 'id')
      ? (resolved as Record<string, unknown>).id
      : undefined;
    const rawPhotoId = Object.prototype.hasOwnProperty.call(resolved, 'photoId')
      ? (resolved as Record<string, unknown>).photoId
      : undefined;
    const placeId = typeof rawId === 'string' ? rawId.trim() : '';
    const photoId = typeof rawPhotoId === 'string' ? rawPhotoId.trim() : '';
    if (!isValidUuid(placeId) || !isValidUuid(photoId)) {
      return { ok: false };
    }
    return { ok: true, placeId, photoId };
  } catch {
    return { ok: false };
  }
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildPlacePhotosResponseHeaders(request, PHOTO_ITEM_METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    log.error('unexpected error handling place photo item OPTIONS', {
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
  context: { params: Promise<{ id: string; photoId: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let placeId = '';
  let cleanPhotoId = '';

  try {
    const cors = buildPlacePhotosResponseHeaders(request, PHOTO_ITEM_METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }

    const paramsResult = await resolvePhotoRouteParams(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place or photo ID', code: 'INVALID_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;
    cleanPhotoId = paramsResult.photoId;

    const auth = await authenticatePlacePhotoUser(
      request,
      'update place photo',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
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

    const ownerCheck = await verifyVerifiedPlaceOwner(
      adminClient,
      placeId,
      auth.userId
    );
    if (!ownerCheck.ok) {
      return NextResponse.json(
        { ok: false, error: ownerCheck.error, code: ownerCheck.code },
        { status: ownerCheck.status, headers }
      );
    }
    if (!ownerCheck.isOwner) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Only verified owners of this place can set the primary photo.',
          code: 'OWNER_VERIFICATION_REQUIRED',
        },
        { status: 403, headers }
      );
    }

    const bodyResult = await readBoundedJsonBody(request, 8_192);
    if (bodyResult.tooLarge) {
      return ensurePrivateNoStore(payloadTooLargeResponse(headers));
    }

    const payload = bodyResult.value;
    const rawIsPrimary =
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      Object.prototype.hasOwnProperty.call(payload, 'is_primary')
        ? (payload as Record<string, unknown>).is_primary
        : undefined;
    if (typeof rawIsPrimary !== 'boolean') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Field "is_primary" (boolean) is required.',
          code: 'INVALID_BODY',
        },
        { status: 400, headers }
      );
    }
    const setPrimary = rawIsPrimary === true;

    const fetchEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .select('id, place_id, status, is_primary')
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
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
      log.error('failed to fetch place photo for PATCH', {
        placeId,
        photoId: cleanPhotoId,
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
      const clearEnvelope = validatePlacePhotoPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('place_photos')
          .update({ is_primary: false, updated_at: new Date().toISOString() })
          .eq('place_id', placeId)
          .eq('is_primary', true),
        { expectArray: null }
      );

      if (!clearEnvelope.ok) {
        if (isSchemaUnavailablePlacePhotoFailure(clearEnvelope)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Place photos schema is not available yet',
              code: 'schema_unavailable',
            },
            { status: 503, headers }
          );
        }
        const failureStatus = placePhotoPostgrestFailureStatus(clearEnvelope);
        log.error('failed to clear existing primary place photo', {
          placeId,
          ...(clearEnvelope.status !== null
            ? { status: clearEnvelope.status }
            : {}),
          error: serializeError(clearEnvelope.error),
        });
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not update primary photo',
            code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
          },
          { status: failureStatus, headers }
        );
      }
    }

    const updateEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .update({
          is_primary: setPrimary,
          updated_at: new Date().toISOString(),
        })
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
        .select(
          'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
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
      log.error('failed to set primary place photo', {
        placeId,
        photoId: cleanPhotoId,
        ...(updateEnvelope.status !== null
          ? { status: updateEnvelope.status }
          : {}),
        error: serializeError(updateEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not update primary photo',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const updated = updateEnvelope.data;

    const photoItem =
      updated && typeof updated === 'object'
        ? toPlacePhotoApiItem(updated as Record<string, unknown>, {
            viewerUserId: auth.userId,
          })
        : null;
    if (!photoItem) {
      log.error('failed to serialize updated place photo', {
        placeId,
        photoId: cleanPhotoId,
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
          photo: photoItem,
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    log.error('unexpected error updating place photo', {
      placeId: placeId || undefined,
      photoId: cleanPhotoId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string; photoId: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let placeId = '';
  let cleanPhotoId = '';

  try {
    const cors = buildPlacePhotosResponseHeaders(request, PHOTO_ITEM_METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }

    const paramsResult = await resolvePhotoRouteParams(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place or photo ID', code: 'INVALID_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;
    cleanPhotoId = paramsResult.photoId;

    const adminAuth = verifyPlacePhotoAdminSecret(request);
    let callerUserId: string | null = null;
    if (!adminAuth.authorized) {
      const auth = await authenticatePlacePhotoUser(
        request,
        'delete place photo',
        headers
      );
      if (!auth.ok) {
        return ensurePrivateNoStore(auth.response);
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

    const fetchEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .select('id, place_id, uploader_id, storage_path, thumb_storage_path')
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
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
      log.error('failed to fetch place photo for DELETE', {
        placeId,
        photoId: cleanPhotoId,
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

    const deleteEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .delete()
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId),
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
      log.error('failed to delete place photo row', {
        placeId,
        photoId: cleanPhotoId,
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
      try {
        const { error: storageError } = await adminClient.storage
          .from(PLACE_PHOTO_BUCKET)
          .remove(pathsToRemove);
        if (storageError) {
          log.warn(
            'deleted place_photos row but storage cleanup reported error',
            {
              placeId,
              photoId: cleanPhotoId,
              error: serializeError(storageError),
            }
          );
        }
      } catch (storageError) {
        log.warn('deleted place_photos row but storage cleanup threw error', {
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
  } catch (error) {
    log.error('unexpected error deleting place photo', {
      placeId: placeId || undefined,
      photoId: cleanPhotoId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
