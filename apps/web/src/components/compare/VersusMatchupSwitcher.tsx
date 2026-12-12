'use client';

import React, { useEffect, useMemo, useState, useTransition } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { BsLightningCharge } from 'react-icons/bs';
import { useRouter } from '@/lib/navigation';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
  type MasterProduct,
} from '@/lib/rate-domain';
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

function lookupVersusOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!map || !slug || !Object.hasOwn(map, slug)) return undefined;
  const val = map[slug];
  return typeof val === 'string' && val ? val : undefined;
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
  if (!slug) return '';
  const mapped = lookupVersusOwnSlug(itemSlugBySlug, slug);
  return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
}

export function isSameVersusPeerItem(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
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

interface VersusMatchupSwitcherProps {
  readonly currentSlugA: string;
  readonly currentSlugB: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly catalogCandidates: MasterProduct[];
  readonly locale?: string;
  /** RATE_ITEM_MODEL on: variant slug to Item slug, for versus links. */
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
}

export default function VersusMatchupSwitcher({
  currentSlugA,
  currentSlugB,
  categorySlug,
  catalogCandidates,
  itemSlugBySlug,
}: VersusMatchupSwitcherProps) {
  const t = useTranslations('compare');
  const locale = useLocale();
  const router = useRouter();
  const [slugA, setSlugA] = useState<string>(currentSlugA);
  const [slugB, setSlugB] = useState<string>(currentSlugB);
  const [isPending, startTransition] = useTransition();

  // Keep controlled select values synced across client-side matchup transitions
  // and browser back/forward navigation without remount flicker.
  useEffect(() => {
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
  const targetHref = canLaunchMatchup
    ? versusHref(effectiveSlugA, effectiveSlugB, resolvedItemSlugBySlug)
    : '';
  const currentHref =
    currentSlugA && currentSlugB
      ? versusHref(currentSlugA, currentSlugB, resolvedItemSlugBySlug)
      : '';
  const isDifferentFromCurrent = Boolean(
    targetHref && targetHref !== currentHref
  );

  // Prefetch the selected matchup route as soon as the user picks a new pair
  // so launching the 1v1 transition feels immediate without layout jump.
  useEffect(() => {
    if (!canLaunchMatchup || !isDifferentFromCurrent || !targetHref) return;
    try {
      router.prefetch(targetHref);
    } catch {
      // Ignore prefetch errors in restricted or test environments.
    }
  }, [canLaunchMatchup, isDifferentFromCurrent, router, targetHref]);

  const handleLaunchMatchup = (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !canLaunchMatchup ||
      !isDifferentFromCurrent ||
      !targetHref ||
      isPending
    ) {
      return;
    }
    startNavigationProgress(targetHref);
    startTransition(() => {
      router.push(targetHref, { scroll: false });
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
      <form onSubmit={handleLaunchMatchup}>
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <div className="flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary">
            <BsLightningCharge aria-hidden="true" className="shrink-0" />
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
