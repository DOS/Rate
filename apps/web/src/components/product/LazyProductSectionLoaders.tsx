'use client';

import React, { Suspense, type ComponentProps, type ReactNode } from 'react';
import type ChainBranchesSection from '@/components/item/ChainBranchesSection';
import type ReverseRelatedItemsSection from '@/components/item/ReverseRelatedItemsSection';
import type PlaceGooglePhotos from '@/components/product/PlaceGooglePhotos';
import type PlacePhotoInteractiveLoader from '@/components/places/PlacePhotoInteractiveLoader';
import type ItemLazySizePanel from '@/components/product/item/ItemLazySizePanel';
import type ItemVariantPanels from '@/components/product/item/ItemVariantPanels';
import type ItemVariantPicker from '@/components/product/item/ItemVariantPicker';

/**
 * Client-side React.lazy loaders for conditionally rendered Product Detail
 * sections (DOS/Rate#3740).
 *
 * Unlike `next/dynamic` inside a Server Component (which Turbopack still folds
 * into the route's synchronous client-reference chunk group), a client-side
 * `React.lazy` boundary splits each section into an on-demand chunk that stays
 * at 0 B initial JS transfer on product pages where that branch does not render.
 */
const InnerReverseRelatedItemsSection = React.lazy(
  () => import('@/components/item/ReverseRelatedItemsSection')
);

const InnerChainBranchesSection = React.lazy(
  () => import('@/components/item/ChainBranchesSection')
);

const InnerPlaceGooglePhotos = React.lazy(
  () => import('@/components/product/PlaceGooglePhotos')
);

const InnerPlacePhotoInteractiveLoader = React.lazy(
  () => import('@/components/places/PlacePhotoInteractiveLoader')
);

const InnerItemLazySizePanel = React.lazy(
  () => import('@/components/product/item/ItemLazySizePanel')
);

const InnerItemVariantPicker = React.lazy(
  () => import('@/components/product/item/ItemVariantPicker')
);

const InnerItemVariantPanels = React.lazy(
  () => import('@/components/product/item/ItemVariantPanels')
);

function findSafeDefaultPanel(panels: unknown, defaultKey: string): ReactNode {
  try {
    if (!Array.isArray(panels)) return null;
    for (let i = 0; i < panels.length; i += 1) {
      if (!Object.hasOwn(panels, i)) continue;
      const item = panels[i] as { key?: unknown; node?: ReactNode } | null;
      if (item && typeof item === 'object' && item.key === defaultKey) {
        return item.node ?? null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function LazyReverseRelatedItemsSection(
  props: ComponentProps<typeof ReverseRelatedItemsSection>
) {
  return (
    <Suspense
      fallback={<div id="related-portfolio-section" aria-busy="true" />}
    >
      <InnerReverseRelatedItemsSection {...props} />
    </Suspense>
  );
}

export function LazyChainBranchesSection(
  props: ComponentProps<typeof ChainBranchesSection>
) {
  return (
    <Suspense fallback={<div id="chain-branches-section" aria-busy="true" />}>
      <InnerChainBranchesSection {...props} />
    </Suspense>
  );
}

export function LazyPlaceGooglePhotos(
  props: ComponentProps<typeof PlaceGooglePhotos>
) {
  return (
    <Suspense fallback={props.children ?? null}>
      <InnerPlaceGooglePhotos {...props} />
    </Suspense>
  );
}

export function LazyPlacePhotoGallerySection(
  props: ComponentProps<typeof PlacePhotoInteractiveLoader>
) {
  return (
    <Suspense fallback={null}>
      <InnerPlacePhotoInteractiveLoader {...props} />
    </Suspense>
  );
}

export function LazyItemLazySizePanel(
  props: ComponentProps<typeof ItemLazySizePanel>
) {
  return (
    <Suspense fallback={props.defaultNode ?? null}>
      <InnerItemLazySizePanel {...props} />
    </Suspense>
  );
}

export function LazyItemVariantPicker(
  props: ComponentProps<typeof ItemVariantPicker>
) {
  return (
    <Suspense fallback={<div aria-busy="true" className="min-h-[40px]" />}>
      <InnerItemVariantPicker {...props} />
    </Suspense>
  );
}

export function LazyItemVariantPanels(
  props: ComponentProps<typeof ItemVariantPanels>
) {
  const defaultPanel = findSafeDefaultPanel(props.panels, props.defaultKey);
  return (
    <Suspense fallback={defaultPanel}>
      <InnerItemVariantPanels {...props} />
    </Suspense>
  );
}
