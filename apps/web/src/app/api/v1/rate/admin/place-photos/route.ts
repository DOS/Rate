import { NextRequest, NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';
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

const ALLOWED_METHODS = 'GET, PATCH, OPTIONS';
const MAX_PATCH_BODY_BYTES = 8_192;
const MAX_REQUEST_URL_LENGTH = 2_048;
const MAX_QUERY_PARAMS = 32;
const MAX_FILTER_LENGTH = 32;
const MAX_LIMIT_PARAM_LENGTH = 16;
const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;
const MAX_PHOTO_ID_LENGTH = 64;
const MAX_ACTION_LENGTH = 32;
const MAX_RAW_MODERATION_REASON_LENGTH = PLACE_PHOTO_MODERATION_REASON_MAX * 4;
const MAX_QUEUE_ROWS = 500;
const MAX_STORAGE_PATH_LENGTH = 512;
const STORAGE_REMOVE_TIMEOUT_MS = 5_000;

const STRICT_INT_RE = /^-?\d+$/;
const SAFE_STORAGE_PATH_RE = /^[a-z0-9_-]{1,128}(?:\/[a-z0-9._-]{1,128})+$/i;
const ALLOWED_FILTERS: ReadonlySet<string> = new Set([
  'queue',
  'pending',
  'reported',
  'approved',
  'rejected',
]);

// DOS/Rate#4098, DOS/Rate#5556: every exported handler runs inside a top-level
// try/catch so an unexpected throw (header building, params, auth, body read or
// DB client) returns a sanitized 500 with `Cache-Control: private, no-store`
// and `X-Content-Type-Options: nosniff`, never a raw error message or a
// cacheable framework error page.
const FALLBACK_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    'Cache-Control': 'private, no-store',
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
  });

type PlacePhotoAdminFilter =
  'queue' | 'pending' | 'reported' | 'approved' | 'rejected';

type SafePropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

type SearchParamsResult =
  | { readonly ok: true; readonly params: URLSearchParams }
  | { readonly ok: false; readonly reason: 'invalid_query' }
  | {
      readonly ok: false;
      readonly reason: 'unreadable_request';
      readonly error: unknown;
    };

function safeLogError(
  message: string,
  meta?: Record<string, unknown>,
  rawError?: unknown
): void {
  try {
    const payload =
      rawError !== undefined
        ? { ...meta, error: serializeError(rawError) }
        : meta;
    log.error(message, payload);
  } catch {
    // Ignore logger failure on adversarial error objects.
  }
}

function safeLogWarn(
  message: string,
  meta?: Record<string, unknown>,
  rawError?: unknown
): void {
  try {
    const payload =
      rawError !== undefined
        ? { ...meta, error: serializeError(rawError) }
        : meta;
    log.warn(message, payload);
  } catch {
    // Ignore logger failure on adversarial error objects.
  }
}

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase());
}

function safeHasUnsafeOwnKey(value: object): boolean {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !safeHasUnsafeOwnKey(value);
}

function safeOwnProp(
  record: Record<string, unknown>,
  key: string
): SafePropRead {
  if (isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) {
      return { ok: false };
    }
    if (Object.hasOwn(desc, 'value')) {
      return { ok: true, present: true, value: desc.value };
    }
    if (Object.hasOwn(desc, 'get') && typeof desc.get === 'function') {
      return { ok: true, present: true, value: desc.get.call(record) };
    }
    // Reject write-only accessors (setter without getter).
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function internalErrorResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' },
    { status: 500, headers: { ...FALLBACK_NO_STORE_HEADERS } }
  );
}

function ensurePrivateNoStore<T extends Response>(response: T): Response {
  try {
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  } catch {
    try {
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', 'private, no-store');
      headers.set('X-Content-Type-Options', 'nosniff');
      const status =
        typeof response.status === 'number' &&
        Number.isSafeInteger(response.status) &&
        response.status >= 200 &&
        response.status <= 599
          ? response.status
          : 500;
      const body =
        status === 204 || status === 205 || status === 304
          ? null
          : response.body;
      return new NextResponse(body, { status, headers });
    } catch {
      return internalErrorResponse();
    }
  }
}

