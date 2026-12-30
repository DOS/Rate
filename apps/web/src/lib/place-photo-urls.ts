import { isAllowedReviewImageHost } from './rate-domain-core';

export const PLACE_PHOTO_STORAGE_BUCKET = 'place-photos';

export interface PlacePhotoItem {
  readonly id: string;
  readonly place_id: string;
  readonly uploader_display_name: string;
  readonly source: 'review' | 'owner';
  readonly review_id: string | null;
  readonly url: string;
  readonly thumb_url: string;
  readonly width: number;
  readonly height: number;
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly is_primary: boolean;
  readonly created_at: string;
  readonly is_own?: boolean;
  readonly moderation_reason?: string | null;
}

export interface PlacePhotosSummary {
  readonly ownPhotoCount: number;
  readonly photos: readonly PlacePhotoItem[];
}

const SAFE_PLACE_PHOTO_STORAGE_PATH_RE =
  /^[a-z0-9_-]{1,128}(?:\/[a-z0-9._-]{1,128})+$/i;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HAS_WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;

/**
 * Builds the canonical public Supabase Storage URL for a `place-photos` object
 * path (`<place_id>/<photo_id>.webp` or `<place_id>/<photo_id>_thumb.webp`).
 * Returns `null` if the path or storage host is invalid or not allowlisted.
 */
export function buildPlacePhotoPublicUrl(
  storagePath: string,
  supabaseBaseUrl?: string
): string | null {
  if (
    typeof storagePath !== 'string' ||
    !storagePath ||
    storagePath.length > 512 ||
    HAS_LONE_SURROGATE_RE.test(storagePath) ||
    HAS_WHITESPACE_OR_CONTROL_RE.test(storagePath) ||
    storagePath.includes('..') ||
    !SAFE_PLACE_PHOTO_STORAGE_PATH_RE.test(storagePath)
  ) {
    return null;
  }

  const rawBase =
    (typeof supabaseBaseUrl === 'string' && supabaseBaseUrl.trim()) ||
    (typeof process !== 'undefined' &&
      (process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
        process.env.SUPABASE_URL?.trim())) ||
    '';

  if (!rawBase || rawBase.length > 512 || HAS_LONE_SURROGATE_RE.test(rawBase)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase();
  const isProd =
    typeof process !== 'undefined' && process.env.NODE_ENV === 'production';
  const isLocalOrTestHost =
    !isProd &&
    (hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.supabase.test'));

  if (
    parsed.protocol !== 'https:' &&
    !(isLocalOrTestHost && parsed.protocol === 'http:')
  ) {
    return null;
  }

  const isAllowedSupabaseHost =
    hostname.endsWith('.supabase.co') && isAllowedReviewImageHost(hostname);
  if (!isAllowedSupabaseHost && !isLocalOrTestHost) {
    return null;
  }

  return `${parsed.origin}/storage/v1/object/public/${PLACE_PHOTO_STORAGE_BUCKET}/${storagePath}`;
}
