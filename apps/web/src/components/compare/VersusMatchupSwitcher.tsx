'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { CompareIcon } from './CompareIcon';
import { useRouter } from '@/lib/navigation';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import type { MasterProduct } from '@repo/shared-data';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  formatListingPrice,
  resolveListingUnitSuffix,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import {
  mergeUseCaseQueryIntoSearch,
  parseUseCaseWeightsFromParams,
} from '@/lib/use-case-weights';
import type { ItemCatalogRow } from '@/lib/item-directory';

export function sanitizeVersusPeerPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  return normalized > 0 && normalized <= MAX_VALID_VND_PRICE ? normalized : 0;
}

export function formatVersusPeerPriceBadge(
  value: unknown,
  options?:
    | {
        readonly currency?: string | null;
        readonly categorySlug?: string | null;
        readonly locale?: string | null;
      }
    | string
    | null
): string {
  const opts =
    typeof options === 'string' ? { currency: options } : (options ?? {});
  const currency = resolveListingPriceCurrency({
    categorySlug: opts.categorySlug,
    currency: opts.currency,
  });
  const num = sanitizeVersusPeerPriceVnd(value, currency);
  if (num <= 0) {
    return 'N/A';
  }
  if (currency === 'PCT') {
    return formatListingPrice(num, 'PCT', opts.locale, {
      categorySlug: opts.categorySlug,
      includeUnitSuffix: false,
    });
  }
  const suffix = resolveListingUnitSuffix(
    'VND',
    opts.categorySlug,
    opts.locale
  );
  if (num >= 1_000_000) {
    return `${Math.max(1, Math.round(num / 1_000_000))}M${suffix}`;
  }
  if (num < 1_000) {
    return `${num}${suffix}`;
  }
  return `${Math.max(1, Math.round(num / 1_000))}K${suffix}`;
}

const MAX_VERSUS_SWITCHER_SEARCH_LEN = 8_192;
const SAFE_VERSUS_HREF_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_VERSUS_HREF_SLUGS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'na',
  'false',
  'true',
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isSafeVersusHrefSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(slug) &&
    SAFE_VERSUS_HREF_SLUG_RE.test(slug) &&
    !slug.includes('..') &&
    !slug.endsWith('.') &&
    !(slug in Object.prototype) &&
    !UNSAFE_VERSUS_HREF_SLUGS.has(slug.toLowerCase())
  );
}

function lookupVersusOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!map || typeof map !== 'object' || !slug) return undefined;
  try {
    if (!Object.hasOwn(map, slug)) return undefined;
    const val = map[slug];
    return typeof val === 'string' && val ? val : undefined;
  } catch {
    return undefined;
  }
}

function setVersusOwnSlug(
  map: Record<string, string>,
  slug: string,
  value: string
): void {
  if (slug === '__proto__') {
    Object.defineProperty(map, slug, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    map[slug] = value;
  }
}

export function buildVersusPeerItemSlugMap(
  peers: readonly ItemCatalogRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> {
  const map = Object.create(null) as Record<string, string>;
  if (itemSlugBySlug) {
    for (const [slug, itemSlug] of Object.entries(itemSlugBySlug)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        setVersusOwnSlug(map, slug, itemSlug);
      }
    }
  }
  for (const peer of peers) {
    if (!peer || typeof peer.slug !== 'string' || !peer.slug) continue;
    if (
      typeof peer.item_slug === 'string' &&
      peer.item_slug &&
      !lookupVersusOwnSlug(map, peer.slug)
    ) {
      setVersusOwnSlug(map, peer.slug, peer.item_slug);
    }
  }
  return map;
}

export function resolveVersusPeerSideSlug(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (typeof slug !== 'string' || !slug) return '';
  const mapped = lookupVersusOwnSlug(itemSlugBySlug, slug);
  return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
}

export function isSameVersusPeerItem(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slugA !== 'string' || typeof slugB !== 'string') return false;
  if (!slugA || !slugB) return false;
  if (slugA.toLowerCase() === slugB.toLowerCase()) return true;
  const sideA = resolveVersusPeerSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveVersusPeerSideSlug(slugB, itemSlugBySlug);
  if (sideA.toLowerCase() === sideB.toLowerCase()) return true;
  const rawItemA = lookupVersusOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupVersusOwnSlug(itemSlugBySlug, slugB);
  return Boolean(
    rawItemA && rawItemB && rawItemA.toLowerCase() === rawItemB.toLowerCase()
  );
}

