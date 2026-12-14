'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { formatPlaceBrandLabel } from '@/lib/place-details';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import type { IconType } from 'react-icons';
import { Link } from '@/lib/navigation';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  isCategoryVisibleInDirectory,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  normalizeLeaderboardCategory,
  normalizeLeaderboardCriterion,
  resolveListingPriceCurrency,
  scoreMasterProductForLeaderboard,
  type CanonicalCategorySlug,
  type FilteredReviewCountsByMaster,
  type LeaderboardCriterionKey,
  type LeaderboardPriceSegment,
} from '@/lib/rate-domain';
import {
  LEADERBOARD_SCORE_CRITERIA,
  categoryCriteriaForSlug,
  displayedScore5,
  type CategoryCriteriaBreakdown,
  type CategoryLeaderboardCriterionKey,
  type LeaderboardCriteriaBreakdown,
} from '@/lib/leaderboard-engine';
import {
  availableCategoryUseCasePresets,
  computeCustomWeightedScore5,
  defaultCategoryWeights,
  isDefaultCategoryWeights,
  mergeUseCaseQueryIntoSearch,
  normalizeCategoryWeights,
  parseUseCaseWeightsFromParams,
  resolveCategoryPreset,
  resolveLocalizedPresetName,
  sanitizeSliderWeight,
  type ActiveWeightMode,
  type CategoryCriterionWeights,
} from '@/lib/use-case-weights';
import UseCaseWeightBar from '@/components/compare/UseCaseWeightBar';
import {
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  RADAR_CSV_HEADERS,
  type CrossPlatformDealRadarResponse,
  type RadarSignal,
} from '@/lib/deal-radar';
import RadarBadge from '@/components/radar/RadarBadge';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import { escapeCsvCell } from '@/lib/csv-safe';
import type { KeySpecs } from '@repo/shared-data';
import {
  applyCategorySpecTemplate,
  getRatingCriteria,
  getRatingCriterionLabel,
  isRatingCriterionKey,
  type RatingCriterion,
  type RatingCriterionKey,
  type UseCasePresetId,
} from '@repo/shared-data/rules';
import {
  BsArrowLeftRight,
  BsAwardFill,
  BsBank,
  BsBatteryCharging,
  BsBoxSeam,
  BsBuilding,
  BsBuildings,
  BsCamera,
  BsCameraFill,
  BsCapsule,
  BsClipboardCheck,
  BsCpu,
  BsCreditCard2Front,
  BsCupHot,
  BsDisplay,
  BsDroplet,
  BsEarbuds,
  BsFolder2Open,
  BsForkKnife,
  BsFunnel,
  BsGem,
  BsHammer,
  BsHeartPulse,
  BsHospital,
  BsHouseHeart,
  BsLaptop,
  BsLightningCharge,
  BsMortarboard,
  BsPersonArmsUp,
  BsPhone,
  BsSearch,
  BsServer,
  BsShieldCheck,
  BsShop,
  BsSmartwatch,
  BsSnow,
  BsStarFill,
  BsStars,
  BsTablet,
  BsTrophy,
  BsTrophyFill,
  BsTv,
  BsWifi,
  BsWind,
} from 'react-icons/bs';
import SpecText from '@/components/elementary/SpecText';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import {
  formatListingPrice,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  displayRating,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatRatingValue,
  formatScoreFixed,
  formatStarsText,
  roundScore,
} from '@/lib/rating-display';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  parseCompareToken,
  versusHref,
} from '@/lib/item-compare';
import {
  catalogRowSlug,
  type ItemCatalogRow,
  type ItemVariantChip,
} from '@/lib/item-directory';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import CategoryPickerPopover, {
  type CategoryPickerOption,
  type CategoryPickerPopoverCopy,
} from './CategoryPickerPopover';
import {
  formatCompactViewCount,
  normalizeCategorySearchText,
  type LeaderboardHubCategoryPreview,
} from '@/lib/leaderboard-hub';
import {
  mergeLeaderboardFiltersIntoSearch,
  parseLeaderboardBrandParam,
  parseLeaderboardSegmentParam,
  resolveLeaderboardBrandFromSlug,
  resolveLeaderboardFiltersForCategorySwitch,
  serializeLeaderboardBrandParam,
} from './leaderboard-url-state';
import styles from './LeaderboardExplorer.module.css';

export type { LeaderboardCriterionKey, LeaderboardPriceSegment };

const LEADERBOARD_CONTROL_CHARS_RE = /\p{Cc}+/gu;

export function sanitizeLeaderboardWeight(
  value: unknown,
  fallback = 0
): number {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return Math.max(0, Math.min(100, Math.round(Number(fallback) || 0)));
  }
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function sanitizeLeaderboardPriceVnd(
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

export function formatLeaderboardPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safePrice = sanitizeLeaderboardPriceVnd(value, currency);
  if (currency || categorySlug) {
    return formatListingPrice(safePrice, currency ?? 'VND', locale, {
      categorySlug,
    });
  }
  return formatPriceVnd(safePrice, locale);
}

export function formatLeaderboardDisplayPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safePrice = sanitizeLeaderboardPriceVnd(value, currency);
  return safePrice > 0
    ? formatLeaderboardPriceVnd(safePrice, locale, currency, categorySlug)
    : '-';
}

export function resolveLeaderboardEntityFlags(
  categorySlug: string | null | undefined,
  entityType?: string | null
): {
  isOrganization: boolean;
  isPlace: boolean;
  isNonRetail: boolean;
} {
  const isOrganization =
    entityType === 'organization' || isOrganizationCategorySlug(categorySlug);
  const isPlace =
    !isOrganization &&
    (entityType === 'place' || isPlaceCategorySlug(categorySlug));
  return {
    isOrganization,
    isPlace,
    isNonRetail: isOrganization || isPlace,
  };
}

export interface LeaderboardEntryPriceDisplay {
  isOrganization: boolean;
  isPlace: boolean;
  isNonRetail: boolean;
  currency: 'VND' | 'PCT';
  safePrice: number;
  merchantCount: number;
  priceText: string | null;
  showStoresTracked: boolean;
}

export function resolveLeaderboardEntryPriceDisplay(
  entry: {
    readonly product: Pick<
      ItemCatalogRow,
      'entity_type' | 'metadata' | 'min_price' | 'merchant_count'
    >;
    readonly categorySlug: string;
  },
  locale?: string | null
): LeaderboardEntryPriceDisplay {
  const flags = resolveLeaderboardEntityFlags(
    entry.categorySlug,
    entry.product.entity_type
  );
  const currency = resolveListingPriceCurrency({
    categorySlug: entry.categorySlug,
    metadata: entry.product.metadata,
  });
  const safePrice = flags.isOrganization
    ? 0
    : sanitizeLeaderboardPriceVnd(entry.product.min_price, currency);
  const rawMerchantCount = Number(entry.product.merchant_count);
  const merchantCount =
    Number.isFinite(rawMerchantCount) && rawMerchantCount > 0
      ? Math.trunc(rawMerchantCount)
      : 0;
  // Retail categories render their price (or "-" when unpriced) and tracked
  // store count. Organizations hide all retail pricing; places show only
  // positive reference prices and >0 store counts (matching ProductCard).
  const showPrice = flags.isOrganization
    ? false
    : flags.isPlace
      ? safePrice > 0
      : true;
  const priceText = showPrice
    ? formatLeaderboardDisplayPriceVnd(
        safePrice,
        locale,
        currency,
        entry.categorySlug
      )
    : null;
  const showStoresTracked = flags.isOrganization
    ? false
    : flags.isPlace
      ? safePrice > 0 && merchantCount > 0
      : true;
  return {
    ...flags,
    currency,
    safePrice,
    merchantCount,
    priceText,
    showStoresTracked,
  };
}

export function matchesLeaderboardPriceSegment(
  categorySlug: string | null | undefined,
  priceSegment: LeaderboardPriceSegment,
  minPrice: number,
  currency: 'VND' | 'PCT',
  entityType?: string | null
): boolean {
  if (priceSegment === 'all') return true;
  if (resolveLeaderboardEntityFlags(categorySlug, entityType).isNonRetail) {
    return true;
  }
  if (currency === 'PCT') return false;
  if (minPrice <= 0) return false;
  if (priceSegment === 'under15m') return minPrice < 15_000_000;
  if (priceSegment === '15to25m') {
    return minPrice >= 15_000_000 && minPrice <= 25_000_000;
  }
  return minPrice > 25_000_000;
}

export function formatLeaderboardShowdownDelta(
  scoreA: number,
  scoreB: number,
  scoreDigits: 1 | 2,
  locale?: string | null
): string | null {
  const safeA = displayRating(scoreA);
  const safeB = displayRating(scoreB);
  if (safeA === null || safeB === null) return null;
  const delta = roundScore(
    Math.abs(roundScore(safeA, scoreDigits) - roundScore(safeB, scoreDigits)),
    scoreDigits
  );
  if (delta <= 0) return null;
  // No Greek letter: a Δ alone makes the page load the Inter Greek font.
  return `+${formatStarsText(delta, locale, scoreDigits)}`;
}

export function sanitizeLeaderboardMarkdownCell(
  value: unknown,
  fallback = '-'
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .replace(LEADERBOARD_CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return cleaned || fallback;
}

export function sanitizeLeaderboardBarPercentage(score5: unknown): number {
  const num = Number(score5);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((num / 5) * 100)));
}

function hasFinitePositiveScore(score: number | null | undefined): boolean {
  return typeof score === 'number' && Number.isFinite(score) && score > 0;
}

/**
 * Only show a user star score when at least one authentic review backs it
 * (DOS/Rate#3518 / #3724): zero-review entries must never show a bogus star.
 */
export function hasAuthenticLeaderboardUserRating(
  userScore5: number | null | undefined,
  authenticCount: number | null | undefined
): boolean {
  return (
    hasFinitePositiveScore(userScore5) &&
    typeof authenticCount === 'number' &&
    Number.isFinite(authenticCount) &&
    authenticCount > 0
  );
}

/**
 * Distinguishes zero authentic reviews from a missing numeric user score when
 * authentic reviews already exist (DOS/Rate#3724).
 */
export function resolveLeaderboardUserEmptyCopy(
  authenticCount: number | null | undefined,
  noReviewsCopy: string,
  unratedCopy: string
): string {
  return typeof authenticCount === 'number' &&
    Number.isFinite(authenticCount) &&
    authenticCount > 0
    ? unratedCopy
    : noReviewsCopy;
}

/**
 * Determines whether a scored leaderboard entry is eligible to appear under
 * the active criterion (aligning `user` with #3518 authentic-review gating).
 */
export function isLeaderboardEntryEligibleForCriterion(
  entry: {
    readonly userScore5: number;
    readonly authenticCount: number;
    readonly expertScore10: number | null;
    readonly combinedScore5: number;
    readonly activeScore5: number;
  },
  criterion: CategoryLeaderboardCriterionKey,
  hasActivePersonaWeights = false
): boolean {
  if (criterion === 'expert' && entry.expertScore10 == null) {
    return false;
  }
  if (
    criterion === 'user' &&
    !hasAuthenticLeaderboardUserRating(entry.userScore5, entry.authenticCount)
  ) {
    return false;
  }
  if (criterion === 'combined' && !hasActivePersonaWeights) {
    return entry.combinedScore5 > 0;
  }
  return entry.activeScore5 > 0;
}

export function resolveCriteriaToneClass(val: number | null): string {
  if (val == null || !Number.isFinite(val) || val <= 0) return '';
  if (val >= 4.3) return styles.toneExcellent ?? '';
  if (val >= 3.8) return styles.toneGreat ?? '';
  if (val >= 2.8) return styles.toneAverage ?? '';
  if (val >= 1.8) return styles.tonePoor ?? '';
  return styles.toneBad ?? '';
}

export type LeaderboardPersonaKey =
  | 'none'
  | 'photography'
  | 'gaming'
  | 'endurance'
  | 'business'
  | 'value_hunter'
  | 'custom';

export function resolveLeaderboardActiveScoreLabel(
  activePersona: LeaderboardPersonaKey,
  activeCriterion: CategoryLeaderboardCriterionKey,
  copy: {
    readonly personaLabels: Readonly<Record<LeaderboardPersonaKey, string>>;
    readonly critLabels: Readonly<Record<string, string>>;
  },
  totalWeight = 100
): string {
  return activePersona !== 'none' && totalWeight > 0
    ? copy.personaLabels[activePersona]
    : ((Object.hasOwn(copy.critLabels, activeCriterion)
        ? copy.critLabels[activeCriterion]
        : undefined) ??
        copy.critLabels.combined ??
        '');
}

export function formatLeaderboardActiveScore(
  activeScore5: number,
  scoreDigits: 1 | 2,
  emptyText = ''
): string {
  return activeScore5 > 0
    ? formatScoreFixed(activeScore5, scoreDigits)
    : emptyText;
}

function lookupLeaderboardOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!map || !slug || !Object.hasOwn(map, slug)) return undefined;
  const val = map[slug];
  return typeof val === 'string' && val ? val : undefined;
}

