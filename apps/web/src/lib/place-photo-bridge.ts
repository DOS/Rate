/**
 * The rules of the temporary Google Places photo bridge on place detail pages (DOS/Rate#3575,
 * decided by JOY on #3555). Pure and free of server code, so the page, the gallery route and the
 * tests read one definition.
 *
 * - A place with at least `GOOGLE_BRIDGE_MAX_OWN_PHOTOS` photos of its own never reaches Google.
 * - The cover photo comes from Google only when the place has no photo of its own.
 * - The gallery (the rest) is offered while the place has fewer than the threshold.
 * - A chain logo stored as the place's picture (set-official-logos, DOS/Rate#3554) is not a photo:
 *   it is not counted, a real photo stored beside it is, and the logo stays the fallback.
 * - Approved reviewer and owner uploads (DOS/Rate#3576) count as the place's own photos.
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

/** The logo's own address, when the place's stored picture is a chain logo (set-official-logos). */
export function officialLogoUrl(metadata: unknown): string | null {
  if (!hasOfficialLogoImage(metadata)) return null;
  const source = (metadata as Record<string, unknown>).image_source;
  const url = isRecord(source) ? source.url : null;
  return typeof url === 'string' && url.trim() !== '' ? url.trim() : null;
}

/**
 * True when `url` matches a master's stored official logo (`metadata.image_source.kind === 'official_logo'`).
 * When the logo URL is omitted in metadata, every stored image on that master is treated as a logo.
 */
export function isOfficialLogoUrl(
  metadata: unknown,
  url: string | null | undefined
): boolean {
  if (!hasOfficialLogoImage(metadata)) return false;
  const logoUrl = officialLogoUrl(metadata);
  if (!logoUrl) return true;
  return typeof url === 'string' && url.trim() === logoUrl;
}

/**
 * Photos the place owns: its stored images minus a chain logo standing in for a photo, plus its
 * approved reviewer and owner uploads (`rate.place_photos`, DOS/Rate#3576). A real photo stored
 * beside the logo counts. When the logo's address is unknown, every stored image is taken for the
 * logo (the place counts none), as before.
 */
export function countOwnPlacePhotos(input: {
  readonly images: readonly unknown[] | null | undefined;
  readonly metadata?: unknown;
  /** Approved uploads from `rate.place_photos`; 0 when the table is empty or not deployed. */
  readonly approvedPhotoCount?: number | null;
}): number {
  const approved =
    typeof input.approvedPhotoCount === 'number' &&
    Number.isFinite(input.approvedPhotoCount)
      ? Math.max(0, Math.floor(input.approvedPhotoCount))
      : 0;
  return countStoredPlacePhotos(input) + approved;
}

/**
 * The stored pictures that fill the page's hero: images minus a logo standing in for a photo.
 * Uploads are not here: they show lower on the page, so the hero still wants a Google cover.
 */
export function countStoredPlacePhotos(input: {
  readonly images: readonly unknown[] | null | undefined;
  readonly metadata?: unknown;
}): number {
  const isLogoStandIn = hasOfficialLogoImage(input.metadata);
  const logoUrl = officialLogoUrl(input.metadata);
  const images = Array.isArray(input.images) ? input.images : [];
  return images.filter(
    (url): url is string =>
      typeof url === 'string' &&
      url.trim() !== '' &&
      !(isLogoStandIn && (logoUrl === null || url.trim() === logoUrl))
  ).length;
}

export interface GoogleBridgePlan {
  /** Show one Google photo as the cover when the page opens. */
  readonly cover: boolean;
  /** Offer the "more photos" gallery, loaded only when the user opens it. */
  readonly gallery: boolean;
}

export function planGoogleBridge(input: {
  readonly googlePlaceId: string | null | undefined;
  /** All own photos: stored pictures plus approved uploads. Three switch Google off. */
  readonly ownPhotoCount: number;
  /**
   * Stored pictures only, the ones the hero shows (default: `ownPhotoCount`). The cover is wanted
   * while the hero has none, even if uploads further down the page exist.
   */
  readonly heroPhotoCount?: number;
}): GoogleBridgePlan {
  const placeId = sanitizeGooglePlaceId(input.googlePlaceId);
  const own = Number.isFinite(input.ownPhotoCount)
    ? Math.max(0, Math.floor(input.ownPhotoCount))
    : 0;
  if (!placeId || own >= GOOGLE_BRIDGE_MAX_OWN_PHOTOS) {
    return { cover: false, gallery: false };
  }
  const hero =
    input.heroPhotoCount !== undefined && Number.isFinite(input.heroPhotoCount)
      ? Math.max(0, Math.floor(input.heroPhotoCount))
      : own;
  return { cover: hero === 0, gallery: true };
}

/**
 * The one rule behind the page's cover and gallery button and the gallery route: own photos are the
 * stored pictures plus approved uploads, three switch Google off, and the cover looks at stored
 * pictures only. Both callers pass counts, so they cannot drift apart.
 */
export function planGoogleBridgeForCounts(input: {
  readonly googlePlaceId: string | null | undefined;
  readonly storedPhotoCount: number;
  readonly approvedPhotoCount?: number | null;
}): GoogleBridgePlan {
  const approved =
    typeof input.approvedPhotoCount === 'number' &&
    Number.isFinite(input.approvedPhotoCount)
      ? Math.max(0, Math.floor(input.approvedPhotoCount))
      : 0;
  return planGoogleBridge({
    googlePlaceId: input.googlePlaceId,
    ownPhotoCount: input.storedPhotoCount + approved,
    heroPhotoCount: input.storedPhotoCount,
  });
}

/** Google's own link to a place by id: the Maps link Google requires when it sent none. */
export function googleMapsPlaceUrl(googlePlaceId: string): string {
  return `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(googlePlaceId)}`;
}
