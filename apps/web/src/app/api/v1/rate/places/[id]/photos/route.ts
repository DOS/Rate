import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { REVIEW_IMAGES_MAX } from '@/lib/rate-domain-core';
import { createLogger, serializeError } from '@/lib/logger';
import { rateLimitExceededResponse } from '@/server/rate/api-handler';
import {
  PLACE_PHOTO_MAX_BYTES,
  PlacePhotoValidationError,
  processPlacePhoto,
} from '@/server/rate/place-photo-processor';
import {
  PLACE_PHOTO_BUCKET,
  authenticatePlacePhotoUser,
  buildPlacePhotosResponseHeaders,
  checkPlaceExists,
  checkPlacePhotoUploadRateLimit,
  getPlacePhotosAdminClient,
  getPlacePhotosReadClient,
  isLegacyApiKeyDisabledError,
  isSchemaUnavailableError,
  isValidUuid,
  isVerifiedPlaceOwner,
  resolveUploaderDisplayName,
  toPlacePhotoApiItem,
  tryAuthenticateOptionalPlacePhotoUser,
  verifyReviewForPlaceAndAuthor,
  type PlacePhotoApiItem,
  type PlacePhotoSource,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos');
const MAX_MULTIPART_CONTENT_LENGTH = PLACE_PHOTO_MAX_BYTES + 65_536;

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'GET, POST, OPTIONS'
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
  const { headers } = buildPlacePhotosResponseHeaders(
    request,
    'GET, POST, OPTIONS'
  );
  const { id } = await context.params;
  const placeId = typeof id === 'string' ? id.trim() : '';

  if (!isValidUuid(placeId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
      { status: 400, headers }
    );
  }

  const readClient = getPlacePhotosReadClient();
  if (!readClient) {
    return NextResponse.json(
      {
        ok: true,
        data: {
          photos: [],
          own_photo_count: 0,
          my_photos: [],
        },
      },
      { status: 200, headers }
    );
  }

  const optionalAuth = await tryAuthenticateOptionalPlacePhotoUser(
    request,
    headers
  );
  const viewerUserId = optionalAuth?.userId ?? null;

  try {
    const { data: approvedRows, error: approvedError } = await readClient
      .schema('rate')
      .from('place_photos')
      .select(
        'id, place_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
      )
      .eq('place_id', placeId)
      .eq('status', 'approved')
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(48);

    if (approvedError) {
      if (isSchemaUnavailableError(approvedError)) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              photos: [],
              own_photo_count: 0,
              my_photos: [],
            },
          },
          { status: 200, headers }
        );
      }
      log.error('failed to query approved place photos', {
        placeId,
        error: serializeError(approvedError),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load place photos',
          code: 'QUERY_FAILED',
        },
        { status: 500, headers }
      );
    }

    const photos: PlacePhotoApiItem[] = [];
    for (const raw of Array.isArray(approvedRows) ? approvedRows : []) {
      if (!raw || typeof raw !== 'object') continue;
      const item = toPlacePhotoApiItem(raw as Record<string, unknown>, {
        viewerUserId,
      });
      if (item && item.status === 'approved') {
        photos.push(item);
      }
    }

    const myPhotos: PlacePhotoApiItem[] = [];
    if (viewerUserId) {
      const adminClient = getPlacePhotosAdminClient();
      if (!adminClient) {
        log.warn(
          'skipping my_photos query because place-photos admin client is unavailable',
          { placeId }
        );
      } else {
        try {
          const { data: ownRows, error: ownError } = await adminClient
            .schema('rate')
            .from('place_photos')
            .select(
              'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, created_at'
            )
            .eq('place_id', placeId)
            .eq('uploader_id', viewerUserId)
            .in('status', ['pending', 'rejected'])
            .order('created_at', { ascending: false })
            .limit(24);

          if (ownError) {
            if (
              isSchemaUnavailableError(ownError) ||
              isLegacyApiKeyDisabledError(ownError)
            ) {
              log.warn(
                'degrading my_photos to empty list due to unavailable admin key or schema',
                {
                  placeId,
                  error: serializeError(ownError),
                }
              );
            } else {
              log.warn(
                'failed to query own place photos; degrading my_photos to empty list',
                {
                  placeId,
                  error: serializeError(ownError),
                }
              );
            }
          } else if (Array.isArray(ownRows)) {
            for (const raw of ownRows) {
              if (!raw || typeof raw !== 'object') continue;
              const item = toPlacePhotoApiItem(raw as Record<string, unknown>, {
                viewerUserId,
              });
              if (item) {
                myPhotos.push(item);
              }
            }
          }
        } catch (myError) {
          log.warn(
            'unexpected error querying own place photos; degrading my_photos to empty list',
            {
              placeId,
              error: serializeError(myError),
            }
          );
        }
      }
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          photos,
          own_photo_count: photos.length,
          my_photos: myPhotos,
        },
      },
      { status: 200, headers }
    );
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: true,
          data: {
            photos: [],
            own_photo_count: 0,
            my_photos: [],
          },
        },
        { status: 200, headers }
      );
    }
    log.error('unexpected error reading place photos', {
      placeId,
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
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'GET, POST, OPTIONS'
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

  const auth = await authenticatePlacePhotoUser(
    request,
    'upload place photos',
    headers
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkPlacePhotoUploadRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many photo uploads. Please wait before uploading again.',
      headers,
      limit.retryAfterSeconds
    );
  }

  const adminClient = getPlacePhotosAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Photo storage service is not configured',
        code: 'schema_unavailable',
      },
      { status: 503, headers }
    );
  }

  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null && rawContentLength.trim() !== '') {
    const parsedLength = Number.parseInt(rawContentLength.trim(), 10);
    if (
      Number.isFinite(parsedLength) &&
      parsedLength > MAX_MULTIPART_CONTENT_LENGTH
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Photo upload exceeds the 5 MB maximum file size.',
          code: 'FILE_TOO_LARGE',
        },
        { status: 413, headers }
      );
    }
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid multipart form data',
        code: 'INVALID_FORM_DATA',
      },
      { status: 400, headers }
    );
  }

  const rightsGranted = formData.get('rights_granted');
  if (rightsGranted !== 'true') {
    return NextResponse.json(
      {
        ok: false,
        error:
          'You must confirm that you own the rights and grant permission to display this photo.',
        code: 'RIGHTS_REQUIRED',
      },
      { status: 400, headers }
    );
  }

  const rawSource = formData.get('source');
  const sourceValue =
    rawSource === null || rawSource === ''
      ? 'review'
      : String(rawSource).trim();
  if (sourceValue !== 'review' && sourceValue !== 'owner') {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid photo source. Must be "review" or "owner".',
        code: 'INVALID_SOURCE',
      },
      { status: 400, headers }
    );
  }
  const source: PlacePhotoSource = sourceValue;

  const rawReviewId = formData.get('review_id');
  let reviewId: string | null = null;
  if (rawReviewId !== null && String(rawReviewId).trim() !== '') {
    const candidate = String(rawReviewId).trim();
    if (!isValidUuid(candidate)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid review_id', code: 'INVALID_REVIEW_ID' },
        { status: 400, headers }
      );
    }
    reviewId = candidate;
  }

  const fileEntry = formData.get('file');
  if (
    !fileEntry ||
    typeof fileEntry === 'string' ||
    typeof fileEntry.arrayBuffer !== 'function'
  ) {
    return NextResponse.json(
      { ok: false, error: 'Photo file is required', code: 'MISSING_FILE' },
      { status: 400, headers }
    );
  }

  if (
    typeof fileEntry.size === 'number' &&
    fileEntry.size > PLACE_PHOTO_MAX_BYTES
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Photo exceeds the 5 MB maximum file size.',
        code: 'FILE_TOO_LARGE',
      },
      { status: 413, headers }
    );
  }

  const placeCheck = await checkPlaceExists(adminClient, placeId);
  if (placeCheck.schemaUnavailable) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Place photos schema is not available yet',
        code: 'schema_unavailable',
      },
      { status: 503, headers }
    );
  }
  if (!placeCheck.exists) {
    return NextResponse.json(
      { ok: false, error: 'Place not found', code: 'PLACE_NOT_FOUND' },
      { status: 404, headers }
    );
  }

  if (source === 'owner') {
    const verifiedOwner = await isVerifiedPlaceOwner(
      adminClient,
      placeId,
      auth.userId
    );
    if (!verifiedOwner) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Only verified owners of this place can upload owner photos.',
          code: 'OWNER_VERIFICATION_REQUIRED',
        },
        { status: 403, headers }
      );
    }
  }

  // Validate review ownership and place match, then enforce max REVIEW_IMAGES_MAX (6) photos per (place_id, review_id)
  if (reviewId) {
    const reviewCheck = await verifyReviewForPlaceAndAuthor(
      adminClient,
      placeId,
      reviewId,
      auth.userId
    );
    if (!reviewCheck.ok) {
      return NextResponse.json(
        { ok: false, error: reviewCheck.error, code: reviewCheck.code },
        { status: reviewCheck.status, headers }
      );
    }

    const { count, error: countError } = await adminClient
      .schema('rate')
      .from('place_photos')
      .select('id', { count: 'exact', head: true })
      .eq('place_id', placeId)
      .eq('review_id', reviewId);

    if (countError) {
      if (isSchemaUnavailableError(countError)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      log.error('failed to count existing review photos', {
        placeId,
        reviewId,
        error: serializeError(countError),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not validate photo limit',
          code: 'COUNT_FAILED',
        },
        { status: 500, headers }
      );
    }

    if (typeof count === 'number' && count >= REVIEW_IMAGES_MAX) {
      return NextResponse.json(
        {
          ok: false,
          error: `A maximum of ${REVIEW_IMAGES_MAX} photos is allowed per review.`,
          code: 'MAX_PHOTOS_EXCEEDED',
        },
        { status: 400, headers }
      );
    }
  }

  let processed;
  try {
    const rawBuffer = Buffer.from(await fileEntry.arrayBuffer());
    processed = await processPlacePhoto(rawBuffer);
  } catch (error) {
    if (error instanceof PlacePhotoValidationError) {
      return NextResponse.json(
        { ok: false, error: error.message, code: error.code },
        { status: error.status, headers }
      );
    }
    log.error('unexpected error processing place photo', {
      placeId,
      error: serializeError(error),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Failed to process photo',
        code: 'PROCESSING_FAILED',
      },
      { status: 400, headers }
    );
  }

  const photoId = randomUUID();
  const storagePath = `${placeId}/${photoId}.webp`;
  const thumbStoragePath = `${placeId}/${photoId}_thumb.webp`;

  const storageBucket = adminClient.storage.from(PLACE_PHOTO_BUCKET);

  const mainUpload = await storageBucket.upload(storagePath, processed.buffer, {
    contentType: processed.mimeType,
    cacheControl: '31536000',
    upsert: false,
  });
  if (mainUpload.error) {
    log.error('failed to upload main place photo to storage', {
      placeId,
      photoId,
      error: serializeError(mainUpload.error),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Failed to store uploaded photo',
        code: 'STORAGE_UPLOAD_FAILED',
      },
      { status: 502, headers }
    );
  }

  const thumbUpload = await storageBucket.upload(
    thumbStoragePath,
    processed.thumbBuffer,
    {
      contentType: processed.mimeType,
      cacheControl: '31536000',
      upsert: false,
    }
  );
  if (thumbUpload.error) {
    await storageBucket.remove([storagePath]).catch(() => undefined);
    log.error('failed to upload thumbnail place photo to storage', {
      placeId,
      photoId,
      error: serializeError(thumbUpload.error),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Failed to store photo thumbnail',
        code: 'STORAGE_UPLOAD_FAILED',
      },
      { status: 502, headers }
    );
  }

  const nowIso = new Date().toISOString();
  const status = source === 'owner' ? 'approved' : 'pending';
  const uploaderDisplayName = resolveUploaderDisplayName({
    user_metadata:
      auth.user && typeof auth.user === 'object'
        ? (auth.user.user_metadata as Record<string, unknown> | null)
        : null,
    email: auth.email,
  });

  const insertPayload = {
    id: photoId,
    place_id: placeId,
    uploader_id: auth.userId,
    uploader_display_name: uploaderDisplayName,
    source,
    review_id: reviewId,
    storage_path: storagePath,
    thumb_storage_path: thumbStoragePath,
    width: processed.width,
    height: processed.height,
    size_bytes: processed.sizeBytes,
    mime_type: processed.mimeType,
    status,
    is_primary: false,
    rights_granted_at: nowIso,
    report_count: 0,
  };

  const { data: insertedRow, error: insertError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .insert(insertPayload)
    .select(
      'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, created_at'
    )
    .single();

  if (insertError) {
    await storageBucket
      .remove([storagePath, thumbStoragePath])
      .catch(() => undefined);

    if (isSchemaUnavailableError(insertError)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }

    log.error('failed to insert place_photos record', {
      placeId,
      photoId,
      error: serializeError(insertError),
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'Could not save uploaded photo record',
        code: 'DB_INSERT_FAILED',
      },
      { status: 500, headers }
    );
  }

  const photoItem = toPlacePhotoApiItem(
    (insertedRow ?? { ...insertPayload, created_at: nowIso }) as Record<
      string,
      unknown
    >,
    { viewerUserId: auth.userId }
  );

  return NextResponse.json(
    {
      ok: true,
      data: {
        photo: photoItem,
      },
    },
    { status: 201, headers }
  );
}