function setLeaderboardOwnSlug(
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

export function buildLeaderboardItemSlugMap(
  products: readonly ItemCatalogRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> {
  const map = Object.create(null) as Record<string, string>;
  if (itemSlugBySlug) {
    for (const [slug, itemSlug] of Object.entries(itemSlugBySlug)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        setLeaderboardOwnSlug(map, slug, itemSlug);
      }
    }
  }
  for (const p of products) {
    if (!p || typeof p.slug !== 'string' || !p.slug) continue;
    if (
      typeof p.item_slug === 'string' &&
      p.item_slug &&
      !lookupLeaderboardOwnSlug(map, p.slug)
    ) {
      setLeaderboardOwnSlug(map, p.slug, p.item_slug);
    }
  }
  return map;
}

function resolveLeaderboardVersusSideSlug(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (!slug) return '';
  const mapped = lookupLeaderboardOwnSlug(itemSlugBySlug, slug);
  return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
}

export function isSameLeaderboardVersusItem(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (!slugA || !slugB) return false;
  if (slugA.toLowerCase() === slugB.toLowerCase()) return true;
  const sideA = resolveLeaderboardVersusSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveLeaderboardVersusSideSlug(slugB, itemSlugBySlug);
  if (sideA.toLowerCase() === sideB.toLowerCase()) return true;
  const rawItemA = lookupLeaderboardOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupLeaderboardOwnSlug(itemSlugBySlug, slugB);
  return Boolean(
    rawItemA && rawItemB && rawItemA.toLowerCase() === rawItemB.toLowerCase()
  );
}

function isValidLeaderboardVersusPair(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (!slugA || !slugB) return false;
  if (isSameLeaderboardVersusItem(slugA, slugB, itemSlugBySlug)) return false;
  if (
    lookupLeaderboardOwnSlug(itemSlugBySlug, slugA)
      ?.toLowerCase()
      .includes('-vs-') ||
    lookupLeaderboardOwnSlug(itemSlugBySlug, slugB)
      ?.toLowerCase()
      .includes('-vs-')
  ) {
    return false;
  }
  const sideA = resolveLeaderboardVersusSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveLeaderboardVersusSideSlug(slugB, itemSlugBySlug);
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return Boolean(
    first &&
    second &&
    first.toLowerCase() !== second.toLowerCase() &&
    isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  );
}

const LEADERBOARD_COMPARE_PIN_RE =
  /^[a-z0-9][a-z0-9._-]{0,159}@[a-z0-9][a-z0-9-]{0,40}$/i;
export type LeaderboardCompareSlugRow = Pick<
  ItemCatalogRow,
  'slug' | 'item_slug'
> & {
  id?: string;
  item_variants?: readonly ItemVariantChip[];
  variant_key?: string | null;
  variant_count?: number | null;
  default_variant_id?: string | null;
};

interface LeaderboardCompareEntry {
  token: string;
  variantSlug: string;
}

export function encodeLeaderboardCompareSlug(token: string): string {
  return encodeURIComponent(token).replace(/%40/gi, '@');
}

export function resolveLeaderboardCompareEntries(
  entries: ReadonlyArray<{
    product: LeaderboardCompareSlugRow;
  }>,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  limit = 3
): LeaderboardCompareEntry[] {
  const seen = new Set<string>();
  const out: LeaderboardCompareEntry[] = [];
  if (limit <= 0) return out;
  for (const entry of entries) {
    const product = entry?.product;
    const rawSlug = product?.slug?.trim() ?? '';
    if (!rawSlug) continue;
    const mappedSlug = lookupLeaderboardOwnSlug(itemSlugBySlug, rawSlug);
    const canonical = (mappedSlug || catalogRowSlug(product)).trim();
    const key = (canonical || rawSlug).toLowerCase();
    if (!key || seen.has(key)) continue;

    let token = itemSlugBySlug === null ? rawSlug : canonical || rawSlug;
    const hasExplicitItemSlug =
      itemSlugBySlug !== null &&
      Boolean(product.item_slug || (mappedSlug && mappedSlug !== rawSlug));
    const isConfirmedDefault = Boolean(
      product.default_variant_id &&
      product.id &&
      product.id === product.default_variant_id
    );
    if (hasExplicitItemSlug && !isConfirmedDefault) {
      if (
        Array.isArray(product.item_variants) &&
        product.item_variants.length > 1
      ) {
        const matched = product.id
          ? product.item_variants.find((v) => v.id === product.id)
          : undefined;
        const pinned =
          matched && typeof matched.variant_key === 'string'
            ? `${canonical}@${matched.variant_key.trim().toLowerCase()}`
            : '';
        token =
          pinned && LEADERBOARD_COMPARE_PIN_RE.test(pinned)
            ? pinned
            : rawSlug || token;
      } else if (
        Number(product.variant_count) > 1 ||
        Boolean(product.default_variant_id && product.id)
      ) {
        const rawKey =
          typeof product.variant_key === 'string'
            ? product.variant_key.trim().toLowerCase()
            : '';
        const pinned = rawKey ? `${canonical}@${rawKey}` : '';
        token =
          pinned && LEADERBOARD_COMPARE_PIN_RE.test(pinned)
            ? pinned
            : rawSlug || token;
      }
    }

    if (!token) continue;
    seen.add(key);
    out.push({ token, variantSlug: rawSlug });
    if (out.length >= limit) break;
  }
  return out;
}

export function resolveLeaderboardCompareSlugs(
  entries: ReadonlyArray<{ product: LeaderboardCompareSlugRow }>,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  limit = 3
): string[] {
  return resolveLeaderboardCompareEntries(entries, itemSlugBySlug, limit).map(
    (entry) => entry.token
  );
}

/** Resolve top-N compare entries directly from a Hub preview category card. */
export function buildHubPreviewCompareEntries(
  preview: Pick<LeaderboardHubCategoryPreview, 'items'>,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  limit = 3
): LeaderboardCompareEntry[] {
  return resolveLeaderboardCompareEntries(
    preview.items.map((item) => ({
      product: {
        id: item.id,
        slug: item.slug,
        item_slug: item.itemSlug ?? undefined,
        variant_key: item.variantKey ?? undefined,
        variant_count: item.variantCount ?? undefined,
        default_variant_id: item.defaultVariantId ?? undefined,
      },
    })),
    itemSlugBySlug,
    limit
  );
}

/** Keep the represented masters in the shared link in case Item reads fail later. */
export function leaderboardCompareHref(
  entries: readonly LeaderboardCompareEntry[],
  activeCategory: CanonicalCategorySlug,
  categoryParam: 'cat' | 'category'
): string {
  const slugs = entries
    .map(({ token }) => encodeLeaderboardCompareSlug(token))
    .join(',');
  const fallbacks = new URLSearchParams();
  // A bare token can represent one of several sizes even on a link with no pins.
  const needsFallback = entries.some(({ token, variantSlug }) => {
    const { slug, variantKey } = parseCompareToken(token);
    const master = variantSlug.toLowerCase();
    if (!variantKey) return master !== slug;
    return (
      variantKey === 'standard' ||
      slug.endsWith(`-${variantKey}`) ||
      `${slug}-${variantKey}` !== master
    );
  });
  if (needsFallback) {
    for (const { token, variantSlug } of entries) {
      if (token !== variantSlug)
        fallbacks.set(`variant.${token.toLowerCase()}`, variantSlug);
    }
  }
  const href =
    categoryParam === 'cat'
      ? `/compare?cat=${activeCategory}&slugs=${slugs}`
      : `/compare?category=${activeCategory}&slugs=${slugs}`;
  return fallbacks.size ? `${href}&${fallbacks}` : href;
}

export function resolveLeaderboardEffectiveVersusSlugs(
  entries: ReadonlyArray<{
    product: Pick<ItemCatalogRow, 'slug' | 'item_slug'>;
  }>,
  requestedSlugA: string,
  requestedSlugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): { effectiveVersusA: string; effectiveVersusB: string } {
  const hasOpponent = (slug: string) =>
    Boolean(
      slug &&
      entries.some((other) =>
        isValidLeaderboardVersusPair(slug, other.product.slug, itemSlugBySlug)
      )
    );
  const effectiveVersusA =
    requestedSlugA &&
    entries.some((e) => e.product.slug === requestedSlugA) &&
    hasOpponent(requestedSlugA)
      ? requestedSlugA
      : (entries.find((e) => hasOpponent(e.product.slug))?.product.slug ??
        entries[0]?.product.slug ??
        '');
  const effectiveVersusB =
    requestedSlugB &&
    isValidLeaderboardVersusPair(
      requestedSlugB,
      effectiveVersusA,
      itemSlugBySlug
    ) &&
    entries.some((e) => e.product.slug === requestedSlugB)
      ? requestedSlugB
      : (entries.find((e) =>
          isValidLeaderboardVersusPair(
            e.product.slug,
            effectiveVersusA,
            itemSlugBySlug
          )
        )?.product.slug ?? '');
  return { effectiveVersusA, effectiveVersusB };
}

export type LeaderboardExportCurrencyMode = 'VND' | 'PCT' | 'MIXED';

export function resolveLeaderboardExportCurrencyMode(
  entries: ReadonlyArray<Pick<RankedProductEntry, 'product' | 'categorySlug'>>,
  fallbackCategorySlug?: string | null
): LeaderboardExportCurrencyMode {
  if (entries.length === 0) {
    return fallbackCategorySlug
      ? resolveListingPriceCurrency({ categorySlug: fallbackCategorySlug })
      : 'VND';
  }
  let hasVnd = false;
  let hasPct = false;
  for (const entry of entries) {
    const cur = resolveListingPriceCurrency({
      categorySlug: entry.categorySlug,
      metadata: entry.product.metadata,
    });
    if (cur === 'PCT') hasPct = true;
    else hasVnd = true;
    if (hasVnd && hasPct) return 'MIXED';
  }
  return hasPct ? 'PCT' : 'VND';
}

export function buildLeaderboardMarkdownHeaders(
  currencyMode: LeaderboardExportCurrencyMode = 'VND'
): string[] {
  return [
    'Rank',
    'Product',
    'Brand',
    'Active Score (/5.0)',
    'User Rating (/5.0)',
    'Expert Score (/5.0)',
    currencyMode === 'PCT'
      ? 'Reference Price (PCT)'
      : currencyMode === 'MIXED'
        ? 'Reference Price'
        : 'Reference Price (VND)',
    'Price signal',
  ];
}

export function buildLeaderboardCsvHeaders(
  criteria: readonly RatingCriterion[],
  currencyMode: LeaderboardExportCurrencyMode = 'VND'
): string[] {
  const minPriceHeader =
    currencyMode === 'PCT'
      ? 'MinPricePCT'
      : currencyMode === 'MIXED'
        ? 'MinPrice'
        : 'MinPriceVND';
  return [
    'Rank',
    'Slug',
    'Name',
    'Brand',
    'Category',
    'ActiveScore5',
    'UserScore5',
    'ExpertScore5',
    ...criteria.map((criterion) => `${criterion.key}5`),
    minPriceHeader,
    ...RADAR_CSV_HEADERS,
    'PriceCurrency',
  ];
}

export function buildLeaderboardMarkdownRow(
  entry: Pick<
    RankedProductEntry,
    'product' | 'activeScore5' | 'userScore5' | 'expertScore10'
  >,
  rank: number,
  scoreDigits: 1 | 2,
  unratedShort: string,
  radar: RadarSignal | null | undefined,
  locale?: string
): string[] {
  const entryCategorySlug = getMasterProductCategorySlug(entry.product);
  const { isOrganization, isNonRetail } = resolveLeaderboardEntityFlags(
    entryCategorySlug,
    entry.product.entity_type
  );
  const entryCurrency = resolveListingPriceCurrency({
    categorySlug: entryCategorySlug,
    metadata: entry.product.metadata,
  });
  const safePrice = isOrganization
    ? 0
    : sanitizeLeaderboardPriceVnd(entry.product.min_price, entryCurrency);
  return [
    `#${rank}`,
    sanitizeLeaderboardMarkdownCell(entry.product.name),
    sanitizeLeaderboardMarkdownCell(entry.product.brand),
    formatLeaderboardActiveScore(entry.activeScore5, scoreDigits, unratedShort),
    entry.userScore5 > 0
      ? formatScoreFixed(displayedScore5(entry.userScore5), 1)
      : unratedShort,
    formatExpertStarsText(entry.expertScore10, locale) ?? unratedShort,
    formatLeaderboardDisplayPriceVnd(
      safePrice,
      locale,
      entryCurrency,
      entryCategorySlug
    ),
    radarMarkdownCell(isNonRetail ? null : radar, locale),
  ];
}

export function buildLeaderboardCsvRow(
  entry: Pick<
    RankedProductEntry,
    | 'product'
    | 'categorySlug'
    | 'activeScore5'
    | 'userScore5'
    | 'expertScore10'
    | 'criteria'
  > & { readonly categoryCriteria?: CategoryCriteriaBreakdown },
  rank: number,
  scoreDigits: 1 | 2,
  radar: RadarSignal | null | undefined,
  categoryCriteriaList?: readonly RatingCriterion[]
): string[] {
  const { isOrganization, isNonRetail } = resolveLeaderboardEntityFlags(
    entry.categorySlug,
    entry.product.entity_type
  );
  const currency = resolveListingPriceCurrency({
    categorySlug: entry.categorySlug,
    metadata: entry.product.metadata,
  });
  const safePrice = isOrganization
    ? 0
    : sanitizeLeaderboardPriceVnd(entry.product.min_price, currency);
  const expertStars5 = expertScore10ToStars5(entry.expertScore10);
  const formatCsvCriterionScore = (score: number | null | undefined) =>
    typeof score === 'number' && Number.isFinite(score) && score > 0
      ? formatScoreFixed(score, 1)
      : '';
  const criteriaCells = categoryCriteriaList
    ? categoryCriteriaList.map((c) =>
        formatCsvCriterionScore(entry.categoryCriteria?.[c.key])
      )
    : LEADERBOARD_SCORE_CRITERIA.map((c) =>
        formatCsvCriterionScore(entry.criteria[c])
      );
  return [
    String(rank),
    entry.product.slug,
    entry.product.name,
    entry.product.brand || '',
    entry.categorySlug,
    formatLeaderboardActiveScore(entry.activeScore5, scoreDigits),
    entry.userScore5 > 0
      ? formatScoreFixed(displayedScore5(entry.userScore5), 1)
      : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    ...criteriaCells,
    safePrice > 0 ? String(safePrice) : '',
    ...radarCsvCells(isNonRetail ? null : radar),
    currency,
  ];
}

export function buildLeaderboardJsonItem(
  entry: Pick<
    RankedProductEntry,
    'product' | 'activeScore5' | 'userScore5' | 'expertScore10' | 'criteria'
  > & { readonly categoryCriteria?: CategoryCriteriaBreakdown },
  rank: number,
  signal: RadarSignal | null | undefined
) {
  const entryCategorySlug = getMasterProductCategorySlug(entry.product);
  const { isOrganization, isNonRetail } = resolveLeaderboardEntityFlags(
    entryCategorySlug,
    entry.product.entity_type
  );
  const currency = resolveListingPriceCurrency({ master: entry.product });
  const minPrice = isOrganization
    ? 0
    : sanitizeLeaderboardPriceVnd(entry.product.min_price, currency);
  return {
    rank,
    slug: entry.product.slug,
    name: entry.product.name,
    brand: entry.product.brand,
    activeScore5: entry.activeScore5,
    userScore5: entry.userScore5,
    ratingScore5:
      entry.userScore5 > 0 ? displayedScore5(entry.userScore5) : null,
    expertScore10: entry.expertScore10,
    criteria: entry.criteria,
    ...(entry.categoryCriteria
      ? { categoryCriteria: entry.categoryCriteria }
      : {}),
    currency,
    minPrice,
    minPriceVnd: minPrice,
    dealRadar: radarExportFields(isNonRetail ? null : signal),
  };
}

interface LeaderboardExplorerProps {
  /**
   * The rows of the tabs already loaded (the page ships the first tab only);
   * another tab's rows come from /api/leaderboard-rows when it is opened
   * (DOS/Rate#2229).
   */
  readonly products: readonly ItemCatalogRow[];
  /** Row count of every tab, for the tab labels before their rows load. */
  readonly categoryCounts?: Readonly<Record<string, number>>;
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly locale?: string;
  /** Stored reviews kept out of the rating, per master id (DOS/Rate#1139). */
  readonly filteredReviewCounts?: FilteredReviewCountsByMaster;
  /** RATE_ITEM_MODEL on: variant slug to Item slug, for versus links. */
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
  readonly initialCategory?: CanonicalCategorySlug;
  readonly initialView?: 'hub' | 'category';
  readonly hubPreviews?: readonly LeaderboardHubCategoryPreview[];
  readonly initialWeightMode?: ActiveWeightMode;
  readonly initialCustomWeights?: CategoryCriterionWeights;
  readonly initialShowWeightSliders?: boolean;
  readonly initialPriceSegment?: LeaderboardPriceSegment;
  readonly initialBrand?: string;
}

interface RankedProductEntry {
  product: ItemCatalogRow;
  categorySlug: CanonicalCategorySlug;
  categoryPath: string;
  productHref: string;
  thumbnail: string;
  userScore5: number;
  expertScore10: number | null;
  combinedScore5: number;
  authenticCount: number;
  ignoredCount: number;
  criteria: LeaderboardCriteriaBreakdown;
  rankCriteria: LeaderboardCriteriaBreakdown;
  categoryCriteria: CategoryCriteriaBreakdown;
  rankCategoryCriteria: CategoryCriteriaBreakdown;
  activeScore5: number;
}

/** The criterion a category can rank by: combined when it lacks it. */
function criterionForCategory(
  cat: CanonicalCategorySlug,
  crit: CategoryLeaderboardCriterionKey
): CategoryLeaderboardCriterionKey {
  if (crit === 'combined' || crit === 'user' || crit === 'expert') {
    return crit;
  }
  const catKeys = categoryCriteriaForSlug(cat);
  if (isRatingCriterionKey(crit) && catKeys.includes(crit)) {
    return crit;
  }
  if (crit === 'screen' && catKeys.includes('display')) {
    return 'display';
  }
  return 'combined';
}

type TranslateFn = ReturnType<typeof useTranslations<'leaderboard'>>;

function buildCategoryTabs(t: TranslateFn): ReadonlyArray<{
  slug: CanonicalCategorySlug;
  icon: IconType;
  label: string;
}> {
  return [
    {
      slug: 'smartphones',
      icon: BsPhone,
      label: t('tabSmartphones'),
    },
    {
      slug: 'tablets',
      icon: BsTablet,
      label: t('tabTablets'),
    },
    {
      slug: 'laptops',
      icon: BsLaptop,
      label: t('tabLaptops'),
    },
    {
      slug: 'smartwatches',
      icon: BsSmartwatch,
      label: t('tabSmartwatches'),
    },
    {
      slug: 'earbuds',
      icon: BsEarbuds,
      label: t('tabEarbuds'),
    },
    {
      slug: 'tvs',
      icon: BsTv,
      label: t('tabTvs'),
    },
    {
      slug: 'air-conditioners',
      icon: BsSnow,
      label: t('tabAirConditioners'),
    },
    {
      slug: 'refrigerators',
      icon: BsBoxSeam,
      label: t('tabRefrigerators'),
    },
    {
      slug: 'washing-machines',
      icon: BsDroplet,
      label: t('tabWashingMachines'),
    },
    {
      slug: 'air-purifiers',
      icon: BsWind,
      label: t('tabAirPurifiers'),
    },
    {
      slug: 'bank-savings',
      icon: BsBank,
      label: t('tabBankSavings'),
    },
    {
      slug: 'internet-telecom',
      icon: BsWifi,
      label: t('tabInternetTelecom'),
    },
    {
      slug: 'supplements',
      icon: BsCapsule,
      label: t('tabSupplements'),
    },
    {
      slug: 'cosmetics',
      icon: BsStars,
      label: t('tabCosmetics'),
    },
    {
      slug: 'mother-baby',
      icon: BsHeartPulse,
      label: t('tabMotherBaby'),
    },
    {
      slug: 'restaurants',
      icon: BsForkKnife,
      label: t('tabRestaurants'),
    },
    {
      slug: 'cafes',
      icon: BsCupHot,
      label: t('tabCafes'),
    },
    {
      slug: 'hotels',
      icon: BsBuilding,
      label: t('tabHotels'),
    },
    {
      slug: 'homestays',
      icon: BsHouseHeart,
      label: t('tabHomestays'),
    },
    {
      slug: 'dental-clinics',
      icon: BsHospital,
      label: t('tabDentalClinics'),
    },
    {
      slug: 'gyms-fitness',
      icon: BsPersonArmsUp,
      label: t('tabGymsFitness'),
    },
    {
      slug: 'spas-aesthetics',
      icon: BsStars,
      label: t('tabSpasAesthetics'),
    },
    {
      slug: 'english-centers',
      icon: BsMortarboard,
      label: t('tabEnglishCenters'),
    },
    {
      slug: 'credit-cards',
      icon: BsCreditCard2Front,
      label: t('tabCreditCards'),
    },
    {
      slug: 'monitors',
      icon: BsDisplay,
      label: t('tabMonitors'),
    },
    {
      slug: 'cameras',
      icon: BsCamera,
      label: t('tabCameras'),
    },
    {
      slug: 'vps-hosting',
      icon: BsServer,
      label: t('tabVpsHosting'),
    },
    {
      slug: 'real-estate-projects',
      icon: BsBuildings,
      label: t('tabRealEstateProjects'),
    },
    {
      slug: 'real-estate-developers',
      icon: BsBuilding,
      label: t('tabRealEstateDevelopers'),
    },
    {
      slug: 'real-estate-contractors',
      icon: BsHammer,
      label: t('tabRealEstateContractors'),
    },
    {
      slug: 'property-management',
      icon: BsClipboardCheck,
      label: t('tabPropertyManagement'),
    },
    {
      slug: 'chains',
      icon: BsShop,
      label: t('tabChains'),
    },
    {
      slug: 'banks',
      icon: BsBank,
      label: t('tabBanks'),
    },
    {
      slug: 'bank-branches',
      icon: BsBank,
      label: t('tabBankBranches'),
    },
    {
      slug: 'hosting-providers',
      icon: BsServer,
      label: t('tabHostingProviders'),
    },
    {
      slug: 'telecom-providers',
      icon: BsWifi,
      label: t('tabTelecomProviders'),
    },
    {
      slug: 'hospitals-clinics',
      icon: BsHospital,
      label: t('tabHospitalsClinics'),
    },
    {
      slug: 'schools',
      icon: BsMortarboard,
      label: t('tabSchools'),
    },
  ];
}

function computeProductScores(
  item: ItemCatalogRow,
  criterion: CategoryLeaderboardCriterionKey,
  filteredReviewCounts?: FilteredReviewCountsByMaster
): RankedProductEntry {
  const scored = scoreMasterProductForLeaderboard(
    item,
    criterion,
    filteredReviewCounts
  );
  return {
    product: scored.product as ItemCatalogRow,
    categorySlug: scored.categorySlug,
    categoryPath: scored.categoryPath,
    productHref: scored.productHref,
    thumbnail: scored.thumbnail,
    userScore5: scored.userScore5,
    expertScore10: scored.expertScore10,
    combinedScore5: scored.combinedScore5,
    authenticCount: scored.authenticReviewCount,
    ignoredCount: scored.filteredNoiseReviewCount,
    criteria: scored.criteria,
    rankCriteria: scored.rankCriteria,
    categoryCriteria: scored.categoryCriteria,
    rankCategoryCriteria: scored.rankCategoryCriteria,
    activeScore5: scored.activeScore5,
  };
}

/**
 * Reports the URL's ?cat=, ?criterion=, ?preset=/persona, ?weights=,
 * ?segment=, and ?brand=. useSearchParams makes only this empty component
 * client-rendered (inside its Suspense boundary), so the leaderboard itself
 * stays in the cached server HTML.
 */
function TabFromUrl({
  hasHub,
  onCategory,
  onCriterion,
  onWeightQuery,
  onFilterQuery,
}: {
  readonly hasHub: boolean;
  readonly onCategory: (cat: CanonicalCategorySlug | null) => void;
  readonly onCriterion: (crit: CategoryLeaderboardCriterionKey) => void;
  readonly onWeightQuery: (
    cat: CanonicalCategorySlug,
    rawPreset: string | null,
    rawWeights: string | null
  ) => void;
  readonly onFilterQuery: (
    cat: CanonicalCategorySlug | null,
    segment: LeaderboardPriceSegment,
    brandSlug: string | null
  ) => void;
}) {
  const searchParams = useSearchParams();
  const rawCat = searchParams.get('cat');
  const rawCrit = searchParams.get('criterion');
  const rawSegment = searchParams.get('segment');
  const rawBrand = searchParams.get('brand');
  const parsedSegment = parseLeaderboardSegmentParam(rawSegment);
  const parsedBrandSlug = parseLeaderboardBrandParam(rawBrand);
  const hasExplicitCat = typeof rawCat === 'string' && rawCat.trim().length > 0;
  const hasExplicitCrit =
    typeof rawCrit === 'string' && rawCrit.trim().length > 0;
  const hasExplicitFilter = parsedSegment !== 'all' || parsedBrandSlug !== null;
  // Plain /leaderboard opens the Multi-Leaderboard Hub when hub previews are
  // available; any explicit ?cat=<slug>, ?criterion=<key>, or valid
  // ?segment=/?brand= filter drills into the single-category view
  // (defaulting to smartphones when ?cat= is omitted).
  const targetCategory: CanonicalCategorySlug | null =
    hasExplicitCat || hasExplicitCrit || hasExplicitFilter
      ? normalizeLeaderboardCategory(rawCat)
      : hasHub
        ? null
        : normalizeLeaderboardCategory(null);
  const effectiveCatForWeights = targetCategory ?? 'smartphones';
  const crit = normalizeLeaderboardCriterion(rawCrit);
  const rawPreset = searchParams.get('preset') ?? searchParams.get('persona');
  const rawWeights = searchParams.get('weights');
  useEffect(() => onCategory(targetCategory), [targetCategory, onCategory]);
  useEffect(() => onCriterion(crit), [crit, onCriterion]);
  useEffect(
    () => onWeightQuery(effectiveCatForWeights, rawPreset, rawWeights),
    [effectiveCatForWeights, rawPreset, rawWeights, onWeightQuery]
  );
  useEffect(
    () => onFilterQuery(targetCategory, parsedSegment, parsedBrandSlug),
    [targetCategory, parsedSegment, parsedBrandSlug, onFilterQuery]
  );
  return null;
}

type CategoryRows = Partial<
  Record<CanonicalCategorySlug, readonly ItemCatalogRow[]>
>;

export interface LeaderboardCategoryPayload {
  rows?: ItemCatalogRow[];
  filteredReviewCounts?: FilteredReviewCountsByMaster;
}

export interface CategoryFetchCallbacks {
  readonly isMounted: () => boolean;
  readonly isLocaleCurrent: (expectedLocale: string) => boolean;
  readonly onLoading: (cat: CanonicalCategorySlug) => void;
  readonly onLoaded: (
    cat: CanonicalCategorySlug,
    payload: LeaderboardCategoryPayload
  ) => void;
  readonly onClearLoading: (cat: CanonicalCategorySlug) => void;
  readonly onError: (cat: CanonicalCategorySlug) => void;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

/** Aborts all active category fetch controllers and clears tracking maps. */
export function abortCategoryControllers(
  controllers: Map<string, AbortController>,
  inFlight: Set<string>
): void {
  for (const controller of controllers.values()) {
    controller.abort();
  }
  controllers.clear();
  inFlight.clear();
}

/**
 * Fetches one leaderboard category with redirect error mode, abort tracking,
 * unread non-OK body cancellation, and stale-locale guards.
 */
export function startLeaderboardCategoryFetch(
  cat: CanonicalCategorySlug,
  locale: string,
  controllers: Map<string, AbortController>,
  inFlight: Set<string>,
  callbacks: CategoryFetchCallbacks
): Promise<void> {
  const requestKey = `${locale}:${cat}`;
  const controller = new AbortController();
  inFlight.add(requestKey);
  controllers.set(requestKey, controller);
  callbacks.onLoading(cat);

  const isCurrentRequest = () =>
    callbacks.isMounted() &&
    !controller.signal.aborted &&
    callbacks.isLocaleCurrent(locale);

  const cleanupTracking = () => {
    if (controllers.get(requestKey) === controller) {
      controllers.delete(requestKey);
      inFlight.delete(requestKey);
    }
  };

  return fetch(
    `/api/leaderboard-rows?category=${encodeURIComponent(cat)}&locale=${encodeURIComponent(locale)}`,
    { redirect: 'error', signal: controller.signal }
  )
    .then((res) => {
      if (!isCurrentRequest()) {
        cancelUnreadResponseBody(res);
        return null;
      }
      if (!res.ok) {
        cancelUnreadResponseBody(res);
        throw new Error(`leaderboard rows ${res.status}`);
      }
      return res.json() as Promise<LeaderboardCategoryPayload>;
    })
    .then((payload) => {
      if (!payload || !isCurrentRequest()) return;
      callbacks.onLoaded(cat, payload);
    })
    .catch((err) => {
      cleanupTracking();
      if (
        !callbacks.isMounted() ||
        controller.signal.aborted ||
        isAbortError(err) ||
        !callbacks.isLocaleCurrent(locale)
      ) {
        if (callbacks.isMounted()) {
          callbacks.onClearLoading(cat);
        }
        return;
      }
      callbacks.onError(cat);
    })
    .finally(cleanupTracking);
}

function groupRowsByCategory(rows: readonly ItemCatalogRow[]): CategoryRows {
  const out: Record<string, ItemCatalogRow[]> = {};
  for (const row of rows) {
    const cat = getMasterProductCategorySlug(row);
    (out[cat] ??= []).push(row);
  }
  return out as CategoryRows;
}

function extractSortedBrands(rows: readonly ItemCatalogRow[]): string[] {
  const brands = new Set<string>();
  for (const p of rows) {
    if (p.brand) brands.add(p.brand);
  }
  return Array.from(brands).sort();
}

export default function LeaderboardExplorer({
  products: initialProducts,
  categoryCounts: categoryCountsProp,
  dealRadar,
  locale: localeProp,
  filteredReviewCounts: initialFilteredCounts,
  itemSlugBySlug,
  initialCategory = 'smartphones',
  initialView,
  hubPreviews,
  initialWeightMode = 'default',
  initialCustomWeights,
  initialShowWeightSliders = false,
  initialPriceSegment = 'all',
  initialBrand = 'all',
}: LeaderboardExplorerProps) {
  const t = useTranslations('leaderboard');
  const hookLocale = useLocale();
  const locale = localeProp || hookLocale;

  const radarIndex = useDealRadarIndex(dealRadar);
  const categoryTabs = useMemo(() => buildCategoryTabs(t), [t]);
  const hasHub = (hubPreviews?.length ?? 0) > 0;
  const [viewMode, setViewMode] = useState<'hub' | 'category'>(
    initialView === 'hub' && hasHub ? 'hub' : 'category'
  );
  const [hubQuery, setHubQuery] = useState<string>('');

  const [activeCategory, setActiveCategory] =
    useState<CanonicalCategorySlug>(initialCategory);
  const [activeCriterion, setActiveCriterion] =
    useState<CategoryLeaderboardCriterionKey>('combined');

  // Rows per tab: the page's first tab, then each tab as it is opened.
  const [loadedRows, setLoadedRows] = useState<CategoryRows>(() =>
    groupRowsByCategory(initialProducts)
  );
  const [loadedCounts, setLoadedCounts] =
    useState<FilteredReviewCountsByMaster>({});
  const [categoryLoad, setCategoryLoad] = useState<
    Partial<Record<CanonicalCategorySlug, 'loading' | 'error'>>
  >({});
  const rowsRef = useRef(loadedRows);
  rowsRef.current = loadedRows;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const mountedRef = useRef(true);
  const inFlightRef = useRef(new Set<string>());
  const controllersRef = useRef(new Map<string, AbortController>());
  const products = useMemo(
    () => Object.values(loadedRows).flat() as ItemCatalogRow[],
    [loadedRows]
  );
  const filteredReviewCounts = useMemo(
    () => ({ ...initialFilteredCounts, ...loadedCounts }),
    [initialFilteredCounts, loadedCounts]
  );

  const loadCategory = useCallback(
    (cat: CanonicalCategorySlug) => {
      const requestKey = `${locale}:${cat}`;
      if (
        rowsRef.current[cat] !== undefined ||
        inFlightRef.current.has(requestKey)
      ) {
        return;
      }
      if ((categoryCountsProp?.[cat] ?? 1) === 0) {
        setLoadedRows((rows) => ({ ...rows, [cat]: [] }));
        return;
      }
      void startLeaderboardCategoryFetch(
        cat,
        locale,
        controllersRef.current,
        inFlightRef.current,
        {
          isMounted: () => mountedRef.current,
          isLocaleCurrent: (expectedLocale) =>
            localeRef.current === expectedLocale,
          onLoading: (c) => setCategoryLoad((s) => ({ ...s, [c]: 'loading' })),
          onLoaded: (c, payload) => {
            setLoadedRows((rows) => ({
              ...rows,
              [c]: Array.isArray(payload.rows) ? payload.rows : [],
            }));
            if (payload.filteredReviewCounts) {
              setLoadedCounts((counts) => ({
                ...counts,
                ...payload.filteredReviewCounts,
              }));
            }
            setCategoryLoad((s) => {
              const { [c]: _done, ...rest } = s;
              return rest;
            });
          },
          onClearLoading: (c) => {
            if (controllersRef.current.has(`${localeRef.current}:${c}`)) {
              return;
            }
            setCategoryLoad((s) => {
              if (s[c] !== 'loading') return s;
              const { [c]: _cleared, ...rest } = s;
              return rest;
            });
          },
          onError: (c) => setCategoryLoad((s) => ({ ...s, [c]: 'error' })),
        }
      );
    },
    [categoryCountsProp, locale]
  );
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    const controllers = controllersRef.current;
    const inFlight = inFlightRef.current;
    return () => {
      abortCategoryControllers(controllers, inFlight);
    };
  }, [locale]);
  useEffect(() => {
    if (viewMode === 'category') {
      loadCategory(activeCategory);
    }
  }, [viewMode, activeCategory, loadCategory]);

  const [priceSegment, setPriceSegment] = useState<LeaderboardPriceSegment>(
    () =>
      resolveLeaderboardEntityFlags(initialCategory).isNonRetail
        ? 'all'
        : parseLeaderboardSegmentParam(initialPriceSegment)
  );
  const activeEntityFlags = resolveLeaderboardEntityFlags(activeCategory);
  const [selectedBrand, setSelectedBrand] = useState<string>(() => {
    const slug = serializeLeaderboardBrandParam(initialBrand);
    if (!slug) return 'all';
    const initialCatRows = initialProducts.filter(
      (p) => getMasterProductCategorySlug(p) === initialCategory
    );
    return resolveLeaderboardBrandFromSlug(
      slug,
      extractSortedBrands(initialCatRows)
    );
  });
  const [pendingBrandSlug, setPendingBrandSlug] = useState<string | null>(null);
  const effectiveBrandForUrl =
    selectedBrand !== 'all' ? selectedBrand : (pendingBrandSlug ?? 'all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [weightMode, setWeightMode] =
    useState<ActiveWeightMode>(initialWeightMode);
  const [showWeightSliders, setShowWeightSliders] = useState<boolean>(
    initialShowWeightSliders
  );
  const [customWeights, setCustomWeights] = useState<CategoryCriterionWeights>(
    () =>
      initialCustomWeights
        ? normalizeCategoryWeights(initialCategory, initialCustomWeights)
            .sliderWeights
        : initialWeightMode !== 'default' && initialWeightMode !== 'custom'
          ? normalizeCategoryWeights(
              initialCategory,
              resolveCategoryPreset(initialCategory, initialWeightMode).weights
            ).sliderWeights
          : defaultCategoryWeights(initialCategory)
  );

  // Keeps the tab, active non-default preset/weights, and segment/brand filters
  // in the URL without a server round trip; Next syncs its router with the
  // native history API.
  const replaceTabUrl = useCallback(
    (
      cat: CanonicalCategorySlug,
      crit: CategoryLeaderboardCriterionKey,
      nextMode: ActiveWeightMode,
      nextWeights: CategoryCriterionWeights,
      available: readonly RatingCriterionKey[],
      nextSegment: LeaderboardPriceSegment,
      nextBrand: string
    ) => {
      if (typeof window === 'undefined') return;
      const baseQuery = `?cat=${cat}&criterion=${crit}`;
      const withWeights =
        available.length > 0
          ? mergeUseCaseQueryIntoSearch(
              baseQuery,
              cat,
              nextMode,
              nextWeights,
              available
            )
          : baseQuery;
      const isNonRetail = resolveLeaderboardEntityFlags(cat).isNonRetail;
      const mergedQuery = mergeLeaderboardFiltersIntoSearch(withWeights, {
        segment: nextSegment,
        brand: nextBrand,
        isNonRetail,
      });
      const nextUrl = `${window.location.pathname}${mergedQuery}`;
      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.replaceState(null, '', nextUrl);
      }
    },
    []
  );

  const copy = useMemo(
    () => ({
      dirLabel: t('dirLabel'),
      chooseCategory: t('chooseCategory'),
      chooseCriterion: t('chooseCriterion'),
      personaTitle: t('personaTitle'),
      customizeWeightsBtn: t('customizeWeightsBtn'),
      customWeightsBtn: t('customWeightsBtn'),
      personaLabels: {
        none: t('personaNone'),
        photography: t('personaPhotography'),
        gaming: t('personaGaming'),
        endurance: t('personaEndurance'),
        business: t('personaBusiness'),
        value_hunter: t('personaValueHunter'),
        custom: t('personaCustom'),
      },
      presetLabels: {
        default: t('preset_default'),
        gaming: t('preset_gaming'),
        camera: t('preset_camera'),
        endurance: t('preset_endurance'),
        value: t('preset_value'),
        media: t('preset_media'),
        study_work: t('preset_study_work'),
        office: t('preset_office'),
        creator: t('preset_creator'),
        fitness: t('preset_fitness'),
        smart_daily: t('preset_smart_daily'),
        audiophile: t('preset_audiophile'),
        commute_anc: t('preset_commute_anc'),
        calls_work: t('preset_calls_work'),
      } satisfies Record<UseCasePresetId, string>,
      weightCriterionLabels: {
        performance: t('weightCrit_performance'),
        camera: t('weightCrit_camera'),
        battery: t('weightCrit_battery'),
        display: t('weightCrit_display'),
        design: t('weightCrit_design'),
        value: t('weightCrit_value'),
        sound: t('weightCrit_sound'),
        software: t('weightCrit_software'),
        keyboard: t('weightCrit_keyboard'),
        thermals: t('weightCrit_thermals'),
        health: t('weightCrit_health'),
        apps: t('weightCrit_apps'),
        anc: t('weightCrit_anc'),
        comfort: t('weightCrit_comfort'),
        calls: t('weightCrit_calls'),
      } satisfies Partial<Record<RatingCriterionKey, string>>,
      resetWeightsBtn: t('resetWeightsBtn'),
      normalizedWeightsPrefix: t('normalizedWeightsPrefix'),
      officialRateScoreLabel: t('officialRateScoreLabel'),
      yourCustomScoreLabel: t('yourCustomScoreLabel'),
      officialScoreKeepNote: t('officialScoreKeepNote'),
      compareTop3Btn: t('compareTop3Btn'),
      compareTop2Btn: t('compareTop2Btn'),
      searchPlaceholder: t('searchPlaceholder'),
      allBrands: t('allBrands'),
      priceAll: t('priceAll'),
      priceSegmentAria: t('priceSegmentAria'),
      priceUnder15: t('priceUnder15'),
      price15to25: t('price15to25'),
      priceOver25: t('priceOver25'),
      podiumTitle: t('podiumTitle'),
      rank1Label: t('rank1Label'),
      rank2Label: t('rank2Label'),
      rank3Label: t('rank3Label'),
      fullTableTitle: t('fullTableTitle'),
      storesTrackedSuffix: t('storesTrackedSuffix'),
      viewAuditDetailBtn: t('viewAuditDetailBtn'),
      inspectBtn: t('inspectBtn'),
      critLabels: {
        combined: t('critCombined'),
        user: t('critUser'),
        expert: t('critExpert'),
        screen: t('critScreen'),
        performance: t('critPerformance'),
        // Earbuds score noise cancelling here (DOS/Rate#1250).
        camera: activeCategory === 'earbuds' ? t('critAnc') : t('critCamera'),
        battery: t('critBattery'),
        value: t('critValue'),
        ...Object.fromEntries(
          getRatingCriteria(activeCategory).map((criterion) => [
            criterion.key,
            getRatingCriterionLabel(criterion, locale),
          ])
        ),
      },
    }),
    [t, activeCategory, locale]
  );

  const categoryCounts = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, number>();
    if (categoryCountsProp) {
      for (const [slug, n] of Object.entries(categoryCountsProp)) {
        map.set(slug as CanonicalCategorySlug, n);
      }
      return map;
    }
    for (const p of products) {
      const cat = getMasterProductCategorySlug(p);
      map.set(cat, (map.get(cat) ?? 0) + 1);
    }
    return map;
  }, [categoryCountsProp, products]);

  // Rows read the category's view of a product, like the product page: no
  // RAM or storage pill for earbuds (DOS/Rate#1166).
  const categoryProducts = useMemo(() => {
    return products
      .filter((p) => getMasterProductCategorySlug(p) === activeCategory)
      .map((p) => applyCategorySpecTemplate(activeCategory, p));
  }, [products, activeCategory]);

  const activeCategoryCriteria = useMemo(
    () => getRatingCriteria(activeCategory),
    [activeCategory]
  );

  // The category's criteria that at least one product has a real score
  // for. A criterion with none gets no tab, no weight and no row cell, not
  // an empty list (DOS/Rate#1553). A tab and a weight need a score past the
  // ranking threshold; a cell needs one past the display threshold (D9).
  const { scoredCriteria, shownCriteria, scoredCategoryCriteria } =
    useMemo(() => {
      const ranked = new Set<RatingCriterionKey>();
      const shown = new Set<RatingCriterionKey>();
      const own = activeCategoryCriteria.map((c) => c.key);
      for (const item of categoryProducts) {
        const { categoryCriteria, rankCategoryCriteria } = computeProductScores(
          item,
          'combined',
          filteredReviewCounts
        );
        for (const c of own) {
          if ((categoryCriteria[c] ?? 0) > 0) shown.add(c);
          if ((rankCategoryCriteria[c] ?? 0) > 0) ranked.add(c);
        }
      }
      const scored = own.filter((c) => ranked.has(c));
      return {
        scoredCriteria: scored,
        shownCriteria: own.filter((c) => shown.has(c)),
        scoredCategoryCriteria: scored,
      };
    }, [activeCategoryCriteria, categoryProducts, filteredReviewCounts]);
  const hasScoredCriteria = scoredCategoryCriteria.length > 0;
  const hasShownCriteria = shownCriteria.length > 0;

  const applyPersonaPreset = (presetId: UseCasePresetId) => {
    const preset = resolveCategoryPreset(activeCategory, presetId);
    const norm = normalizeCategoryWeights(
      activeCategory,
      preset.weights,
      scoredCategoryCriteria
    );
    setWeightMode(preset.id);
    setCustomWeights(norm.sliderWeights);
    replaceTabUrl(
      activeCategory,
      activeCriterion,
      preset.id,
      norm.sliderWeights,
      scoredCategoryCriteria,
      priceSegment,
      effectiveBrandForUrl
    );
  };

  const updateSingleWeight = (key: RatingCriterionKey, val: number) => {
    const nextCandidate: CategoryCriterionWeights = {
      ...customWeights,
      [key]: sanitizeSliderWeight(val, customWeights[key] ?? 0),
    };
    const normalized = normalizeCategoryWeights(
      activeCategory,
      nextCandidate,
      scoredCategoryCriteria
    );
    const collapsesToDefault =
      normalized.wasAllZeroReset ||
      isDefaultCategoryWeights(
        activeCategory,
        'custom',
        normalized.sliderWeights,
        scoredCategoryCriteria
      );
    const nextMode: ActiveWeightMode = collapsesToDefault
      ? 'default'
      : 'custom';
    const nextWeights = collapsesToDefault
      ? defaultCategoryWeights(activeCategory)
      : normalized.sliderWeights;
    setWeightMode(nextMode);
    setCustomWeights(nextWeights);
    replaceTabUrl(
      activeCategory,
      activeCriterion,
      nextMode,
      nextWeights,
      scoredCategoryCriteria,
      priceSegment,
      effectiveBrandForUrl
    );
  };

  const resetCustomWeights = () => {
    applyPersonaPreset('default');
  };

  const hasActivePersonaWeights =
    hasScoredCriteria &&
    !isDefaultCategoryWeights(
      activeCategory,
      weightMode,
      customWeights,
      scoredCategoryCriteria
    );
  const activeScoreLabel = hasActivePersonaWeights
    ? resolveLocalizedPresetName(
        activeCategory,
        weightMode,
        locale,
        undefined,
        copy.personaLabels.custom
      )
    : resolveLeaderboardActiveScoreLabel('none', activeCriterion, copy, 0);
  // The one rating shows at 1 decimal (D3); a persona's own weighted score
  // keeps 2, under the persona's name.
  const ratingView =
    !hasActivePersonaWeights &&
    (activeCriterion === 'combined' || activeCriterion === 'user');
  const scoreDigits: 1 | 2 = ratingView ? 1 : 2;

  const availableBrands = useMemo(
    () => extractSortedBrands(categoryProducts),
    [categoryProducts]
  );

  const rankedEntries = useMemo(() => {
    const kw = searchQuery.trim().toLowerCase();

    const filtered = categoryProducts.filter((item) => {
      if (
        selectedBrand !== 'all' &&
        item.brand.toLowerCase() !== selectedBrand.toLowerCase()
      ) {
        return false;
      }
      const itemCurrency = resolveListingPriceCurrency({ master: item });
      const minPrice = sanitizeLeaderboardPriceVnd(
        item.min_price,
        itemCurrency
      );
      if (
        !matchesLeaderboardPriceSegment(
          activeCategory,
          priceSegment,
          minPrice,
          itemCurrency,
          item.entity_type
        )
      ) {
        return false;
      }

      if (kw) {
        const keySpecs = (item.key_specs || {}) as KeySpecs;
        const hay = [
          item.name,
          item.brand,
          item.model,
          item.slug,
          item.model_key,
          keySpecs.chip || '',
          keySpecs.screen || '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    const scored = filtered
      .map((item) => {
        const base = computeProductScores(
          item,
          activeCriterion,
          filteredReviewCounts
        );
        // A product the active tab has no score for stays out, weights or
        // not; one with no real score on the weighted criteria drops out of
        // the weighted ranking, like a criterion tab (DOS/Rate#1143).
        if (
          hasActivePersonaWeights &&
          (activeCriterion === 'combined'
            ? base.combinedScore5 > 0
            : activeCriterion === 'user'
              ? hasAuthenticLeaderboardUserRating(
                  base.userScore5,
                  base.authenticCount
                )
              : base.activeScore5 > 0)
        ) {
          const customRes = computeCustomWeightedScore5(
            activeCategory,
            base.rankCategoryCriteria,
            customWeights,
            {
              onlyCriteria: scoredCategoryCriteria,
              officialScore5: base.userScore5,
            }
          );
          return {
            ...base,
            activeScore5: customRes.customScore5 ?? 0,
          };
        }
        return base;
      })
      .filter((entry) =>
        isLeaderboardEntryEligibleForCriterion(
          entry,
          activeCriterion,
          hasActivePersonaWeights
        )
      );

    // Ranked by the score as shown, so equal-looking scores never rank by
    // a hidden decimal; the composite breaks the tie (D3).
    const shown = (score: number) =>
      !hasActivePersonaWeights &&
      (activeCriterion === 'combined' || activeCriterion === 'user')
        ? displayedScore5(score)
        : score;
    return scored.sort((a, b) => {
      if (shown(b.activeScore5) !== shown(a.activeScore5)) {
        return shown(b.activeScore5) - shown(a.activeScore5);
      }
      if (b.combinedScore5 !== a.combinedScore5) {
        return b.combinedScore5 - a.combinedScore5;
      }
      if (b.authenticCount !== a.authenticCount) {
        return b.authenticCount - a.authenticCount;
      }
      if (!activeEntityFlags.isOrganization) {
        const priceA = sanitizeLeaderboardPriceVnd(
          a.product.min_price,
          resolveListingPriceCurrency({ master: a.product })
        );
        const priceB = sanitizeLeaderboardPriceVnd(
          b.product.min_price,
          resolveListingPriceCurrency({ master: b.product })
        );
        if (priceA > 0 && priceB > 0 && priceA !== priceB) {
          return priceA - priceB;
        }
        if (priceA > 0 && priceB <= 0) {
          return -1;
        }
        if (priceA <= 0 && priceB > 0) {
          return 1;
        }
      }
      return a.product.slug.localeCompare(b.product.slug);
    });
  }, [
    categoryProducts,
    selectedBrand,
    priceSegment,
    activeEntityFlags.isOrganization,
    searchQuery,
    activeCriterion,
    activeCategory,
    hasActivePersonaWeights,
    scoredCategoryCriteria,
    customWeights,
    filteredReviewCounts,
  ]);

  const resolvedItemSlugBySlug = useMemo(
    () => buildLeaderboardItemSlugMap(products, itemSlugBySlug),
    [products, itemSlugBySlug]
  );

  const top3Compare = useMemo(
    () =>
      resolveLeaderboardCompareEntries(
        rankedEntries,
        resolvedItemSlugBySlug,
        3
      ),
    [rankedEntries, resolvedItemSlugBySlug]
  );

  const [copiedLeaderboardMd, setCopiedLeaderboardMd] = useState(false);
  const [versusSlugA, setVersusSlugA] = useState<string>('');
  const [versusSlugB, setVersusSlugB] = useState<string>('');

  const { effectiveVersusA, effectiveVersusB } = useMemo(
    () =>
      resolveLeaderboardEffectiveVersusSlugs(
        rankedEntries,
        versusSlugA,
        versusSlugB,
        resolvedItemSlugBySlug
      ),
    [rankedEntries, versusSlugA, versusSlugB, resolvedItemSlugBySlug]
  );

  const showdownPairs = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{
      iA: number;
      iB: number;
      a: RankedProductEntry;
      b: RankedProductEntry;
      vHref: string;
    }> = [];
    for (const [iA, iB] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      const a = rankedEntries[iA];
      const b = rankedEntries[iB];
      if (
        !a ||
        !b ||
        !isValidLeaderboardVersusPair(
          a.product.slug,
          b.product.slug,
          resolvedItemSlugBySlug
        )
      ) {
        continue;
      }
      const vHref = versusHref(
        a.product.slug,
        b.product.slug,
        resolvedItemSlugBySlug
      );
      const key = vHref.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ iA, iB, a, b, vHref });
    }
    return out;
  }, [rankedEntries, resolvedItemSlugBySlug]);

  const handleCopyLeaderboardMarkdown = async () => {
    if (typeof navigator === 'undefined' || rankedEntries.length === 0) return;
    const headers = buildLeaderboardMarkdownHeaders(
      resolveLeaderboardExportCurrencyMode(rankedEntries, activeCategory)
    );
    const sep = headers.map(() => '---');
    const rows = rankedEntries.map((entry, idx) =>
      buildLeaderboardMarkdownRow(
        entry,
        idx + 1,
        scoreDigits,
        t('unratedShort'),
        getRadarSignal(radarIndex, entry.product.slug),
        locale
      )
    );
    const md = [
      `### 🏆 Rate.vn Leaderboard (${activeCategory.toUpperCase()} - ${activeScoreLabel})`,
      '',
      `| ${headers.join(' | ')} |`,
      `| ${sep.join(' | ')} |`,
      ...rows.map((r) => `| ${r.join(' | ')} |`),
    ].join('\n');

    try {
      await navigator.clipboard.writeText(md);
      setCopiedLeaderboardMd(true);
      setTimeout(() => setCopiedLeaderboardMd(false), 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadLeaderboardCsv = () => {
    if (typeof document === 'undefined' || rankedEntries.length === 0) return;
    const escapeCsv = escapeCsvCell;
    const headers = buildLeaderboardCsvHeaders(
      activeCategoryCriteria,
      resolveLeaderboardExportCurrencyMode(rankedEntries, activeCategory)
    );
    const rows = rankedEntries.map((entry, idx) =>
      buildLeaderboardCsvRow(
        entry,
        idx + 1,
        scoreDigits,
        getRadarSignal(radarIndex, entry.product.slug),
        activeCategoryCriteria
      )
    );
    const csvContent =
      '\uFEFF' +
      [
        headers.map(escapeCsv).join(','),
        ...rows.map((r) => r.map(escapeCsv).join(',')),
      ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-leaderboard-${activeCategory}-${activeCriterion}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadLeaderboardJson = () => {
    if (typeof document === 'undefined' || rankedEntries.length === 0) return;
    const payload = {
      source: 'Rate.vn Leaderboard',
      category: activeCategory,
      criterion: activeCriterion,
      persona: weightMode,
      exportedAt: new Date().toISOString(),
      count: rankedEntries.length,
      items: rankedEntries.map((entry, idx) =>
        buildLeaderboardJsonItem(
          entry,
          idx + 1,
          getRadarSignal(radarIndex, entry.product.slug)
        )
      ),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-leaderboard-${activeCategory}-${activeCriterion}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSelectCategory = (cat: CanonicalCategorySlug) => {
    const crit = criterionForCategory(cat, activeCriterion);
    const nextDefaults = defaultCategoryWeights(cat);
    const isSameCategory = viewMode === 'category' && cat === activeCategory;
    const nextFilters = resolveLeaderboardFiltersForCategorySwitch(
      {
        segment: priceSegment,
        brand: isSameCategory ? effectiveBrandForUrl : 'all',
      },
      {
        isNonRetail: resolveLeaderboardEntityFlags(cat).isNonRetail,
        isSameCategory,
        nextCategoryBrands: isSameCategory ? availableBrands : null,
      }
    );
    setViewMode('category');
    setActiveCategory(cat);
    setActiveCriterion(crit);
    setSelectedBrand(nextFilters.brand);
    if (!isSameCategory) {
      setPendingBrandSlug(null);
    }
    setPriceSegment(nextFilters.segment);
    setWeightMode('default');
    setCustomWeights(nextDefaults);
    replaceTabUrl(
      cat,
      crit,
      'default',
      nextDefaults,
      [],
      nextFilters.segment,
      isSameCategory ? effectiveBrandForUrl : nextFilters.brand
    );
  };

  const handleBackToHub = () => {
    if (!hasHub) return;
    setViewMode('hub');
    setSelectedBrand('all');
    setPendingBrandSlug(null);
    setPriceSegment('all');
    setSearchQuery('');
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', window.location.pathname);
    }
  };

  const handleSelectCriterion = (crit: CategoryLeaderboardCriterionKey) => {
    const nextDefaults = defaultCategoryWeights(activeCategory);
    setActiveCriterion(crit);
    setWeightMode('default');
    setCustomWeights(nextDefaults);
    replaceTabUrl(
      activeCategory,
      crit,
      'default',
      nextDefaults,
      [],
      priceSegment,
      effectiveBrandForUrl
    );
  };

  const handleSelectPriceSegment = (seg: LeaderboardPriceSegment) => {
    const nextSegment: LeaderboardPriceSegment = activeEntityFlags.isNonRetail
      ? 'all'
      : seg;
    setPriceSegment(nextSegment);
    replaceTabUrl(
      activeCategory,
      activeCriterion,
      weightMode,
      customWeights,
      scoredCategoryCriteria,
      nextSegment,
      effectiveBrandForUrl
    );
  };

  const handleSelectBrand = (brandValue: string) => {
    const nextBrand =
      brandValue === 'all'
        ? 'all'
        : (availableBrands.find(
            (b) => b.toLowerCase() === brandValue.toLowerCase()
          ) ?? 'all');
    setPendingBrandSlug(null);
    setSelectedBrand(nextBrand);
    replaceTabUrl(
      activeCategory,
      activeCriterion,
      weightMode,
      customWeights,
      scoredCategoryCriteria,
      priceSegment,
      nextBrand
    );
  };

  // The page is cached with the default Hub view; TabFromUrl applies the URL's
  // ?cat=, ?criterion=, ?preset=/persona, ?weights=, ?segment=, and ?brand=
  // on load and on every later navigation, including a same-route link to
  // plain /leaderboard (DOS/Rate#508, #3817).
  const applyUrlCategory = useCallback(
    (cat: CanonicalCategorySlug | null) => {
      if (cat === null) {
        if (hasHub) {
          setViewMode('hub');
        }
        return;
      }
      setViewMode('category');
      setActiveCategory(cat);
    },
    [hasHub]
  );
  const applyUrlCriterion = useCallback(
    (crit: CategoryLeaderboardCriterionKey) => {
      setActiveCriterion(crit);
    },
    []
  );
  const applyUrlWeightQuery = useCallback(
    (
      cat: CanonicalCategorySlug,
      rawPreset: string | null,
      rawWeights: string | null
    ) => {
      const parsed = parseUseCaseWeightsFromParams(cat, {
        preset: rawPreset ?? undefined,
        weights: rawWeights ?? undefined,
      });
      setWeightMode(parsed.mode);
      setCustomWeights(parsed.weights);
    },
    []
  );
  const applyUrlFilters = useCallback(
    (
      cat: CanonicalCategorySlug | null,
      segment: LeaderboardPriceSegment,
      brandSlug: string | null
    ) => {
      if (cat === null) {
        setPriceSegment('all');
        setSelectedBrand('all');
        setPendingBrandSlug(null);
        return;
      }
      const nextSegment: LeaderboardPriceSegment =
        resolveLeaderboardEntityFlags(cat).isNonRetail ? 'all' : segment;
      setPriceSegment(nextSegment);
      if (brandSlug === null) {
        setSelectedBrand('all');
        setPendingBrandSlug(null);
        return;
      }
      const loadedForCat = rowsRef.current[cat];
      if (loadedForCat !== undefined) {
        const matched = resolveLeaderboardBrandFromSlug(
          brandSlug,
          extractSortedBrands(loadedForCat)
        );
        if (matched !== 'all') {
          setSelectedBrand(matched);
          setPendingBrandSlug(null);
          return;
        }
      }
      setSelectedBrand('all');
      setPendingBrandSlug(brandSlug);
    },
    []
  );
  // A URL such as ?cat=earbuds&criterion=screen opens on the combined tab.
  // So does a criterion no product has a score for yet (DOS/Rate#1553).
  // Before paint, so an empty list never flashes, and the URL follows.
  useLayoutEffect(() => {
    let crit = criterionForCategory(activeCategory, activeCriterion);
    if (
      crit !== 'combined' &&
      crit !== 'user' &&
      crit !== 'expert' &&
      !scoredCriteria.includes(crit as RatingCriterionKey)
    ) {
      crit = 'combined';
    }
    if (crit === activeCriterion) return;
    setActiveCriterion(crit);
    replaceTabUrl(
      activeCategory,
      crit,
      weightMode,
      customWeights,
      scoredCategoryCriteria,
      priceSegment,
      effectiveBrandForUrl
    );
  }, [
    activeCategory,
    activeCriterion,
    scoredCriteria,
    weightMode,
    customWeights,
    scoredCategoryCriteria,
    priceSegment,
    effectiveBrandForUrl,
    replaceTabUrl,
  ]);
  const isActiveCategoryLoaded = loadedRows[activeCategory] !== undefined;
  useLayoutEffect(() => {
    if (viewMode !== 'category' || !isActiveCategoryLoaded) return;
    if (pendingBrandSlug !== null) {
      const matched = resolveLeaderboardBrandFromSlug(
        pendingBrandSlug,
        availableBrands
      );
      setPendingBrandSlug(null);
      setSelectedBrand(matched);
      if (matched === 'all') {
        replaceTabUrl(
          activeCategory,
          activeCriterion,
          weightMode,
          customWeights,
          scoredCategoryCriteria,
          priceSegment,
          'all'
        );
      }
      return;
    }
    if (
      selectedBrand !== 'all' &&
      !availableBrands.some(
        (b) => b.toLowerCase() === selectedBrand.toLowerCase()
      )
    ) {
      setSelectedBrand('all');
      replaceTabUrl(
        activeCategory,
        activeCriterion,
        weightMode,
        customWeights,
        scoredCategoryCriteria,
        priceSegment,
        'all'
      );
    }
  }, [
    viewMode,
    isActiveCategoryLoaded,
    pendingBrandSlug,
    selectedBrand,
    availableBrands,
    activeCategory,
    activeCriterion,
    weightMode,
    customWeights,
    scoredCategoryCriteria,
    priceSegment,
    replaceTabUrl,
  ]);
  useEffect(() => {
    if (!hasScoredCriteria) {
      if (weightMode !== 'default' || showWeightSliders) {
        const defaults = defaultCategoryWeights(activeCategory);
        setWeightMode('default');
        setShowWeightSliders(false);
        setCustomWeights(defaults);
        replaceTabUrl(
          activeCategory,
          activeCriterion,
          'default',
          defaults,
          [],
          priceSegment,
          effectiveBrandForUrl
        );
      }
      return;
    }
    if (
      weightMode !== 'default' &&
      (isDefaultCategoryWeights(
        activeCategory,
        weightMode,
        customWeights,
        scoredCategoryCriteria
      ) ||
        (weightMode !== 'custom' &&
          !availableCategoryUseCasePresets(
            activeCategory,
            scoredCategoryCriteria
          ).some((p) => p.id === weightMode)))
    ) {
      const defaults = defaultCategoryWeights(activeCategory);
      setWeightMode('default');
      setCustomWeights(defaults);
      replaceTabUrl(
        activeCategory,
        activeCriterion,
        'default',
        defaults,
        scoredCategoryCriteria,
        priceSegment,
        effectiveBrandForUrl
      );
    }
  }, [
    hasScoredCriteria,
    weightMode,
    customWeights,
    showWeightSliders,
    activeCategory,
    activeCriterion,
    scoredCategoryCriteria,
    priceSegment,
    effectiveBrandForUrl,
    replaceTabUrl,
  ]);

  const criterionOptionIcon = (key: RatingCriterionKey): React.ReactNode => {
    switch (key) {
      case 'display':
      case 'color':
      case 'brightness':
        return <BsDisplay aria-hidden="true" className="text-ink-danger" />;
      case 'performance':
      case 'response_time':
      case 'gaming':
      case 'speed':
      case 'thermals':
        return <BsCpu aria-hidden="true" className="text-ink-danger" />;
      case 'camera':
      case 'video':
        return <BsCameraFill aria-hidden="true" className="text-ink-danger" />;
      case 'battery':
      case 'energy_efficiency':
        return (
          <BsBatteryCharging aria-hidden="true" className="text-ink-success" />
        );
      case 'value':
      case 'price':
      case 'interest_rate':
      case 'rewards':
      case 'financial_transparency':
      case 'filter_cost':
        return <BsGem aria-hidden="true" className="text-ink-info" />;
      case 'safety':
      case 'security_hygiene':
      case 'safety_compliance':
      case 'hygiene':
      case 'cleanliness':
      case 'legal_progress':
      case 'legal_track_record':
      case 'transparency':
      case 'reliability':
      case 'warranty':
        return (
          <BsShieldCheck aria-hidden="true" className="text-ink-primary" />
        );
      default:
        return <BsAwardFill aria-hidden="true" className="text-ink-warning" />;
    }
  };

  const criterionOptions: Array<{
    key: CategoryLeaderboardCriterionKey;
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      key: 'combined',
      label: copy.critLabels.combined,
      icon: <BsTrophyFill aria-hidden="true" className="text-ink-warning" />,
    },
    {
      key: 'user',
      label: copy.critLabels.user,
      icon: <BsStarFill aria-hidden="true" className="text-ink-warning" />,
    },
    {
      key: 'expert',
      label: copy.critLabels.expert,
      icon: <BsShieldCheck aria-hidden="true" className="text-ink-primary" />,
    },
    ...activeCategoryCriteria
      .filter((criterion) => scoredCriteria.includes(criterion.key))
      .map((criterion) => ({
        key: criterion.key,
        label: getRatingCriterionLabel(criterion, locale),
        icon: criterionOptionIcon(criterion.key),
      })),
  ];

  const tabBySlug = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, (typeof categoryTabs)[number]>();
    for (const tab of categoryTabs) {
      map.set(tab.slug, tab);
    }
    return map;
  }, [categoryTabs]);

  const viewCountBySlug = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, number>();
    if (hubPreviews) {
      for (const preview of hubPreviews) {
        map.set(preview.slug, preview.viewCount);
      }
    }
    return map;
  }, [hubPreviews]);

  const pickerOptions: CategoryPickerOption[] = useMemo(() => {
    return categoryTabs
      .filter((tab) =>
        isCategoryVisibleInDirectory(
          tab.slug,
          categoryCounts.get(tab.slug) ?? 0,
          activeCategory
        )
      )
      .map((tab) => ({
        slug: tab.slug,
        icon: tab.icon,
        label: tab.label,
        count: categoryCounts.get(tab.slug) ?? 0,
        viewCount: viewCountBySlug.get(tab.slug) ?? 0,
      }));
  }, [categoryTabs, categoryCounts, activeCategory, viewCountBySlug]);

  const hotCategories: CategoryPickerOption[] = useMemo(() => {
    if (hubPreviews && hubPreviews.length > 0) {
      const out: CategoryPickerOption[] = [];
      for (const preview of hubPreviews) {
        const tab = tabBySlug.get(preview.slug);
        if (!tab) continue;
        out.push({
          slug: preview.slug,
          icon: tab.icon,
          label: tab.label,
          count: preview.totalCount,
          viewCount: preview.viewCount,
        });
        if (out.length >= 4) break;
      }
      if (out.length > 0) return out;
    }
    return pickerOptions.slice(0, 4);
  }, [hubPreviews, tabBySlug, pickerOptions]);

  const hasViewStats = useMemo(
    () => hubPreviews?.some((p) => p.viewCount > 0) ?? false,
    [hubPreviews]
  );

  const pickerCopy: CategoryPickerPopoverCopy = useMemo(
    () => ({
      ariaLabel: t('categoryTabsAria'),
      popoverRegionAria: t('pickerRegionAria'),
      triggerLabel: t('pickerTriggerLabel'),
      allHubLabel: t('pickerAllHubLabel'),
      categoriesCountLabel: t('pickerCategoriesCount', {
        count: pickerOptions.length,
      }),
      searchPlaceholder: t('pickerSearchPlaceholder'),
      closeAria: t('pickerCloseAria'),
      mostViewedTitle: hasViewStats
        ? t('pickerMostViewedTitle')
        : t('pickerMostActiveTitle'),
      allHubBtn: t('pickerAllHubBtn'),
      emptySearch: t('pickerEmptySearch'),
      rankHint: hasViewStats
        ? t('pickerRankHintViews')
        : t('pickerRankHintActivity'),
      formatViewsShort: (viewsFormatted: string) =>
        t('pickerViewsShort', { views: viewsFormatted }),
      groupLabels: {
        tech: t('groupTech'),
        appliances: t('groupAppliances'),
        foodStays: t('groupFoodStays'),
        financeTelecom: t('groupFinanceTelecom'),
        healthEducation: t('groupHealthEducation'),
        realEstateLifestyle: t('groupRealEstateLifestyle'),
      },
    }),
    [t, pickerOptions.length, hasViewStats]
  );

  const filteredHubPreviews = useMemo(() => {
    if (!hubPreviews || hubPreviews.length === 0) return [];
    const normalized = normalizeCategorySearchText(hubQuery);
    if (!normalized) return hubPreviews;
    return hubPreviews.filter((preview) => {
      const tab = tabBySlug.get(preview.slug);
      const catHay = normalizeCategorySearchText(
        `${tab?.label ?? ''} ${preview.slug}`
      );
      if (catHay.includes(normalized)) return true;
      return preview.items.some((item) =>
        normalizeCategorySearchText(`${item.name} ${item.brand}`).includes(
          normalized
        )
      );
    });
  }, [hubPreviews, hubQuery, tabBySlug]);

  const activeCategoryTab = tabBySlug.get(activeCategory);
  const ActiveCategoryIcon = activeCategoryTab?.icon;

  const hubHeaderCompare = useMemo(() => {
    for (const preview of filteredHubPreviews) {
      const entries = buildHubPreviewCompareEntries(
        preview,
        resolvedItemSlugBySlug,
        3
      );
      if (entries.length >= 2) {
        const categoryLabel =
          tabBySlug.get(preview.slug)?.label ?? preview.slug;
        const label =
          entries.length >= 3
            ? t('compareTop3ShortBtn')
            : t('compareTop2ShortBtn');
        const ariaLabel = t('compareTopAria', {
          label,
          category: categoryLabel,
        });
        return {
          category: preview.slug,
          categoryLabel,
          entries,
          label,
          ariaLabel,
        };
      }
    }
    return null;
  }, [filteredHubPreviews, resolvedItemSlugBySlug, tabBySlug, t]);

  const detailCompareLabel =
    top3Compare.length >= 3 ? copy.compareTop3Btn : copy.compareTop2Btn;
  const detailCompareAria = t('compareTopAria', {
    label: detailCompareLabel,
    category: activeCategoryTab?.label ?? activeCategory,
  });

  const renderDualRatingBadges = (
    entry: Pick<
      RankedProductEntry,
      'userScore5' | 'authenticCount' | 'expertScore10'
    >
  ) => {
    const hasAuthenticUser = hasAuthenticLeaderboardUserRating(
      entry.userScore5,
      entry.authenticCount
    );
    const hasExpert = hasFinitePositiveScore(entry.expertScore10);
    return (
      <div
        className={`${styles.dualBadgeGrid} ${
          hasExpert ? '' : styles.dualBadgeGridSingle
        }`}
        data-testid="leaderboard-dual-badges"
      >
        {hasAuthenticUser ? (
          <div
            className={`${styles.dualBadgeTile} ${styles.dualBadgeUser}`}
            data-testid="dual-badge-user"
          >
            <span className={styles.dualBadgeLabel}>
              {t('dualBadgeUserLabel')}
            </span>
            <StarRating
              value={entry.userScore5}
              count={entry.authenticCount}
              size="sm"
              variant="single"
              tone="auto"
            />
          </div>
        ) : (
          <div
            className={`${styles.dualBadgeTile} ${styles.dualBadgeEmpty}`}
            data-testid="dual-badge-user-empty"
          >
            <span className={styles.dualBadgeLabel}>
              {t('dualBadgeUserLabel')}
            </span>
            <span className={styles.dualBadgeEmptyText}>
              {resolveLeaderboardUserEmptyCopy(
                entry.authenticCount,
                t('noAuthenticReviews'),
                t('unratedShort')
              )}
            </span>
          </div>
        )}
        {hasExpert && (
          <div
            className={`${styles.dualBadgeTile} ${styles.dualBadgeExpert}`}
            data-testid="dual-badge-expert"
          >
            <span className={styles.dualBadgeLabel} aria-hidden="true">
              {t('dualBadgeExpertLabel')}
            </span>
            <ExpertStarRating
              score10={entry.expertScore10}
              size="sm"
              variant="single"
              compactLabel
              className={styles.dualBadgeExpertInner}
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <div>
      <Suspense fallback={null}>
        <TabFromUrl
          hasHub={hasHub}
          onCategory={applyUrlCategory}
          onCriterion={applyUrlCriterion}
          onWeightQuery={applyUrlWeightQuery}
          onFilterQuery={applyUrlFilters}
        />
      </Suspense>

      {viewMode === 'hub' && hasHub ? (
        <div data-testid="leaderboard-hub-view">
          <Card className="mb-[16px] p-[12px] shadow-xs md:px-[16px] md:py-[14px]">
            <div className={styles.hubToolbar}>
              <CategoryPickerPopover
                options={pickerOptions}
                hotCategories={hotCategories}
                activeCategory={null}
                showHubToggle={hasHub}
                locale={locale}
                copy={pickerCopy}
                onSelectCategory={handleSelectCategory}
                onSelectHub={handleBackToHub}
                onPrefetchCategory={loadCategory}
              />
              <div className={styles.hubSearchWrap}>
                <BsSearch aria-hidden="true" className={styles.hubSearchIcon} />
                <Input
                  type="search"
                  value={hubQuery}
                  onChange={(e) => setHubQuery(e.target.value)}
                  placeholder={t('hubSearchPlaceholder')}
                  aria-label={t('hubSearchPlaceholder')}
                  className="min-h-[44px] pl-[36px] placeholder:text-fg-muted! sm:min-h-9"
                  data-testid="leaderboard-hub-search"
                />
              </div>
            </div>
          </Card>

          <div className={styles.hubHeader}>
            <div className={styles.hubHeaderText}>
              <h2 className="m-[0px]! mb-[4px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!">
                {t('hubSectionTitle')}
              </h2>
              <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                {t('hubSectionSubtitle')}
              </p>
            </div>
            {hubHeaderCompare && (
              <div className={styles.hubHeaderAction}>
                <Button variant="primary" size="sm" wrap asChild>
                  <Link
                    href={leaderboardCompareHref(
                      hubHeaderCompare.entries,
                      hubHeaderCompare.category,
                      'cat'
                    )}
                    aria-label={hubHeaderCompare.ariaLabel}
                    title={hubHeaderCompare.ariaLabel}
                    data-testid="leaderboard-hub-compare-top-cta"
                  >
                    <BsArrowLeftRight aria-hidden="true" />
                    <span>{hubHeaderCompare.label}</span>
                  </Link>
                </Button>
              </div>
            )}
          </div>

          {filteredHubPreviews.length > 0 ? (
            <div className={styles.hubGrid} data-testid="leaderboard-hub-grid">
              {filteredHubPreviews.map((preview, idx) => {
                const tab = tabBySlug.get(preview.slug);
                const CatIcon = tab?.icon ?? BsFolder2Open;
                const catLabel = tab?.label ?? preview.slug;
                return (
                  <article
                    key={preview.slug}
                    className={styles.hubCard}
                    data-testid={`hub-card-${preview.slug}`}
                  >
                    <div className={styles.hubCardHead}>
                      <h3 className={styles.hubCardTitle}>
                        <CatIcon aria-hidden="true" className="shrink-0" />
                        <span>{catLabel}</span>
                        <Badge variant="default" className="rate-tabular">
                          {t('hubItemCount', { count: preview.totalCount })}
                        </Badge>
                      </h3>
                      <span
                        className={`${
                          idx < 4
                            ? styles.hubCardRankMeta
                            : styles.hubCardRankMetaMuted
                        } rate-tabular`}
                      >
                        #{idx + 1}
                        {preview.viewCount > 0
                          ? ` · ${t('pickerViewsShort', {
                              views: formatCompactViewCount(
                                preview.viewCount,
                                locale
                              ),
                            })}`
                          : ''}
                      </span>
                    </div>

                    <div className={styles.hubList}>
                      {preview.items.map((item, itemIdx) => (
                        <div key={item.id} className={styles.hubRow}>
                          <span
                            className={`${styles.hubRank} ${
                              itemIdx === 0 ? styles.hubRankTop : ''
                            } rate-tabular`}
                          >
                            {itemIdx + 1}
                          </span>
                          <Link
                            href={item.productHref}
                            data-slot="link"
                            className={styles.hubThumbLink}
                            tabIndex={-1}
                            aria-hidden="true"
                          >
                            <ProductImage
                              loading="lazy"
                              decoding="async"
                              src={item.thumbnail}
                              alt=""
                              width={42}
                              height={42}
                              sizes="48px"
                              className="max-h-full max-w-full object-contain"
                              fallback={
                                <ImagePlaceholder
                                  category={preview.slug}
                                  size="fill"
                                />
                              }
                            />
                          </Link>
                          <div className={styles.hubItemMain}>
                            <IntentLink
                              href={item.productHref}
                              data-slot="link"
                              className={styles.hubItemLink}
                            >
                              <span className={styles.hubItemName}>
                                {item.name}
                              </span>
                            </IntentLink>
                            <div className={styles.hubItemMeta}>
                              {hasAuthenticLeaderboardUserRating(
                                item.userScore5,
                                item.authenticCount
                              ) ? (
                                <StarRating
                                  value={item.userScore5}
                                  count={item.authenticCount}
                                  size="sm"
                                  variant="single"
                                  tone="auto"
                                  emptyLabel={t('unratedShort')}
                                />
                              ) : !hasFinitePositiveScore(
                                  item.expertScore10
                                ) ? (
                                <span
                                  className={styles.hubNoReviews}
                                  data-testid="hub-no-authentic-reviews"
                                >
                                  {resolveLeaderboardUserEmptyCopy(
                                    item.authenticCount,
                                    t('noAuthenticReviews'),
                                    t('unratedShort')
                                  )}
                                </span>
                              ) : null}
                              {hasFinitePositiveScore(item.expertScore10) && (
                                <ExpertStarRating
                                  score10={item.expertScore10}
                                  size="sm"
                                  variant="single"
                                  compactLabel
                                />
                              )}
                            </div>
                          </div>
                          {item.priceText && (
                            <span
                              className={`${styles.hubPrice} rate-tabular whitespace-nowrap`}
                            >
                              {item.priceText}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>

                    <div className={styles.hubCardFoot}>
                      <span>{t('hubTrustNote')}</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => handleSelectCategory(preview.slug)}
                        onPointerEnter={() => loadCategory(preview.slug)}
                        onFocus={() => loadCategory(preview.slug)}
                        aria-label={t('hubViewFullAria', {
                          category: catLabel,
                        })}
                        data-testid={`hub-open-${preview.slug}`}
                      >
                        <span>{t('hubViewFullBtn')}</span>
                        <span aria-hidden="true">-&gt;</span>
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <Card className="p-[24px] text-center text-[13px] text-fg-secondary">
              {t('hubEmptyFilter')}
            </Card>
          )}
        </div>
      ) : (
        <div data-testid="leaderboard-detail-view">
          {hasHub && (
            <div className={styles.detailBackBar}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleBackToHub}
                data-testid="leaderboard-back-to-hub"
              >
                {t('backToHubBtn')}
              </Button>
              {activeCategoryTab && (
                <Badge variant="brand" className="rate-tabular">
                  {ActiveCategoryIcon && (
                    <ActiveCategoryIcon aria-hidden="true" />
                  )}
                  <span>
                    {activeCategoryTab.label} ·{' '}
                    {t('hubItemCount', {
                      count: categoryCounts.get(activeCategory) ?? 0,
                    })}
                  </span>
                </Badge>
              )}
            </div>
          )}

          {/* 1. Directory -> Searchable Category Picker & Criterion Control Panel */}
          <Card className="mb-[16px] p-[16px] shadow-xs md:p-[20px]">
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
              <CategoryPickerPopover
                options={pickerOptions}
                hotCategories={hotCategories}
                activeCategory={activeCategory}
                showHubToggle={hasHub}
                locale={locale}
                copy={pickerCopy}
                onSelectCategory={handleSelectCategory}
                onSelectHub={handleBackToHub}
                onPrefetchCategory={loadCategory}
              />

              <div className="flex flex-wrap items-center gap-[8px]">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleCopyLeaderboardMarkdown}
                  data-testid="copy-leaderboard-md-btn"
                >
                  {copiedLeaderboardMd
                    ? t('copiedLeaderboardMd')
                    : t('copyLeaderboardMdBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleDownloadLeaderboardCsv}
                  data-testid="download-leaderboard-csv-btn"
                >
                  {t('exportCsvBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleDownloadLeaderboardJson}
                  data-testid="download-leaderboard-json-btn"
                >
                  JSON
                </Button>
                {top3Compare.length >= 2 && (
                  <Button variant="primary" size="sm" wrap asChild>
                    <Link
                      href={leaderboardCompareHref(
                        top3Compare,
                        activeCategory,
                        'cat'
                      )}
                      aria-label={detailCompareAria}
                      data-testid="leaderboard-compare-top-cta"
                    >
                      <BsArrowLeftRight aria-hidden="true" />
                      <span>{detailCompareLabel}</span>
                    </Link>
                  </Button>
                )}
              </div>
            </div>

            {loadedRows[activeCategory] === undefined &&
              (categoryLoad[activeCategory] === 'error' ? (
                <div
                  className="mb-[16px] flex flex-wrap items-center gap-[8px]"
                  role="alert"
                  data-testid="leaderboard-category-error"
                >
                  <span className="text-[13px] text-fg-secondary">
                    {t('categoryLoadError')}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => loadCategory(activeCategory)}
                  >
                    {t('categoryRetry')}
                  </Button>
                </div>
              ) : (
                <p
                  className="mt-[0px]! mb-[16px]! text-[13px]! leading-[1.5]! text-fg-secondary!"
                  role="status"
                  data-testid="leaderboard-category-loading"
                >
                  {t('categoryLoading')}
                </p>
              ))}

            {/* 8-Mode JReviews Ranking Criterion Selector */}
            <div className="mb-[16px]">
              <div
                id="leaderboard-criterion-label"
                className="mb-[8px] text-[13px] font-semibold text-fg-secondary"
              >
                {copy.chooseCriterion}
              </div>
              <div
                className="flex flex-wrap gap-[8px]"
                role="group"
                aria-labelledby="leaderboard-criterion-label"
              >
                {criterionOptions.map((opt) => {
                  const isSelected = opt.key === activeCriterion;
                  return (
                    <Button
                      key={opt.key}
                      type="button"
                      variant={
                        isSelected && !hasActivePersonaWeights
                          ? 'primary'
                          : 'outline'
                      }
                      size="sm"
                      wrap
                      aria-pressed={isSelected && !hasActivePersonaWeights}
                      onClick={() => {
                        handleSelectCriterion(opt.key);
                      }}
                      className={
                        isSelected && !hasActivePersonaWeights
                          ? 'shadow-xs'
                          : undefined
                      }
                    >
                      {opt.icon}
                      <span>{opt.label}</span>
                    </Button>
                  );
                })}
              </div>
            </div>

            {/* 3. RTINGS-Style Category Use-Case Presets & Normalized Weight Sliders (#1864) */}
            {hasScoredCriteria && (
              <div className="mb-[16px] border-0 border-t-[1px] border-solid border-border-subtle pt-[16px]">
                <UseCaseWeightBar
                  categorySlug={activeCategory}
                  availableCriteria={scoredCategoryCriteria}
                  mode={weightMode}
                  weights={customWeights}
                  showSliders={showWeightSliders}
                  onToggleSliders={() => setShowWeightSliders((v) => !v)}
                  onSelectPreset={applyPersonaPreset}
                  onUpdateWeight={updateSingleWeight}
                  onReset={resetCustomWeights}
                  locale={locale}
                  variant="light"
                  groupLabelId="leaderboard-persona-label"
                  slidersPanelId="leaderboard-weight-sliders"
                  testIdPrefix="leaderboard-weights"
                  copy={{
                    groupLabel: copy.personaTitle,
                    customizeBtn: copy.customWeightsBtn,
                    customActiveBadge: copy.personaLabels.custom,
                    resetBtn: copy.resetWeightsBtn,
                    normalizedSummaryPrefix: copy.normalizedWeightsPrefix,
                    officialKeepNote: copy.officialScoreKeepNote,
                  }}
                />
              </div>
            )}

            {/* Search + Price Segment + Brand Filter Bar */}
            <div className="grid grid-cols-1 items-center gap-[8px] border-0 border-t-[1px] border-solid border-border-subtle pt-[16px] md:grid-cols-2 lg:grid-cols-12">
              <div
                className={
                  activeEntityFlags.isNonRetail
                    ? 'lg:col-span-9'
                    : 'md:col-span-2 lg:col-span-4'
                }
              >
                <div className="relative flex items-center">
                  <BsSearch
                    aria-hidden="true"
                    className="pointer-events-none absolute left-[12px] text-[14px] text-fg-muted"
                  />
                  <Input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={copy.searchPlaceholder}
                    className="min-h-[44px] pl-[36px] placeholder:text-fg-muted! sm:min-h-9"
                    aria-label={copy.searchPlaceholder}
                  />
                </div>
              </div>

              {!activeEntityFlags.isNonRetail && (
                <div className="lg:col-span-5">
                  <div
                    className="flex flex-wrap gap-[4px]"
                    role="group"
                    aria-label={copy.priceSegmentAria}
                  >
                    {(
                      [
                        { id: 'all', label: copy.priceAll },
                        { id: 'under15m', label: copy.priceUnder15 },
                        { id: '15to25m', label: copy.price15to25 },
                        { id: 'over25m', label: copy.priceOver25 },
                      ] as const
                    ).map((seg) => (
                      <Button
                        key={seg.id}
                        type="button"
                        variant={
                          priceSegment === seg.id ? 'primary' : 'outline'
                        }
                        size="sm"
                        aria-pressed={priceSegment === seg.id}
                        onClick={() => handleSelectPriceSegment(seg.id)}
                        data-testid={`leaderboard-segment-${seg.id}`}
                        className="whitespace-nowrap px-2.5"
                      >
                        {seg.label}
                      </Button>
                    ))}
                  </div>
                </div>
              )}

              <div className="lg:col-span-3">
                <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
                  <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                    <BsFunnel aria-hidden="true" />
                    <span>{t('brandFilterLabel')}</span>
                  </span>
                  <Select
                    size="sm"
                    value={selectedBrand}
                    onChange={(e) => handleSelectBrand(e.target.value)}
                    className="min-h-[44px] w-full min-w-0 border-0 bg-surface rounded-none py-[6px] focus:outline-none focus-visible:outline-none! sm:min-h-9"
                    aria-label={t('brandFilterAria')}
                    data-testid="leaderboard-brand-select"
                  >
                    <option value="all">{copy.allBrands}</option>
                    {availableBrands.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
            </div>

            {/* Interactive Same-Category 1v1 Matchup Picker (Issue #67) */}
            {rankedEntries.length >= 2 &&
              effectiveVersusA &&
              effectiveVersusB && (
                <div className="mt-[16px] border-0 border-t-[1px] border-solid border-border-subtle pt-[16px]">
                  <div className="grid grid-cols-1 items-center gap-[8px] md:grid-cols-12">
                    <div className="md:col-span-12 lg:col-span-4">
                      <div className="flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary">
                        <BsLightningCharge
                          aria-hidden="true"
                          className="shrink-0"
                        />
                        <span>{t('quick1v1PickerLabel')}</span>
                      </div>
                    </div>
                    <div className="md:col-span-5 lg:col-span-3">
                      <Select
                        size="sm"
                        className="min-h-[44px] py-[6px] sm:min-h-9"
                        value={effectiveVersusA}
                        onChange={(e) => setVersusSlugA(e.target.value)}
                        aria-label={t('selectDeviceAAria')}
                      >
                        {rankedEntries
                          .map((entry, idx) => ({ entry, idx }))
                          .filter(({ entry }) =>
                            rankedEntries.some((other) =>
                              isValidLeaderboardVersusPair(
                                entry.product.slug,
                                other.product.slug,
                                resolvedItemSlugBySlug
                              )
                            )
                          )
                          .map(({ entry, idx }) => (
                            <option
                              key={entry.product.slug}
                              value={entry.product.slug}
                            >
                              #{idx + 1} {entry.product.name} (
                              {formatRatingValue(
                                entry.activeScore5,
                                locale,
                                scoreDigits
                              )}
                              ★)
                            </option>
                          ))}
                      </Select>
                    </div>
                    <div className="md:col-span-5 lg:col-span-3">
                      <Select
                        size="sm"
                        className="min-h-[44px] py-[6px] sm:min-h-9"
                        value={effectiveVersusB}
                        onChange={(e) => setVersusSlugB(e.target.value)}
                        aria-label={t('selectDeviceBAria')}
                      >
                        {rankedEntries
                          .filter((e) =>
                            isValidLeaderboardVersusPair(
                              e.product.slug,
                              effectiveVersusA,
                              resolvedItemSlugBySlug
                            )
                          )
                          .map((entry) => {
                            const rankIdx = rankedEntries.findIndex(
                              (r) => r.product.slug === entry.product.slug
                            );
                            return (
                              <option
                                key={entry.product.slug}
                                value={entry.product.slug}
                              >
                                #{rankIdx + 1} {entry.product.name} (
                                {formatRatingValue(
                                  entry.activeScore5,
                                  locale,
                                  scoreDigits
                                )}
                                ★)
                              </option>
                            );
                          })}
                      </Select>
                    </div>
                    <div className="md:col-span-2 lg:col-span-2">
                      {effectiveVersusA &&
                        effectiveVersusB &&
                        isValidLeaderboardVersusPair(
                          effectiveVersusA,
                          effectiveVersusB,
                          resolvedItemSlugBySlug
                        ) && (
                          <Button
                            variant="primary"
                            size="sm"
                            wrap
                            asChild
                            className="w-full"
                          >
                            <Link
                              href={versusHref(
                                effectiveVersusA,
                                effectiveVersusB,
                                resolvedItemSlugBySlug
                              )}
                              data-testid="leaderboard-1v1-go-btn"
                            >
                              <BsArrowLeftRight aria-hidden="true" />
                              {t('go1v1BattleBtn')}
                            </Link>
                          </Button>
                        )}
                    </div>
                  </div>
                </div>
              )}
          </Card>

          {/* 2. Top 3 Podium (.rate-scoreboard-dark) */}
          {rankedEntries.length > 0 && (
            <Card className="rate-scoreboard-dark mb-[24px] p-[16px] md:p-[24px] lg:p-[48px]">
              <div className="mb-[24px] flex flex-wrap items-center justify-between gap-[8px]">
                <div className="flex items-center gap-[8px]">
                  <BsTrophyFill
                    aria-hidden="true"
                    className="shrink-0 text-[24px] text-ink-warning"
                  />
                  <h2 className="m-[0px]! text-[20px]! leading-[1.35]! font-bold! text-fg-primary!">
                    {copy.podiumTitle}
                  </h2>
                </div>
                <Badge
                  variant="warning"
                  className="max-w-full font-bold whitespace-normal"
                >
                  {activeScoreLabel}
                </Badge>
              </div>

              <div className="grid grid-cols-1 items-stretch gap-[24px] md:grid-cols-2 lg:grid-cols-3">
                {rankedEntries.slice(0, 3).map((entry, idx) => {
                  const rankBadgeStyle =
                    idx === 0
                      ? {
                          background:
                            'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                          color: '#0f172a',
                        }
                      : idx === 1
                        ? {
                            background:
                              'linear-gradient(135deg, #e2e8f0 0%, #94a3b8 100%)',
                            color: '#0f172a',
                          }
                        : {
                            background:
                              'linear-gradient(135deg, #c2410c 0%, #9a3412 100%)',
                            color: '#ffffff',
                          };
                  const rankLabel =
                    idx === 0
                      ? copy.rank1Label
                      : idx === 1
                        ? copy.rank2Label
                        : copy.rank3Label;
                  const keySpecs = (entry.product.key_specs || {}) as KeySpecs;
                  const podiumPriceDisplay =
                    resolveLeaderboardEntryPriceDisplay(entry, locale);
                  const radarSignal = getRadarSignal(
                    radarIndex,
                    entry.product.slug
                  );

                  return (
                    <div key={entry.product.id}>
                      <Card
                        data-testid={`leaderboard-podium-rank-${idx + 1}`}
                        data-rank={idx + 1}
                        className={
                          idx === 0
                            ? `is-rank-1 ${styles.podiumCard} ${styles.podiumRank1} flex h-full flex-col justify-between p-[16px] md:p-[24px]`
                            : `${styles.podiumCard} flex h-full flex-col justify-between border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]! p-[16px] md:p-[24px]`
                        }
                      >
                        <div>
                          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
                            <Badge
                              variant="default"
                              className="rate-tabular max-w-full border-0 font-bold whitespace-normal"
                              style={rankBadgeStyle}
                            >
                              <BsTrophy aria-hidden="true" />
                              {rankLabel}
                            </Badge>
                            {!podiumPriceDisplay.isNonRetail && (
                              <RadarBadge
                                signal={radarSignal}
                                minSpreadPct={Infinity}
                              />
                            )}
                          </div>

                          <div className="mb-[12px] flex items-center gap-[12px]">
                            <Link
                              href={entry.productHref}
                              data-slot="link"
                              className="flex h-[72px] w-[72px] shrink-0 items-center justify-center rounded-[10px] bg-surface p-[8px]"
                              tabIndex={-1}
                              aria-hidden="true"
                            >
                              <ProductImage
                                loading="lazy"
                                decoding="async"
                                src={entry.thumbnail}
                                alt=""
                                className="max-h-full max-w-full object-contain"
                                fallback={
                                  <ImagePlaceholder
                                    category={entry.categorySlug}
                                    size="fill"
                                  />
                                }
                              />
                            </Link>
                            <div className="min-w-0">
                              <div className="text-[13px] font-semibold text-fg-secondary uppercase">
                                {formatPlaceBrandLabel(
                                  entry.product.brand,
                                  hookLocale
                                )}
                              </div>
                              <h3 className="m-[0px]! mb-[4px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
                                <Link
                                  href={entry.productHref}
                                  data-slot="link"
                                  className="rate-tap-link text-fg-primary! no-underline"
                                >
                                  {entry.product.name}
                                </Link>
                              </h3>
                            </div>
                          </div>

                          <div className={styles.podiumScores}>
                            {hasActivePersonaWeights && (
                              <div className={styles.podiumScoreRow}>
                                <span
                                  className="text-[0.8125rem] font-semibold text-ink-warning"
                                  data-testid="leaderboard-podium-custom-label"
                                >
                                  {copy.yourCustomScoreLabel}:
                                </span>
                                <StarRating
                                  value={entry.activeScore5}
                                  digits={scoreDigits}
                                  size="sm"
                                  emptyLabel={t('unratedShort')}
                                />
                              </div>
                            )}
                            {hasActivePersonaWeights && (
                              <span
                                className="text-[0.8125rem] font-semibold text-fg-secondary"
                                data-testid="leaderboard-podium-official-label"
                              >
                                {copy.officialRateScoreLabel}:
                              </span>
                            )}
                            {renderDualRatingBadges(entry)}
                          </div>

                          {/* Mini Category-Driven Criteria Bars */}
                          {hasShownCriteria && (
                            <div className={styles.podiumCriteria}>
                              <div className={styles.podiumCriteriaTitle}>
                                {t('criteriaSourceExpert')}
                              </div>
                              <div className={styles.podiumCriteriaList}>
                                {activeCategoryCriteria
                                  .filter((criterion) =>
                                    shownCriteria.includes(criterion.key)
                                  )
                                  .map((criterion) => {
                                    const val =
                                      entry.categoryCriteria[criterion.key] ??
                                      null;
                                    const pct =
                                      sanitizeLeaderboardBarPercentage(val);
                                    const label = getRatingCriterionLabel(
                                      criterion,
                                      locale
                                    );
                                    const toneClass =
                                      resolveCriteriaToneClass(val);
                                    return (
                                      <div
                                        key={criterion.key}
                                        className={`${styles.podiumCriteriaRow} ${toneClass}`}
                                      >
                                        <div
                                          className={styles.podiumCriteriaHead}
                                        >
                                          <span
                                            className={
                                              styles.podiumCriteriaLabel
                                            }
                                            title={label}
                                          >
                                            {label}
                                          </span>
                                          <StarRating
                                            value={val}
                                            digits={2}
                                            size="sm"
                                            variant="single"
                                            emptyLabel={t('criterionNoData')}
                                          />
                                        </div>
                                        {val != null && (
                                          <div
                                            className={styles.podiumBarTrack}
                                          >
                                            <div
                                              className={styles.podiumBarFill}
                                              style={{ width: `${pct}%` }}
                                            />
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                              </div>
                            </div>
                          )}

                          <div className="mb-[16px] flex flex-wrap gap-[4px]">
                            {keySpecs.chip && (
                              <Badge
                                variant="secondary"
                                className="max-w-full whitespace-normal"
                              >
                                <SpecText
                                  text={keySpecs.chip}
                                  locale={locale}
                                />
                              </Badge>
                            )}
                            {keySpecs.ram && (
                              <Badge
                                variant="secondary"
                                className="rate-tabular max-w-full whitespace-normal"
                              >
                                {keySpecs.ram}
                                {keySpecs.storage
                                  ? ` / ${keySpecs.storage}`
                                  : ''}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div
                          className={`${styles.podiumFoot} ${
                            podiumPriceDisplay.priceText
                              ? styles.podiumFootBetween
                              : styles.podiumFootEnd
                          }`}
                        >
                          {podiumPriceDisplay.priceText && (
                            <span
                              className="rate-tabular text-[13px] text-fg-secondary"
                              data-testid="leaderboard-podium-price"
                            >
                              {podiumPriceDisplay.priceText}
                            </span>
                          )}
                          <Button variant="warning" size="sm" wrap asChild>
                            <Link
                              href={entry.productHref}
                              aria-label={t('viewAuditDetailAria', {
                                name: entry.product.name,
                              })}
                            >
                              {copy.viewAuditDetailBtn}
                            </Link>
                          </Button>
                        </div>
                      </Card>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {/* 2.5. Top 1v1 Head-to-Head Battles among Current Leaderboard */}
          {showdownPairs.length > 0 && top3Compare.length >= 2 && (
            <Card className="mb-[24px] p-[16px] shadow-xs md:p-[24px]">
              <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
                <div>
                  <div className="rate-eyebrow mb-[4px]">
                    {t('showdownsEyebrow')}
                  </div>
                  <h3 className="m-[0px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
                    {t('showdownsHeading')}
                  </h3>
                </div>
                <Button variant="outline" size="sm" wrap asChild>
                  <Link
                    href={leaderboardCompareHref(
                      top3Compare.slice(0, 2),
                      activeCategory,
                      'category'
                    )}
                  >
                    {t('openCompareMatrixBtn')}
                  </Link>
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3">
                {showdownPairs.map(({ iA, iB, a, b, vHref }) => {
                  const deltaBadge = formatLeaderboardShowdownDelta(
                    a.activeScore5,
                    b.activeScore5,
                    scoreDigits,
                    locale
                  );
                  return (
                    <div key={vHref}>
                      <Card
                        tone="elevated"
                        className="flex h-full flex-col justify-between p-[16px]"
                      >
                        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[4px]">
                          <Badge variant="default" className="rate-tabular">
                            #{iA + 1} vs #{iB + 1}
                          </Badge>
                          {deltaBadge && (
                            <Badge variant="danger" className="rate-tabular">
                              {deltaBadge}
                            </Badge>
                          )}
                        </div>

                        <div className="my-[8px] flex items-center justify-between gap-[8px]">
                          <div className="min-w-0 overflow-hidden">
                            <div className="truncate rate-wrap-phone text-[13px] font-bold text-fg-primary">
                              {a.product.name}
                            </div>
                            <StarRating
                              value={a.activeScore5}
                              digits={scoreDigits}
                              size="sm"
                              emptyLabel={t('unratedShort')}
                            />
                          </div>
                          <Badge variant="secondary" className="shrink-0">
                            VS
                          </Badge>
                          <div className="min-w-0 overflow-hidden text-right">
                            <div className="truncate rate-wrap-phone text-[13px] font-bold text-fg-primary">
                              {b.product.name}
                            </div>
                            <StarRating
                              value={b.activeScore5}
                              digits={scoreDigits}
                              size="sm"
                              emptyLabel={t('unratedShort')}
                            />
                          </div>
                        </div>

                        <div className="mt-[8px] border-0 border-t-[1px] border-solid border-border-subtle pt-[8px] text-right">
                          <Button
                            variant="outline"
                            size="sm"
                            wrap
                            asChild
                            className="w-full"
                          >
                            <IntentLink
                              href={vHref}
                              aria-label={t('view1v1DeepAria', {
                                a: a.product.name,
                                b: b.product.name,
                              })}
                            >
                              <BsArrowLeftRight aria-hidden="true" />
                              {t('view1v1DeepBtn')}
                            </IntentLink>
                          </Button>
                        </div>
                      </Card>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {/* 3. Full Ranked Leaderboard List (#1 .. #N) */}
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <h3 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
              <BsAwardFill
                aria-hidden="true"
                className="shrink-0 text-ink-danger"
              />
              <span>
                {copy.fullTableTitle} ({rankedEntries.length})
              </span>
            </h3>
          </div>

          <div className="flex flex-col gap-[16px]">
            {rankedEntries.map((entry, idx) => {
              const rank = idx + 1;
              const keySpecs = (entry.product.key_specs || {}) as KeySpecs;
              const rowPriceDisplay = resolveLeaderboardEntryPriceDisplay(
                entry,
                locale
              );
              const entryCurrency = rowPriceDisplay.currency;
              const rowRadarSignal = getRadarSignal(
                radarIndex,
                entry.product.slug
              );

              return (
                <Card
                  key={entry.product.id}
                  className="p-[16px] shadow-xs md:p-[24px]"
                >
                  <div className="grid grid-cols-1 items-center gap-[16px] md:grid-cols-12">
                    {/* Rank + Image + Product Identity */}
                    <div className="md:col-span-12 lg:col-span-5">
                      <div className="flex items-center gap-[16px]">
                        <div
                          className={`rate-tabular flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[50%] font-bold ${
                            rank === 1
                              ? 'border-[1px] border-solid border-status-warn-fg/40 bg-status-warn-bg text-[18px] text-status-warn-fg'
                              : rank <= 3
                                ? 'bg-fg-primary text-[18px] text-canvas'
                                : 'border-[1px] border-solid border-border-subtle bg-elevated text-[14px] text-fg-secondary'
                          }`}
                        >
                          #{rank}
                        </div>

                        <Link
                          href={entry.productHref}
                          data-slot="link"
                          className="flex h-[72px] w-[72px] shrink-0 items-center justify-center rounded-[10px] bg-elevated p-[8px]"
                          tabIndex={-1}
                          aria-hidden="true"
                        >
                          <ProductImage
                            loading="lazy"
                            decoding="async"
                            src={entry.thumbnail}
                            alt=""
                            className="max-h-full max-w-full object-contain"
                            fallback={
                              <ImagePlaceholder
                                category={entry.categorySlug}
                                size="fill"
                              />
                            }
                          />
                        </Link>

                        <div className="min-w-0 flex-1">
                          <div className="mb-[4px] flex flex-wrap items-center gap-[4px]">
                            <Badge
                              variant="default"
                              className="max-w-full whitespace-normal"
                            >
                              {formatPlaceBrandLabel(
                                entry.product.brand,
                                hookLocale
                              )}
                            </Badge>
                            {entry.ignoredCount > 0 && (
                              <Badge
                                variant="secondary"
                                className="max-w-full whitespace-normal"
                              >
                                <BsShieldCheck aria-hidden="true" />
                                {t('blockedSpamCount', {
                                  count: entry.ignoredCount,
                                })}
                              </Badge>
                            )}
                            {!rowPriceDisplay.isNonRetail && (
                              <RadarBadge
                                signal={rowRadarSignal}
                                minSpreadPct={Infinity}
                              />
                            )}
                          </div>

                          <h4 className="m-[0px]! mb-[4px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
                            <Link
                              href={entry.productHref}
                              data-slot="link"
                              className="rate-tap-link text-fg-primary! no-underline"
                            >
                              {entry.product.name}
                            </Link>
                          </h4>

                          <div className="flex flex-wrap gap-[4px]">
                            {keySpecs.chip && (
                              <span
                                className="rate-spec-pill max-w-[260px] truncate"
                                title={keySpecs.chip}
                              >
                                <SpecText
                                  text={keySpecs.chip}
                                  locale={locale}
                                />
                              </span>
                            )}
                            {keySpecs.ram && (
                              <span className="rate-spec-pill rate-tabular">
                                {keySpecs.ram}
                                {keySpecs.storage ? `/${keySpecs.storage}` : ''}
                              </span>
                            )}
                            {keySpecs.battery && (
                              <span
                                className="rate-spec-pill rate-tabular max-w-[260px] truncate"
                                title={keySpecs.battery}
                              >
                                <SpecText
                                  text={keySpecs.battery}
                                  locale={locale}
                                />
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* 5-Criteria JReviews Breakdown */}
                    <div className="md:col-span-7 lg:col-span-4">
                      <div>
                        <div className={styles.rowDualWrap}>
                          {hasActivePersonaWeights && (
                            <span
                              className="text-[13px] font-semibold text-fg-secondary"
                              data-testid="leaderboard-row-official-label"
                            >
                              {copy.officialRateScoreLabel}:
                            </span>
                          )}
                          {renderDualRatingBadges(entry)}
                        </div>
                        {shownCriteria.length > 0 && (
                          <div className={styles.rowCriteriaGrid}>
                            {activeCategoryCriteria
                              .filter((criterion) =>
                                shownCriteria.includes(criterion.key)
                              )
                              .map((criterion) => {
                                const val =
                                  entry.categoryCriteria[criterion.key] ?? null;
                                const label = getRatingCriterionLabel(
                                  criterion,
                                  locale
                                );
                                const isActiveCrit =
                                  activeCriterion === criterion.key;
                                const toneClass = resolveCriteriaToneClass(val);
                                return (
                                  <div
                                    key={criterion.key}
                                    className={`${styles.rowCriteriaItem} ${toneClass}`}
                                  >
                                    <span
                                      className={`${styles.podiumCriteriaLabel} ${
                                        isActiveCrit
                                          ? 'font-semibold text-ink-danger'
                                          : 'text-fg-secondary'
                                      }`}
                                      title={label}
                                    >
                                      {label}
                                    </span>
                                    <StarRating
                                      value={val}
                                      digits={2}
                                      size="sm"
                                      variant="single"
                                      emptyLabel={t('criterionNoData')}
                                    />
                                  </div>
                                );
                              })}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Active Criterion Score + Reference Price + Quick Actions */}
                    <div className="md:col-span-5 md:text-right lg:col-span-3">
                      <div className="flex flex-wrap items-center justify-between gap-[8px] md:flex-col md:items-end">
                        <div>
                          <div className="text-[13px] text-fg-secondary">
                            {hasActivePersonaWeights
                              ? `${copy.yourCustomScoreLabel} (${activeScoreLabel})`
                              : activeScoreLabel}
                          </div>
                          <StarRating
                            value={entry.activeScore5}
                            digits={scoreDigits}
                            emptyLabel={t('unratedShort')}
                          />
                          {(rowPriceDisplay.priceText ||
                            rowPriceDisplay.showStoresTracked) && (
                            <div
                              className="rate-tabular text-[13px] text-fg-secondary"
                              data-testid="leaderboard-row-price-footer"
                            >
                              {rowPriceDisplay.priceText}
                              {rowPriceDisplay.showStoresTracked
                                ? `${rowPriceDisplay.priceText ? ' ' : ''}(${rowPriceDisplay.merchantCount} ${copy.storesTrackedSuffix})`
                                : ''}
                            </div>
                          )}
                        </div>

                        <div className="mt-[4px] flex flex-wrap gap-[4px] md:justify-end">
                          <CompareQuickToggle
                            includeWatchlist={!rowPriceDisplay.isOrganization}
                            item={{
                              slug: entry.product.slug,
                              name: entry.product.name,
                              brand: entry.product.brand,
                              categoryPath: entry.categoryPath,
                              thumbnail: entry.thumbnail,
                              min_price: rowPriceDisplay.safePrice,
                              currency: entryCurrency,
                            }}
                          />
                          <Button variant="primary" size="sm" wrap asChild>
                            <Link
                              href={entry.productHref}
                              aria-label={t('viewAuditDetailAria', {
                                name: entry.product.name,
                              })}
                            >
                              {copy.viewAuditDetailBtn}
                            </Link>
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
