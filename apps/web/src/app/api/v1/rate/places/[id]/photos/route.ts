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
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  resolveUploaderDisplayName,
  toPlacePhotoApiItem,
  tryAuthenticateOptionalPlacePhotoUser,
  validatePlacePhotoPostgrestEnvelope,
  verifyReviewForPlaceAndAuthor,
  verifyVerifiedPlaceOwner,
  type PlacePhotoApiItem,
  type PlacePhotoSource,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos');
const PHOTOS_METHODS = 'GET, POST, OPTIONS';
const MAX_MULTIPART_CONTENT_LENGTH = PLACE_PHOTO_MAX_BYTES + 65_536;
const MAX_VALIDATION_ERROR_LENGTH = 240;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

function ensurePrivateNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function sanitizeValidationErrorMessage(
  rawMessage: unknown,
  fallback = 'Invalid photo upload.'
): string {
  if (typeof rawMessage !== 'string') return fallback;
  const noSurrogates = HAS_LONE_SURROGATE_RE.test(rawMessage)
    ? rawMessage.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : rawMessage;
  const cleaned = noSurrogates
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  const bounded =
    cleaned.length > MAX_VALIDATION_ERROR_LENGTH
      ? cleaned.slice(0, MAX_VALIDATION_ERROR_LENGTH)
      : cleaned;
  const wellFormed = HAS_LONE_SURROGATE_RE.test(bounded)
    ? bounded.replace(LONE_SURROGATE_GLOBAL_RE, '').trim()
    : bounded.trim();
  return wellFormed || fallback;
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

async function cleanupUploadedStorage(
  bucket: { remove: (paths: string[]) => Promise<unknown> } | null,
  paths: readonly string[],
  meta: { readonly placeId: string; readonly photoId: string }
): Promise<void> {
  if (!bucket || paths.length === 0) return;
  try {
    const result = await bucket.remove([...paths]);
    if (
      result &&
      typeof result === 'object' &&
      'error' in result &&
      (result as { error?: unknown }).error
    ) {
      log.warn(
        'storage returned error cleaning up uploaded place photo objects',
        {
          placeId: meta.placeId || undefined,
          photoId: meta.photoId || undefined,
          error: serializeError((result as { error: unknown }).error),
        }
      );
    }
  } catch (cleanupError) {
    log.warn('failed to clean up uploaded place photo objects', {
      placeId: meta.placeId || undefined,
      photoId: meta.photoId || undefined,
      error: serializeError(cleanupError),
    });
  }
}

export async function OPTIONS(request: NextRequest) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  try {
    const cors = buildPlacePhotosResponseHeaders(request, PHOTOS_METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    log.error('unexpected error handling place photos OPTIONS', {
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
    const cors = buildPlacePhotosResponseHeaders(request, PHOTOS_METHODS);
    headers = cors.headers;

    const paramsResult = await resolvePlaceIdParam(context);
    if (!paramsResult.ok) {
      return NextResponse.json(
        { ok: false, error: 'Invalid place ID', code: 'INVALID_PLACE_ID' },
        { status: 400, headers }
      );
    }
    placeId = paramsResult.placeId;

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

    const approvedEnvelope = validatePlacePhotoPostgrestEnvelope(
      await readClient
        .schema('rate')
        .from('place_photos')
        .select(
          'id, place_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, created_at'
        )
        .eq('place_id', placeId)
        .eq('status', 'approved')
        .order('is_primary', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(48),
      { expectArray: true }
    );

    if (!approvedEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(approvedEnvelope)) {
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
      const failureStatus = placePhotoPostgrestFailureStatus(approvedEnvelope);
      log.error('failed to query approved place photos', {
        placeId,
        ...(approvedEnvelope.status !== null
          ? { status: approvedEnvelope.status }
          : {}),
        error: serializeError(approvedEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load place photos',
          code: 'QUERY_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const photos: PlacePhotoApiItem[] = [];
    for (const raw of approvedEnvelope.data) {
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
          const ownEnvelope = validatePlacePhotoPostgrestEnvelope(
            await adminClient
              .schema('rate')
              .from('place_photos')
              .select(
                'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, created_at'
              )
              .eq('place_id', placeId)
              .eq('uploader_id', viewerUserId)
              .in('status', ['pending', 'rejected'])
              .order('created_at', { ascending: false })
              .limit(24),
            { expectArray: true }
          );

          if (!ownEnvelope.ok) {
            if (
              isSchemaUnavailablePlacePhotoFailure(ownEnvelope) ||
              isLegacyApiKeyDisabledError(ownEnvelope.error)
            ) {
              log.warn(
                'degrading my_photos to empty list due to unavailable admin key or schema',
                {
                  placeId,
                  ...(ownEnvelope.status !== null
                    ? { status: ownEnvelope.status }
                    : {}),
                  error: serializeError(ownEnvelope.error),
                }
              );
            } else {
              log.warn(
                'failed to query own place photos; degrading my_photos to empty list',
                {
                  placeId,
                  ...(ownEnvelope.status !== null
                    ? { status: ownEnvelope.status }
                    : {}),
                  error: serializeError(ownEnvelope.error),
                }
              );
            }
          } else {
            for (const raw of ownEnvelope.data) {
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
  let photoId = '';
  let storageBucketForCleanup: {
    remove: (paths: string[]) => Promise<unknown>;
  } | null = null;
  const uploadedPaths: string[] = [];

  try {
    const cors = buildPlacePhotosResponseHeaders(request, PHOTOS_METHODS);
    headers = cors.headers;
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

    const auth = await authenticatePlacePhotoUser(
      request,
      'upload place photos',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkPlacePhotoUploadRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many photo uploads. Please wait before uploading again.',
          headers,
          limit.retryAfterSeconds,
          { limit: limit.limit, resetSeconds: limit.resetSeconds }
        )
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
    if (placeCheck.lookupFailed) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Unable to verify place right now. Please try again.',
          code: 'PLACE_LOOKUP_FAILED',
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
              'Only verified owners of this place can upload owner photos.',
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
        const responseStatus = reviewCheck.transientOutage
          ? 503
          : reviewCheck.status;
        return NextResponse.json(
          { ok: false, error: reviewCheck.error, code: reviewCheck.code },
          { status: responseStatus, headers }
        );
      }

      const countEnvelope = validatePlacePhotoPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('place_photos')
          .select('id', { count: 'exact', head: true })
          .eq('place_id', placeId)
          .eq('review_id', reviewId),
        { expectCount: true }
      );

      if (!countEnvelope.ok) {
        if (isSchemaUnavailablePlacePhotoFailure(countEnvelope)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Place photos schema is not available yet',
              code: 'schema_unavailable',
            },
            { status: 503, headers }
          );
        }
        const failureStatus = placePhotoPostgrestFailureStatus(countEnvelope);
        log.error('failed to count existing review photos', {
          placeId,
          reviewId,
          ...(countEnvelope.status !== null
            ? { status: countEnvelope.status }
            : {}),
          error: serializeError(countEnvelope.error),
        });
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not validate photo limit',
            code: failureStatus === 503 ? 'QUERY_FAILED' : 'COUNT_FAILED',
          },
          { status: failureStatus, headers }
        );
      }

      if (countEnvelope.count >= REVIEW_IMAGES_MAX) {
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
        const safeStatus =
          typeof error.status === 'number' &&
          Number.isInteger(error.status) &&
          error.status >= 400 &&
          error.status <= 499
            ? error.status
            : 400;
        const safeCode =
          typeof error.code === 'string' && SAFE_ERROR_CODE_RE.test(error.code)
            ? error.code
            : 'INVALID_IMAGE';
        return NextResponse.json(
          {
            ok: false,
            error: sanitizeValidationErrorMessage(error.message),
            code: safeCode,
          },
          { status: safeStatus, headers }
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

    photoId = randomUUID();
    const storagePath = `${placeId}/${photoId}.webp`;
    const thumbStoragePath = `${placeId}/${photoId}_thumb.webp`;

    const storageBucket = adminClient.storage.from(PLACE_PHOTO_BUCKET);
    storageBucketForCleanup = storageBucket;

    const mainUpload = await storageBucket.upload(
      storagePath,
      processed.buffer,
      {
        contentType: processed.mimeType,
        cacheControl: '31536000',
        upsert: false,
      }
    );
    if (!mainUpload || typeof mainUpload !== 'object' || mainUpload.error) {
      log.error('failed to upload main place photo to storage', {
        placeId,
        photoId,
        error: serializeError(
          mainUpload && typeof mainUpload === 'object'
            ? mainUpload.error
            : new Error('Malformed storage upload response.')
        ),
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
    uploadedPaths.push(storagePath);

    const thumbUpload = await storageBucket.upload(
      thumbStoragePath,
      processed.thumbBuffer,
      {
        contentType: processed.mimeType,
        cacheControl: '31536000',
        upsert: false,
      }
    );
    if (!thumbUpload || typeof thumbUpload !== 'object' || thumbUpload.error) {
      await cleanupUploadedStorage(storageBucket, uploadedPaths, {
        placeId,
        photoId,
      });
      uploadedPaths.length = 0;
      log.error('failed to upload thumbnail place photo to storage', {
        placeId,
        photoId,
        error: serializeError(
          thumbUpload && typeof thumbUpload === 'object'
            ? thumbUpload.error
            : new Error('Malformed storage upload response.')
        ),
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
    uploadedPaths.push(thumbStoragePath);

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

    const insertEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .insert(insertPayload)
        .select(
          'id, place_id, uploader_id, uploader_display_name, source, review_id, storage_path, thumb_storage_path, width, height, status, is_primary, moderation_reason, created_at'
        )
        .single(),
      { expectArray: false }
    );

    if (!insertEnvelope.ok) {
      await cleanupUploadedStorage(storageBucket, uploadedPaths, {
        placeId,
        photoId,
      });
      uploadedPaths.length = 0;

      if (isSchemaUnavailablePlacePhotoFailure(insertEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }

      const failureStatus = placePhotoPostgrestFailureStatus(insertEnvelope);
      log.error('failed to insert place_photos record', {
        placeId,
        photoId,
        ...(insertEnvelope.status !== null
          ? { status: insertEnvelope.status }
          : {}),
        error: serializeError(insertEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not save uploaded photo record',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'DB_INSERT_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const photoItem = insertEnvelope.data
      ? toPlacePhotoApiItem(insertEnvelope.data, { viewerUserId: auth.userId })
      : null;
    if (!photoItem) {
      await cleanupUploadedStorage(storageBucket, uploadedPaths, {
        placeId,
        photoId,
      });
      uploadedPaths.length = 0;
      log.error('place_photos insert returned empty or invalid photo record', {
        placeId,
        photoId,
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not save uploaded photo record',
          code: 'QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    uploadedPaths.length = 0;

    return NextResponse.json(
      {
        ok: true,
        data: {
          photo: photoItem,
        },
      },
      { status: 201, headers }
    );
  } catch (error) {
    if (uploadedPaths.length > 0) {
      await cleanupUploadedStorage(storageBucketForCleanup, uploadedPaths, {
        placeId,
        photoId,
      });
      uploadedPaths.length = 0;
    }
    log.error('unexpected error uploading place photo', {
      placeId: placeId || undefined,
      photoId: photoId || undefined,
      error: serializeError(error),
    });
    return NextResponse.json(
      { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
      { status: 500, headers }
    );
  }
}
