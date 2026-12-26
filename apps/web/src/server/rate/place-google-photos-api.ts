/**
 * The gallery endpoint of the Google photo bridge (DOS/Rate#3575): the photos after the cover, loaded
 * only when a user opens the gallery on a place page. The client sends a place's master id, never a
 * Google place id: the server reads the place id, decides whether the bridge applies to this place
 * (fewer than three own photos) and calls Google, so the route cannot be used to spend the key on
 * any other place. Nothing from Google is stored, and the answer is not cacheable, because a
 * `photoUri` is short lived.
 */
import './server-only';
import { NextResponse } from 'next/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { createLogger } from '@/lib/logger';
import {
  countStoredPlacePhotos,
  googleMapsPlaceUrl,
  planGoogleBridgeForCounts,
} from '@/lib/place-photo-bridge';
import {
  getPlacePhotosSummaryResult,
  getRateClient,
  type PlacePhotosSummaryResult,
} from '@/lib/rate-api';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  rateLimitExceededResponse,
} from './api-handler';
import {
  GALLERY_PHOTO_COUNT,
  googlePlacesPhotos,
  type GooglePlacePhotoSet,
} from './google-places-photos';

export { GALLERY_PHOTO_COUNT };
import { getPlaceGooglePlaceId } from './place-google-id';

const log = createLogger('place-google-photos-api');
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSTGREST_STATUS_STR_RE = /^(?:0|[1-5]\d{2})$/;
const MAX_STORED_IMAGES = 1_000;

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, max-age=0',
};

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function safeReadOwnProp(
  obj: Record<string, unknown>,
  key: string
): SafeOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? obj[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parsePostgrestStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0)) {
      return { ok: false, status: null };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    const trimmed = raw.trim();
    if (!POSTGREST_STATUS_STR_RE.test(trimmed)) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(trimmed) };
  }
  return { ok: false, status: null };
}

function isValidPostgrestDataStatus(status: number | null): boolean {
  if (status === null) return true;
  return status >= 200 && status <= 299 && status !== 204 && status !== 205;
}

function sanitizeErrorMessage(raw: unknown): string {
  if (typeof raw === 'string') {
    return sanitizeInlineText(raw, 200, true) || 'unknown';
  }
  if (safeIsError(raw)) {
    try {
      return sanitizeInlineText(raw.message, 200, true) || 'unknown';
    } catch {
      return 'unknown';
    }
  }
  if (safeIsAccessiblePlainRecord(raw)) {
    const msgProp = safeReadOwnProp(raw, 'message');
    if (msgProp.ok && msgProp.present && typeof msgProp.value === 'string') {
      return sanitizeInlineText(msgProp.value, 200, true) || 'unknown';
    }
  }
  return 'unknown';
}

function readSafeStoredImages(
  row: Record<string, unknown>
): readonly unknown[] {
  const imagesProp = safeReadOwnProp(row, 'images');
  if (!imagesProp.ok) {
    throw new Error('gallery place images property unreadable');
  }
  if (
    !imagesProp.present ||
    imagesProp.value === null ||
    imagesProp.value === undefined
  ) {
    return [];
  }
  if (!safeIsArray(imagesProp.value)) {
    throw new Error('gallery place images must be an array');
  }
  const rawImages = imagesProp.value;
  let len: number;
  try {
    len = rawImages.length;
  } catch {
    throw new Error('gallery place images length unreadable');
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error('gallery place images length invalid');
  }
  const boundedLen = Math.min(len, MAX_STORED_IMAGES);
  const safeImages: unknown[] = [];
  for (let i = 0; i < boundedLen; i += 1) {
    const key = String(i);
    try {
      if (Object.hasOwn(rawImages, key)) {
        safeImages.push(rawImages[i]);
      }
    } catch {
      throw new Error('gallery place images entry unreadable');
    }
  }
  return safeImages;
}

