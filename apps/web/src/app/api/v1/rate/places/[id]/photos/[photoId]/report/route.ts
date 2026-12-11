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
  isSchemaUnavailableError,
  isValidUuid,
  sanitizePlacePhotoText,
  type PlacePhotoReportReason,
} from '@/server/rate/place-photos';

const log = createLogger('api.places.photos.report');

const REASON_SET: ReadonlySet<string> = new Set(PLACE_PHOTO_REPORT_REASONS);

export async function OPTIONS(request: NextRequest) {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'POST, OPTIONS'
  );
  if (origin !== null && !originAllowed) {
    return NextResponse.json(
      { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
      { status: 403, headers }
    );
  }
  return new NextResponse(null, { status: 204, headers });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; photoId: string }> }
) {
  const { headers, origin, originAllowed } = buildPlacePhotosResponseHeaders(
    request,
    'POST, OPTIONS'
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
    'report place photo',
    headers
  );
  if (!auth.ok) {
    return auth.response;
  }

  const limit = checkPlacePhotoReportRateLimit(auth.userId);
  if (!limit.allowed) {
    return rateLimitExceededResponse(
      'Too many photo reports. Please wait before submitting another report.',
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
  const rawReason =
    typeof record.reason === 'string' ? record.reason.trim() : '';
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

  let note: string | null = null;
  if (record.note !== undefined && record.note !== null && record.note !== '') {
    if (typeof record.note !== 'string') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Field "note" must be a string',
          code: 'INVALID_NOTE',
        },
        { status: 400, headers }
      );
    }
    if (record.note.trim().length > PLACE_PHOTO_REPORT_NOTE_MAX) {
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
      record.note,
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

  const { data: photo, error: photoError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .select('id, place_id, status, report_count')
    .eq('id', cleanPhotoId)
    .eq('place_id', placeId)
    .maybeSingle();

  if (photoError) {
    if (isSchemaUnavailableError(photoError)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    log.error('failed to fetch place photo before report', {
      placeId,
      photoId: cleanPhotoId,
      error: serializeError(photoError),
    });
    return NextResponse.json(
      { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
      { status: 500, headers }
    );
  }

  if (!photo || photo.status !== 'approved') {
    return NextResponse.json(
      { ok: false, error: 'Photo not found', code: 'NOT_FOUND' },
      { status: 404, headers }
    );
  }

  const { error: insertError } = await adminClient
    .schema('rate')
    .from('place_photo_reports')
    .insert({
      photo_id: cleanPhotoId,
      reporter_id: auth.userId,
      reason,
      note,
    });

  if (insertError) {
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
    const errCode =
      typeof (insertError as { code?: unknown }).code === 'string'
        ? (insertError as { code: string }).code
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
      error: serializeError(insertError),
    });
    return NextResponse.json(
      { ok: false, error: 'Could not submit report', code: 'REPORT_FAILED' },
      { status: 500, headers }
    );
  }

  const nextReportCount =
    (typeof photo.report_count === 'number' &&
    Number.isFinite(photo.report_count)
      ? photo.report_count
      : 0) + 1;

  const { error: countError } = await adminClient
    .schema('rate')
    .from('place_photos')
    .update({
      report_count: nextReportCount,
      updated_at: new Date().toISOString(),
    })
    .eq('id', cleanPhotoId)
    .eq('place_id', placeId);

  if (countError) {
    log.warn('report inserted but report_count increment failed', {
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
}
