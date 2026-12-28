'use client';

import React, {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  isNonRetailCategoryOrEntity,
  MAX_VALID_VND_PRICE,
} from '@/lib/category-entity-slugs';
import type { CrossPlatformDealRadarItem } from '@/lib/deal-radar-client';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import type { DealsAiTriageProps } from './DealsAiTriage';
import {
  DEALS_TRIAGE_MAX_ITEMS,
  resolveDealsAiTriageCopy,
} from './deals-ai-triage-copy';

const InnerDealsAiTriage = React.lazy(() => import('./DealsAiTriage'));

interface TriageErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface TriageErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps `/deals` fully usable if the deferred `DealsAiTriage` chunk fails to
 * load (e.g. transient network issue or stale deployment chunk).
 */
class DealsAiTriageErrorBoundary extends Component<
  TriageErrorBoundaryProps,
  TriageErrorBoundaryState
> {
  state: TriageErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): TriageErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

const SHELL_MAX_SLUG_LEN = 120;
const SHELL_SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const SHELL_UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function readShellEntityType(item: unknown): unknown {
  if (!item || typeof item !== 'object') return undefined;
  try {
    const rec = item as Record<string, unknown>;
    if (Object.hasOwn(rec, 'entityType')) return rec.entityType;
    if (Object.hasOwn(rec, 'entity_type')) return rec.entity_type;
  } catch {
    return undefined;
  }
  return undefined;
}

function countEligibleShellDeals(
  items: readonly CrossPlatformDealRadarItem[]
): number {
  if (!Array.isArray(items)) return 0;
  const seen = new Set<string>();
  const scanLimit = Math.min(items.length, 100);
  for (let i = 0; i < scanLimit; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const rawSlug =
      typeof item.productSlug === 'string' ? item.productSlug.trim() : '';
    if (
      !rawSlug ||
      rawSlug.length > SHELL_MAX_SLUG_LEN ||
      rawSlug.includes('..') ||
      SHELL_UNSAFE_KEYS.has(rawSlug.toLowerCase()) ||
      !SHELL_SLUG_RE.test(rawSlug)
    ) {
      continue;
    }
    if (
      isNonRetailCategoryOrEntity(item.categorySlug, readShellEntityType(item))
    ) {
      continue;
    }
    const currency =
      item.currency === 'PCT' || item.currency === 'VND'
        ? item.currency
        : resolveListingPriceCurrency({ categorySlug: item.categorySlug });
    if (currency === 'PCT') continue;
    if (
      typeof item.priceCurrent !== 'number' ||
      !Number.isFinite(item.priceCurrent) ||
      item.priceCurrent <= 0 ||
      item.priceCurrent > MAX_VALID_VND_PRICE
    ) {
      continue;
    }
    seen.add(rawSlug.toLowerCase());
    if (seen.size >= DEALS_TRIAGE_MAX_ITEMS) break;
  }
  return seen.size;
}

const FACADE_LAUNCH_HANDOFF_TTL_MS = 15_000;
let pendingFacadeTriageLaunchAt: number | null = null;

/**
 * Zero-initial-JS wrapper around `DealsAiTriage`: renders a compact, CLS-safe
 * trigger shell with zero automatic network requests until the user clicks
 * "Analyze top deals with AI" (or test fixtures are supplied).
 */
export default function LazyDealsAiTriage(props: DealsAiTriageProps) {
  const hasFixtures =
    (props.initialResults && Object.keys(props.initialResults).length > 0) ||
    (props.initialErrors && Object.keys(props.initialErrors).length > 0) ||
    props.autoStart === true;

  const [mounted, setMounted] = useState<boolean>(hasFixtures);
  const [startOnMount, setStartOnMount] = useState<boolean>(
    props.autoStart === true
  );
  const shellRef = useRef<HTMLElement | null>(null);

  // If the user clicked the launch CTA while DealFinderSsrFacade was still
  // active, LazyDealFinderWorkspace may swap in DealFinderWorkspace and mount
  // a fresh LazyDealsAiTriage. Consume that one-shot intent on the live tree.
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      pendingFacadeTriageLaunchAt === null ||
      mounted
    ) {
      return;
    }
    const inFacade =
      shellRef.current?.closest('[data-deals-facade="true"]') != null;
    if (inFacade) return;
    const ageMs = Date.now() - pendingFacadeTriageLaunchAt;
    pendingFacadeTriageLaunchAt = null;
    if (ageMs >= 0 && ageMs <= FACADE_LAUNCH_HANDOFF_TTL_MS) {
      setStartOnMount(true);
      setMounted(true);
    }
  }, [mounted]);

  const handleLaunch = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (
      typeof window !== 'undefined' &&
      event.currentTarget.closest('[data-deals-facade="true"]') !== null
    ) {
      pendingFacadeTriageLaunchAt = Date.now();
    }
    setStartOnMount(true);
    setMounted(true);
  }, []);

  const copy = resolveDealsAiTriageCopy(props.locale);
  const eligibleCount = useMemo(
    () => countEligibleShellDeals(props.genuineDeals),
    [props.genuineDeals]
  );

  const loadingFallback = (
    <section
      aria-busy="true"
      data-testid="deals-ai-triage-loading"
      className="mb-[20px] min-h-[104px] w-full max-w-full min-w-0 rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] sm:p-[18px]"
    >
      <div className="text-[13px] font-medium text-fg-secondary">
        {copy.loadingChunkText}
      </div>
    </section>
  );

  const errorFallback = (
    <section
      role="status"
      data-testid="deals-ai-triage-error"
      className="mb-[20px] w-full max-w-full min-w-0 rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] sm:p-[18px]"
    >
      <div className="text-[13px] text-fg-secondary">{copy.chunkErrorText}</div>
    </section>
  );

  if (!mounted) {
    return (
      <section
        ref={shellRef}
        aria-label={copy.regionLabel}
        data-testid="deals-ai-triage-trigger"
        data-lazy-section="deals-ai-triage"
        className="mb-[20px] min-h-[104px] w-full max-w-full min-w-0 rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] sm:p-[18px]"
      >
        <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-[16px]">
          <div className="min-w-0 flex-1">
            <span className="rate-eyebrow mb-[4px]">{copy.eyebrow}</span>
            <h3 className="mt-[0px]! mb-[4px]! text-[15px]! leading-[1.35]! font-bold! text-fg-primary!">
              {copy.title}
            </h3>
            <p className="mb-[0px]! text-[13px]! leading-[1.45]! text-fg-secondary!">
              {copy.shellHint(eligibleCount)}
            </p>
          </div>
          <button
            type="button"
            onClick={handleLaunch}
            disabled={eligibleCount === 0}
            data-testid="deals-ai-triage-launch-btn"
            className="inline-flex min-h-[44px] w-full shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] bg-brand px-[16px] py-[10px] text-[14px] font-semibold text-brand-fg transition-colors hover:bg-brand-hover hover:text-brand-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none sm:w-auto"
          >
            {eligibleCount > 0 ? copy.launchCta : copy.launchCtaEmpty}
          </button>
        </div>
      </section>
    );
  }

  return (
    <DealsAiTriageErrorBoundary fallback={errorFallback}>
      <Suspense fallback={loadingFallback}>
        <InnerDealsAiTriage {...props} autoStart={startOnMount} />
      </Suspense>
    </DealsAiTriageErrorBoundary>
  );
}