function readSafeStoredMetadata(row: Record<string, unknown>): unknown {
  const metadataProp = safeReadOwnProp(row, 'metadata');
  if (!metadataProp.ok) {
    throw new Error('gallery place metadata property unreadable');
  }
  if (
    !metadataProp.present ||
    metadataProp.value === null ||
    metadataProp.value === undefined
  ) {
    return undefined;
  }
  if (!safeIsAccessiblePlainRecord(metadataProp.value)) {
    throw new Error('gallery place metadata must be a plain record');
  }
  const imageSourceProp = safeReadOwnProp(metadataProp.value, 'image_source');
  if (!imageSourceProp.ok) {
    throw new Error('gallery place metadata image_source unreadable');
  }
  if (
    !imageSourceProp.present ||
    imageSourceProp.value === null ||
    imageSourceProp.value === undefined
  ) {
    return undefined;
  }
  if (!safeIsAccessiblePlainRecord(imageSourceProp.value)) {
    return undefined;
  }
  const kindProp = safeReadOwnProp(imageSourceProp.value, 'kind');
  const urlProp = safeReadOwnProp(imageSourceProp.value, 'url');
  if (!kindProp.ok || !urlProp.ok) {
    throw new Error('gallery place metadata image_source fields unreadable');
  }
  const cleanSource = Object.create(null) as Record<string, unknown>;
  if (kindProp.present) {
    cleanSource.kind = kindProp.value;
  }
  if (urlProp.present) {
    cleanSource.url = urlProp.value;
  }
  const cleanMeta = Object.create(null) as Record<string, unknown>;
  cleanMeta.image_source = cleanSource;
  return cleanMeta;
}

function parseApprovedPhotoCount(rawResult: unknown): number {
  if (!safeIsAccessiblePlainRecord(rawResult)) {
    throw new Error('gallery place photos summary returned malformed result');
  }
  const degradedProp = safeReadOwnProp(rawResult, 'degraded');
  const summaryProp = safeReadOwnProp(rawResult, 'summary');
  if (
    !degradedProp.ok ||
    !summaryProp.ok ||
    !degradedProp.present ||
    typeof degradedProp.value !== 'boolean'
  ) {
    throw new Error('gallery place photos summary missing degraded flag');
  }
  if (degradedProp.value) {
    throw new Error('gallery place photos summary degraded');
  }
  if (!summaryProp.present || !safeIsAccessiblePlainRecord(summaryProp.value)) {
    throw new Error('gallery place photos summary missing summary record');
  }
  const countProp = safeReadOwnProp(summaryProp.value, 'ownPhotoCount');
  if (
    !countProp.ok ||
    !countProp.present ||
    typeof countProp.value !== 'number' ||
    !Number.isSafeInteger(countProp.value) ||
    countProp.value < 0
  ) {
    throw new Error('gallery place photos summary invalid ownPhotoCount');
  }
  return countProp.value;
}

/** 12 gallery opens per client and minute is far above what a person does. */
export const googleGalleryRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 12,
  maxBuckets: 5_000,
});

export interface GalleryPlace {
  readonly googlePlaceId: string | null;
  /** Stored pictures minus a logo stand-in, and approved uploads: the same two counts the page uses. */
  readonly storedPhotoCount: number;
  readonly approvedPhotoCount: number;
}

export interface LoadGalleryPlaceClient {
  from(table: 'master_products'): {
    select(columns: string): {
      eq(
        column: 'id',
        value: string
      ): {
        eq(
          column: 'status',
          value: 'published'
        ): {
          eq(
            column: 'entity_type',
            value: 'place'
          ): {
            maybeSingle(): PromiseLike<{
              data: unknown;
              error: { message?: string } | null;
              status?: number | string | null;
            }>;
          };
        };
      };
    };
  };
}

export interface LoadGalleryPlaceOptions {
  readonly client?: LoadGalleryPlaceClient;
  readonly getPlacePhotosSummaryResult?: (
    placeId: string
  ) => Promise<PlacePhotosSummaryResult>;
  readonly getPlaceGooglePlaceId?: (masterId: string) => Promise<string | null>;
}

