'use client';

import { useEffect, useState, type ComponentType } from 'react';
import type { PlacePhotoGallerySectionProps } from './PlacePhotoInteractivePanel';

export default function PlacePhotoInteractiveLoader(
  props: PlacePhotoGallerySectionProps
) {
  const [Panel, setPanel] =
    useState<ComponentType<PlacePhotoGallerySectionProps> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void import('./PlacePhotoInteractivePanel').then((mod) => {
      if (!cancelled) {
        setPanel(() => mod.default);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!Panel) {
    return null;
  }

  return <Panel {...props} />;
}
