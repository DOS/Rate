'use client';

import React, {
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import type ChainBranchesSection from '@/components/item/ChainBranchesSection';
import type ReverseRelatedItemsSection from '@/components/item/ReverseRelatedItemsSection';
import type ProductValueCalculator from '@/components/leaderboard/ProductValueCalculator';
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

const InnerProductValueCalculator = React.lazy(
  () => import('@/components/leaderboard/ProductValueCalculator')
);

export const VALUE_CALCULATOR_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

const VALUE_CALCULATOR_FALLBACK = (
  <div
    className="mb-[24px] min-h-[120px]"
    aria-busy="true"
    data-lazy-section="value-calculator"
  />
);

/**
 * Defers mounting a below-the-fold lazy component until `node` approaches the
 * viewport (within `options.rootMargin`) or a `beforeprint` event begins
 * loading the chunk. Falls back to mounting immediately when
 * `IntersectionObserver` is unavailable, construction/observation throws, or
 * `node` is missing (DOS/Rate#3937).
 */
export function observeViewportMount(
  node: Element | null,
  onEnter: () => void,
  options: IntersectionObserverInit = VALUE_CALCULATOR_OBSERVER_OPTIONS
): () => void {
  if (typeof IntersectionObserver === 'undefined' || !node) {
    onEnter();
    return () => {};
  }

  let settled = false;
  let observer: IntersectionObserver | null = null;
  let hasBeforePrintListener = false;

  const cleanupResources = () => {
    const activeObserver = observer;
    observer = null;
    activeObserver?.disconnect();
    if (
      hasBeforePrintListener &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      hasBeforePrintListener = false;
      window.removeEventListener('beforeprint', trigger);
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanupResources();
    onEnter();
  };

  try {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting || entry.intersectionRatio > 0) {
          trigger();
          break;
        }
      }
    }, options);
    observer.observe(node);
  } catch {
    cleanupResources();
    if (!settled) {
      settled = true;
      onEnter();
    }
    return () => {};
  }

  if (
    !settled &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('beforeprint', trigger);
    hasBeforePrintListener = true;
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupResources();
  };
}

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

/**
 * Viewport-gated client `React.lazy` loader for `ProductValueCalculator`
 * (DOS/Rate#3937). Keeps initial Product Detail load at `y=0` at 0 B JS
 * transfer and 0 ms hydration for the below-the-fold calculator until the
 * placeholder approaches the viewport (within 400px) or printing begins.
 */
export function LazyProductValueCalculator(
  props: ComponentProps<typeof ProductValueCalculator>
) {
  const rawMinPrice = Number(props.minPriceVnd);
  const hasRenderablePrice =
    Number.isFinite(rawMinPrice) && Math.round(rawMinPrice) > 0;
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasRenderablePrice || shouldMount) return;
    return observeViewportMount(
      sentinelRef.current,
      () => setShouldMount(true),
      VALUE_CALCULATOR_OBSERVER_OPTIONS
    );
  }, [hasRenderablePrice, shouldMount]);

  if (!hasRenderablePrice) {
    return null;
  }

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        className="mb-[24px] min-h-[120px]"
        aria-busy="true"
        data-lazy-section="value-calculator"
      />
    );
  }

  return (
    <Suspense fallback={VALUE_CALCULATOR_FALLBACK}>
      <InnerProductValueCalculator {...props} />
    </Suspense>
  );
}
