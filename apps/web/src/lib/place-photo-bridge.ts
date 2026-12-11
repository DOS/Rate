/**
 * The rules of the temporary Google Places photo bridge on place detail pages (DOS/Rate#3575,
 * decided by JOY on #3555). Pure and free of server code, so the page, the gallery route and the
 * tests read one definition.
 *
 * - A place with at least `GOOGLE_BRIDGE_MAX_OWN_PHOTOS` photos of its own never reaches Google.
 * - The cover photo comes from Google only when the place has no photo of its own.
 * - The gallery (the rest) is offered while the place has fewer than the threshold.
 * - A chain logo stored as the place's picture (set-official-logos, DOS/Rate#3554) is not a photo:
 *   the place counts as having none and the logo stays the fallback.
 */

/** Own photos from which Google is switched off for a place. */
export const GOOGLE_BRIDGE_MAX_OWN_PHOTOS = 3;

/** What a Google place id looks like (`ChIJ...`); anything else is never sent to Google. */
export const GOOGLE_PLACE_ID_RE = /^[A-Za-z0-9_-]{10,255}$/;

export function sanitizeGooglePlaceId(value: unknown): string | null {
  return typeof value === 'string' && GOOGLE_PLACE_ID_RE.test(value)
    ? value
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when the master's stored picture is a chain or organization logo, not a photo. */
export function hasOfficialLogoImage(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false;
  const source = metadata.image_source;
  return isRecord(source) && source.kind === 'official_logo';
}

/**
 * Photos the place owns: its stored images, minus a logo standing in for a photo. Approved reviewer
 * and owner uploads join this count when that feature ships (DOS/Rate#3576); until then it is the
 * stored pictures.
 */
export function countOwnPlacePhotos(input: {
  readonly images: readonly unknown[] | null | undefined;
  readonly metadata?: unknown;
}): number {
  if (hasOfficialLogoImage(input.metadata)) return 0;
  const images = Array.isArray(input.images) ? input.images : [];
  return images.filter((url) => typeof url === 'string' && url.trim() !== '')
    .length;
}

export interface GoogleBridgePlan {
  /** Show one Google photo as the cover when the page opens. */
  readonly cover: boolean;
  /** Offer the "more photos" gallery, loaded only when the user opens it. */
  readonly gallery: boolean;
}

export function planGoogleBridge(input: {
  readonly googlePlaceId: string | null | undefined;
  readonly ownPhotoCount: number;
}): GoogleBridgePlan {
  const placeId = sanitizeGooglePlaceId(input.googlePlaceId);
  const own = Number.isFinite(input.ownPhotoCount)
    ? Math.max(0, Math.floor(input.ownPhotoCount))
    : 0;
  if (!placeId || own >= GOOGLE_BRIDGE_MAX_OWN_PHOTOS) {
    return { cover: false, gallery: false };
  }
  return { cover: own === 0, gallery: true };
}

/** Google's own link to a place by id: the Maps link Google requires when it sent none. */
export function googleMapsPlaceUrl(googlePlaceId: string): string {
  return `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(googlePlaceId)}`;
}
