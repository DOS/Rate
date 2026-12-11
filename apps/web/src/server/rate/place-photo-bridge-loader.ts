/**
 * What a place page needs from the Google photo bridge while it renders (DOS/Rate#3575): the plan
 * (cover, gallery) and, when the place has no photo of its own, the one cover photo resolved live.
 * Never throws and never waits long: any failure is "no cover", and the page keeps its chain logo or
 * category icon.
 */
import './server-only';
import {
  countOwnPlacePhotos,
  planGoogleBridge,
  type GoogleBridgePlan,
} from '@/lib/place-photo-bridge';
import {
  googlePlacesPhotos,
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
  readonly readGooglePlaceId: (masterId: string) => Promise<string | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: { skip: number; count: number; timeoutMs: number }
  ) => Promise<GooglePlacePhotoSet | null>;
}

const defaultDeps: PlacePhotoBridgeDeps = {
  readGooglePlaceId: getCachedPlaceGooglePlaceId,
  fetchPhotos: (id, options) =>
    googlePlacesPhotos.fetchPlacePhotos(id, options),
};

/** The cover must not hold a page render for long: a slow Google answers "no cover". */
export const COVER_TIMEOUT_MS = 2_500;

export async function loadPlacePhotoBridge(
  place: {
    readonly masterId: string;
    readonly images: readonly unknown[] | null | undefined;
    readonly metadata?: unknown;
  },
  deps: PlacePhotoBridgeDeps = defaultDeps
): Promise<PlacePhotoBridge | null> {
  try {
    const ownPhotoCount = countOwnPlacePhotos({
      images: place.images,
      metadata: place.metadata,
    });
    // Three own photos or more: Google is not even asked for the place id.
    if (ownPhotoCount >= 3) return null;
    const googlePlaceId = await deps.readGooglePlaceId(place.masterId);
    const plan = planGoogleBridge({ googlePlaceId, ownPhotoCount });
    if (!googlePlaceId || (!plan.cover && !plan.gallery)) return null;
    if (!plan.cover) return { plan, cover: null, mapsUri: null };
    const set = await deps.fetchPhotos(googlePlaceId, {
      skip: 0,
      count: 1,
      timeoutMs: COVER_TIMEOUT_MS,
    });
    return {
      plan,
      cover: set?.photos[0] ?? null,
      mapsUri: set?.mapsUri ?? null,
    };
  } catch {
    return null;
  }
}
