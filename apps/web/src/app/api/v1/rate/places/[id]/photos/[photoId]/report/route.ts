import { NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  payloadTooLargeResponse,
  rateLimitExceededResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';
import {
  PLACE_PHOTO_REPORT_NOTE_MAX,
  PLACE_PHOTO_REPORT_REASONS,
  authenticatePlacePhotoUser,
  buildPlacePhotosResponseHeaders,
  checkPlacePhotoReportRateLimit,
  getPlacePhotosAdminClient,
  isSchemaUnavailablePlacePhotoFailure,
  isValidUuid,
  placePhotoPostgrestFailureStatus,
  sanitizePlacePhotoText,
  validatePlacePhotoPostgrestEnvelope,
  type PlacePhotoReportReason,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos.report');
const REPORT_METHODS = 'POST, OPTIONS';
const FALLBACK_NO_STORE_HEADERS: Record<string, string> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Origin',
});

const REASON_SET: ReadonlySet<string> = new Set(PLACE_PHOTO_REPORT_REASONS);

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
    const cors = buildPlacePhotosResponseHeaders(request, REPORT_METHODS);
    headers = cors.headers;
    if (cors.origin !== null && !cors.originAllowed) {
      return NextResponse.json(
        { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
        { status: 403, headers }
      );
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (error) {
    log.error('unexpected error handling place photo report OPTIONS', {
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
  context: { params: Promise<{ id: string; photoId: string }> }
) {
  let headers: Record<string, string> = FALLBACK_NO_STORE_HEADERS;
  let placeId = '';
  let cleanPhotoId = '';

  try {
    const cors = buildPlacePhotosResponseHeaders(request, REPORT_METHODS);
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
      'report place photo',
      headers
    );
    if (!auth.ok) {
      return ensurePrivateNoStore(auth.response);
    }

    const limit = checkPlacePhotoReportRateLimit(auth.userId);
    if (!limit.allowed) {
      return ensurePrivateNoStore(
        rateLimitExceededResponse(
          'Too many photo reports. Please wait before submitting another report.',
          headers,
          limit.retryAfterSeconds,
          { limit: limit.limit, resetSeconds: limit.resetSeconds }
        )
      );
    }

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
    const ownReason = Object.prototype.hasOwnProperty.call(record, 'reason')
      ? record.reason
      : undefined;
    const rawReason = typeof ownReason === 'string' ? ownReason.trim() : '';
    if (!REASON_SET.has(rawReason)) {
      return NextResponse.json(
        {
          ok: false,
          error: `Invalid reason. Must be one of: ${PLACE_PHOTO_REPORT_REASONS.join(', ')}.`,
          code: 'INVALID_REASON',
        },
        { status: 400, headers }
      );
    }
    const reason = rawReason as PlacePhotoReportReason;

    const ownNote = Object.prototype.hasOwnProperty.call(record, 'note')
      ? record.note
      : undefined;
    let note: string | null = null;
    if (ownNote !== undefined && ownNote !== null && ownNote !== '') {
      if (typeof ownNote !== 'string') {
        return NextResponse.json(
          {
            ok: false,
            error: 'Field "note" must be a string',
            code: 'INVALID_NOTE',
          },
          { status: 400, headers }
        );
      }
      if (ownNote.trim().length > PLACE_PHOTO_REPORT_NOTE_MAX) {
        return NextResponse.json(
          {
            ok: false,
            error: `Note must be ${PLACE_PHOTO_REPORT_NOTE_MAX} characters or fewer.`,
            code: 'NOTE_TOO_LONG',
          },
          { status: 400, headers }
        );
      }
      const cleaned = sanitizePlacePhotoText(
        ownNote,
        PLACE_PHOTO_REPORT_NOTE_MAX
      );
      note = cleaned || null;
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

    const photoEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient
        .schema('rate')
        .from('place_photos')
        .select('id, place_id, status, report_count')
        .eq('id', cleanPhotoId)
        .eq('place_id', placeId)
        .maybeSingle(),
      { expectArray: false }
    );

    if (!photoEnvelope.ok) {
      if (isSchemaUnavailablePlacePhotoFailure(photoEnvelope)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Place photos schema is not available yet',
            code: 'schema_unavailable',
          },
          { status: 503, headers }
        );
      }
      const failureStatus = placePhotoPostgrestFailureStatus(photoEnvelope);
      log.error('failed to fetch place photo before report', {
        placeId,
        photoId: cleanPhotoId,
        ...(photoEnvelope.status !== null
          ? { status: photoEnvelope.status }
          : {}),
        error: serializeError(photoEnvelope.error),
      });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: failureStatus, headers }
      );
    }

    const photo = photoEnvelope.data;
    if (!photo || photo.status !== 'approved') {
      return NextResponse.json(
        { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
        { status: 404, headers }
      );
    }

    const insertEnvelope = validatePlacePhotoPostgrestEnvelope(
      await adminClient.schema('rate').from('place_photo_reports').insert({
        photo_id: cleanPhotoId,
        reporter_id: auth.userId,
        reason,
        note,
      }),
      { expectArray: null }
    );

    if (!insertEnvelope.ok) {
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
      const errCode =
        failureStatus !== 503 &&
        insertEnvelope.error &&
        typeof insertEnvelope.error === 'object' &&
        typeof (insertEnvelope.error as { code?: unknown }).code === 'string'
          ? (insertEnvelope.error as { code: string }).code
          : '';
      if (errCode === '23505') {
        return NextResponse.json(
          {
            ok: false,
            error: 'You have already reported this photo.',
            code: 'ALREADY_REPORTED',
          },
          { status: 409, headers }
        );
      }
      log.error('failed to insert place photo report', {
        placeId,
        photoId: cleanPhotoId,
        ...(insertEnvelope.status !== null
          ? { status: insertEnvelope.status }
          : {}),
        error: serializeError(insertEnvelope.error),
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not submit report',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'REPORT_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const nextReportCount =
      (typeof photo.report_count === 'number' &&
      Number.isFinite(photo.report_count)
        ? photo.report_count
        : 0) + 1;

    try {
      const countEnvelope = validatePlacePhotoPostgrestEnvelope(
        await adminClient
          .schema('rate')
          .from('place_photos')
          .update({
            report_count: nextReportCount,
            updated_at: new Date().toISOString(),
          })
          .eq('id', cleanPhotoId)
          .eq('place_id', placeId),
        { expectArray: null }
      );

      if (!countEnvelope.ok) {
        log.warn('report inserted but report_count increment failed', {
          placeId,
          photoId: cleanPhotoId,
          ...(countEnvelope.status !== null
            ? { status: countEnvelope.status }
            : {}),
          error: serializeError(countEnvelope.error),
        });
      }
    } catch (countError) {
      log.warn('report inserted but report_count increment threw error', {
        placeId,
        photoId: cleanPhotoId,
        error: serializeError(countError),
      });
    }

    return NextResponse.json(
      {
        ok: true,
        data: {
          reported: true,
          photo_id: cleanPhotoId,
          reason,
          report_count: nextReportCount,
        },
      },
      { status: 201, headers }
    );
  } catch (error) {
    log.error('unexpected error reporting place photo', {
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