function buildRouteResponseHeaders(request: NextRequest): {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
} {
  const built: unknown = buildPlacePhotosResponseHeaders(
    request,
    ALLOWED_METHODS
  );
  const headers: Record<string, string> = {
    ...FALLBACK_NO_STORE_HEADERS,
  };
  let origin: string | null = null;
  let originAllowed = false;

  if (isStrictPlainRecord(built)) {
    const builtHeadersProp = safeOwnProp(built, 'headers');
    if (
      builtHeadersProp.ok &&
      builtHeadersProp.present &&
      isStrictPlainRecord(builtHeadersProp.value)
    ) {
      const rawHeaders = builtHeadersProp.value;
      for (const key of Object.keys(rawHeaders)) {
        const lowerKey = key.toLowerCase();
        if (
          isUnsafeKey(key) ||
          lowerKey === 'cache-control' ||
          lowerKey === 'x-content-type-options'
        ) {
          continue;
        }
        const prop = safeOwnProp(rawHeaders, key);
        if (
          prop.ok &&
          prop.present &&
          typeof prop.value === 'string' &&
          !HAS_CONTROL_CHAR_RE.test(prop.value) &&
          !HAS_LONE_SURROGATE_RE.test(prop.value)
        ) {
          headers[key] = prop.value;
        }
      }
    }

    const originProp = safeOwnProp(built, 'origin');
    if (
      originProp.ok &&
      originProp.present &&
      typeof originProp.value === 'string'
    ) {
      origin = originProp.value;
    }

    const allowedProp = safeOwnProp(built, 'originAllowed');
    if (allowedProp.ok && allowedProp.present && allowedProp.value === true) {
      originAllowed = true;
    }
  }

  headers['Cache-Control'] = 'private, no-store';
  headers['X-Content-Type-Options'] = 'nosniff';
  if (!Object.hasOwn(headers, 'Vary')) {
    headers.Vary = 'Origin';
  }

  return { headers, origin, originAllowed };
}

function originNotAllowedResponse(
  headers: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Origin not allowed', code: 'ORIGIN_NOT_ALLOWED' },
    { status: 403, headers }
  );
}

function invalidBodyResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    { ok: false, error: 'Invalid request body', code: 'INVALID_BODY' },
    { status: 400, headers }
  );
}

function copyBoundedSearchParams(
  rawParams: URLSearchParams
):
  | { readonly ok: true; readonly params: URLSearchParams }
  | { readonly ok: false; readonly reason: 'invalid_query' } {
  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    for (const [key, value] of rawParams.entries()) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { ok: false, reason: 'invalid_query' };
      }
      if (typeof key !== 'string' || typeof value !== 'string') {
        return { ok: false, reason: 'invalid_query' };
      }
      totalChars += key.length + value.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { ok: false, reason: 'invalid_query' };
      }
      clean.append(key, value);
    }
  } catch {
    return { ok: false, reason: 'invalid_query' };
  }
  return { ok: true, params: clean };
}

