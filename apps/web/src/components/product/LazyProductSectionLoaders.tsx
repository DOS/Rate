'use client';

import React, { Suspense, type ComponentProps } from 'react';
import type ChainBranchesSection from '@/components/item/ChainBranchesSection';
import type ReverseRelatedItemsSection from '@/components/item/ReverseRelatedItemsSection';
import type PlaceGooglePhotos from '@/components/product/PlaceGooglePhotos';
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

const InnerItemLazySizePanel = React.lazy(
  () => import('@/components/product/item/ItemLazySizePanel')
);

const InnerItemVariantPicker = React.lazy(
  () => import('@/components/product/item/ItemVariantPicker')
);

const InnerItemVariantPanels = React.lazy(
  () => import('@/components/product/item/ItemVariantPanels')
);

export function LazyReverseRelatedItemsSection(
  props: ComponentProps<typeof ReverseRelatedItemsSection>
) {
  return (
    <Suspense fallback={null}>
      <InnerReverseRelatedItemsSection {...props} />
    </Suspense>
  );
}

export function LazyChainBranchesSection(
  props: ComponentProps<typeof ChainBranchesSection>
) {
  return (
    <Suspense fallback={null}>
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
    <Suspense fallback={null}>
      <InnerItemVariantPicker {...props} />
    </Suspense>
  );
}

export function LazyItemVariantPanels(
  props: ComponentProps<typeof ItemVariantPanels>
) {
  const defaultPanel =
    props.panels.find((panel) => panel.key === props.defaultKey)?.node ?? null;
  return (
    <Suspense fallback={defaultPanel}>
      <InnerItemVariantPanels {...props} />
    </Suspense>
  );
}
