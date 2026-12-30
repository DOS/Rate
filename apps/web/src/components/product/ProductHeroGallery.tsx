'use client';

import React, { useRef, useState } from 'react';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import ProductImage from '@/components/elementary/ProductImage';
import {
  isLikelyLogoImageUrl,
  isPlaceCoverDisplayedSrc,
  isPlaceHeroCover,
  shouldShowHeroCredit,
} from '@/lib/product-gallery';

export interface ProductHeroGalleryProps {
  readonly images: readonly string[];
  readonly primarySrcSet?: string;
  readonly primarySizes?: string;
  readonly fallbackSrcs?: readonly string[];
  readonly alt: string;
  readonly fallback: React.ReactNode;
  readonly categorySlug?: string | null;
  readonly entityType?: string | null;
  readonly hasOfficialLogo?: boolean;
  readonly officialLogoUrl?: string | null;
  readonly zoomLabel: string;
  readonly closeLabel: string;
  readonly prevLabel?: string;
  readonly nextLabel?: string;
  readonly thumbLabelPrefix: string;
  readonly morePhotosLabel?: string;
  readonly credit?: { readonly forUrl: string; readonly node: React.ReactNode };
}

const MAX_THUMBS = 5;
const NAV_BTN =
  'inline-flex h-[36px] w-[36px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-border-strong bg-elevated text-fg-primary';

