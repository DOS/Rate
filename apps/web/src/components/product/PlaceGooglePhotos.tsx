'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  appendItem,
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
  safeExternalHttpUrl,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

/**
 * The temporary Google Places photo bridge on a place page (DOS/Rate#3575).
 *
 * - `cover`: the one photo the server resolved while rendering the page, shown in the hero with
 *   Google's attribution (author, a link to the place on Google Maps, the "Google Maps" mark). When
 *   it fails to load the whole hero falls back to `fallback` (the chain logo or the category icon).
 * - the gallery: the rest of the photos, fetched only when the user opens it, from the same-origin
 *   route that holds the key. Nothing is kept: the photos live in this component's state.
 */

export interface GooglePhotoAttributionView {
  readonly name: string;
  readonly url: string | null;
}

export interface GooglePhotoView {
  readonly uri: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly attributions: readonly GooglePhotoAttributionView[];
}

export interface PlaceGooglePhotosLabels {
  /** The "Photo: {name}" message; `{name}` is replaced by the author's name. */
  readonly photoBy: string;
  readonly viewOnMaps: string;
  readonly source: string;
  readonly more: string;
  readonly hide: string;
  readonly loading: string;
  readonly none: string;
}

export interface PlaceGooglePhotosProps {
  readonly masterId: string;
  readonly alt: string;
  /** Null: no cover (the place has photos of its own), only the gallery button. */
  readonly cover: GooglePhotoView | null;
  readonly mapsUri: string | null;
  readonly showGallery: boolean;
  /** What the hero shows without a Google cover, or when the cover cannot load. */
  readonly children: React.ReactNode;
  readonly labels: PlaceGooglePhotosLabels;
}

export interface ParsedPlaceGooglePhotosPayload {
  readonly photos: readonly GooglePhotoView[];
  readonly mapsUri: string | null;
}

export interface PlaceGooglePhotosFetchParams {
  readonly masterId: string;
  readonly skipCover: boolean;
  readonly fallbackMapsUri: string | null;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}

export type PlaceGooglePhotosFetchResult =
  | {
      readonly status: 'ok';
      readonly photos: readonly GooglePhotoView[];
      readonly mapsUri: string | null;
    }
  | {
      readonly status: 'error';
      readonly photos: readonly GooglePhotoView[];
      readonly mapsUri: string | null;
    }
  | {
      readonly status: 'aborted';
    };

export const MAX_GALLERY_PHOTOS = 20;
const MAX_SCANNED_GALLERY_PHOTOS = 64;
export const MAX_PHOTO_ATTRIBUTIONS = 10;
const MAX_SCANNED_PHOTO_ATTRIBUTIONS = 32;
const MAX_ATTRIBUTION_NAME_LENGTH = 120;
const MAX_GALLERY_URL_CODE_POINTS = 2_048;
const MAX_CONTENT_TYPE_LENGTH = 512;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const INVALID_JSON_READ = Symbol('invalid_json_read');

function noop(): void {}

export function isPlaceGooglePhotosJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  let raw: string | null | undefined;
  try {
    raw = response?.headers?.get?.('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

function normalizePositiveFiniteInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function normalizePhotoAttributions(
  raw: unknown
): readonly GooglePhotoAttributionView[] {
  if (!safeIsArray(raw)) {
    return [];
  }
  const attributions: GooglePhotoAttributionView[] = [];
  forEachOwnArrayEntry(raw, MAX_SCANNED_PHOTO_ATTRIBUTIONS, (entry) => {
    if (attributions.length >= MAX_PHOTO_ATTRIBUTIONS) {
      return false;
    }
    if (!isPlainRecord(entry)) {
      return;
    }
    const name = sanitizeInlineText(
      readSafeOwnProp(entry, 'name'),
      MAX_ATTRIBUTION_NAME_LENGTH,
      true
    );
    if (!name) {
      return;
    }
    const url = safeExternalHttpUrl(readSafeOwnProp(entry, 'url'));
    appendItem(attributions, { name, url });
  });
  return attributions;
}

/**
 * Validates and normalizes a raw `/api/v1/rate/places/:id/google-photos` JSON
 * payload using prototype-safe own-property reads. Deduplicates photos by
 * sanitized URI, bounds photo/attribution counts, coerces dimensions to
 * positive finite integers or `null`, and guarantees a dense `attributions`
 * array on every returned photo.
 */
export function parsePlaceGooglePhotosPayload(
  raw: unknown,
  fallbackMapsUri: string | null = null
): ParsedPlaceGooglePhotosPayload {
  const safeFallbackMapsUri = safeExternalHttpUrl(
    fallbackMapsUri,
    MAX_GALLERY_URL_CODE_POINTS
  );

  if (!isPlainRecord(raw)) {
    return { photos: [], mapsUri: safeFallbackMapsUri };
  }

  const rawMapsUri = readSafeOwnProp(raw, 'mapsUri');
  const validatedMapsUri = safeExternalHttpUrl(
    rawMapsUri,
    MAX_GALLERY_URL_CODE_POINTS
  );
  const resolvedMapsUri = validatedMapsUri ?? safeFallbackMapsUri;

  const rawPhotos = readSafeOwnProp(raw, 'photos');
  if (!safeIsArray(rawPhotos)) {
    return { photos: [], mapsUri: resolvedMapsUri };
  }

  const photos: GooglePhotoView[] = [];
  const seenUris = new Set<string>();
  forEachOwnArrayEntry(rawPhotos, MAX_SCANNED_GALLERY_PHOTOS, (entry) => {
    if (photos.length >= MAX_GALLERY_PHOTOS) {
      return false;
    }
    if (!isPlainRecord(entry)) {
      return;
    }
    const safeUri = safeExternalHttpUrl(
      readSafeOwnProp(entry, 'uri'),
      MAX_GALLERY_URL_CODE_POINTS
    );
    if (!safeUri || seenUris.has(safeUri)) {
      return;
    }
    seenUris.add(safeUri);
    const width = normalizePositiveFiniteInt(readSafeOwnProp(entry, 'width'));
    const height = normalizePositiveFiniteInt(readSafeOwnProp(entry, 'height'));
    const attributions = normalizePhotoAttributions(
      readSafeOwnProp(entry, 'attributions')
    );
    appendItem(photos, {
      uri: safeUri,
      width,
      height,
      attributions,
    });
  });

  return { photos, mapsUri: resolvedMapsUri };
}

async function readJsonPayloadOrCancel(
  response: Response,
  signal: AbortSignal | undefined,
  shouldAbort: () => boolean
): Promise<unknown> {
  if (shouldAbort()) {
    cancelUnreadResponseBody(response);
    return ABORTED_JSON_READ;
  }
  if (typeof response?.json !== 'function') {
    cancelUnreadResponseBody(response);
    return INVALID_JSON_READ;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (signal.aborted) {
          cancelUnreadResponseBody(response);
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          cancelUnreadResponseBody(response);
          resolve(ABORTED_JSON_READ);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    const jsonPromise = Promise.resolve().then(() => response.json());
    if (abortPromise) {
      jsonPromise.then(noop, noop);
      return await Promise.race([jsonPromise, abortPromise]);
    }
    return await jsonPromise;
  } catch {
    cancelUnreadResponseBody(response);
    return shouldAbort() ? ABORTED_JSON_READ : INVALID_JSON_READ;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Fetches and validates the on-demand Google Photos gallery for a place.
 * Rejects non-2xx, 204/205, non-JSON, and malformed envelopes while cancelling
 * unread response bodies and short-circuiting aborted or stale requests.
 */
export async function fetchPlaceGooglePhotosGallery(
  params: PlaceGooglePhotosFetchParams
): Promise<PlaceGooglePhotosFetchResult> {
  const safeFallbackMapsUri = safeExternalHttpUrl(
    params.fallbackMapsUri,
    MAX_GALLERY_URL_CODE_POINTS
  );
  const errorFallback: PlaceGooglePhotosFetchResult = {
    status: 'error',
    photos: [],
    mapsUri: safeFallbackMapsUri,
  };

  const shouldAbort = (): boolean => {
    try {
      if (params.signal?.aborted) return true;
      if (params.isStale?.()) return true;
    } catch {
      return true;
    }
    return false;
  };

  if (shouldAbort()) {
    return { status: 'aborted' };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const url = `/api/v1/rate/places/${encodeURIComponent(params.masterId)}/google-photos?skip=${params.skipCover ? 1 : 0}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: params.signal,
    });
  } catch {
    return shouldAbort() ? { status: 'aborted' } : errorFallback;
  }

  if (shouldAbort()) {
    cancelUnreadResponseBody(response);
    return { status: 'aborted' };
  }

  let isOk = false;
  let statusCode = 0;
  try {
    isOk = Boolean(response?.ok);
    statusCode = typeof response?.status === 'number' ? response.status : 0;
  } catch {
    cancelUnreadResponseBody(response);
    return errorFallback;
  }

  if (
    !isOk ||
    !Number.isInteger(statusCode) ||
    statusCode < 200 ||
    statusCode >= 300 ||
    statusCode === 204 ||
    statusCode === 205 ||
    !isPlaceGooglePhotosJsonContentType(response)
  ) {
    cancelUnreadResponseBody(response);
    return errorFallback;
  }

  const rawBody = await readJsonPayloadOrCancel(
    response,
    params.signal,
    shouldAbort
  );
  if (rawBody === ABORTED_JSON_READ || shouldAbort()) {
    return { status: 'aborted' };
  }
  if (
    rawBody === INVALID_JSON_READ ||
    !isPlainRecord(rawBody) ||
    !safeIsArray(readSafeOwnProp(rawBody, 'photos'))
  ) {
    return errorFallback;
  }

  const parsed = parsePlaceGooglePhotosPayload(rawBody, safeFallbackMapsUri);
  return {
    status: 'ok',
    photos: parsed.photos,
    mapsUri: parsed.mapsUri,
  };
}

export const loadPlaceGooglePhotosGallery = fetchPlaceGooglePhotosGallery;

function Attribution({
  photo,
  mapsUri,
  labels,
}: {
  readonly photo: GooglePhotoView;
  readonly mapsUri: string | null;
  readonly labels: PlaceGooglePhotosLabels;
}) {
  // "Photo: {name}": the text around the placeholder, with every author in between as a link.
  const marker = labels.photoBy.indexOf('{name}');
  const before =
    marker === -1 ? labels.photoBy : labels.photoBy.slice(0, marker);
  const after =
    marker === -1 ? '' : labels.photoBy.slice(marker + '{name}'.length);
  const authors = safeIsArray(photo.attributions) ? photo.attributions : [];
  const safeMapsUri = safeExternalHttpUrl(mapsUri);
  return (
    <p className="mt-[6px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
      {authors.length > 0 && (
        <>
          {before}
          {authors.map((author, i) => {
            const safeAuthorUrl = safeExternalHttpUrl(author.url);
            return (
              <React.Fragment key={`${author.name}-${i}`}>
                {i > 0 && ', '}
                {safeAuthorUrl ? (
                  <a
                    href={safeAuthorUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    data-slot="link"
                    className="text-fg-secondary underline hover:text-fg-primary"
                  >
                    {author.name}
                  </a>
                ) : (
                  <span>{author.name}</span>
                )}
              </React.Fragment>
            );
          })}
          {after}
          {' · '}
        </>
      )}
      {safeMapsUri ? (
        <a
          href={safeMapsUri}
          target="_blank"
          rel="noopener noreferrer nofollow"
          data-slot="link"
          aria-label={labels.viewOnMaps}
          className="text-fg-secondary underline hover:text-fg-primary"
        >
          {labels.source}
        </a>
      ) : (
        <span>{labels.source}</span>
      )}
    </p>
  );
}

function GooglePhotoImage({
  photo,
  alt,
  priority,
  onFailed,
  className,
}: {
  readonly photo: GooglePhotoView;
  readonly alt: string;
  readonly priority?: boolean;
  readonly onFailed: () => void;
  readonly className?: string;
}) {
  const ref = useRef<HTMLImageElement>(null);
  // A server-rendered <img> can fail before React attaches onError: check once mounted.
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) onFailed();
  }, [onFailed]);
  return (
    <img
      ref={ref}
      src={photo.uri}
      alt={alt}
      width={photo.width ?? undefined}
      height={photo.height ?? undefined}
      loading={priority ? 'eager' : 'lazy'}
      fetchPriority={priority ? 'high' : undefined}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={onFailed}
      className={className}
    />
  );
}

type GalleryState =
  | { readonly status: 'closed' }
  | { readonly status: 'loading' }
  | {
      readonly status: 'open';
      readonly photos: readonly GooglePhotoView[];
      readonly mapsUri: string | null;
    };

export default function PlaceGooglePhotos({
  masterId,
  alt,
  cover,
  mapsUri,
  showGallery,
  children,
  labels,
}: PlaceGooglePhotosProps) {
  const [coverFailed, setCoverFailed] = useState(false);
  const [gallery, setGallery] = useState<GalleryState>({ status: 'closed' });
  const [failedUris, setFailedUris] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const prevMasterIdRef = useRef(masterId);

  useEffect(() => {
    mountedRef.current = true;
    if (prevMasterIdRef.current !== masterId) {
      prevMasterIdRef.current = masterId;
      setCoverFailed(false);
      setGallery({ status: 'closed' });
      setFailedUris(new Set());
    }
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      inFlightRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [masterId]);

  const safeCoverUri = cover ? safeExternalHttpUrl(cover.uri, 2_048) : null;
  const showCover = cover !== null && safeCoverUri !== null && !coverFailed;

  const closeGallery = () => {
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    setGallery({ status: 'closed' });
  };

  const openGallery = async () => {
    if (inFlightRef.current) {
      return;
    }
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    inFlightRef.current = true;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setGallery({ status: 'loading' });

    const isStale = () =>
      !mountedRef.current ||
      requestSeqRef.current !== seq ||
      controller.signal.aborted;

    try {
      const result = await fetchPlaceGooglePhotosGallery({
        masterId,
        skipCover: showCover,
        fallbackMapsUri: mapsUri,
        signal: controller.signal,
        isStale,
      });

      if (result.status === 'aborted' || isStale()) {
        return;
      }

      setGallery({
        status: 'open',
        photos: result.photos,
        mapsUri: result.mapsUri,
      });
    } catch {
      if (isStale()) {
        return;
      }
      setGallery({
        status: 'open',
        photos: [],
        mapsUri: safeExternalHttpUrl(mapsUri, MAX_GALLERY_URL_CODE_POINTS),
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (requestSeqRef.current === seq) {
        inFlightRef.current = false;
      }
    }
  };

  const visiblePhotos =
    gallery.status === 'open'
      ? gallery.photos.flatMap((p) => {
          if (!p || typeof p !== 'object') return [];
          const safeUri = safeExternalHttpUrl(p.uri, 2_048);
          if (!safeUri || failedUris.has(safeUri)) return [];
          return [{ ...p, uri: safeUri }];
        })
      : [];

  return (
    <div className="min-w-0">
      {showCover && cover && safeCoverUri ? (
        <>
          <div className="rate-pdv-media is-cover relative flex flex-none items-center justify-center overflow-hidden md:flex-1">
            <GooglePhotoImage
              photo={{ ...cover, uri: safeCoverUri }}
              alt={alt}
              priority
              onFailed={() => setCoverFailed(true)}
              className="h-full w-full object-cover"
            />
          </div>
          <Attribution photo={cover} mapsUri={mapsUri} labels={labels} />
        </>
      ) : (
        children
      )}
      {showGallery && (
        <div className="mt-[8px]">
          {gallery.status === 'closed' && (
            <button
              type="button"
              onClick={() => void openGallery()}
              className="cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
            >
              {labels.more}
            </button>
          )}
          {gallery.status === 'loading' && (
            <div>
              <p
                role="status"
                className="m-[0px] text-[13px] text-fg-secondary"
              >
                {labels.loading}
              </p>
              <button
                type="button"
                onClick={closeGallery}
                className="mt-[6px] cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
              >
                {labels.hide}
              </button>
            </div>
          )}
          {gallery.status === 'open' && (
            <div>
              {visiblePhotos.length === 0 ? (
                <p
                  role="status"
                  className="m-[0px] text-[13px] text-fg-secondary"
                >
                  {labels.none}
                </p>
              ) : (
                <ul className="m-[0px] grid list-none grid-cols-2 gap-[8px] p-[0px]">
                  {visiblePhotos.map((photo) => (
                    <li key={photo.uri} className="min-w-0">
                      <GooglePhotoImage
                        photo={photo}
                        alt={alt}
                        onFailed={() =>
                          setFailedUris((prev) => new Set(prev).add(photo.uri))
                        }
                        className="h-auto w-full rounded-[8px]"
                      />
                      <Attribution
                        photo={photo}
                        mapsUri={gallery.mapsUri}
                        labels={labels}
                      />
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                onClick={closeGallery}
                className="mt-[6px] cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
              >
                {labels.hide}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