export interface GalleryDeps {
  readonly loadPlace: (masterId: string) => Promise<GalleryPlace | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: { skip: number; count: number }
  ) => Promise<GooglePlacePhotoSet | null>;
  readonly allow: (clientKey: string) => boolean;
}

/**
 * A published place's own photo count and Google place id; null ONLY when the place is genuinely
 * absent or not published. Throws on PostgREST outages, malformed envelopes, or degraded
 * `place_photos` reads so the gallery route fails open with an empty 200 and zero Google API calls.
 */
export async function loadGalleryPlace(
  masterId: string,
  options?: LoadGalleryPlaceOptions
): Promise<GalleryPlace | null> {
  if (typeof masterId !== 'string' || !UUID_RE.test(masterId)) {
    return null;
  }

  const client =
    options?.client ?? (getRateClient() as unknown as LoadGalleryPlaceClient);
  const rawResponse: unknown = await client
    .from('master_products')
    .select('id, status, entity_type, images, metadata')
    .eq('id', masterId)
    .eq('status', 'published')
    .eq('entity_type', 'place')
    .maybeSingle();

  if (!safeIsAccessiblePlainRecord(rawResponse)) {
    log.warn('gallery place read returned malformed envelope');
    throw new Error('gallery place read returned malformed envelope');
  }

  const statusProp = safeReadOwnProp(rawResponse, 'status');
  const errorProp = safeReadOwnProp(rawResponse, 'error');
  const dataProp = safeReadOwnProp(rawResponse, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    log.warn('gallery place read returned unreadable envelope');
    throw new Error('gallery place read returned unreadable envelope');
  }

  if (!dataProp.present && !errorProp.present) {
    log.warn('gallery place read returned empty envelope');
    throw new Error('gallery place read returned empty envelope');
  }

  const parsedStatus = parsePostgrestStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok || !isValidPostgrestDataStatus(parsedStatus.status)) {
    log.warn('gallery place read returned failure status', {
      status: parsedStatus.ok ? parsedStatus.status : 'invalid',
    });
    throw new Error(
      `gallery place read failed with status ${parsedStatus.ok ? String(parsedStatus.status) : 'invalid'}`
    );
  }

  const rawError = errorProp.present ? errorProp.value : null;
  if (rawError !== null && rawError !== undefined) {
    const message = sanitizeErrorMessage(rawError);
    log.warn('gallery place read failed', {
      message,
      status: parsedStatus.status,
    });
    throw new Error(`gallery place read failed: ${message}`);
  }

  if (!dataProp.present) {
    log.warn('gallery place read missing data property');
    throw new Error('gallery place read missing data property');
  }

  if (dataProp.value === null) {
    return null;
  }

  if (!safeIsAccessiblePlainRecord(dataProp.value)) {
    log.warn('gallery place read returned malformed row');
    throw new Error('gallery place read returned malformed row');
  }

  const row = dataProp.value;
  const idProp = safeReadOwnProp(row, 'id');
  if (
    !idProp.ok ||
    !idProp.present ||
    typeof idProp.value !== 'string' ||
    idProp.value.trim().toLowerCase() !== masterId.toLowerCase()
  ) {
    log.warn('gallery place row missing valid id');
    throw new Error('gallery place row missing valid id');
  }

  const safeImages = readSafeStoredImages(row);
  const safeMetadata = readSafeStoredMetadata(row);
  let storedPhotoCount: number;
  try {
    storedPhotoCount = countStoredPlacePhotos({
      images: safeImages,
      metadata: safeMetadata,
    });
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    log.warn('gallery place stored photo count failed', { message });
    throw new Error(`gallery place stored photo count failed: ${message}`);
  }

  // Approved reviewer and owner uploads count as the place's own photos (DOS/Rate#3576).
  // Fail closed when `place_photos` is degraded or throws so outages never bypass the >= 3 quota guard.
  const readPhotosSummary =
    options?.getPlacePhotosSummaryResult ?? getPlacePhotosSummaryResult;
  let uploadsResult: unknown;
  try {
    uploadsResult = await readPhotosSummary(masterId);
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    log.warn('gallery place photos summary read threw', { message });
    throw new Error(`gallery place photos summary read failed: ${message}`);
  }
  const approvedPhotoCount = parseApprovedPhotoCount(uploadsResult);

  const readGooglePlaceId =
    options?.getPlaceGooglePlaceId ?? getPlaceGooglePlaceId;
  return {
    storedPhotoCount,
    approvedPhotoCount,
    googlePlaceId: await readGooglePlaceId(masterId),
  };
}

