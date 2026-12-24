'use client';

import React, { useEffect, useRef, useState } from 'react';
import { safeExternalHttpUrl } from '@/lib/client-guards';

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
  const authors = photo.attributions;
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
  const [failedUris, setFailedUris] = useState<ReadonlySet<string>>(new Set());

  const safeCoverUri = cover ? safeExternalHttpUrl(cover.uri, 2_048) : null;
  const showCover = cover !== null && safeCoverUri !== null && !coverFailed;

  const openGallery = async () => {
    setGallery({ status: 'loading' });
    try {
      const response = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(masterId)}/google-photos?skip=${showCover ? 1 : 0}`,
        { cache: 'no-store', redirect: 'error' }
      );
      const body: unknown = response.ok ? await response.json() : null;
      const photos =
        body &&
        typeof body === 'object' &&
        Array.isArray((body as { photos?: unknown }).photos)
          ? (body as { photos: GooglePhotoView[] }).photos
          : [];
      const galleryMaps =
        body &&
        typeof body === 'object' &&
        typeof (body as { mapsUri?: unknown }).mapsUri === 'string'
          ? (body as { mapsUri: string }).mapsUri
          : mapsUri;
      setGallery({ status: 'open', photos, mapsUri: galleryMaps });
    } catch {
      setGallery({ status: 'open', photos: [], mapsUri });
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
              onClick={openGallery}
              className="cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
            >
              {labels.more}
            </button>
          )}
          {gallery.status === 'loading' && (
            <p role="status" className="m-[0px] text-[13px] text-fg-secondary">
              {labels.loading}
            </p>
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
                onClick={() => setGallery({ status: 'closed' })}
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
