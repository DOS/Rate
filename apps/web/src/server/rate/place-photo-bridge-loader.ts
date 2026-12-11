/**
 * What a place page needs from the Google photo bridge while it renders (DOS/Rate#3575): the plan
 * (cover, gallery) and, when the place has no photo of its own, the one cover photo resolved live.
 * Never throws and never waits long: any failure is "no cover", and the page keeps its chain logo or
 * category icon.
 */
import './server-only';
import {
  countOwnPlacePhotos,
  countStoredPlacePhotos,
  GOOGLE_BRIDGE_MAX_OWN_PHOTOS,
  googleMapsPlaceUrl,
  planGoogleBridgeForCounts,
  type GoogleBridgePlan,
} from '@/lib/place-photo-bridge';
import {
  googlePlacesPhotos,
  type GoogleBudget,
  type GooglePlacePhoto,
  type GooglePlacePhotoSet,
} from './google-places-photos';
import { getCachedPlaceGooglePlaceId } from './place-google-id';

export interface PlacePhotoBridge {
  readonly plan: GoogleBridgePlan;
  readonly cover: GooglePlacePhoto | null;
  readonly mapsUri: string | null;
}

export interface PlacePhotoBridgeDeps {
  /** False while the key, the cap or the breaker keep Google off: the page then does no bridge work. */
  readonly bridgeAvailable: (budget: GoogleBudget) => boolean;
  readonly readGooglePlaceId: (masterId: string) => Promise<string | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: {
      skip: number;
      count: number;
      timeoutMs: number;
      budget: GoogleBudget;
    }
  ) => Promise<GooglePlacePhotoSet | null>;
}

const defaultDeps: PlacePhotoBridgeDeps = {
  bridgeAvailable: (budget) => googlePlacesPhotos.available(budget),
  readGooglePlaceId: getCachedPlaceGooglePlaceId,
  fetchPhotos: (id, options) =>
    googlePlacesPhotos.fetchPlacePhotos(id, options),
};

/** The cover must not hold a page render for long: one deadline for the whole load, details and photo. */
export const COVER_TIMEOUT_MS = 1_500;

export async function loadPlacePhotoBridge(
  place: {
    readonly masterId: string;
    readonly images: readonly unknown[] | null | undefined;
    readonly metadata?: unknown;
    /** Approved reviewer and owner uploads of the place (`rate.place_photos`, DOS/Rate#3576). */
    readonly approvedPhotoCount?: number;
  },
  deps: PlacePhotoBridgeDeps = defaultDeps
): Promise<PlacePhotoBridge | null> {
  try {
    const storedPhotoCount = countStoredPlacePhotos({
      images: place.images,
      metadata: place.metadata,
    });
    const ownPhotoCount = countOwnPlacePhotos({
      images: place.images,
      metadata: place.metadata,
      approvedPhotoCount: place.approvedPhotoCount,
    });
    // Three own photos or more, or Google off (no key, cap used, breaker open): no bridge work at all,
    // not even the place id read. A place with none needs the cover budget; one with one or two only
    // offers the gallery.
    if (
      ownPhotoCount >= GOOGLE_BRIDGE_MAX_OWN_PHOTOS ||
      !deps.bridgeAvailable(storedPhotoCount === 0 ? 'cover' : 'gallery')
    ) {
      return null;
    }
    const googlePlaceId = await deps.readGooglePlaceId(place.masterId);
    // The cover is for an empty hero; uploads count toward the switch-off and the gallery only.
    const planned = planGoogleBridgeForCounts({
      googlePlaceId,
      storedPhotoCount,
      approvedPhotoCount: place.approvedPhotoCount,
    });
    if (!googlePlaceId || (!planned.cover && !planned.gallery)) return null;
    // The gallery button only while a whole gallery open still fits its share of the cap.
    const plan: GoogleBridgePlan = {
      cover: planned.cover,
      gallery: planned.gallery && deps.bridgeAvailable('gallery'),
    };
    const fallbackMaps = googleMapsPlaceUrl(googlePlaceId);
    // The hero already has a stored picture: it is the cover, only the gallery is offered.
    if (!plan.cover) {
      return plan.gallery ? { plan, cover: null, mapsUri: fallbackMaps } : null;
    }
    const set = await deps.fetchPhotos(googlePlaceId, {
      skip: 0,
      count: 1,
      timeoutMs: COVER_TIMEOUT_MS,
      budget: 'cover',
    });
    const cover = set?.photos[0] ?? null;
    // No cover (Google has none for this place, a stop, a timeout): the page is as before, with no
    // gallery button promising photos that are not there.
    if (!cover) return null;
    return { plan, cover, mapsUri: set?.mapsUri ?? fallbackMaps };
  } catch {
    return null;
  }
}
