'use client';

import React, { useEffect, useRef, useState } from 'react';
import { nextUnfailedImage } from '@/lib/image-placeholder';

export interface ProductImageProps extends Omit<
  React.ImgHTMLAttributes<HTMLImageElement>,
  'src' | 'srcSet' | 'onError'
> {
  /** The first image to show; `srcSet` belongs to it. Empty or missing: the fallback. */
  readonly src?: string | null;
  readonly srcSet?: string;
  /** Other stored images of the same entity, tried in order when one fails to load. */
  readonly fallbackSrcs?: readonly string[];
  /** Shown when every image has failed (a store CDN answers 404 for a dropped image). */
  readonly fallback: React.ReactNode;
}

/**
 * An image that gives way to its fallback instead of a broken-image icon
 * (DOS/Rate#2197). A server-rendered `<img>` can fail before React attaches `onError`, so the
 * effect also checks `complete && naturalWidth === 0` once mounted.
 */
export default function ProductImage({
  src,
  srcSet,
  fallbackSrcs = [],
  fallback,
  ...imgProps
}: ProductImageProps) {
  const [failed, setFailed] = useState<readonly string[]>([]);
  const ref = useRef<HTMLImageElement>(null);
  const current = nextUnfailedImage(
    [src, ...fallbackSrcs].filter((url): url is string => Boolean(url)),
    failed
  );

  useEffect(() => {
    const el = ref.current;
    if (current && el && el.complete && el.naturalWidth === 0) {
      setFailed((prev) => (prev.includes(current) ? prev : [...prev, current]));
    }
  }, [current]);

  if (current === null) return <>{fallback}</>;
  const markFailed = () =>
    setFailed((prev) => (prev.includes(current) ? prev : [...prev, current]));
  return (
    <img
      {...imgProps}
      alt={imgProps.alt ?? ''}
      key={current}
      ref={ref}
      srcSet={current === src ? srcSet : undefined}
      src={current}
      onError={markFailed}
    />
  );
}