function extractBoundedSearchParams(
  request: NextRequest | Request
): SearchParamsResult {
  let urlThrew = false;
  let urlError: unknown;
  let rawUrl: string | null = null;
  try {
    const candidateUrl = (request as { url?: unknown }).url;
    if (candidateUrl !== undefined && candidateUrl !== null) {
      if (typeof candidateUrl !== 'string') {
        return { ok: false, reason: 'invalid_query' };
      }
      if (
        candidateUrl.length > MAX_REQUEST_URL_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(candidateUrl) ||
        HAS_LONE_SURROGATE_RE.test(candidateUrl)
      ) {
        return { ok: false, reason: 'invalid_query' };
      }
      rawUrl = candidateUrl;
    }
  } catch (error) {
    urlThrew = true;
    urlError = error;
  }

  let nextUrlThrew = false;
  let nextUrlError: unknown;
  try {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== undefined && nextUrl !== null) {
      if (typeof nextUrl !== 'object') {
        return { ok: false, reason: 'invalid_query' };
      }
      const href = (nextUrl as { href?: unknown }).href;
      if (typeof href === 'string') {
        if (
          href.length > MAX_REQUEST_URL_LENGTH ||
          HAS_CONTROL_CHAR_RE.test(href) ||
          HAS_LONE_SURROGATE_RE.test(href)
        ) {
          return { ok: false, reason: 'invalid_query' };
        }
      }
      const searchParams = (nextUrl as { searchParams?: unknown }).searchParams;
      if (searchParams !== undefined && searchParams !== null) {
        if (
          typeof searchParams === 'object' &&
          typeof (searchParams as URLSearchParams).entries === 'function'
        ) {
          return copyBoundedSearchParams(searchParams as URLSearchParams);
        }
        return { ok: false, reason: 'invalid_query' };
      }
    }
  } catch (error) {
    nextUrlThrew = true;
    nextUrlError = error;
  }

  if (rawUrl !== null) {
    if (rawUrl.length === 0) {
      return { ok: true, params: new URLSearchParams() };
    }
    try {
      const parsed = new URL(rawUrl, 'https://rate.vn');
      return copyBoundedSearchParams(parsed.searchParams);
    } catch {
      return { ok: false, reason: 'invalid_query' };
    }
  }

  if (urlThrew || nextUrlThrew) {
    return {
      ok: false,
      reason: 'unreadable_request',
      error: nextUrlThrew ? nextUrlError : urlError,
    };
  }

  return { ok: true, params: new URLSearchParams() };
}

function parseLimitParam(raw: string | null): number {
  if (
    raw === null ||
    raw.length > MAX_LIMIT_PARAM_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return DEFAULT_LIMIT;
  }
  const trimmed = raw.trim();
  if (!STRICT_INT_RE.test(trimmed)) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return DEFAULT_LIMIT;
  }
  return Math.max(MIN_LIMIT, Math.min(parsed, MAX_LIMIT));
}

function parseFilterParam(
  raw: string | null
):
  | { readonly ok: true; readonly filter: PlacePhotoAdminFilter }
  | { readonly ok: false } {
  if (raw === null) {
    return { ok: true, filter: 'queue' };
  }
  if (
    raw.length > MAX_FILTER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: true, filter: 'queue' };
  }
  if (!ALLOWED_FILTERS.has(trimmed)) {
    return { ok: false };
  }
  return { ok: true, filter: trimmed as PlacePhotoAdminFilter };
}

function sanitizeModerationReason(raw: string): string | null {
  const cappedRaw = sliceUtf16Safe(raw, MAX_RAW_MODERATION_REASON_LENGTH);
  const cleaned = sanitizePlacePhotoText(
    cappedRaw,
    PLACE_PHOTO_MODERATION_REASON_MAX + 2
  );
  const safe = sliceUtf16Safe(
    cleaned,
    PLACE_PHOTO_MODERATION_REASON_MAX
  ).trim();
  return safe.length > 0 ? safe : null;
}

function extractBoundedQueueRows(
  value: unknown
): Record<string, unknown>[] | null {
  if (!safeIsArray(value) || safeHasUnsafeOwnKey(value)) return null;
  let len: number;
  try {
    const rawLen = value.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_QUEUE_ROWS
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }

  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    let present: boolean;
    let entry: unknown;
    try {
      present = Object.hasOwn(value, String(i));
      entry = present ? value[i] : undefined;
    } catch {
      return null;
    }
    if (!present || !isStrictPlainRecord(entry)) {
      return null;
    }
    rows.push(entry);
  }
  return rows;
}

function isSafeMap(value: unknown): value is Map<unknown, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    const sizeGetter = Object.getOwnPropertyDescriptor(
      Map.prototype,
      'size'
    )?.get;
    if (typeof sizeGetter !== 'function') return false;
    sizeGetter.call(value);
    return value instanceof Map;
  } catch {
    return false;
  }
}