export function isValidVersusPeerPair(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slugA !== 'string' || typeof slugB !== 'string') return false;
  if (!slugA || !slugB) return false;
  if (isSameVersusPeerItem(slugA, slugB, itemSlugBySlug)) return false;
  if (
    lookupVersusOwnSlug(itemSlugBySlug, slugA)
      ?.toLowerCase()
      .includes('-vs-') ||
    lookupVersusOwnSlug(itemSlugBySlug, slugB)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const sideA = resolveVersusPeerSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveVersusPeerSideSlug(slugB, itemSlugBySlug);
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return Boolean(
    first &&
    second &&
    first.toLowerCase() !== second.toLowerCase() &&
    isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  );
}

export function resolveEffectivePeerSlugs(
  peers: readonly ItemCatalogRow[],
  requestedSlugA: string,
  requestedSlugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): { effectiveSlugA: string; effectiveSlugB: string } {
  const mergedMap = buildVersusPeerItemSlugMap(peers, itemSlugBySlug);
  const validSlugs = new Set(peers.map((p) => p.slug).filter(Boolean));
  const effectiveSlugA = validSlugs.has(requestedSlugA)
    ? requestedSlugA
    : ((requestedSlugA
        ? peers.find(
            (p) =>
              p.slug && isSameVersusPeerItem(p.slug, requestedSlugA, mergedMap)
          )?.slug
        : undefined) ??
      peers.find(
        (p) =>
          p.slug &&
          peers.some(
            (other) =>
              other.slug && isValidVersusPeerPair(p.slug, other.slug, mergedMap)
          )
      )?.slug ??
      peers[0]?.slug ??
      '');
  const effectiveSlugB =
    validSlugs.has(requestedSlugB) &&
    isValidVersusPeerPair(requestedSlugB, effectiveSlugA, mergedMap)
      ? requestedSlugB
      : ((requestedSlugB
          ? peers.find(
              (p) =>
                p.slug &&
                isSameVersusPeerItem(p.slug, requestedSlugB, mergedMap) &&
                isValidVersusPeerPair(p.slug, effectiveSlugA, mergedMap)
            )?.slug
          : undefined) ??
        peers.find(
          (p) =>
            p.slug && isValidVersusPeerPair(p.slug, effectiveSlugA, mergedMap)
        )?.slug ??
        '');
  return { effectiveSlugA, effectiveSlugB };
}

export type VersusSwitcherSearchInput =
  | URLSearchParams
  | { readonly get: (name: string) => string | null }
  | Readonly<Record<string, string | string[] | undefined>>
  | string
  | null
  | undefined;

function extractUseCaseSearchInput(
  searchParams: VersusSwitcherSearchInput
):
  | URLSearchParams
  | Readonly<Record<string, string | string[] | undefined>>
  | null
  | undefined {
  if (!searchParams) {
    return undefined;
  }
  if (typeof searchParams === 'string') {
    const clean = searchParams.startsWith('?')
      ? searchParams.slice(1)
      : searchParams;
    if (!clean || clean.length > MAX_VERSUS_SWITCHER_SEARCH_LEN) {
      return undefined;
    }
    try {
      const sp = new URLSearchParams(clean);
      return {
        preset: sp.get('preset') ?? undefined,
        weights: sp.get('weights') ?? undefined,
      };
    } catch {
      return undefined;
    }
  }
  if (typeof searchParams !== 'object') {
    return undefined;
  }
  try {
    const maybeGetter = (searchParams as { readonly get?: unknown }).get;
    if (typeof maybeGetter === 'function') {
      const readParam = (key: 'preset' | 'weights'): string | undefined => {
        try {
          const val = maybeGetter.call(searchParams, key);
          return typeof val === 'string' ? val : undefined;
        } catch {
          return undefined;
        }
      };
      return {
        preset: readParam('preset'),
        weights: readParam('weights'),
      };
    }
  } catch {
    return undefined;
  }
  return searchParams as Readonly<
    Record<string, string | string[] | undefined>
  >;
}

