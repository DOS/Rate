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
import { createLogger } from '@/lib/logger';
import {
  countOwnPlacePhotos,
  googleMapsPlaceUrl,
  planGoogleBridge,
} from '@/lib/place-photo-bridge';
import { getPlacePhotosSummary, getRateClient } from '@/lib/rate-api';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  rateLimitExceededResponse,
} from './api-handler';
import {
  googlePlacesPhotos,
  type GooglePlacePhotoSet,
} from './google-places-photos';
import { getPlaceGooglePlaceId } from './place-google-id';

const log = createLogger('place-google-photos-api');
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Photos the gallery adds to the cover. */
export const GALLERY_PHOTO_COUNT = 4;

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, max-age=0',
};

/** 12 gallery opens per client and minute is far above what a person does. */
export const googleGalleryRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 12,
  maxBuckets: 5_000,
});

export interface GalleryPlace {
  readonly googlePlaceId: string | null;
  readonly ownPhotoCount: number;
}

export interface GalleryDeps {
  readonly loadPlace: (masterId: string) => Promise<GalleryPlace | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: { skip: number; count: number }
  ) => Promise<GooglePlacePhotoSet | null>;
  readonly allow: (clientKey: string) => boolean;
}

/** A published place's own photo count and Google place id; null when it is not a published place. */
export async function loadGalleryPlace(
  masterId: string
): Promise<GalleryPlace | null> {
  const { data, error } = await getRateClient()
    .from('master_products')
    .select('id, status, entity_type, images, metadata')
    .eq('id', masterId)
    .eq('status', 'published')
    .eq('entity_type', 'place')
    .maybeSingle();
  if (error || !data) {
    if (error)
      log.warn('gallery place read failed', { message: error.message });
    return null;
  }
  const row = data as { images?: unknown; metadata?: unknown };
  // Approved reviewer and owner uploads count as the place's own photos (DOS/Rate#3576); the read
  // answers 0 while that table is not deployed.
  const uploads = await getPlacePhotosSummary(masterId).catch(() => null);
  return {
    ownPhotoCount: countOwnPlacePhotos({
      images: Array.isArray(row.images) ? row.images : [],
      metadata: row.metadata,
      approvedPhotoCount: uploads?.ownPhotoCount ?? 0,
    }),
    googlePlaceId: await getPlaceGooglePlaceId(masterId),
  };
}

const defaultDeps: GalleryDeps = {
  loadPlace: loadGalleryPlace,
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
  if (!UUID_RE.test(masterId)) return json({ error: 'Not found' }, 404);
  if (!deps.allow(extractClientRateLimitKey(request.headers))) {
    return rateLimitExceededResponse(
      'Rate limit exceeded. Maximum 12 gallery opens per minute.',
      NO_STORE_HEADERS
    );
  }
  const skipParam = new URL(request.url).searchParams.get('skip');
  const skip = skipParam === '1' ? 1 : 0;

  let place: GalleryPlace | null;
  try {
    place = await deps.loadPlace(masterId);
  } catch {
    return json({ photos: [], mapsUri: null });
  }
  if (!place) return json({ error: 'Not found' }, 404);

  const plan = planGoogleBridge({
    googlePlaceId: place.googlePlaceId,
    ownPhotoCount: place.ownPhotoCount,
  });
  if (!plan.gallery || !place.googlePlaceId) {
    return json({ photos: [], mapsUri: null });
  }
  const set = await deps.fetchPhotos(place.googlePlaceId, {
    skip,
    count: GALLERY_PHOTO_COUNT,
  });
  return json({
    photos: set?.photos ?? [],
    mapsUri: set?.mapsUri ?? googleMapsPlaceUrl(place.googlePlaceId),
  });
}