function readPlaceSummarySafe(
  summaries: Map<unknown, unknown> | null,
  placeId: string
): { readonly place_title: string | null; readonly place_slug: string | null } {
  if (!summaries) {
    return { place_title: null, place_slug: null };
  }
  let rawSummary: unknown;
  try {
    rawSummary = Map.prototype.get.call(
      summaries,
      placeId.trim().toLowerCase()
    );
  } catch {
    return { place_title: null, place_slug: null };
  }
  if (!isStrictPlainRecord(rawSummary)) {
    return { place_title: null, place_slug: null };
  }

  const titleProp = safeOwnProp(rawSummary, 'place_title');
  const slugProp = safeOwnProp(rawSummary, 'place_slug');

  const placeTitle =
    titleProp.ok &&
    titleProp.present &&
    typeof titleProp.value === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(titleProp.value) &&
    !HAS_LONE_SURROGATE_RE.test(titleProp.value)
      ? titleProp.value
      : null;

  const placeSlug =
    slugProp.ok &&
    slugProp.present &&
    typeof slugProp.value === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(slugProp.value) &&
    !HAS_LONE_SURROGATE_RE.test(slugProp.value)
      ? slugProp.value
      : null;

  return { place_title: placeTitle, place_slug: placeSlug };
}

function isSafeStorageObjectPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_STORAGE_PATH_LENGTH) {
    return false;
  }
  if (
    HAS_CONTROL_CHAR_RE.test(value) ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    value.includes('..') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    value.endsWith('/')
  ) {
    return false;
  }
  return SAFE_STORAGE_PATH_RE.test(value);
}

function extractValidatedStoragePaths(
  existing: Record<string, unknown>
): string[] {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const key of ['storage_path', 'thumb_storage_path'] as const) {
    const prop = safeOwnProp(existing, key);
    if (!prop.ok || !prop.present) continue;
    if (!isSafeStorageObjectPath(prop.value)) continue;
    if (!seen.has(prop.value)) {
      seen.add(prop.value);
      uniquePaths.push(prop.value);
    }
  }
  return uniquePaths;
}

async function removeStorageObjectsBestEffort(
  adminClient: NonNullable<ReturnType<typeof getPlacePhotosAdminClient>>,
  photoId: string,
  paths: readonly string[]
): Promise<void> {
  if (paths.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  await new Promise<void>((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve();
    };

    timer = setTimeout(() => {
      safeLogWarn(
        'timed out cleaning up place photo storage objects after admin delete',
        {
          photoId,
          pathCount: paths.length,
          timeoutMs: STORAGE_REMOVE_TIMEOUT_MS,
        }
      );
      finish();
    }, STORAGE_REMOVE_TIMEOUT_MS);

    let removeResult: unknown;
    try {
      const storage = (adminClient as { storage?: unknown }).storage;
      if (!storage || typeof storage !== 'object') {
        finish();
        return;
      }
      const fromFn = (storage as { from?: unknown }).from;
      if (typeof fromFn !== 'function') {
        finish();
        return;
      }
      const bucketClient = (fromFn as (bucket: string) => unknown).call(
        storage,
        PLACE_PHOTO_BUCKET
      );
      if (!bucketClient || typeof bucketClient !== 'object') {
        finish();
        return;
      }
      const removeFn = (bucketClient as { remove?: unknown }).remove;
      if (typeof removeFn !== 'function') {
        finish();
        return;
      }
      removeResult = (removeFn as (keys: string[]) => unknown).call(
        bucketClient,
        [...paths]
      );
    } catch (storageError) {
      safeLogWarn(
        'admin deleted place photo row but storage cleanup threw synchronously',
        { photoId, pathCount: paths.length },
        storageError
      );
      finish();
      return;
    }

    Promise.resolve(removeResult).then(
      (res) => {
        if (!settled && isStrictPlainRecord(res)) {
          const errProp = safeOwnProp(res, 'error');
          if (errProp.ok && errProp.present && errProp.value != null) {
            safeLogWarn(
              'admin deleted place photo row but storage cleanup reported error',
              { photoId, pathCount: paths.length },
              errProp.value
            );
          }
        }
        finish();
      },
      (storageError: unknown) => {
        if (!settled) {
          safeLogWarn(
            'admin deleted place photo row but storage cleanup rejected',
            { photoId, pathCount: paths.length },
            storageError
          );
        }
        finish();
      }
    );
  });
}