export default function ProductHeroGallery({
  images,
  primarySrcSet,
  primarySizes,
  fallbackSrcs,
  alt,
  fallback,
  categorySlug,
  entityType,
  hasOfficialLogo = false,
  officialLogoUrl,
  zoomLabel,
  closeLabel,
  prevLabel = 'Previous',
  nextLabel = 'Next',
  thumbLabelPrefix,
  morePhotosLabel,
  credit,
}: ProductHeroGalleryProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(
    images[0]?.trim() ?? null
  );
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const isCover = isPlaceHeroCover(categorySlug, entityType);

  if (images.length === 0) {
    return (
      <div className="rate-pdv-media flex items-center justify-center">
        {fallback}
      </div>
    );
  }

  const idx = activeIndex < images.length ? activeIndex : 0;
  const activeSrc = images[idx]!;
  const isLogoSrc = (u: string): boolean =>
    isLikelyLogoImageUrl(u) ||
    (hasOfficialLogo &&
      (!officialLogoUrl || u.trim() === officialLogoUrl.trim()));
  const isHeroCover = isPlaceCoverDisplayedSrc({
    isPlace: isCover,
    displayedSrc,
    hasOfficialLogo,
    officialLogoUrl,
  });
  const heroFallbacks = idx === 0 && fallbackSrcs ? fallbackSrcs : undefined;
  const multi = images.length > 1;
  const extra = images.length - MAX_THUMBS;
  const openAt = (i: number) => {
    setActiveIndex(i);
    setOpen(true);
    dialogRef.current?.showModal();
  };
  const close = () => {
    dialogRef.current?.close();
    setOpen(false);
  };
  const step = (d: number) =>
    setActiveIndex((p) => (p + d + images.length) % images.length);

  const showCredit = shouldShowHeroCredit({
    creditForUrl: credit?.forUrl,
    activeSrc,
    displayedSrc,
  });

  return (
    <>
      <div
        className={
          multi
            ? 'flex flex-col-reverse gap-[10px] md:flex-row md:items-start'
            : undefined
        }
      >
        {multi && (
          <div
            className="flex shrink-0 flex-row gap-[6px] overflow-x-auto md:w-[56px] md:flex-col"
            role="group"
            aria-label={thumbLabelPrefix}
          >
            {images.slice(0, MAX_THUMBS).map((src, i) => {
              const isThumbCover = isCover && !isLogoSrc(src);
              return (
                <button
                  key={src}
                  type="button"
                  aria-pressed={i === idx}
                  aria-label={`${thumbLabelPrefix} ${i + 1}`}
                  onClick={() => setActiveIndex(i)}
                  className={`flex h-[52px] w-[52px] shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-[8px] border transition-colors ${isThumbCover ? 'bg-elevated p-0' : 'bg-[#ffffff] p-[4px]'} ${i === idx ? 'border-brand ring-1 ring-brand/40' : 'border-border-subtle hover:border-border-strong'}`}
                >
                  <ProductImage
                    src={src}
                    alt=""
                    width={isThumbCover ? 52 : 44}
                    height={isThumbCover ? 52 : 44}
                    sizes="44px"
                    loading="lazy"
                    decoding="async"
                    fetchPriority="low"
                    className={
                      isThumbCover
                        ? 'h-full w-full object-cover'
                        : 'h-auto w-auto max-h-full max-w-full object-contain'
                    }
                    fallback={null}
                  />
                </button>
              );
            })}
            {extra > 0 && (
              <button
                type="button"
                aria-label={morePhotosLabel ?? `+${extra}`}
                onClick={() => openAt(MAX_THUMBS)}
                className="flex h-[52px] w-[52px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-border-subtle bg-elevated text-[12px] font-semibold text-fg-primary hover:border-border-strong"
              >
                +{extra}
              </button>
            )}
          </div>
        )}
        <div
          className={`rate-pdv-media relative flex items-center justify-center ${isHeroCover ? 'flex-none md:flex-1 is-cover overflow-hidden' : 'flex-1 is-studio'}`}
        >
          <button
            type="button"
            onClick={() => openAt(idx)}
            aria-label={zoomLabel}
            className={`flex w-full cursor-zoom-in items-center justify-center border-none bg-[transparent] p-[0px] ${isHeroCover ? 'h-full' : ''}`}
          >
            <ProductImage
              srcSet={idx === 0 ? primarySrcSet : undefined}
              sizes={idx === 0 ? primarySizes : undefined}
              src={activeSrc}
              fallbackSrcs={heroFallbacks}
              alt={alt}
              width={350}
              height={350}
              fetchPriority={idx === 0 ? 'high' : undefined}
              className={
                isHeroCover
                  ? 'h-full w-full object-cover'
                  : 'h-auto max-w-full rounded-[8px] object-contain'
              }
              fallback={fallback}
              onDisplaySrcChange={setDisplayedSrc}
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-[8px] bottom-[8px] inline-flex h-[28px] w-[28px] items-center justify-center rounded-[6px] border border-border-subtle bg-surface/90 text-fg-secondary"
            >
              <ProductUiIcon name="zoomIn" size={13} />
            </span>
          </button>
        </div>
        <dialog
          ref={dialogRef}
          onClose={() => setOpen(false)}
          aria-label={alt}
          className="m-auto max-h-[90dvh] max-w-[92vw] rounded-[12px] border border-border-subtle bg-surface p-[16px] text-fg-primary backdrop:bg-[#000000]/75"
        >
          {open && (
            <div className="relative flex flex-col items-center gap-[12px]">
              <button
                type="button"
                onClick={close}
                aria-label={closeLabel}
                className="ml-auto inline-flex h-[32px] w-[32px] cursor-pointer items-center justify-center rounded-[8px] border border-border-strong bg-elevated text-fg-primary"
              >
                <ProductUiIcon name="x" size={18} />
              </button>
              <div className="flex items-center gap-[10px]">
                {multi && (
                  <button
                    type="button"
                    onClick={() => step(-1)}
                    aria-label={prevLabel}
                    className={NAV_BTN}
                  >
                    <ProductUiIcon name="chevronLeft" size={16} />
                  </button>
                )}
                <ProductImage
                  src={activeSrc}
                  alt={alt}
                  className="max-h-[72dvh] max-w-[76vw] rounded-[8px] object-contain"
                  fallback={fallback}
                />
                {multi && (
                  <button
                    type="button"
                    onClick={() => step(1)}
                    aria-label={nextLabel}
                    className={NAV_BTN}
                  >
                    <ProductUiIcon name="chevronRight" size={16} />
                  </button>
                )}
              </div>
              {multi && (
                <span className="rate-tabular text-[13px] text-fg-secondary">
                  {idx + 1} / {images.length}
                </span>
              )}
            </div>
          )}
        </dialog>
      </div>
      {showCredit && credit?.node}
    </>
  );
}
