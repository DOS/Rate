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
import type { IconType } from 'react-icons';
import { Link } from '@/lib/navigation';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import ContentText from '@/components/elementary/ContentText';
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

export function resolveLeaderboardVersusSideSlug(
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

export function isValidLeaderboardVersusPair(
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
        typeof product.variant_key === 'string' &&
        product.variant_key.trim() &&
        (Number(product.variant_count) > 1 ||
          Boolean(product.default_variant_id && product.id))
      ) {
        const pinned = `${canonical}@${product.variant_key.trim().toLowerCase()}`;
        token = LEADERBOARD_COMPARE_PIN_RE.test(pinned)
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
  readonly initialWeightMode?: ActiveWeightMode;
  readonly initialCustomWeights?: CategoryCriterionWeights;
  readonly initialShowWeightSliders?: boolean;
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
 * Reports the URL's ?cat= and ?criterion=. useSearchParams makes only this
 * empty component client-rendered (inside its Suspense boundary), so the
 * leaderboard itself stays in the cached server HTML.
 */
function TabFromUrl({
  onCategory,
  onCriterion,
  onWeightQuery,
}: {
  readonly onCategory: (cat: CanonicalCategorySlug) => void;
  readonly onCriterion: (crit: CategoryLeaderboardCriterionKey) => void;
  readonly onWeightQuery: (
    cat: CanonicalCategorySlug,
    rawPreset: string | null,
    rawWeights: string | null
  ) => void;
}) {
  const searchParams = useSearchParams();
  // Normalized first, so the effects fire only when the effective tab
  // changes: a criterion click that writes ?cat=smartphones onto a plain
  // URL must not count as a category change (and reset the brand).
  const cat = normalizeLeaderboardCategory(searchParams.get('cat'));
  const crit = normalizeLeaderboardCriterion(searchParams.get('criterion'));
  const rawPreset = searchParams.get('preset');
  const rawWeights = searchParams.get('weights');
  useEffect(() => onCategory(cat), [cat, onCategory]);
  useEffect(() => onCriterion(crit), [crit, onCriterion]);
  useEffect(
    () => onWeightQuery(cat, rawPreset, rawWeights),
    [cat, rawPreset, rawWeights, onWeightQuery]
  );
  return null;
}

type CategoryRows = Partial<
  Record<CanonicalCategorySlug, readonly ItemCatalogRow[]>
>;

function groupRowsByCategory(rows: readonly ItemCatalogRow[]): CategoryRows {
  const out: Record<string, ItemCatalogRow[]> = {};
  for (const row of rows) {
    const cat = getMasterProductCategorySlug(row);
    (out[cat] ??= []).push(row);
  }
  return out as CategoryRows;
}

export default function LeaderboardExplorer({
  products: initialProducts,
  categoryCounts: categoryCountsProp,
  dealRadar,
  locale: localeProp,
  filteredReviewCounts: initialFilteredCounts,
  itemSlugBySlug,
  initialCategory = 'smartphones',
  initialWeightMode = 'default',
  initialCustomWeights,
  initialShowWeightSliders = false,
}: LeaderboardExplorerProps) {
  const t = useTranslations('leaderboard');
  const hookLocale = useLocale();
  const locale = localeProp || hookLocale;

  const radarIndex = useDealRadarIndex(dealRadar);
  const categoryTabs = useMemo(() => buildCategoryTabs(t), [t]);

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
  const inFlightRef = useRef(new Set<CanonicalCategorySlug>());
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
      if (rowsRef.current[cat] !== undefined || inFlightRef.current.has(cat)) {
        return;
      }
      if ((categoryCountsProp?.[cat] ?? 1) === 0) {
        setLoadedRows((rows) => ({ ...rows, [cat]: [] }));
        return;
      }
      inFlightRef.current.add(cat);
      setCategoryLoad((s) => ({ ...s, [cat]: 'loading' }));
      fetch(
        `/api/leaderboard-rows?category=${encodeURIComponent(cat)}&locale=${encodeURIComponent(locale)}`
      )
        .then((res) => {
          if (!res.ok) throw new Error(`leaderboard rows ${res.status}`);
          return res.json() as Promise<{
            rows?: ItemCatalogRow[];
            filteredReviewCounts?: FilteredReviewCountsByMaster;
          }>;
        })
        .then((payload) => {
          setLoadedRows((rows) => ({
            ...rows,
            [cat]: Array.isArray(payload.rows) ? payload.rows : [],
          }));
          if (payload.filteredReviewCounts) {
            setLoadedCounts((counts) => ({
              ...counts,
              ...payload.filteredReviewCounts,
            }));
          }
          setCategoryLoad((s) => {
            const { [cat]: _done, ...rest } = s;
            return rest;
          });
        })
        .catch(() => setCategoryLoad((s) => ({ ...s, [cat]: 'error' })))
        .finally(() => inFlightRef.current.delete(cat));
    },
    [categoryCountsProp, locale]
  );
  useEffect(() => {
    loadCategory(activeCategory);
  }, [activeCategory, loadCategory]);

  const [priceSegment, setPriceSegment] =
    useState<LeaderboardPriceSegment>('all');
  const activeEntityFlags = resolveLeaderboardEntityFlags(activeCategory);
  const [selectedBrand, setSelectedBrand] = useState<string>('all');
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

  // Keeps the tab and active non-default preset/weights in the URL without a
  // server round trip; Next syncs its router with the native history API.
  const replaceTabUrl = useCallback(
    (
      cat: CanonicalCategorySlug,
      crit: CategoryLeaderboardCriterionKey,
      nextMode: ActiveWeightMode,
      nextWeights: CategoryCriterionWeights,
      available: readonly RatingCriterionKey[]
    ) => {
      if (typeof window === 'undefined') return;
      const baseQuery = `?cat=${cat}&criterion=${crit}`;
      const mergedQuery =
        available.length > 0
          ? mergeUseCaseQueryIntoSearch(
              baseQuery,
              cat,
              nextMode,
              nextWeights,
              available
            )
          : baseQuery;
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${mergedQuery}`
      );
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
      scoredCategoryCriteria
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
      scoredCategoryCriteria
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

  const availableBrands = useMemo(() => {
    const brands = new Set<string>();
    for (const p of categoryProducts) {
      if (p.brand) brands.add(p.brand);
    }
    return Array.from(brands).sort();
  }, [categoryProducts]);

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
      .filter((entry) => {
        if (activeCriterion === 'expert' && entry.expertScore10 == null) {
          return false;
        }
        if (activeCriterion === 'user' && entry.userScore5 <= 0) {
          return false;
        }
        // The overall view keeps a product with an expert score but no
        // rating yet, after every rated one (D3).
        if (activeCriterion === 'combined' && !hasActivePersonaWeights) {
          return entry.combinedScore5 > 0;
        }
        return entry.activeScore5 > 0;
      });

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
      `### 🏆 Rate.vn JReviews Leaderboard (${activeCategory.toUpperCase()} - ${activeScoreLabel})`,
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
      source: 'Rate.vn JReviews Leaderboard',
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
    setActiveCategory(cat);
    setActiveCriterion(crit);
    setSelectedBrand('all');
    if (resolveLeaderboardEntityFlags(cat).isNonRetail) {
      setPriceSegment('all');
    }
    setWeightMode('default');
    setCustomWeights(nextDefaults);
    replaceTabUrl(cat, crit, 'default', nextDefaults, []);
  };

  const handleSelectCriterion = (crit: CategoryLeaderboardCriterionKey) => {
    const nextDefaults = defaultCategoryWeights(activeCategory);
    setActiveCriterion(crit);
    setWeightMode('default');
    setCustomWeights(nextDefaults);
    replaceTabUrl(activeCategory, crit, 'default', nextDefaults, []);
  };

  // The page is cached with the default tab; TabFromUrl applies the URL's
  // ?cat=, ?criterion=, ?preset=, and ?weights= on load and on every later
  // navigation, including a same-route link to plain /leaderboard (DOS/Rate#508).
  const applyUrlCategory = useCallback((cat: CanonicalCategorySlug) => {
    setActiveCategory(cat);
    setSelectedBrand('all');
    if (resolveLeaderboardEntityFlags(cat).isNonRetail) {
      setPriceSegment('all');
    }
  }, []);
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
      scoredCategoryCriteria
    );
  }, [
    activeCategory,
    activeCriterion,
    scoredCriteria,
    weightMode,
    customWeights,
    scoredCategoryCriteria,
    replaceTabUrl,
  ]);
  useEffect(() => {
    if (!hasScoredCriteria) {
      if (weightMode !== 'default' || showWeightSliders) {
        const defaults = defaultCategoryWeights(activeCategory);
        setWeightMode('default');
        setShowWeightSliders(false);
        setCustomWeights(defaults);
        replaceTabUrl(activeCategory, activeCriterion, 'default', defaults, []);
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
        scoredCategoryCriteria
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
    replaceTabUrl,
  ]);

  const criterionOptionIcon = (key: RatingCriterionKey): React.ReactNode => {
    switch (key) {
      case 'display':
      case 'color':
      case 'brightness':
        return <BsDisplay aria-hidden="true" className="text-danger" />;
      case 'performance':
      case 'response_time':
      case 'gaming':
      case 'speed':
      case 'thermals':
        return <BsCpu aria-hidden="true" className="text-danger" />;
      case 'camera':
      case 'video':
        return <BsCameraFill aria-hidden="true" className="text-danger" />;
      case 'battery':
      case 'energy_efficiency':
        return (
          <BsBatteryCharging aria-hidden="true" className="text-success" />
        );
      case 'value':
      case 'price':
      case 'interest_rate':
      case 'rewards':
      case 'financial_transparency':
      case 'filter_cost':
        return <BsGem aria-hidden="true" className="text-info" />;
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
        return <BsShieldCheck aria-hidden="true" className="text-primary" />;
      default:
        return <BsAwardFill aria-hidden="true" className="text-warning" />;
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
      icon: <BsTrophyFill aria-hidden="true" className="text-warning" />,
    },
    {
      key: 'user',
      label: copy.critLabels.user,
      icon: <BsStarFill aria-hidden="true" className="text-warning" />,
    },
    {
      key: 'expert',
      label: copy.critLabels.expert,
      icon: <BsShieldCheck aria-hidden="true" className="text-primary" />,
    },
    ...activeCategoryCriteria
      .filter((criterion) => scoredCriteria.includes(criterion.key))
      .map((criterion) => ({
        key: criterion.key,
        label: getRatingCriterionLabel(criterion, locale),
        icon: criterionOptionIcon(criterion.key),
      })),
  ];

  return (
    <div>
      <Suspense fallback={null}>
        <TabFromUrl
          onCategory={applyUrlCategory}
          onCriterion={applyUrlCriterion}
          onWeightQuery={applyUrlWeightQuery}
        />
      </Suspense>
      {/* 1. Directory -> 5-Category Hierarchy & Criterion Control Panel */}
      <Card className="mb-4 p-3 p-md-4 shadow-sm">
        <div className="d-flex justify-content-between align-items-center border-bottom mb-3 flex-wrap gap-2 pb-3">
          <div className="d-flex align-items-center flex-wrap gap-2">
            <Badge variant="default" className="text-wrap mw-100">
              <BsFolder2Open aria-hidden="true" />
              {copy.dirLabel}
            </Badge>
            <span className="small text-muted fw-semibold">
              {copy.chooseCategory}
            </span>
          </div>

          <div className="d-flex align-items-center flex-wrap gap-2">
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
                >
                  <BsArrowLeftRight aria-hidden="true" />
                  <span>{copy.compareTop3Btn}</span>
                </Link>
              </Button>
            )}
          </div>
        </div>

        {/* 5-Category Switcher Pills: single-select buttons, not tabs (no
            panels); the pressed one is exposed, not only its colour
            (DOS/Rate#1067). */}
        <div
          className="d-flex mb-4 flex-wrap gap-2"
          role="group"
          aria-label={t('categoryTabsAria')}
        >
          {categoryTabs
            .filter((tab) =>
              isCategoryVisibleInDirectory(
                tab.slug,
                categoryCounts.get(tab.slug) ?? 0,
                activeCategory
              )
            )
            .map((tab) => {
              const isSelected = tab.slug === activeCategory;
              const count = categoryCounts.get(tab.slug) ?? 0;
              return (
                <Button
                  key={tab.slug}
                  type="button"
                  variant={isSelected ? 'primary' : 'outline'}
                  size="sm"
                  wrap
                  aria-pressed={isSelected}
                  onClick={() => handleSelectCategory(tab.slug)}
                  onPointerEnter={() => loadCategory(tab.slug)}
                  onFocus={() => loadCategory(tab.slug)}
                  className={isSelected ? 'shadow-sm' : undefined}
                >
                  <tab.icon aria-hidden="true" />
                  <span>{tab.label}</span>
                  <Badge
                    variant={isSelected ? 'brand' : 'default'}
                    className="rate-tabular px-2 py-0"
                    style={
                      isSelected
                        ? { backgroundColor: 'var(--rate-bg-surface)' }
                        : undefined
                    }
                  >
                    {count}
                  </Badge>
                </Button>
              );
            })}
        </div>

        {loadedRows[activeCategory] === undefined &&
          (categoryLoad[activeCategory] === 'error' ? (
            <div
              className="d-flex align-items-center mb-3 flex-wrap gap-2"
              role="alert"
              data-testid="leaderboard-category-error"
            >
              <span className="small text-muted">{t('categoryLoadError')}</span>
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
              className="small text-muted mb-3"
              role="status"
              data-testid="leaderboard-category-loading"
            >
              {t('categoryLoading')}
            </p>
          ))}

        {/* 8-Mode JReviews Ranking Criterion Selector */}
        <div className="mb-3">
          <div
            id="leaderboard-criterion-label"
            className="small text-muted fw-semibold mb-2"
          >
            {copy.chooseCriterion}
          </div>
          <div
            className="d-flex flex-wrap gap-2"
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
                      ? 'secondary'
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
                      ? 'shadow-sm'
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
          <div className="border-top mb-3 pt-3">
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
        <div className="row g-2 border-top align-items-center pt-3">
          <div
            className={
              activeEntityFlags.isNonRetail
                ? 'col-lg-9 col-md-6'
                : 'col-lg-5 col-md-12'
            }
          >
            <div className="input-group input-group-sm">
              <span className="input-group-text bg-light border-end-0 text-muted">
                <BsSearch aria-hidden="true" />
              </span>
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={copy.searchPlaceholder}
                className="form-control bg-light border-start-0"
                style={{ minWidth: 0 }}
                aria-label={copy.searchPlaceholder}
              />
            </div>
          </div>

          {!activeEntityFlags.isNonRetail && (
            <div className="col-lg-4 col-md-6">
              <div
                className="d-flex flex-wrap gap-1"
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
                    variant={priceSegment === seg.id ? 'primary' : 'outline'}
                    size="sm"
                    wrap
                    aria-pressed={priceSegment === seg.id}
                    onClick={() => setPriceSegment(seg.id)}
                  >
                    {seg.label}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="col-lg-3 col-md-6">
            <div className="input-group input-group-sm">
              <span className="input-group-text bg-light text-muted">
                <BsFunnel aria-hidden="true" className="me-1" />{' '}
                {t('brandFilterLabel')}
              </span>
              <select
                value={selectedBrand}
                onChange={(e) => setSelectedBrand(e.target.value)}
                className="form-select"
                style={{ minWidth: 0 }}
                aria-label={t('brandFilterAria')}
              >
                <option value="all">{copy.allBrands}</option>
                {availableBrands.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Interactive Same-Category 1v1 Matchup Picker (Issue #67) */}
        {rankedEntries.length >= 2 && effectiveVersusA && effectiveVersusB && (
          <div className="border-top mt-3 pt-3">
            <div className="row g-2 align-items-center">
              <div className="col-lg-4 col-md-12">
                <div className="small fw-semibold text-dark">
                  <BsLightningCharge aria-hidden="true" className="me-1" />
                  {t('quick1v1PickerLabel')}
                </div>
              </div>
              <div className="col-lg-3 col-md-5">
                <select
                  className="form-select form-select-sm"
                  style={{ minWidth: 0 }}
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
                </select>
              </div>
              <div className="col-lg-3 col-md-5">
                <select
                  className="form-select form-select-sm"
                  style={{ minWidth: 0 }}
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
                </select>
              </div>
              <div className="col-lg-2 col-md-2">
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
                      className="w-100"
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
        <Card className="rate-scoreboard-dark p-lg-5 mb-4 p-3 p-md-4">
          <div className="d-flex justify-content-between align-items-center mb-4 flex-wrap gap-2">
            <div className="d-flex align-items-center gap-2">
              <BsTrophyFill aria-hidden="true" className="text-warning fs-4" />
              <h2 className="h4 fw-bold mb-0 text-white">{copy.podiumTitle}</h2>
            </div>
            <Badge variant="warning" className="text-wrap mw-100 fw-bold">
              {activeScoreLabel}
            </Badge>
          </div>

          <div className="row g-4 align-items-stretch">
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
              const podiumPriceDisplay = resolveLeaderboardEntryPriceDisplay(
                entry,
                locale
              );
              const radarSignal = getRadarSignal(
                radarIndex,
                entry.product.slug
              );

              return (
                <div
                  key={entry.product.id}
                  className="col-lg-4 col-md-6 col-12"
                >
                  <Card
                    className="d-flex flex-column justify-content-between h-100 p-3 p-md-4"
                    style={{
                      background:
                        idx === 0
                          ? 'rgba(245, 158, 11, 0.10)'
                          : 'rgba(255, 255, 255, 0.05)',
                      border:
                        idx === 0
                          ? '1.5px solid rgba(245, 158, 11, 0.55)'
                          : '1px solid var(--rate-glass-border)',
                    }}
                  >
                    <div>
                      <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
                        <Badge
                          variant="default"
                          className="fw-bold rate-tabular text-wrap mw-100 border-0"
                          style={rankBadgeStyle}
                        >
                          <BsTrophy aria-hidden="true" />
                          {rankLabel}
                        </Badge>
                        <div className="text-end">
                          {hasActivePersonaWeights && (
                            <div
                              className="text-warning fw-semibold mb-1"
                              style={{ fontSize: '0.8125rem' }}
                              data-testid="leaderboard-podium-custom-label"
                            >
                              {copy.yourCustomScoreLabel}
                            </div>
                          )}
                          <StarRating
                            value={entry.activeScore5}
                            digits={scoreDigits}
                            size="lg"
                            emptyLabel={t('unratedShort')}
                          />
                        </div>
                      </div>

                      <div className="d-flex align-items-center mb-3 gap-3">
                        <Link
                          href={entry.productHref}
                          className="rounded-3 d-flex align-items-center justify-content-center flex-shrink-0 bg-white p-2"
                          style={{ width: 76, height: 76 }}
                        >
                          <ProductImage
                            loading="lazy"
                            decoding="async"
                            src={entry.thumbnail}
                            alt={entry.product.name}
                            style={{
                              maxWidth: '100%',
                              maxHeight: '64px',
                              objectFit: 'contain',
                            }}
                            fallback={
                              <ImagePlaceholder
                                category={entry.categorySlug}
                                size="fill"
                              />
                            }
                          />
                        </Link>
                        <div style={{ minWidth: 0 }}>
                          <div className="small text-white-50 text-uppercase fw-semibold">
                            {formatPlaceBrandLabel(
                              entry.product.brand,
                              hookLocale
                            )}
                          </div>
                          <h3 className="h6 fw-bold mb-1 text-white">
                            <Link
                              href={entry.productHref}
                              className="text-decoration-none text-white rate-tap-link"
                            >
                              {entry.product.name}
                            </Link>
                          </h3>
                          <div className="d-flex align-items-center flex-wrap gap-1">
                            {hasActivePersonaWeights && (
                              <span
                                className="text-white-50 fw-semibold me-1"
                                style={{ fontSize: '0.8125rem' }}
                                data-testid="leaderboard-podium-official-label"
                              >
                                {copy.officialRateScoreLabel}:
                              </span>
                            )}
                            <StarRating
                              value={entry.userScore5}
                              count={entry.authenticCount}
                              size="sm"
                              emptyLabel={t('unratedShort')}
                            />
                            <ExpertStarRating
                              score10={entry.expertScore10}
                              size="sm"
                              emptyLabel={t('expertUnrated')}
                            />
                            {!podiumPriceDisplay.isNonRetail && (
                              <RadarBadge
                                signal={radarSignal}
                                minSpreadPct={Infinity}
                                style={{ fontSize: '0.8125rem' }}
                              />
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Mini Category-Driven Criteria Bars */}
                      {hasShownCriteria && (
                        <div
                          className="rounded-3 mb-3 p-2 px-3"
                          style={{ background: 'var(--rate-glass-bg)' }}
                        >
                          <div
                            className="text-white-50 mb-1"
                            style={{ fontSize: '0.75rem' }}
                          >
                            {t('criteriaSourceExpert')}
                          </div>
                          {activeCategoryCriteria
                            .filter((criterion) =>
                              shownCriteria.includes(criterion.key)
                            )
                            .map((criterion) => {
                              const val =
                                entry.categoryCriteria[criterion.key] ?? null;
                              const pct = sanitizeLeaderboardBarPercentage(val);
                              const label = getRatingCriterionLabel(
                                criterion,
                                locale
                              );
                              return (
                                <div
                                  key={criterion.key}
                                  className="mb-1 last:mb-0"
                                >
                                  <div
                                    className="d-flex justify-content-between align-items-center text-white-50 flex-wrap gap-1"
                                    style={{ fontSize: '0.8125rem' }}
                                  >
                                    <span>{label}</span>
                                    <StarRating
                                      value={val}
                                      digits={2}
                                      size="sm"
                                      emptyLabel={t('criterionNoData')}
                                    />
                                  </div>
                                  {val != null && (
                                    <div
                                      className="progress rounded-pill"
                                      style={{
                                        height: 4,
                                        backgroundColor:
                                          'rgba(255,255,255,0.12)',
                                      }}
                                    >
                                      <div
                                        className="progress-bar bg-warning"
                                        style={{ width: `${pct}%` }}
                                      />
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                        </div>
                      )}

                      <div className="d-flex mb-3 flex-wrap gap-1">
                        {keySpecs.chip && (
                          <Badge
                            variant="secondary"
                            className="text-wrap mw-100"
                          >
                            <ContentText text={keySpecs.chip} locale={locale} />
                          </Badge>
                        )}
                        {keySpecs.ram && (
                          <Badge
                            variant="secondary"
                            className="rate-tabular text-wrap mw-100"
                          >
                            {keySpecs.ram}
                            {keySpecs.storage ? ` / ${keySpecs.storage}` : ''}
                          </Badge>
                        )}
                      </div>
                    </div>

                    <div
                      className={`border-top border-secondary border-opacity-25 d-flex align-items-center flex-wrap gap-2 pt-2 ${
                        podiumPriceDisplay.priceText
                          ? 'justify-content-between'
                          : 'justify-content-end'
                      }`}
                    >
                      {podiumPriceDisplay.priceText && (
                        <span
                          className="small text-white-50 rate-tabular"
                          data-testid="leaderboard-podium-price"
                        >
                          {podiumPriceDisplay.priceText}
                        </span>
                      )}
                      <Button variant="warning" size="sm" wrap asChild>
                        <Link href={entry.productHref}>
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
        <Card className="rate-card p-md-4 mb-4 p-3 shadow-sm">
          <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
            <div>
              <div className="rate-eyebrow mb-1">{t('showdownsEyebrow')}</div>
              <h3 className="h6 fw-bold text-dark mb-0">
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

          <div className="row g-3">
            {showdownPairs.map(({ iA, iB, a, b, vHref }) => {
              const deltaBadge = formatLeaderboardShowdownDelta(
                a.activeScore5,
                b.activeScore5,
                scoreDigits,
                locale
              );
              return (
                <div key={vHref} className="col-lg-4 col-md-6">
                  <Card
                    tone="elevated"
                    className="d-flex flex-column justify-content-between h-100 p-3"
                  >
                    <div className="d-flex justify-content-between align-items-center mb-2 flex-wrap gap-1">
                      <Badge variant="default" className="rate-tabular">
                        #{iA + 1} vs #{iB + 1}
                      </Badge>
                      {deltaBadge && (
                        <Badge variant="danger" className="rate-tabular">
                          {deltaBadge}
                        </Badge>
                      )}
                    </div>

                    <div className="d-flex align-items-center justify-content-between my-2 gap-2">
                      <div className="overflow-hidden" style={{ minWidth: 0 }}>
                        <div className="small fw-bold text-dark text-truncate rate-wrap-phone">
                          {a.product.name}
                        </div>
                        <StarRating
                          value={a.activeScore5}
                          digits={scoreDigits}
                          size="sm"
                          emptyLabel={t('unratedShort')}
                        />
                      </div>
                      <Badge variant="secondary" className="flex-shrink-0">
                        VS
                      </Badge>
                      <div
                        className="overflow-hidden text-end"
                        style={{ minWidth: 0 }}
                      >
                        <div className="small fw-bold text-dark text-truncate rate-wrap-phone">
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

                    <div className="border-top mt-2 pt-2 text-end">
                      <Button
                        variant="secondary"
                        size="sm"
                        wrap
                        asChild
                        className="w-100"
                      >
                        <IntentLink href={vHref}>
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
      <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
        <h3 className="h5 fw-bold text-dark d-flex align-items-center mb-0 gap-2">
          <BsAwardFill aria-hidden="true" className="text-danger" />
          <span>
            {copy.fullTableTitle} ({rankedEntries.length})
          </span>
        </h3>
      </div>

      <div className="d-flex flex-column gap-3">
        {rankedEntries.map((entry, idx) => {
          const rank = idx + 1;
          const keySpecs = (entry.product.key_specs || {}) as KeySpecs;
          const rowPriceDisplay = resolveLeaderboardEntryPriceDisplay(
            entry,
            locale
          );
          const entryCurrency = rowPriceDisplay.currency;
          const rowRadarSignal = getRadarSignal(radarIndex, entry.product.slug);

          return (
            <Card
              key={entry.product.id}
              className="rate-card p-md-4 p-3 shadow-sm"
            >
              <div className="row g-3 align-items-center">
                {/* Rank + Image + Product Identity */}
                <div className="col-lg-5 col-md-12">
                  <div className="d-flex align-items-center gap-3">
                    <div
                      className={`rounded-circle d-flex align-items-center justify-content-center fw-bold rate-tabular flex-shrink-0 ${
                        rank === 1
                          ? 'bg-warning text-dark fs-5'
                          : rank <= 3
                            ? 'bg-dark fs-5 text-white'
                            : 'bg-light text-secondary border'
                      }`}
                      style={{ width: 44, height: 44 }}
                    >
                      #{rank}
                    </div>

                    <Link
                      href={entry.productHref}
                      className="bg-light rounded-3 d-flex align-items-center justify-content-center flex-shrink-0 p-2"
                      style={{ width: 72, height: 72 }}
                    >
                      <ProductImage
                        loading="lazy"
                        decoding="async"
                        src={entry.thumbnail}
                        alt={entry.product.name}
                        style={{
                          maxWidth: '100%',
                          maxHeight: '58px',
                          objectFit: 'contain',
                        }}
                        fallback={
                          <ImagePlaceholder
                            category={entry.categorySlug}
                            size="fill"
                          />
                        }
                      />
                    </Link>

                    <div className="flex-grow-1" style={{ minWidth: 0 }}>
                      <div className="d-flex align-items-center mb-1 flex-wrap gap-1">
                        <Badge variant="default" className="text-wrap mw-100">
                          {formatPlaceBrandLabel(
                            entry.product.brand,
                            hookLocale
                          )}
                        </Badge>
                        {entry.ignoredCount > 0 && (
                          <Badge variant="danger" className="text-wrap mw-100">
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

                      <h4 className="h6 fw-bold text-dark mb-1">
                        <Link
                          href={entry.productHref}
                          className="text-dark text-decoration-none rate-tap-link"
                        >
                          {entry.product.name}
                        </Link>
                      </h4>

                      <div className="d-flex flex-wrap gap-1">
                        {keySpecs.chip && (
                          <span className="rate-spec-pill">
                            <ContentText text={keySpecs.chip} locale={locale} />
                          </span>
                        )}
                        {keySpecs.ram && (
                          <span className="rate-spec-pill rate-tabular">
                            {keySpecs.ram}
                            {keySpecs.storage ? `/${keySpecs.storage}` : ''}
                          </span>
                        )}
                        {keySpecs.battery && (
                          <span className="rate-spec-pill rate-tabular">
                            <ContentText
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
                <div className="col-lg-4 col-md-7">
                  <div className="rounded-3 bg-light border p-2 px-3">
                    <div className="d-flex align-items-center mb-2 flex-wrap gap-2">
                      {hasActivePersonaWeights && (
                        <span
                          className="small text-muted fw-semibold"
                          data-testid="leaderboard-row-official-label"
                        >
                          {copy.officialRateScoreLabel}:
                        </span>
                      )}
                      <StarRating
                        value={entry.userScore5}
                        count={entry.authenticCount}
                        size="sm"
                        emptyLabel={t('userUnrated')}
                      />
                      <ExpertStarRating
                        score10={entry.expertScore10}
                        size="sm"
                        emptyLabel={t('expertUnrated')}
                      />
                    </div>
                    <div className="row g-1 small">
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
                          return (
                            <div
                              key={criterion.key}
                              className="d-flex justify-content-between align-items-center col-sm-6 col-12 flex-wrap gap-1 pe-2"
                            >
                              <span
                                className={
                                  isActiveCrit
                                    ? 'text-danger fw-semibold'
                                    : 'text-muted'
                                }
                                style={{ fontSize: '0.8125rem' }}
                              >
                                {label}:
                              </span>
                              <StarRating
                                value={val}
                                digits={2}
                                size="sm"
                                emptyLabel={t('criterionNoData')}
                              />
                            </div>
                          );
                        })}
                    </div>
                  </div>
                </div>

                {/* Active Criterion Score + Reference Price + Quick Actions */}
                <div className="col-lg-3 col-md-5 text-md-end">
                  <div className="d-flex flex-md-column justify-content-between align-items-center align-items-md-end gap-2">
                    <div>
                      <div className="small text-muted">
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
                          className="small text-secondary rate-tabular"
                          data-testid="leaderboard-row-price-footer"
                        >
                          {rowPriceDisplay.priceText}
                          {rowPriceDisplay.showStoresTracked
                            ? `${rowPriceDisplay.priceText ? ' ' : ''}(${rowPriceDisplay.merchantCount} ${copy.storesTrackedSuffix})`
                            : ''}
                        </div>
                      )}
                    </div>

                    <div className="d-flex justify-content-md-end mt-1 flex-wrap gap-1">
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
                        <Link href={entry.productHref}>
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
  );
}