async function handleOptions(request: NextRequest) {
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }
  return new NextResponse(null, { status: 204, headers });
}

async function handleGet(request: NextRequest) {
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }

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

  const queryResult = extractBoundedSearchParams(request);
  if (!queryResult.ok) {
    if (queryResult.reason === 'unreadable_request') {
      safeLogError(
        'unexpected error reading admin place photo query URL',
        undefined,
        queryResult.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Internal server error',
          code: 'INTERNAL_ERROR',
        },
        { status: 500, headers }
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid query parameters',
        code: 'INVALID_QUERY',
      },
      { status: 400, headers }
    );
  }

  const filterResult = parseFilterParam(queryResult.params.get('filter'));
  if (!filterResult.ok) {
    return NextResponse.json(
      {
        ok: false,
        error:
          'Invalid filter. Must be "queue", "pending", "reported", "approved", or "rejected".',
        code: 'INVALID_FILTER',
      },
      { status: 400, headers }
    );
  }
  const filterParam = filterResult.filter;
  const limit = parseLimitParam(queryResult.params.get('limit'));

  try {
    const adminClient = getPlacePhotosAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        { ok: true, data: { photos: [] } },
        { status: 200, headers }
      );
    }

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
      safeLogError(
        'failed to query moderation queue for place photos',
        queueEnvelope.status !== null
          ? { status: queueEnvelope.status }
          : undefined,
        queueEnvelope.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load moderation queue',
          code: 'QUERY_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const boundedRows = extractBoundedQueueRows(queueEnvelope.data);
    if (!boundedRows) {
      safeLogError('invalid or oversized moderation queue rows payload');
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not load moderation queue',
          code: 'QUERY_FAILED',
        },
        { status: 503, headers }
      );
    }

    const rawPhotos: PlacePhotoApiItem[] = [];
    for (const row of boundedRows) {
      const item = toPlacePhotoApiItem(row, {
        includeModeration: true,
      });
      if (item) {
        rawPhotos.push(item);
      }
    }

    let placeSummaries: Map<unknown, unknown> | null = null;
    if (rawPhotos.length > 0) {
      try {
        const lookupResult: unknown = await batchLookupPlaceSummaries(
          adminClient,
          'master_products',
          rawPhotos.map((photo) => photo.place_id)
        );
        if (isSafeMap(lookupResult)) {
          placeSummaries = lookupResult;
        } else {
          safeLogWarn(
            'batchLookupPlaceSummaries returned non-Map value; falling back to null place metadata'
          );
        }
      } catch (lookupError) {
        safeLogWarn(
          'unexpected error during place summaries enrichment; falling back to null place metadata',
          undefined,
          lookupError
        );
      }
    }

    const photos: PlacePhotoApiItem[] = rawPhotos.map((photo) => {
      const summary = readPlaceSummarySafe(placeSummaries, photo.place_id);
      return {
        ...photo,
        place_title: summary.place_title,
        place_slug: summary.place_slug,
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
    safeLogError(
      'unexpected error while loading place photo moderation queue',
      undefined,
      error
    );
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
  const { headers, origin, originAllowed } = buildRouteResponseHeaders(request);
  if (origin !== null && !originAllowed) {
    return originNotAllowedResponse(headers);
  }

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

  const bodyResult = await readBoundedJsonBody(request, MAX_PATCH_BODY_BYTES);
  if (bodyResult.tooLarge) {
    return payloadTooLargeResponse(headers);
  }

  const payload = bodyResult.value;
  if (!isStrictPlainRecord(payload)) {
    return invalidBodyResponse(headers);
  }

  const photoIdProp = safeOwnProp(payload, 'photo_id');
  if (!photoIdProp.ok) {
    return invalidBodyResponse(headers);
  }
  if (
    !photoIdProp.present ||
    typeof photoIdProp.value !== 'string' ||
    photoIdProp.value.length > MAX_PHOTO_ID_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(photoIdProp.value) ||
    HAS_LONE_SURROGATE_RE.test(photoIdProp.value)
  ) {
    return NextResponse.json(
      { ok: false, error: 'Invalid photo_id', code: 'INVALID_PHOTO_ID' },
      { status: 400, headers }
    );
  }
  const photoId = photoIdProp.value.trim();
  if (!isValidUuid(photoId)) {
    return NextResponse.json(
      { ok: false, error: 'Invalid photo_id', code: 'INVALID_PHOTO_ID' },
      { status: 400, headers }
    );
  }

  const actionProp = safeOwnProp(payload, 'action');
  if (!actionProp.ok) {
    return invalidBodyResponse(headers);
  }
  if (
    !actionProp.present ||
    typeof actionProp.value !== 'string' ||
    actionProp.value.length > MAX_ACTION_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(actionProp.value) ||
    HAS_LONE_SURROGATE_RE.test(actionProp.value)
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid action. Must be "approve", "reject", or "delete".',
        code: 'INVALID_ACTION',
      },
      { status: 400, headers }
    );
  }
  const action = actionProp.value.trim();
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

  const reasonProp = safeOwnProp(payload, 'moderation_reason');
  if (!reasonProp.ok) {
    return invalidBodyResponse(headers);
  }
  let moderationReason: string | null = null;
  if (
    reasonProp.present &&
    reasonProp.value !== undefined &&
    reasonProp.value !== null
  ) {
    if (typeof reasonProp.value !== 'string') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid moderation_reason',
          code: 'INVALID_MODERATION_REASON',
        },
        { status: 400, headers }
      );
    }
    moderationReason = sanitizeModerationReason(reasonProp.value);
  }

  try {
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
      safeLogError(
        'failed to fetch place photo for moderation',
        {
          photoId,
          ...(fetchEnvelope.status !== null
            ? { status: fetchEnvelope.status }
            : {}),
        },
        fetchEnvelope.error
      );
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
    if (!isStrictPlainRecord(existing)) {
      safeLogError('place photo fetch returned non-plain record', { photoId });
      return NextResponse.json(
        { ok: false, error: 'Failed to load photo', code: 'QUERY_FAILED' },
        { status: 503, headers }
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
        safeLogError(
          'admin failed to delete place photo',
          {
            photoId,
            ...(deleteEnvelope.status !== null
              ? { status: deleteEnvelope.status }
              : {}),
          },
          deleteEnvelope.error
        );
        return NextResponse.json(
          {
            ok: false,
            error: 'Could not delete photo',
            code: failureStatus === 503 ? 'QUERY_FAILED' : 'DELETE_FAILED',
          },
          { status: failureStatus, headers }
        );
      }

      const pathsToRemove = extractValidatedStoragePaths(existing);
      await removeStorageObjectsBestEffort(adminClient, photoId, pathsToRemove);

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
      safeLogError(
        'admin failed to moderate place photo',
        {
          photoId,
          action,
          ...(updateEnvelope.status !== null
            ? { status: updateEnvelope.status }
            : {}),
        },
        updateEnvelope.error
      );
      return NextResponse.json(
        {
          ok: false,
          error: 'Could not moderate photo',
          code: failureStatus === 503 ? 'QUERY_FAILED' : 'UPDATE_FAILED',
        },
        { status: failureStatus, headers }
      );
    }

    const photoItem =
      updateEnvelope.data && isStrictPlainRecord(updateEnvelope.data)
        ? toPlacePhotoApiItem(updateEnvelope.data, {
            includeModeration: true,
          })
        : null;
    if (!photoItem) {
      safeLogError('admin moderation update returned invalid place photo row', {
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
  } catch (error) {
    if (isSchemaUnavailableError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        },
        { status: 503, headers }
      );
    }
    safeLogError(
      'unexpected error while moderating place photo',
      { photoId, action },
      error
    );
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

export async function OPTIONS(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleOptions(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin place photos OPTIONS',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handleGet(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin place photos GET',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}

export async function PATCH(request: NextRequest) {
  try {
    return ensurePrivateNoStore(await handlePatch(request));
  } catch (error) {
    safeLogError(
      'unexpected error handling admin place photos PATCH',
      undefined,
      error
    );
    return internalErrorResponse();
  }
}