/**
 * Extracts only recognized use-case weight or preset query parameters (`preset`
 * / `weights`) for `categorySlug`, stripping arbitrary or tracking parameters
 * and returning `''` when Balanced Default is active (DOS/Rate#3807).
 */
export function resolveVersusPreservedQuery(
  categorySlug: string | null | undefined,
  searchParams?: VersusSwitcherSearchInput
): string {
  const normalizedInput = extractUseCaseSearchInput(searchParams);
  if (!normalizedInput) return '';
  const parsed = parseUseCaseWeightsFromParams(categorySlug, normalizedInput);
  return mergeUseCaseQueryIntoSearch(
    '',
    categorySlug,
    parsed.mode,
    parsed.weights
  );
}

/**
 * Builds the canonical `/compare/[slugA]-vs-[slugB]` matchup href, preserving
 * active recognized use-case preset or custom weight query parameters while
 * stripping unrelated query strings and avoiding trailing `?` (DOS/Rate#3807).
 */
export function buildVersusMatchupHref(
  slugA: string,
  slugB: string,
  categorySlug: string | null | undefined,
  searchParams?: VersusSwitcherSearchInput,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (!isValidVersusPeerPair(slugA, slugB, itemSlugBySlug)) return '';
  const baseHref = versusHref(slugA, slugB, itemSlugBySlug);
  if (!baseHref.startsWith('/compare/')) return '';
  const parts = baseHref.slice('/compare/'.length).split('-vs-');
  if (
    parts.length !== 2 ||
    !isSafeVersusHrefSlug(parts[0]) ||
    !isSafeVersusHrefSlug(parts[1])
  ) {
    return '';
  }
  const preservedQuery = resolveVersusPreservedQuery(
    categorySlug,
    searchParams
  );
  return preservedQuery ? `${baseHref}${preservedQuery}` : baseHref;
}

interface SyncedVersusQuery {
  readonly categorySlug: CanonicalCategorySlug;
  readonly query: string;
}

function VersusSwitcherQuerySync({
  categorySlug,
  onSync,
}: {
  readonly categorySlug: CanonicalCategorySlug;
  readonly onSync: (next: SyncedVersusQuery) => void;
}) {
  const searchParams = useSearchParams();
  const nextQuery = resolveVersusPreservedQuery(categorySlug, searchParams);
  useEffect(() => {
    onSync({ categorySlug, query: nextQuery });
  }, [categorySlug, nextQuery, onSync]);
  return null;
}

interface VersusMatchupSwitcherProps {
  readonly currentSlugA: string;
  readonly currentSlugB: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly catalogCandidates: MasterProduct[];
  readonly locale?: string;
  /** RATE_ITEM_MODEL on: variant slug to Item slug, for versus links. */
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
  /** Optional selection captured on the SSR facade before lazy mount (DOS/Rate#3984). */
  readonly initialSelectedSlugA?: string;
  /** Optional selection captured on the SSR facade before lazy mount (DOS/Rate#3984). */
  readonly initialSelectedSlugB?: string;
}