const defaultDeps: GalleryDeps = {
  loadPlace: (masterId) => loadGalleryPlace(masterId),
  fetchPhotos: (id, options) =>
    googlePlacesPhotos.fetchPlacePhotos(id, {
      ...options,
      timeoutMs: 4_000,
      budget: 'gallery',
    }),
  allow: (key) => googleGalleryRateLimiter.allow(key),
};

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

/**
 * `GET .../places/<id>/google-photos?skip=0|1`: `skip=1` when the cover on the page is already
 * a Google photo. Always 200 with `photos: []` when there is nothing to show (no key, cap used up,
 * breaker open, own photos enough): the gallery then simply stays empty.
 */
export async function handleGooglePhotosRequest(
  request: Request,
  masterId: string,
  deps: GalleryDeps = defaultDeps
): Promise<NextResponse> {
  if (typeof masterId !== 'string' || !UUID_RE.test(masterId)) {
    return json({ error: 'Not found' }, 404);
  }
  let allowed: boolean;
  try {
    allowed = deps.allow(extractClientRateLimitKey(request.headers));
  } catch (err) {
    log.warn('gallery rate limit check failed', {
      message: sanitizeErrorMessage(err),
    });
    return json({ photos: [], mapsUri: null });
  }
  if (!allowed) {
    return rateLimitExceededResponse(
      'Rate limit exceeded. Maximum 12 gallery opens per minute.',
      NO_STORE_HEADERS
    );
  }

  let skip: 0 | 1 = 0;
  try {
    const skipParam = new URL(request.url).searchParams.get('skip');
    skip = skipParam === '1' ? 1 : 0;
  } catch (err) {
    log.warn('gallery request url parse failed', {
      message: sanitizeErrorMessage(err),
    });
    return json({ error: 'Invalid request URL' }, 400);
  }

  let place: GalleryPlace | null;
  try {
    place = await deps.loadPlace(masterId);
  } catch (err) {
    log.warn('gallery place load failed', {
      message: sanitizeErrorMessage(err),
    });
    return json({ photos: [], mapsUri: null });
  }
  if (!place) return json({ error: 'Not found' }, 404);

  // The page's rule, not a copy of it: a gallery the page would not offer is not served here either.
  const plan = planGoogleBridgeForCounts({
    googlePlaceId: place.googlePlaceId,
    storedPhotoCount: place.storedPhotoCount,
    approvedPhotoCount: place.approvedPhotoCount,
  });
  if (!plan.gallery || !place.googlePlaceId) {
    return json({ photos: [], mapsUri: null });
  }

  let set: GooglePlacePhotoSet | null;
  try {
    set = await deps.fetchPhotos(place.googlePlaceId, {
      skip,
      count: GALLERY_PHOTO_COUNT,
    });
  } catch (err) {
    log.warn('gallery photos fetch failed', {
      message: sanitizeErrorMessage(err),
    });
    set = null;
  }

  return json({
    photos: set?.photos ?? [],
    mapsUri: set?.mapsUri ?? googleMapsPlaceUrl(place.googlePlaceId),
  });
}