export default function VersusMatchupSwitcher({
  currentSlugA,
  currentSlugB,
  categorySlug,
  catalogCandidates,
  itemSlugBySlug,
  initialSelectedSlugA,
  initialSelectedSlugB,
}: VersusMatchupSwitcherProps) {
  const t = useTranslations('compare');
  const locale = useLocale();
  const router = useRouter();
  const [slugA, setSlugA] = useState<string>(
    initialSelectedSlugA || currentSlugA
  );
  const [slugB, setSlugB] = useState<string>(
    initialSelectedSlugB || currentSlugB
  );
  const prevCurrentPairRef = useRef({ currentSlugA, currentSlugB });
  const [syncedQuery, setSyncedQuery] = useState<SyncedVersusQuery | null>(
    null
  );
  const [isPending, startTransition] = useTransition();

  const handleSyncPreservedQuery = useCallback((next: SyncedVersusQuery) => {
    setSyncedQuery((prev) =>
      prev &&
      prev.categorySlug === next.categorySlug &&
      prev.query === next.query
        ? prev
        : next
    );
  }, []);

  // Keep controlled select values synced across client-side matchup transitions
  // and browser back/forward navigation without clobbering initial facade handoff.
  useEffect(() => {
    if (
      prevCurrentPairRef.current.currentSlugA === currentSlugA &&
      prevCurrentPairRef.current.currentSlugB === currentSlugB
    ) {
      return;
    }
    prevCurrentPairRef.current = { currentSlugA, currentSlugB };
    setSlugA(currentSlugA);
    setSlugB(currentSlugB);
  }, [currentSlugA, currentSlugB]);

  const sameCategoryPeers = useMemo(() => {
    if (!Array.isArray(catalogCandidates)) return [];
    return catalogCandidates.filter(
      (p) => p && getMasterProductCategorySlug(p) === categorySlug
    );
  }, [catalogCandidates, categorySlug]);

  const resolvedItemSlugBySlug = useMemo(
    () => buildVersusPeerItemSlugMap(sameCategoryPeers, itemSlugBySlug),
    [sameCategoryPeers, itemSlugBySlug]
  );

  const { effectiveSlugA, effectiveSlugB } = useMemo(
    () =>
      resolveEffectivePeerSlugs(
        sameCategoryPeers,
        slugA,
        slugB,
        resolvedItemSlugBySlug
      ),
    [sameCategoryPeers, slugA, slugB, resolvedItemSlugBySlug]
  );

  const canLaunchMatchup = isValidVersusPeerPair(
    effectiveSlugA,
    effectiveSlugB,
    resolvedItemSlugBySlug
  );
  const baseTargetHref = canLaunchMatchup
    ? versusHref(effectiveSlugA, effectiveSlugB, resolvedItemSlugBySlug)
    : '';
  const baseCurrentHref =
    currentSlugA && currentSlugB
      ? versusHref(currentSlugA, currentSlugB, resolvedItemSlugBySlug)
      : '';
  const isDifferentFromCurrent = Boolean(
    baseTargetHref && baseTargetHref !== baseCurrentHref
  );
  const isQuerySynced = syncedQuery?.categorySlug === categorySlug;
  const preservedQuery = isQuerySynced ? syncedQuery.query : '';
  const targetHref = baseTargetHref ? `${baseTargetHref}${preservedQuery}` : '';

  // Prefetch the selected matchup route as soon as the user picks a new pair
  // so launching the 1v1 transition feels immediate without layout jump.
  useEffect(() => {
    if (
      !isQuerySynced ||
      !canLaunchMatchup ||
      !isDifferentFromCurrent ||
      !targetHref
    ) {
      return;
    }
    try {
      router.prefetch(targetHref);
    } catch {
      // Ignore prefetch errors in restricted or test environments.
    }
  }, [
    canLaunchMatchup,
    isDifferentFromCurrent,
    isQuerySynced,
    router,
    targetHref,
  ]);

  const handleLaunchMatchup = (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !canLaunchMatchup ||
      !isDifferentFromCurrent ||
      !baseTargetHref ||
      isPending
    ) {
      return;
    }
    let launchHref = targetHref;
    if (typeof window !== 'undefined') {
      try {
        if (typeof window.location?.search === 'string') {
          const builtHref = buildVersusMatchupHref(
            effectiveSlugA,
            effectiveSlugB,
            categorySlug,
            window.location.search,
            resolvedItemSlugBySlug
          );
          if (builtHref) {
            launchHref = builtHref;
          }
        }
      } catch {
        // Fall back to the synced search-params href in restricted environments.
      }
    }
    if (!launchHref) return;
    startNavigationProgress(launchHref);
    startTransition(() => {
      router.push(launchHref, { scroll: false });
    });
  };

  if (sameCategoryPeers.length < 2 || !canLaunchMatchup) {
    return null;
  }

  return (
    <Card
      data-testid="versus-matchup-switcher"
      data-switching={isPending ? 'true' : 'false'}
      aria-busy={isPending}
      className={`mt-[12px] border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]! p-[16px] transition-opacity duration-150 motion-reduce:transition-none ${
        isPending ? 'opacity-80' : 'opacity-100'
      }`}
    >
      <Suspense fallback={null}>
        <VersusSwitcherQuerySync
          categorySlug={categorySlug}
          onSync={handleSyncPreservedQuery}
        />
      </Suspense>
      <form onSubmit={handleLaunchMatchup}>
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <div className="flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary">
            <CompareIcon
              name="lightningCharge"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{t('switcherTitle')}</span>
          </div>
          <span className="text-[13px] text-fg-secondary">
            {t('switcherPeerCount', { count: sameCategoryPeers.length })}{' '}
            <code className="text-ink-info!">{categorySlug}</code>
          </span>
        </div>

        <div className="grid grid-cols-1 items-center gap-[8px] md:grid-cols-2 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-5">
            <Select
              size="sm"
              aria-label={t('selectDeviceAAria')}
              data-versus-select="a"
              value={effectiveSlugA}
              disabled={isPending}
              onChange={(e) => setSlugA(e.target.value)}
              className="min-h-[44px] py-[6px] sm:min-h-9"
            >
              {sameCategoryPeers.map((peer) => {
                const peerCurrency = resolveListingPriceCurrency({
                  categorySlug,
                  master: peer,
                });
                return (
                  <option
                    key={`a-${peer.slug}`}
                    value={peer.slug}
                    disabled={
                      !isValidVersusPeerPair(
                        peer.slug,
                        effectiveSlugB,
                        resolvedItemSlugBySlug
                      )
                    }
                  >
                    [A] {peer.name} (
                    {formatVersusPeerPriceBadge(peer.min_price, {
                      currency: peerCurrency,
                      categorySlug,
                      locale,
                    })}
                    )
                  </option>
                );
              })}
            </Select>
          </div>

          <div className="min-w-0 lg:col-span-5">
            <Select
              size="sm"
              aria-label={t('selectDeviceBAria')}
              data-versus-select="b"
              value={effectiveSlugB}
              disabled={isPending}
              onChange={(e) => setSlugB(e.target.value)}
              className="min-h-[44px] py-[6px] sm:min-h-9"
            >
              {sameCategoryPeers.map((peer) => {
                const peerCurrency = resolveListingPriceCurrency({
                  categorySlug,
                  master: peer,
                });
                return (
                  <option
                    key={`b-${peer.slug}`}
                    value={peer.slug}
                    disabled={
                      !isValidVersusPeerPair(
                        peer.slug,
                        effectiveSlugA,
                        resolvedItemSlugBySlug
                      )
                    }
                  >
                    [B] {peer.name} (
                    {formatVersusPeerPriceBadge(peer.min_price, {
                      currency: peerCurrency,
                      categorySlug,
                      locale,
                    })}
                    )
                  </option>
                );
              })}
            </Select>
          </div>

          <div className="md:col-span-2 lg:col-span-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              wrap
              disabled={
                !canLaunchMatchup || !isDifferentFromCurrent || isPending
              }
              className="min-h-[44px] w-full sm:min-h-9"
            >
              {isPending ? t('switchingMatchupBtn') : t('launch1v1Btn')}
            </Button>
          </div>
        </div>
      </form>
    </Card>
  );
}
