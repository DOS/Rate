'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useRouter } from '@/lib/navigation';
import AiDealHuntButton from '@/components/ai/AiDealHuntButton';
import { CompareIcon, type CompareIconName } from './CompareIcon';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  cancelStreamReaderBestEffort,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  safeIsArray,
  setOwnProperty,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { withFormattedDisplayName } from '@/lib/product-display-title';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ListGroup, ListGroupItem } from '@/components/ui/list-group';
import { TableContainer } from '@/components/ui/table';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import {
  hasSubjectiveAutomatedBenchmarkCriteria,
  isRecordAutomatedBenchmarkOnly,
  readExpertReviewCount,
} from '@/lib/expert-citations';
import { IntentLink } from '@/components/elementary/IntentLink';
import type {
  KeySpecs,
  MasterProduct,
  ProductSpecifications,
} from '@repo/shared-data';
import {
  applyCategorySpecTemplate,
  getCategorySpecTemplate,
  sanitizeCustomFields,
  specFieldApplies,
  type CategorySpecTemplate,
  type CustomFields,
  type RatingCriterionKey,
  type SpecGroupKey,
  type UseCasePresetId,
} from '@repo/shared-data/rules';
import {
  availableCategoryUseCasePresets,
  computeCustomWeightedScore5,
  defaultCategoryWeights,
  extractCategoryCriteriaScores,
  isDefaultCategoryWeights,
  mergeUseCaseQueryIntoSearch,
  normalizeCategoryWeights,
  parseUseCaseWeightsFromParams,
  resolveCategoryPreset,
  resolveLocalizedPresetName,
  sanitizeSliderWeight,
  scoredCategoryCriteriaForProducts,
  type ActiveWeightMode,
  type CategoryCriterionWeights,
  type CustomWeightedScoreResult,
} from '@/lib/use-case-weights';
import UseCaseWeightBar from './UseCaseWeightBar';
import {
  type CanonicalCategorySlug,
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  isWaveE3CategorySlug,
  parseFiniteNumericSpec,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
  usableImageUrls,
} from '@/lib/rate-domain-shell';
import { compareCategoryParam } from '@/lib/compare-params';
import {
  buildPopular1v1BattlesForCategory,
  rankMasterProductsForLeaderboard,
} from '@/lib/leaderboard-engine';
import {
  resolveCompareBatteryMah,
  resolveCompareDisplaySizeInch,
  resolveCompareMemoryScore,
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from '@/lib/compare-spec-extractors';
import {
  getRadarSignal,
  isMultiPlatformFloor,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-client';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  type CompareTrayItem,
  getCompareTray,
  MAX_COMPARE_ITEMS,
  setCompareTray,
} from './compare-tray';
import {
  buildCompareCategoryChips,
  groupCompareCategoryChips,
  type CompareCategoryGroupKey,
} from './category-chips';
import CompareStickyHeader, {
  type CompareInlineDiscountDelta,
  type CompareStickyHeaderItem,
} from './CompareStickyHeader';
import {
  computeCompareStickyState,
  computeStickyDockTopOffset,
  computeSyncedScrollLeft,
  countCompareSummaryTiles,
  resolveCompareSummaryGridClass,
  sliceProgressiveSpecGroups,
} from './compare-v5-helpers';
import '@/app/style/responsive-table.css';
import styles from './CompareWorkspace.module.css';
import {
  computeWatchlistTargetPrice,
  upsertWatchlistItem,
} from '@/components/watchlist/watchlist-store';
import {
  getSpecUiDictionary,
  localizeSpecValue,
  localizedSpecValue,
  normalizeStorageExpansion,
  specGroupHeading,
} from '@/lib/spec-localizer';
import { localizeColorNames } from '@/lib/color-names';
import { compareRowIsShown, known5g } from '@/lib/product-spec-rows';
import {
  customFieldHigherIsBetter,
  customFieldLabel,
  customFieldsGroupHeading,
  formatCustomFieldEntry,
  orderCustomFieldKeys,
  type CustomFieldDisplayRow,
} from '@/lib/custom-fields-display';
import ContentText from '@/components/elementary/ContentText';
import {
  compareCellSegments,
  plainCompareCell,
  specPart,
  type CompareCellSegment,
} from '@/lib/compare-cell';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  itemSlugFromProductAnswer,
  parseCompareToken,
  productFromProductAnswer,
  versusHref,
} from '@/lib/item-compare';
import { catalogRowSlug, type ItemCatalogRow } from '@/lib/item-directory';
import { masterSiblingKeyPrefix } from '@/lib/product-variant-links';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import {
  formatDecimal,
  formatDecimalMachine,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { formatPlaceBrandLabel } from '@/lib/place-display';
import {
  displayedScore5,
  formatRatingAttr,
  formatRatingValue,
  formatScoreFixed,
  formatStarsText,
  roundScore,
} from '@/lib/rating-display';
import ImagePlaceholder from '@/components/elementary/ImagePlaceholder';
import ProductImage from '@/components/elementary/ProductImage';
import ThumbImage from '@/components/elementary/ThumbImage';

interface CompareWorkspaceProps {
  initialProducts: MasterProduct[];
  catalogCandidates: MasterProduct[];
  initialCategory?: CanonicalCategorySlug;
  hasExplicitCategory?: boolean;
  hasExplicitSlugs?: boolean;
  hasExplicitEmpty?: boolean;
  locale?: string;
  /** RATE_ITEM_MODEL on: variant slug to Item slug, for versus links. */
  itemSlugBySlug?: Readonly<Record<string, string>>;
  /**
   * `versus`: the hero above already scores the pair, so the matrix comes
   * first and the second summary is left out (DOS/Rate#1473).
   */
  layout?: 'compare' | 'versus';
  initialWeightMode?: ActiveWeightMode;
  initialCategoryWeights?: CategoryCriterionWeights;
  initialShowWeightSliders?: boolean;
}

type CompareTranslator = ReturnType<typeof useTranslations<'compare'>>;

/**
 * Formats an inline discount or fake-markup percentage delta badge for compare
 * product headers (desktop table columns, mobile product cards, and sticky bar)
 * using the `compare` i18n scope so `/compare` stays scoped without requiring
 * `deals` messages.
 */
export function resolveCompareInlineDiscountDelta(
  signal: RadarSignal | null | undefined,
  locale: string,
  t: CompareTranslator
): CompareInlineDiscountDelta | null {
  if (!signal || signal.verdict === 'none') return null;
  if (signal.verdict === 'genuine_deal') {
    const pct =
      typeof signal.savingsPct === 'number' &&
      Number.isFinite(signal.savingsPct)
        ? signal.savingsPct
        : 0;
    if (pct <= 0) return null;
    return {
      label: `-${formatPercent(pct, locale, { digits: 1 })}`,
      ariaLabel: t(
        isMultiPlatformFloor(signal.genuineDeal)
          ? 'radarGenuineFloor'
          : 'radarBelowMedian',
        {
          pct: formatDecimal(pct, locale, 1),
          platform: (signal.genuineDeal?.platform ?? '').toUpperCase(),
        }
      ),
      variant: 'success',
    };
  }
  if (signal.verdict === 'fake_sale_trap') {
    const pct =
      typeof signal.fakeMarkupPct === 'number' &&
      Number.isFinite(signal.fakeMarkupPct)
        ? signal.fakeMarkupPct
        : 0;
    if (pct <= 0) return null;
    return {
      label: `+${formatPercent(pct, locale, { digits: 1 })}`,
      ariaLabel: t('radarFakeMarkup', {
        pct: formatDecimal(pct, locale, 1),
      }),
      variant: 'danger',
    };
  }
  return null;
}

interface SpecRowDef {
  id: string;
  label: string;
  /** The cell as plain text, for filters, exports and tests. */
  renderValue: (p: MasterProduct) => string;
  /** The cell with its spec values marked (specPart), for the matrix. */
  renderCell?: (p: MasterProduct) => string;
  /**
   * Pre-localized cell text + optional language tag that bypasses phone-shaped
   * `localizeSpecValue` rewrites so screen, diff-filter, and exports stay identical
   * (DOS/Rate#1980).
   */
  renderLocalizedCell?: (p: MasterProduct) => {
    text: string;
    lang?: 'en' | 'vi';
  };
  /** A screen-only cell text that differs from the export (DOS/Rate#1528). */
  screenValue?: (p: MasterProduct) => string;
  numericValue?: (p: MasterProduct) => number | null;
  higherIsBetter?: boolean;
  /** Whether the category's spec template has this row (DOS/Rate#1166). */
  appliesTo?: (template: CategorySpecTemplate) => boolean;
  /** A row about stores and list prices: hidden for places and organizations. */
  retailOnly?: boolean;
}

interface SpecGroupDef {
  id: string;
  title: string;
  icon: CompareIconName;
  rows: SpecRowDef[];
}

/**
 * A matrix cell: a cell with no marked spec value reads as before; otherwise
 * each spec value is localized and marked with its language when that is not
 * the page's, and the catalogue text around it is shown as is
 * (DOS/Rate#1392).
 */
function compareCellShownText(cell: string, locale: string): string {
  const segments = compareCellSegments(cell);
  if (!segments.some((s) => s.spec)) {
    return localizeSpecValue(plainCompareCell(cell), locale);
  }
  return segments
    .map((s) => (s.spec ? localizedSpecValue(s.text, locale).text : s.text))
    .join('');
}

function CompareCellText({
  segments,
  locale,
}: {
  segments: CompareCellSegment[];
  locale: string;
}) {
  if (!segments.some((s) => s.spec)) {
    const text = localizeSpecValue(
      segments.map((s) => s.text).join(''),
      locale
    );
    return <ContentText text={text} locale={locale} />;
  }
  return (
    <>
      {segments.map((segment, i) => {
        if (!segment.spec)
          return <React.Fragment key={i}>{segment.text}</React.Fragment>;
        const shown = localizedSpecValue(segment.text, locale);
        return (
          <ContentText
            key={i}
            text={shown.text}
            lang={shown.lang}
            locale={locale}
          />
        );
      })}
    </>
  );
}

function formatBool(
  val: boolean | string | undefined | null,
  t: CompareTranslator
): string {
  if (typeof val === 'string' && val.trim()) return val;
  if (val === true) return t('boolYes');
  if (val === false) return t('boolNo');
  return '-';
}

/** formatBool, with a raw string from the data marked as a spec value. */
function formatBoolPart(
  val: boolean | string | undefined | null,
  t: CompareTranslator
): string {
  const text = formatBool(val, t);
  return typeof val === 'string' && val.trim() ? specPart(text) : text;
}

function getEffectiveRating(p: MasterProduct): number {
  return resolveCompareEffectiveUserRating(p);
}

/** The rating as every page shows it: one decimal, rounded once (#1470, #1631). */
function shownRating(p: MasterProduct): number {
  return displayedScore5(getEffectiveRating(p));
}

const COMPARE_EXPERT_DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeCompareZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function isComparePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function readCompareOwnField(
  obj: Record<string, unknown>,
  key: string
): unknown {
  if (COMPARE_EXPERT_DANGEROUS_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function scaleCompareExpertRating5(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  if (!isComparePlainRecord(p)) return null;
  const num = parseFiniteNumericSpec(readCompareOwnField(p, 'expert_rating'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const scaled5 = num > 10 ? num / 20 : num > 5 ? num / 2 : num;
  return Number.isFinite(scaled5) && scaled5 > 0 && scaled5 <= 5
    ? normalizeCompareZero(scaled5)
    : null;
}

/**
 * Expert rating normalized to the 5-star scale at 2 decimals for tie-breaking
 * and JSON export, matching `rate-domain.ts` without importing it into the
 * compare chunk (DOS/Rate#4028).
 */
export function resolveCompareExpertRating5(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleCompareExpertRating5(p);
  return scaled5 != null ? normalizeCompareZero(roundScore(scaled5, 2)) : null;
}

/**
 * Expert rating on the 5-star scale rounded once to 1 decimal for star
 * rendering and table comparison (DOS/Rate#4028).
 */
export function resolveCompareExpertRating5Shown(
  p: Pick<MasterProduct, 'expert_rating'>
): number | null {
  const scaled5 = scaleCompareExpertRating5(p);
  return scaled5 != null
    ? normalizeCompareZero(displayedScore5(scaled5))
    : null;
}

export function buildCompareJsonProductEntry(
  p: MasterProduct,
  signal: RadarSignal | null | undefined
) {
  const u = getEffectiveRating(p);
  const e = resolveCompareExpertRating5(p);
  const isOrg = isCompareOrganizationEntity(p);
  const currency = resolveListingPriceCurrency({ master: p });
  const minPrice = isOrg ? 0 : sanitizeComparePriceVnd(p.min_price, currency);
  return {
    slug: p.slug,
    name: p.name,
    brand: p.brand,
    userRating: u > 0 ? u : null,
    ratingScore5: u > 0 ? shownRating(p) : null,
    expertRating: e,
    ...(p.expert_score_origin
      ? { expertScoreOrigin: p.expert_score_origin }
      : {}),
    currency,
    minPrice,
    minPriceVnd: minPrice,
    dealRadar: radarExportFields(signal),
  };
}

/**
 * The "highest rated" verdict card's product: the one whose shown rating is
 * above every other. Two products that both show 4.9 have no winner, so the
 * card is left out, like the matrix's best mark (#1470).
 */
export function pickHighestRated(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byRating = products
    .filter((p) => shownRating(p) > 0)
    .sort((a, b) => shownRating(b) - shownRating(a));
  const [first, second] = byRating;
  if (!first) return null;
  if (second && shownRating(second) === shownRating(first)) return null;
  return first;
}

export interface CompareHeadToHeadSummary {
  bestRated: MasterProduct | null;
  lowestPrice: MasterProduct | null;
  highestMemory: MasterProduct | null;
  bestBattery: MasterProduct | null;
}

export function isCompareOrganizationEntity(
  product:
    | (Pick<
        MasterProduct,
        'slug' | 'category_id' | 'metadata' | 'specifications'
      > &
        Partial<Pick<MasterProduct, 'entity_type'>>)
    | null
    | undefined
): boolean {
  if (!product) return false;
  if (product.entity_type === 'organization') return true;
  return isOrganizationCategorySlug(
    getMasterProductCategorySlug(product as MasterProduct)
  );
}

export function isComparePlaceEntity(
  product:
    | (Pick<
        MasterProduct,
        'slug' | 'category_id' | 'metadata' | 'specifications'
      > &
        Partial<Pick<MasterProduct, 'entity_type'>>)
    | null
    | undefined
): boolean {
  if (!product) return false;
  if (product.entity_type === 'place') return true;
  if (isCompareOrganizationEntity(product)) return false;
  return isPlaceCategorySlug(
    getMasterProductCategorySlug(product as MasterProduct)
  );
}

export function isCompareComboCartAllowed(
  products: readonly MasterProduct[],
  activeCategory: string
): boolean {
  if (
    isOrganizationCategorySlug(activeCategory) ||
    isPlaceCategorySlug(activeCategory)
  ) {
    return false;
  }
  return !products.some(
    (p) => isCompareOrganizationEntity(p) || isComparePlaceEntity(p)
  );
}

export function resolveCompareComboCartHref(
  products: readonly MasterProduct[],
  activeCategory: string
): string | null {
  if (products.length < 2) return null;
  if (!isCompareComboCartAllowed(products, activeCategory)) return null;
  return buildWatchlistComboHref(
    products.map((p) => p.slug),
    { minItems: 2 }
  );
}

export interface CompareWatchlistDraft {
  slug: string;
  name: string;
  brand: string;
  categoryPath: string;
  thumbnail: string | null;
  priceWhenAdded: number;
  targetPrice: number;
  currency: 'VND' | 'PCT';
  addedAt: string;
  expertScore10?: number;
  expertScoreOrigin?: 'external_expert' | 'automated_benchmark' | 'mixed';
}

export function buildCompareWatchlistEntries(
  products: readonly MasterProduct[],
  addedAt: string = new Date().toISOString()
): CompareWatchlistDraft[] {
  const entries: CompareWatchlistDraft[] = [];
  for (const p of products) {
    if (isCompareOrganizationEntity(p)) continue;
    const catSlug = getMasterProductCategorySlug(p);
    const pCur = resolveListingPriceCurrency({
      categorySlug: catSlug,
      metadata: p.metadata,
    });
    const minP = sanitizeComparePriceVnd(p.min_price, pCur);
    const targetP = computeWatchlistTargetPrice(minP, 5, pCur);
    const thumb = resolveProductImageUrl(p.slug, productImageUrl(p));
    const resolvedHref = getMasterProductHref(p);
    const resolvedCategoryPath =
      resolvedHref.replace(`/${p.slug}`, '') || '/smartphones';
    const exp5Shown = resolveCompareExpertRating5Shown(p);
    entries.push({
      slug: p.slug,
      name: p.name,
      brand: p.brand,
      categoryPath: resolvedCategoryPath,
      thumbnail: thumb,
      priceWhenAdded: minP,
      targetPrice: targetP,
      currency: pCur,
      addedAt,
      ...(exp5Shown !== null
        ? { expertScore10: Math.round(exp5Shown * 2 * 10) / 10 }
        : {}),
      ...(p.expert_score_origin
        ? { expertScoreOrigin: p.expert_score_origin }
        : {}),
    });
  }
  return entries;
}

export function pickLowestPrice(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const priceOf = (p: MasterProduct) =>
    isCompareOrganizationEntity(p)
      ? 0
      : sanitizeComparePriceVnd(
          p.min_price,
          resolveListingPriceCurrency({ master: p })
        );
  const byPrice = products
    .filter((p) => priceOf(p) > 0)
    .sort((a, b) => priceOf(a) - priceOf(b));
  const [first, second] = byPrice;
  if (!first || !second) return null;
  if (priceOf(first) === priceOf(second)) {
    return null;
  }
  return first;
}

export function pickHighestMemory(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byMemory = products
    .filter((p) => resolveCompareMemoryScore(p) > 0)
    .sort(
      (a, b) => resolveCompareMemoryScore(b) - resolveCompareMemoryScore(a)
    );
  const [first, second] = byMemory;
  if (!first) return null;
  if (
    second &&
    resolveCompareMemoryScore(second) === resolveCompareMemoryScore(first)
  ) {
    return null;
  }
  return first;
}

export function pickBestBattery(
  products: readonly MasterProduct[]
): MasterProduct | null {
  const byBattery = products
    .filter((p) => (resolveCompareBatteryMah(p) ?? 0) > 0)
    .sort(
      (a, b) =>
        (resolveCompareBatteryMah(b) ?? 0) - (resolveCompareBatteryMah(a) ?? 0)
    );
  const [first, second] = byBattery;
  if (!first) return null;
  if (
    second &&
    (resolveCompareBatteryMah(second) ?? 0) ===
      (resolveCompareBatteryMah(first) ?? 0)
  ) {
    return null;
  }
  return first;
}

export function computeCompareHeadToHeadSummary(
  products: readonly MasterProduct[]
): CompareHeadToHeadSummary | null {
  if (products.length < 2) return null;
  const bestRated = pickHighestRated(products);
  const lowestPrice = pickLowestPrice(products);
  const highestMemory = pickHighestMemory(products);
  const bestBattery = pickBestBattery(products);
  if (!bestRated && !lowestPrice && !highestMemory && !bestBattery) {
    return null;
  }
  return { bestRated, lowestPrice, highestMemory, bestBattery };
}

const COMPARE_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const MAX_COMPARE_FALLBACK_IMAGES = 6;

function resolveCompareFallbackSrcs(
  product: Pick<MasterProduct, 'thumbnail' | 'images'>,
  primarySrc: string | null | undefined
): string[] | undefined {
  const primary = typeof primarySrc === 'string' ? primarySrc.trim() : '';
  const seen = new Set<string>();
  const out: string[] = [];

  const consider = (raw: unknown): void => {
    if (out.length >= MAX_COMPARE_FALLBACK_IMAGES) return;
    if (typeof raw !== 'string') return;
    const url = raw.trim();
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (primary && url === primary) return;
    out.push(url);
  };

  if (isPlainRecord(product)) {
    const thumb = Object.hasOwn(product, 'thumbnail')
      ? product.thumbnail
      : undefined;
    if (typeof thumb === 'string') {
      const safeThumbs = usableImageUrls([thumb]);
      if (safeThumbs[0]) consider(safeThumbs[0]);
    }
    const images = Object.hasOwn(product, 'images')
      ? product.images
      : undefined;
    if (safeIsArray(images)) {
      for (const img of usableImageUrls(images)) {
        consider(img);
        if (out.length >= MAX_COMPARE_FALLBACK_IMAGES) break;
      }
    }
  }

  return out.length > 0 ? out : undefined;
}

export function sanitizeComparePriceVnd(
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

export function formatComparePriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safe = sanitizeComparePriceVnd(value, currency);
  if (safe <= 0) return '-';
  return currency || categorySlug
    ? formatListingPrice(safe, currency ?? 'VND', locale, { categorySlug })
    : formatPriceVnd(safe, locale);
}

export function buildCompareMarkdownMinPriceRow(
  rowLabel: string,
  items: readonly (Pick<MasterProduct, 'min_price'> &
    Partial<
      Pick<
        MasterProduct,
        'slug' | 'category_id' | 'metadata' | 'specifications' | 'entity_type'
      >
    >)[],
  locale?: string | null
): string {
  const safeLabel = sanitizeCompareMarkdownCell(rowLabel);
  return `| **${safeLabel}** | ${items
    .map((p) => {
      const catSlug = p.slug
        ? getMasterProductCategorySlug(p as MasterProduct)
        : null;
      if (
        p.entity_type === 'organization' ||
        isOrganizationCategorySlug(catSlug)
      ) {
        return '-';
      }
      const cur = resolveListingPriceCurrency({
        categorySlug: catSlug,
        metadata: p.metadata as Record<string, unknown> | null | undefined,
      });
      return sanitizeCompareMarkdownCell(
        formatComparePriceVnd(p.min_price, locale, cur, catSlug)
      );
    })
    .join(' | ')} |`;
}

function lookupCompareOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!map || !slug || !Object.hasOwn(map, slug)) return undefined;
  const val = map[slug];
  return typeof val === 'string' && val ? val : undefined;
}

function setCompareOwnSlug(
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

export function isSameCompareVersusItem(
  slugA: string,
  slugB: string,
  versusSlugMap?: Readonly<Record<string, string>> | null
): boolean {
  if (!slugA || !slugB) return false;
  if (slugA.toLowerCase() === slugB.toLowerCase()) return true;
  const resolveSide = (slug: string) => {
    const mapped = lookupCompareOwnSlug(versusSlugMap, slug);
    return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
  };
  if (resolveSide(slugA).toLowerCase() === resolveSide(slugB).toLowerCase()) {
    return true;
  }
  const rawItemA = lookupCompareOwnSlug(versusSlugMap, slugA);
  const rawItemB = lookupCompareOwnSlug(versusSlugMap, slugB);
  return Boolean(
    rawItemA && rawItemB && rawItemA.toLowerCase() === rawItemB.toLowerCase()
  );
}

export function isValidCompareVersusPair(
  slugA: string,
  slugB: string,
  versusSlugMap?: Readonly<Record<string, string>> | null
): boolean {
  if (!slugA || !slugB) return false;
  if (isSameCompareVersusItem(slugA, slugB, versusSlugMap)) return false;
  if (
    lookupCompareOwnSlug(versusSlugMap, slugA)
      ?.toLowerCase()
      .includes('-vs-') ||
    lookupCompareOwnSlug(versusSlugMap, slugB)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const resolveSide = (slug: string) => {
    const mapped = lookupCompareOwnSlug(versusSlugMap, slug);
    return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
  };
  const [first, second] = canonicalVersusOrder(
    resolveSide(slugA),
    resolveSide(slugB)
  );
  return Boolean(
    first &&
    second &&
    first.toLowerCase() !== second.toLowerCase() &&
    isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  );
}

export function dedupeCompareProductsByItem<T extends { slug: string }>(
  rows: readonly T[],
  versusSlugMap?: Readonly<Record<string, string>> | null
): T[] {
  const kept: T[] = [];
  for (const row of rows) {
    if (!row || typeof row.slug !== 'string' || !row.slug) continue;
    if (
      kept.some((existing) =>
        isSameCompareVersusItem(existing.slug, row.slug, versusSlugMap)
      )
    ) {
      continue;
    }
    kept.push(row);
  }
  return kept;
}

export function isCompareCandidateSelected(
  products: readonly Pick<MasterProduct, 'slug'>[],
  candidateSlug: string,
  versusSlugMap?: Readonly<Record<string, string>> | null
): boolean {
  if (!candidateSlug) return false;
  return products.some((p) =>
    isSameCompareVersusItem(p.slug, candidateSlug, versusSlugMap)
  );
}

export function pickCompareCategoryDefaults(
  catalogCandidates: readonly MasterProduct[],
  category: CanonicalCategorySlug,
  versusSlugMap?: Readonly<Record<string, string>> | null,
  limit = 3
): MasterProduct[] {
  return dedupeCompareProductsByItem(
    catalogCandidates.filter(
      (c) => getMasterProductCategorySlug(c) === category
    ),
    versusSlugMap
  ).slice(0, limit);
}

/**
 * When switching categories on a category-scoped `/compare/[versus]` page
 * (`layout === 'versus'`), cross-category defaults are not preloaded in
 * `catalogCandidates` (DOS/Rate#4625). Return `/compare?category=<slug>`
 * without `empty=1` so the server picks that category's defaults and the saved
 * compare tray is preserved.
 */
export function resolveVersusCategorySwitchHref(
  layout: 'compare' | 'versus',
  nextCat: CanonicalCategorySlug,
  nextDefaultsCount: number
): string | null {
  if (layout !== 'versus' || nextDefaultsCount > 0) return null;
  return `/compare?category=${encodeURIComponent(nextCat)}`;
}

export function buildCompareAutocompleteSuggestions(
  catalogCandidates: readonly MasterProduct[],
  remoteResults: readonly MasterProduct[] | null,
  activeCategory: CanonicalCategorySlug,
  searchQuery: string,
  versusSlugMap?: Readonly<Record<string, string>> | null,
  limit = 8
): MasterProduct[] {
  const sameCategoryCatalog = catalogCandidates.filter(
    (c) => getMasterProductCategorySlug(c) === activeCategory
  );
  const q = searchQuery.trim().toLowerCase();
  if (!q) {
    return dedupeCompareProductsByItem(
      sameCategoryCatalog,
      versusSlugMap
    ).slice(0, limit);
  }
  const localFiltered = sameCategoryCatalog.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      item.brand.toLowerCase().includes(q) ||
      item.model.toLowerCase().includes(q) ||
      item.slug.toLowerCase().includes(q)
  );
  const sameCategoryRemote = (remoteResults ?? []).filter(
    (item) => getMasterProductCategorySlug(item) === activeCategory
  );
  return dedupeCompareProductsByItem(
    [...localFiltered, ...sameCategoryRemote],
    versusSlugMap
  ).slice(0, limit);
}

export function applyCompareCandidateSelection(
  products: readonly MasterProduct[],
  candidate: MasterProduct,
  activeCategory: CanonicalCategorySlug,
  activeReplaceIndex: number | null,
  versusSlugMap?: Readonly<Record<string, string>> | null
): {
  nextProducts: MasterProduct[];
  nextCategory: CanonicalCategorySlug;
} | null {
  const candidateCat = getMasterProductCategorySlug(candidate);
  if (candidateCat !== activeCategory) {
    return { nextProducts: [candidate], nextCategory: candidateCat };
  }

  if (
    activeReplaceIndex !== null &&
    activeReplaceIndex >= 0 &&
    activeReplaceIndex < products.length
  ) {
    if (isCompareCandidateSelected(products, candidate.slug, versusSlugMap)) {
      return null;
    }
    const next = [...products];
    next[activeReplaceIndex] = candidate;
    return {
      nextProducts: dedupeCompareProductsByItem(next, versusSlugMap),
      nextCategory: activeCategory,
    };
  }

  if (isCompareCandidateSelected(products, candidate.slug, versusSlugMap)) {
    return null;
  }
  if (products.length >= MAX_COMPARE_ITEMS) {
    return null;
  }
  return {
    nextProducts: dedupeCompareProductsByItem(
      [...products, candidate],
      versusSlugMap
    ),
    nextCategory: activeCategory,
  };
}

export function resolveCompareTrayRestore(
  trayItems: readonly CompareTrayItem[],
  catalogCandidates: readonly MasterProduct[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  explicitCategory?: CanonicalCategorySlug | null
): {
  activeCategory: CanonicalCategorySlug;
  products: MasterProduct[];
  slugsCsv: string;
} | null {
  if (!Array.isArray(trayItems) || trayItems.length === 0) return null;
  const bySlug = new Map(catalogCandidates.map((c) => [c.slug, c]));
  const slugMap = buildCompareVersusSlugMap(catalogCandidates, itemSlugBySlug);
  const matched: MasterProduct[] = [];
  for (const trayItem of trayItems) {
    if (!trayItem?.slug) continue;
    const direct = bySlug.get(trayItem.slug);
    if (direct) {
      matched.push(direct);
      continue;
    }
    // Under RATE_ITEM_MODEL, catalogCandidates collapses each Item to its
    // standing variant. Match a saved non-standing variant back to its Item's
    // candidate while keeping the saved variant's own slug, name, thumbnail,
    // and price so storedProducts hydration and ?slugs= load that exact size (#1820).
    const standingSibling = slugMap
      ? catalogCandidates.find((c) =>
          isSameCompareVersusItem(c.slug, trayItem.slug, slugMap)
        )
      : undefined;
    if (standingSibling) {
      const siblingCurrency =
        trayItem.currency ??
        resolveListingPriceCurrency({ master: standingSibling });
      matched.push({
        ...standingSibling,
        id: `tray-${trayItem.slug}`,
        slug: trayItem.slug,
        name: trayItem.name || standingSibling.name,
        brand: trayItem.brand || standingSibling.brand,
        thumbnail: trayItem.thumbnail ?? standingSibling.thumbnail,
        min_price:
          sanitizeComparePriceVnd(trayItem.min_price, siblingCurrency) ||
          standingSibling.min_price,
        max_price: sanitizeComparePriceVnd(trayItem.min_price, siblingCurrency),
      });
    }
  }
  if (matched.length === 0) return null;
  const primaryCat = getMasterProductCategorySlug(matched[0]!);
  if (explicitCategory && primaryCat !== explicitCategory) return null;
  const mergedSlugMap = buildCompareVersusSlugMap(
    [...catalogCandidates, ...matched],
    itemSlugBySlug
  );
  const sameCatMatched = dedupeCompareProductsByItem(
    matched.filter((m) => getMasterProductCategorySlug(m) === primaryCat),
    mergedSlugMap
  );
  if (sameCatMatched.length === 0) return null;
  return {
    activeCategory: primaryCat,
    products: sameCatMatched,
    slugsCsv: sameCatMatched.map((m) => m.slug).join(','),
  };
}

export function buildCompareVersusSlugMap(
  rows: readonly MasterProduct[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  clientItemSlugs?: Readonly<Record<string, string>> | null
): Record<string, string> | undefined {
  const map = Object.create(null) as Record<string, string>;
  const explicitRowItemSlugs = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.slug !== 'string' || !row.slug) continue;
    const itemRow = row as ItemCatalogRow;
    if (typeof itemRow.item_slug === 'string' && itemRow.item_slug) {
      setCompareOwnSlug(map, row.slug, itemRow.item_slug);
      explicitRowItemSlugs.add(row.slug);
    }
  }
  if (itemSlugBySlug) {
    for (const [slug, itemSlug] of Object.entries(itemSlugBySlug)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        setCompareOwnSlug(map, slug, itemSlug);
      }
    }
  }
  if (clientItemSlugs) {
    // Confirmed client answers (including confirmed unlinked `slug -> slug`)
    // take precedence over sibling heuristics; empty entries are ignored.
    for (const [slug, itemSlug] of Object.entries(clientItemSlugs)) {
      if (slug && typeof itemSlug === 'string' && itemSlug) {
        setCompareOwnSlug(map, slug, itemSlug);
      }
    }
  }

  const itemModeActive = itemSlugBySlug != null || Object.keys(map).length > 0;
  if (itemModeActive) {
    // Propagate only genuine Item slugs (never `getItemSlugsFor`'s unlinked
    // identity fallback `slug -> slug`) across unresolved `brand:model:` siblings.
    const prefixItemSlugs = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row?.slug) continue;
      const mapped = lookupCompareOwnSlug(map, row.slug);
      if (!mapped) continue;
      const isGenuineItemSlug =
        mapped !== row.slug || explicitRowItemSlugs.has(row.slug);
      if (!isGenuineItemSlug) continue;
      const prefix = masterSiblingKeyPrefix(row.model_key);
      if (!prefix) continue;
      let set = prefixItemSlugs.get(prefix);
      if (!set) {
        set = new Set<string>();
        prefixItemSlugs.set(prefix, set);
      }
      set.add(mapped);
    }
    for (const row of rows) {
      if (!row?.slug || lookupCompareOwnSlug(map, row.slug)) continue;
      const prefix = masterSiblingKeyPrefix(row.model_key);
      const set = prefix ? prefixItemSlugs.get(prefix) : undefined;
      if (set && set.size === 1) {
        setCompareOwnSlug(map, row.slug, [...set][0]!);
      }
    }
  }

  return itemSlugBySlug != null || Object.keys(map).length > 0
    ? map
    : undefined;
}

export function resolveComparePopularBattles(
  catalogCandidates: MasterProduct[],
  category: CanonicalCategorySlug,
  versusSlugMap?: Readonly<Record<string, string>> | null,
  maxPairs = 3
) {
  const mergedMap =
    buildCompareVersusSlugMap(catalogCandidates, versusSlugMap) ??
    (Object.create(null) as Record<string, string>);

  const ranked = rankMasterProductsForLeaderboard(catalogCandidates, {
    category,
    criterion: 'combined',
  });
  const seenItems = new Set<string>();
  const uniqueItemCandidates: MasterProduct[] = [];
  for (const entry of ranked) {
    const slug = entry.product.slug;
    if (!slug) continue;
    const mappedItem = lookupCompareOwnSlug(mergedMap, slug);
    if (mappedItem && mappedItem.toLowerCase().includes('-vs-')) {
      continue;
    }
    const itemKey = (mappedItem || slug).toLowerCase();
    if (seenItems.has(itemKey)) {
      continue;
    }
    seenItems.add(itemKey);
    uniqueItemCandidates.push(
      mappedItem && mappedItem !== slug
        ? ({
            ...entry.product,
            item_slug: mappedItem,
          } as MasterProduct)
        : entry.product
    );
  }

  const rawBattles = buildPopular1v1BattlesForCategory(
    uniqueItemCandidates,
    category,
    20
  );
  const seenHrefs = new Set<string>();
  const resolved: typeof rawBattles = [];
  for (const battle of rawBattles) {
    const slugA = battle.productA.slug;
    const slugB = battle.productB.slug;
    if (!isValidCompareVersusPair(slugA, slugB, mergedMap)) {
      continue;
    }
    const href = versusHref(slugA, slugB, mergedMap);
    const nextVersusSlug = href.replace(/^\/compare\//, '');
    const hrefKey = href.toLowerCase();
    if (seenHrefs.has(hrefKey)) continue;
    seenHrefs.add(hrefKey);
    resolved.push({
      ...battle,
      versusSlug: nextVersusSlug,
      versusHref: href,
    });
    if (resolved.length >= maxPairs) break;
  }
  return resolved;
}

export const MAX_COMPARE_ITEM_LOOKUP_ATTEMPTS = 2;
export const COMPARE_ITEM_LOOKUP_RETRY_MS = 800;
export const COMPARE_ITEM_LOOKUP_TIMEOUT_MS = 5_000;
export const MAX_COMPARE_FETCH_RESPONSE_BYTES = 1_048_576;

const MAX_COMPARE_CONTENT_TYPE_LEN = 512;
const MAX_COMPARE_STREAM_CHUNKS = 10_000;
const MAX_COMPARE_AUTOCOMPLETE_ITEMS = 50;
const COMPARE_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const COMPARE_STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const COMPARE_ABORTED_RACE = Symbol('compare_aborted_race');

function noopCompare(): void {}

function compareUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasCompareUnsafeOwnKey(record: Record<string, unknown>): boolean {
  try {
    return (
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    );
  } catch {
    return true;
  }
}

function readSafeOwnPropStrict(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function isCompareSignalAborted(
  signal: AbortSignal | null | undefined
): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

async function raceCompareWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopCompare, noopCompare);
  if (isCompareSignalAborted(signal)) {
    const raced = await Promise.race([
      promise,
      Promise.resolve(COMPARE_ABORTED_RACE),
    ]);
    if (raced === COMPARE_ABORTED_RACE || isCompareSignalAborted(signal)) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof COMPARE_ABORTED_RACE>((resolve) => {
    onAbort = () => resolve(COMPARE_ABORTED_RACE);
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      resolve(COMPARE_ABORTED_RACE);
    }
  });
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === COMPARE_ABORTED_RACE || isCompareSignalAborted(signal)) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener teardown failures on custom signals.
      }
    }
  }
}

function readSafeCompareResponseHeader(
  res: unknown,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const headers = (res as { headers?: unknown }).headers;
    if (headers === null || headers === undefined) {
      return { ok: true, value: null };
    }
    if (
      typeof headers !== 'object' ||
      typeof (headers as { get?: unknown }).get !== 'function'
    ) {
      return { ok: false };
    }
    const val = (headers as { get: (headerName: string) => unknown }).get(name);
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function hasInvalidCompareJsonContentType(res: unknown): boolean {
  const header = readSafeCompareResponseHeader(res, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_COMPARE_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !COMPARE_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedCompareContentLength(
  res: unknown,
  maxBytes: number
): boolean {
  const header = readSafeCompareResponseHeader(res, 'content-length');
  if (!header.ok) return true;
  if (header.value === null) return false;
  if (
    HAS_CONTROL_CHAR_RE.test(header.value) ||
    HAS_LONE_SURROGATE_RE.test(header.value)
  ) {
    return true;
  }
  const trimmed = header.value.trim();
  if (trimmed === '') return false;
  if (!COMPARE_STRICT_CONTENT_LENGTH_RE.test(trimmed)) return true;
  const declared = Number(trimmed);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

export type BoundedCompareJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean };

/**
 * Validates HTTP status, response type, redirect state, Content-Type, and
 * Content-Length, then reads JSON within `maxBytes` via streaming
 * `body.getReader()` (with non-blocking best-effort cancel/lock teardown),
 * bounded `text()`, or size-checked `json()` fallback for minimal mocks.
 */
export async function readBoundedCompareJsonResponse(
  res: unknown,
  signal?: AbortSignal,
  maxBytes = MAX_COMPARE_FETCH_RESPONSE_BYTES
): Promise<BoundedCompareJsonResult> {
  if (isCompareSignalAborted(signal)) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: true };
  }
  if (res === null || res === undefined || typeof res !== 'object') {
    return { ok: false, aborted: false };
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }

  let resOk: unknown;
  let resStatus: unknown;
  let resType: unknown;
  let resRedirected: unknown;
  try {
    resOk = (res as { ok?: unknown }).ok;
    resStatus = (res as { status?: unknown }).status;
    resType = (res as { type?: unknown }).type;
    resRedirected = (res as { redirected?: unknown }).redirected;
  } catch {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }

  if (
    resType !== undefined &&
    (typeof resType !== 'string' ||
      (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
  ) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }
  if (resRedirected !== undefined && resRedirected !== false) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }

  const validStatus =
    typeof resStatus === 'number' &&
    Number.isInteger(resStatus) &&
    resStatus >= 200 &&
    resStatus < 300 &&
    resStatus !== 204 &&
    resStatus !== 205;
  if (resOk !== true || !validStatus) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }

  if (hasInvalidCompareJsonContentType(res)) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }
  if (hasInvalidOrOversizedCompareContentLength(res, maxBytes)) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }

  let streamBody: unknown;
  let hasReadableBody = false;
  let isCancelOnlyMockBody = false;
  try {
    streamBody = (res as { body?: unknown }).body;
    if (streamBody !== null && streamBody !== undefined) {
      if (typeof streamBody === 'object') {
        hasReadableBody =
          typeof (streamBody as { getReader?: unknown }).getReader ===
          'function';
        isCancelOnlyMockBody =
          !hasReadableBody &&
          typeof (streamBody as { cancel?: unknown }).cancel === 'function';
      }
    }
  } catch {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: isCompareSignalAborted(signal) };
  }

  if (
    streamBody !== null &&
    streamBody !== undefined &&
    !hasReadableBody &&
    !isCancelOnlyMockBody
  ) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: false };
  }

  if (hasReadableBody) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = (
        streamBody as {
          getReader: () => ReadableStreamDefaultReader<Uint8Array>;
        }
      ).getReader();
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(res as Response);
        return { ok: false, aborted: false };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(res as Response);
      return { ok: false, aborted: isCompareSignalAborted(signal) };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    const abortPromise: Promise<typeof COMPARE_ABORTED_RACE> | null = signal
      ? new Promise<typeof COMPARE_ABORTED_RACE>((resolve) => {
          if (isCompareSignalAborted(signal)) {
            cancelOnce();
            resolve(COMPARE_ABORTED_RACE);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(COMPARE_ABORTED_RACE);
          };
          try {
            signal.addEventListener('abort', onAbort, { once: true });
          } catch {
            cancelOnce();
            resolve(COMPARE_ABORTED_RACE);
          }
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let chunkCount = 0;
    try {
      for (;;) {
        if (isCompareSignalAborted(signal)) {
          cancelOnce();
          return { ok: false, aborted: true };
        }
        const readPromise = Promise.resolve().then(() => reader.read());
        if (abortPromise) {
          readPromise.then(noopCompare, noopCompare);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === COMPARE_ABORTED_RACE || isCompareSignalAborted(signal)) {
          cancelOnce();
          return { ok: false, aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        if (raced.done) break;
        chunkCount += 1;
        if (chunkCount > MAX_COMPARE_STREAM_CHUNKS) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0 ||
          chunkLen > maxBytes - totalBytes
        ) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        totalBytes += chunkLen;
        chunks.push(chunk);
      }
    } catch {
      cancelOnce();
      return { ok: false, aborted: isCompareSignalAborted(signal) };
    } finally {
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore listener teardown failures on custom signals.
        }
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (isCompareSignalAborted(signal)) {
      return { ok: false, aborted: true };
    }
    if (totalBytes === 0) {
      return { ok: false, aborted: false };
    }

    try {
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const decoded = new TextDecoder().decode(combined);
      return { ok: true, value: JSON.parse(decoded) as unknown };
    } catch {
      return { ok: false, aborted: false };
    }
  }

  let textFn: (() => Promise<string>) | null = null;
  let jsonFn: (() => Promise<unknown>) | null = null;
  try {
    const candidateText = (res as { text?: unknown }).text;
    const candidateJson = (res as { json?: unknown }).json;
    textFn =
      typeof candidateText === 'function'
        ? (candidateText as () => Promise<string>)
        : null;
    jsonFn =
      typeof candidateJson === 'function'
        ? (candidateJson as () => Promise<unknown>)
        : null;
  } catch {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, aborted: isCompareSignalAborted(signal) };
  }

  if (textFn) {
    try {
      const textPromise = Promise.resolve().then(() => textFn.call(res));
      const racedText = await raceCompareWithSignal(textPromise, signal);
      if (racedText.aborted || isCompareSignalAborted(signal)) {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, aborted: true };
      }
      const rawText = racedText.value;
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > maxBytes ||
        compareUtf8ByteLength(rawText) > maxBytes
      ) {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, aborted: false };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch {
      cancelUnreadResponseBody(res as Response);
      return { ok: false, aborted: isCompareSignalAborted(signal) };
    }
  }

  if (jsonFn) {
    try {
      const jsonPromise = Promise.resolve().then(() => jsonFn.call(res));
      const racedJson = await raceCompareWithSignal(jsonPromise, signal);
      if (racedJson.aborted || isCompareSignalAborted(signal)) {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, aborted: true };
      }
      const parsed = racedJson.value;
      const serialized = JSON.stringify(parsed);
      if (
        typeof serialized !== 'string' ||
        serialized.length === 0 ||
        serialized.length > maxBytes ||
        compareUtf8ByteLength(serialized) > maxBytes
      ) {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, aborted: false };
      }
      return { ok: true, value: parsed };
    } catch {
      cancelUnreadResponseBody(res as Response);
      return { ok: false, aborted: isCompareSignalAborted(signal) };
    }
  }

  cancelUnreadResponseBody(res as Response);
  return { ok: false, aborted: false };
}

export interface CompareItemLookupFailure {
  attempts: number;
  retryAt: number;
}

export function parseCompareItemLookupAnswer(
  responseOk: boolean,
  json: unknown,
  slug: string
): string | null {
  if (
    responseOk !== true ||
    typeof slug !== 'string' ||
    !slug.trim() ||
    HAS_LONE_SURROGATE_RE.test(slug) ||
    !isPlainRecord(json) ||
    hasCompareUnsafeOwnKey(json)
  ) {
    return null;
  }
  const okProp = readSafeOwnPropStrict(json, 'ok');
  if (!okProp.ok || !okProp.present || okProp.value !== true) {
    return null;
  }
  const dataProp = readSafeOwnPropStrict(json, 'data');
  if (
    !dataProp.ok ||
    !dataProp.present ||
    !isPlainRecord(dataProp.value) ||
    hasCompareUnsafeOwnKey(dataProp.value)
  ) {
    return null;
  }
  const dataRecord = dataProp.value;
  const itemProp = readSafeOwnPropStrict(dataRecord, 'item');
  if (!itemProp.ok) {
    return null;
  }
  if (
    itemProp.present &&
    itemProp.value !== null &&
    itemProp.value !== undefined
  ) {
    if (
      !isPlainRecord(itemProp.value) ||
      hasCompareUnsafeOwnKey(itemProp.value)
    ) {
      return null;
    }
    const itemSlugProp = readSafeOwnPropStrict(itemProp.value, 'slug');
    if (!itemSlugProp.ok) {
      return null;
    }
  }
  const productProp = readSafeOwnPropStrict(dataRecord, 'product');
  if (!productProp.ok) {
    return null;
  }
  if (
    productProp.present &&
    productProp.value !== null &&
    productProp.value !== undefined &&
    (!isPlainRecord(productProp.value) ||
      hasCompareUnsafeOwnKey(productProp.value))
  ) {
    return null;
  }
  try {
    return itemSlugFromProductAnswer(json, slug);
  } catch {
    return null;
  }
}

export function parseCompareFullProductAnswer(
  json: unknown,
  slug: string
): CompareProductTitleInput | null {
  if (
    typeof slug !== 'string' ||
    !slug.trim() ||
    HAS_LONE_SURROGATE_RE.test(slug) ||
    !isPlainRecord(json) ||
    hasCompareUnsafeOwnKey(json)
  ) {
    return null;
  }
  const okProp = readSafeOwnPropStrict(json, 'ok');
  if (!okProp.ok || !okProp.present || okProp.value !== true) {
    return null;
  }
  const dataProp = readSafeOwnPropStrict(json, 'data');
  if (
    !dataProp.ok ||
    !dataProp.present ||
    !isPlainRecord(dataProp.value) ||
    hasCompareUnsafeOwnKey(dataProp.value)
  ) {
    return null;
  }
  const productProp = readSafeOwnPropStrict(dataProp.value, 'product');
  if (
    !productProp.ok ||
    !productProp.present ||
    !isPlainRecord(productProp.value) ||
    hasCompareUnsafeOwnKey(productProp.value)
  ) {
    return null;
  }
  try {
    return productFromProductAnswer<CompareProductTitleInput>(json, slug);
  } catch {
    return null;
  }
}

export function parseCompareAutocompleteAnswer(
  json: unknown,
  activeCategory: CanonicalCategorySlug,
  locale: string
): CompareProductTitleInput[] | null {
  if (!isPlainRecord(json) || hasCompareUnsafeOwnKey(json)) {
    return null;
  }
  const okProp = readSafeOwnPropStrict(json, 'ok');
  if (!okProp.ok || !okProp.present || okProp.value !== true) {
    return null;
  }
  const dataProp = readSafeOwnPropStrict(json, 'data');
  if (!dataProp.ok || !dataProp.present || !safeIsArray(dataProp.value)) {
    return null;
  }
  let dataLength: unknown;
  try {
    dataLength = dataProp.value.length;
  } catch {
    return null;
  }
  if (
    typeof dataLength !== 'number' ||
    !Number.isSafeInteger(dataLength) ||
    dataLength < 0
  ) {
    return null;
  }
  const categoryProp = readSafeOwnPropStrict(json, 'category');
  if (!categoryProp.ok) {
    return null;
  }
  const envelopeCategory =
    categoryProp.present &&
    typeof categoryProp.value === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(categoryProp.value) &&
    !HAS_CONTROL_CHAR_RE.test(categoryProp.value)
      ? categoryProp.value.trim().toLowerCase()
      : null;
  const envelopeMatchesActiveCategory =
    envelopeCategory !== null &&
    isCanonicalCategorySlug(envelopeCategory) &&
    envelopeCategory === activeCategory;
  const results: CompareProductTitleInput[] = [];
  forEachOwnArrayEntry(
    dataProp.value,
    MAX_COMPARE_AUTOCOMPLETE_ITEMS,
    (entry) => {
      if (!isPlainRecord(entry) || hasCompareUnsafeOwnKey(entry)) {
        return;
      }
      const slugProp = readSafeOwnPropStrict(entry, 'slug');
      if (
        !slugProp.ok ||
        !slugProp.present ||
        typeof slugProp.value !== 'string' ||
        !slugProp.value.trim() ||
        HAS_LONE_SURROGATE_RE.test(slugProp.value) ||
        HAS_CONTROL_CHAR_RE.test(slugProp.value)
      ) {
        return;
      }
      const nameProp = readSafeOwnPropStrict(entry, 'name');
      const displayNameProp = readSafeOwnPropStrict(entry, 'display_name');
      const metadataProp = readSafeOwnPropStrict(entry, 'metadata');
      const specsProp = readSafeOwnPropStrict(entry, 'specifications');
      if (
        !nameProp.ok ||
        !displayNameProp.ok ||
        !metadataProp.ok ||
        !specsProp.ok
      ) {
        return;
      }
      if (
        metadataProp.present &&
        metadataProp.value !== null &&
        metadataProp.value !== undefined &&
        (!isPlainRecord(metadataProp.value) ||
          hasCompareUnsafeOwnKey(metadataProp.value))
      ) {
        return;
      }
      if (
        specsProp.present &&
        specsProp.value !== null &&
        specsProp.value !== undefined &&
        (!isPlainRecord(specsProp.value) ||
          hasCompareUnsafeOwnKey(specsProp.value))
      ) {
        return;
      }
      try {
        const rawMeta = isPlainRecord(metadataProp.value)
          ? metadataProp.value
          : null;
        const rawSpecs = isPlainRecord(specsProp.value)
          ? specsProp.value
          : null;
        const metaCatProp = rawMeta
          ? readSafeOwnPropStrict(rawMeta, 'category_slug')
          : null;
        const specsCatProp = rawSpecs
          ? readSafeOwnPropStrict(rawSpecs, 'category_slug')
          : null;
        if (
          (metaCatProp !== null && !metaCatProp.ok) ||
          (specsCatProp !== null && !specsCatProp.ok)
        ) {
          return;
        }
        const metaCatNormalized =
          metaCatProp?.present &&
          typeof metaCatProp.value === 'string' &&
          !HAS_LONE_SURROGATE_RE.test(metaCatProp.value) &&
          !HAS_CONTROL_CHAR_RE.test(metaCatProp.value)
            ? metaCatProp.value.trim().toLowerCase()
            : null;
        const specsCatNormalized =
          specsCatProp?.present &&
          typeof specsCatProp.value === 'string' &&
          !HAS_LONE_SURROGATE_RE.test(specsCatProp.value) &&
          !HAS_CONTROL_CHAR_RE.test(specsCatProp.value)
            ? specsCatProp.value.trim().toLowerCase()
            : null;
        const hasExplicitRowCategory =
          (metaCatNormalized !== null &&
            isCanonicalCategorySlug(metaCatNormalized)) ||
          (specsCatNormalized !== null &&
            isCanonicalCategorySlug(specsCatNormalized));
        const useEnvelopeCategory =
          !hasExplicitRowCategory && envelopeMatchesActiveCategory;
        const candidate = useEnvelopeCategory
          ? ({
              ...entry,
              metadata: {
                ...(rawMeta ?? {}),
                category_slug: activeCategory,
              },
            } as unknown as CompareProductTitleInput)
          : (entry as unknown as CompareProductTitleInput);
        if (
          !useEnvelopeCategory &&
          getMasterProductCategorySlug(candidate) !== activeCategory
        ) {
          return;
        }
        const resolved = withResolvedCompareDisplayName(candidate, locale, {
          categorySlug: activeCategory,
        });
        appendItem(results, resolved);
      } catch {
        // Ignore items with hostile or throwing getters on nested fields.
      }
    }
  );
  return results;
}

const MAX_COMPARE_URL_QUERY_LENGTH = 8_192;
const MAX_COMPARE_URL_CSV_LENGTH = 4_096;
const MAX_COMPARE_URL_SLUG_LENGTH = 256;
const MAX_COMPARE_VARIANT_HINTS = 16;
const SAFE_COMPARE_URL_SLUG_RE = /^[a-zA-Z0-9._-]+$/;

export interface ParsedCompareUrlSelection {
  readonly slugs: string[];
  readonly variantHints: Readonly<Record<string, string>>;
  readonly category: CanonicalCategorySlug | null;
  readonly hasExplicitEmpty: boolean;
  readonly hasSelectionParams: boolean;
  readonly selectionKey: string;
  readonly rawPreset: string | null;
  readonly rawWeights: string | null;
}

export type CompareCategoryFetchResult =
  | { readonly status: 'ok'; readonly products: CompareProductTitleInput[] }
  | { readonly status: 'aborted' }
  | { readonly status: 'error' };

export type CompareSelectionFetchResult =
  | {
      readonly status: 'ok';
      readonly products: CompareProductTitleInput[];
      readonly itemSlugBySlug: Readonly<Record<string, string>> | null;
    }
  | { readonly status: 'aborted' }
  | { readonly status: 'error' };

function isSafeCompareUrlToken(raw: string): boolean {
  if (
    !raw ||
    raw.length > MAX_COMPARE_URL_SLUG_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    UNSAFE_OBJECT_KEYS.has(raw.toLowerCase())
  ) {
    return false;
  }
  const parsed = parseCompareToken(raw);
  if (!parsed.slug || UNSAFE_OBJECT_KEYS.has(parsed.slug.toLowerCase())) {
    return false;
  }
  if (!SAFE_COMPARE_URL_SLUG_RE.test(parsed.slug)) {
    return false;
  }
  if (
    parsed.variantKey &&
    (UNSAFE_OBJECT_KEYS.has(parsed.variantKey.toLowerCase()) ||
      !SAFE_COMPARE_URL_SLUG_RE.test(parsed.variantKey))
  ) {
    return false;
  }
  return true;
}

/**
 * Pure client-side parser for `/compare` URL selection query parameters
 * (`?slugs=`, `?cat=`, `?category=`, `?empty=`) when `/compare` is served from
 * ISR without reading server `searchParams` (DOS/Rate#7080).
 */
export function parseCompareUrlSelection(
  input: unknown
): ParsedCompareUrlSelection {
  const emptyResult: ParsedCompareUrlSelection = {
    slugs: [],
    variantHints: Object.create(null) as Record<string, string>,
    category: null,
    hasExplicitEmpty: false,
    hasSelectionParams: false,
    selectionKey: '',
    rawPreset: null,
    rawWeights: null,
  };
  if (input === null || input === undefined) return emptyResult;

  try {
    let params: URLSearchParams;
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) return emptyResult;
      const withoutQuestion = trimmed.startsWith('?')
        ? trimmed.slice(1)
        : trimmed;
      if (!withoutQuestion) return emptyResult;
      params = new URLSearchParams(
        withoutQuestion.slice(0, MAX_COMPARE_URL_QUERY_LENGTH)
      );
    } else if (
      typeof URLSearchParams === 'function' &&
      input instanceof URLSearchParams
    ) {
      params = input;
    } else {
      return emptyResult;
    }

    const rawSlugs = params.get('slugs');
    const slugs: string[] = [];
    const seen = new Set<string>();
    if (
      typeof rawSlugs === 'string' &&
      rawSlugs.length > 0 &&
      !HAS_CONTROL_CHAR_RE.test(rawSlugs) &&
      !HAS_LONE_SURROGATE_RE.test(rawSlugs)
    ) {
      const bounded = sliceUtf16Safe(rawSlugs, MAX_COMPARE_URL_CSV_LENGTH);
      for (const part of bounded.split(',')) {
        const token = part.trim();
        if (!token || !isSafeCompareUrlToken(token) || seen.has(token)) {
          continue;
        }
        seen.add(token);
        slugs.push(token);
        if (slugs.length >= MAX_COMPARE_ITEMS) break;
      }
    }

    const rawCategory = compareCategoryParam({
      category: params.get('category') ?? undefined,
      cat: params.get('cat') ?? undefined,
    });
    const category =
      rawCategory && isCanonicalCategorySlug(rawCategory) ? rawCategory : null;

    const rawEmpty = params.get('empty');
    const cleanedEmpty =
      typeof rawEmpty === 'string' &&
      rawEmpty.length <= 32 &&
      !HAS_CONTROL_CHAR_RE.test(rawEmpty) &&
      !HAS_LONE_SURROGATE_RE.test(rawEmpty)
        ? rawEmpty.trim().toLowerCase()
        : '';
    const hasExplicitEmpty =
      slugs.length === 0 && (cleanedEmpty === '1' || cleanedEmpty === 'true');

    const variantHints = Object.create(null) as Record<string, string>;
    const hintKeyParts: string[] = [];
    let hintCount = 0;
    for (const [key, value] of params.entries()) {
      if (hintCount >= MAX_COMPARE_VARIANT_HINTS) break;
      if (
        !key.startsWith('variant.') ||
        key.length > MAX_COMPARE_URL_SLUG_LENGTH + 8 ||
        UNSAFE_OBJECT_KEYS.has(key.toLowerCase()) ||
        HAS_CONTROL_CHAR_RE.test(key) ||
        HAS_LONE_SURROGATE_RE.test(key)
      ) {
        continue;
      }
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        value.length > MAX_COMPARE_URL_SLUG_LENGTH ||
        HAS_CONTROL_CHAR_RE.test(value) ||
        HAS_LONE_SURROGATE_RE.test(value)
      ) {
        continue;
      }
      const trimmedVal = value.trim();
      setOwnProperty(variantHints, key, trimmedVal);
      hintKeyParts.push(`${key}=${trimmedVal}`);
      hintCount += 1;
    }
    hintKeyParts.sort();

    const hasSelectionParams =
      slugs.length > 0 || category !== null || hasExplicitEmpty;
    const hintSuffix =
      hintKeyParts.length > 0 ? `|${hintKeyParts.join('&')}` : '';
    const selectionKey =
      slugs.length > 0
        ? `slugs:${slugs.join(',')}${hintSuffix}`
        : hasExplicitEmpty
          ? `empty:${category ?? ''}`
          : category
            ? `cat:${category}`
            : '';

    const rawPreset = params.get('preset');
    const rawWeights = params.get('weights');

    return {
      slugs,
      variantHints,
      category,
      hasExplicitEmpty,
      hasSelectionParams,
      selectionKey,
      rawPreset:
        typeof rawPreset === 'string' &&
        !HAS_CONTROL_CHAR_RE.test(rawPreset) &&
        !HAS_LONE_SURROGATE_RE.test(rawPreset)
          ? rawPreset
          : null,
      rawWeights:
        typeof rawWeights === 'string' &&
        !HAS_CONTROL_CHAR_RE.test(rawWeights) &&
        !HAS_LONE_SURROGATE_RE.test(rawWeights)
          ? rawWeights
          : null,
    };
  } catch {
    return emptyResult;
  }
}

export function hasCompareUrlSelectionParams(input: unknown): boolean {
  return parseCompareUrlSelection(input).hasSelectionParams;
}

export function shouldShowCompareCategoryErrorBanner(
  status: CompareCategoryFetchResult['status'],
  localDefaultsCount: number
): boolean {
  return status === 'error' && localDefaultsCount === 0;
}

export async function fetchCompareSelectionFromApi(
  slugs: readonly string[],
  variantHints: Readonly<Record<string, string>>,
  locale: string,
  signal: AbortSignal,
  isCancelled: () => boolean = () => false
): Promise<CompareSelectionFetchResult> {
  if (isCancelled() || isCompareSignalAborted(signal)) {
    return { status: 'aborted' };
  }
  const query = new URLSearchParams();
  query.set('slugs', slugs.join(','));
  query.set('locale', toFormatLocale(locale));
  for (const [key, value] of Object.entries(variantHints)) {
    if (key.startsWith('variant.') && typeof value === 'string' && value) {
      query.set(key, value);
    }
  }
  let fetchPromise: Promise<Response>;
  try {
    fetchPromise = Promise.resolve(
      fetch(`/api/compare-selection?${query.toString()}`, {
        signal,
        redirect: 'error',
      })
    );
  } catch (syncErr) {
    fetchPromise = Promise.reject(syncErr);
  }

  try {
    const racedFetch = await raceCompareWithSignal(fetchPromise, signal);
    if (racedFetch.aborted || isCancelled() || isCompareSignalAborted(signal)) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopCompare);
      return { status: 'aborted' };
    }
    const bounded = await readBoundedCompareJsonResponse(
      racedFetch.value,
      signal
    );
    if (!bounded.ok) {
      return bounded.aborted || isCancelled() || isCompareSignalAborted(signal)
        ? { status: 'aborted' }
        : { status: 'error' };
    }
    if (
      !isPlainRecord(bounded.value) ||
      hasCompareUnsafeOwnKey(bounded.value)
    ) {
      return { status: 'error' };
    }
    const okProp = readSafeOwnPropStrict(bounded.value, 'ok');
    const productsProp = readSafeOwnPropStrict(bounded.value, 'products');
    if (
      !okProp.ok ||
      okProp.value !== true ||
      !productsProp.ok ||
      !safeIsArray(productsProp.value)
    ) {
      return { status: 'error' };
    }
    const products: CompareProductTitleInput[] = [];
    forEachOwnArrayEntry(productsProp.value, MAX_COMPARE_ITEMS, (entry) => {
      if (!isPlainRecord(entry) || hasCompareUnsafeOwnKey(entry)) return;
      const slugProp = readSafeOwnPropStrict(entry, 'slug');
      if (
        !slugProp.ok ||
        typeof slugProp.value !== 'string' ||
        !slugProp.value.trim()
      ) {
        return;
      }
      products.push(entry as unknown as CompareProductTitleInput);
    });
    const itemSlugProp = readSafeOwnPropStrict(bounded.value, 'itemSlugBySlug');
    let itemSlugBySlug: Record<string, string> | null = null;
    if (
      itemSlugProp.ok &&
      isPlainRecord(itemSlugProp.value) &&
      !hasCompareUnsafeOwnKey(itemSlugProp.value)
    ) {
      const safeMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(itemSlugProp.value)) {
        if (
          k &&
          !UNSAFE_OBJECT_KEYS.has(k.toLowerCase()) &&
          typeof v === 'string' &&
          v.trim()
        ) {
          setOwnProperty(safeMap, k, v);
        }
      }
      itemSlugBySlug = safeMap;
    }
    return { status: 'ok', products, itemSlugBySlug };
  } catch {
    return isCompareSignalAborted(signal) || isCancelled()
      ? { status: 'aborted' }
      : { status: 'error' };
  }
}

export async function fetchCompareCategoryProducts(
  category: CanonicalCategorySlug,
  locale: string,
  signal: AbortSignal,
  isCancelled: () => boolean = () => false
): Promise<CompareCategoryFetchResult> {
  if (isCancelled() || isCompareSignalAborted(signal)) {
    return { status: 'aborted' };
  }
  let fetchPromise: Promise<Response>;
  try {
    fetchPromise = Promise.resolve(
      fetch(
        `/api/v1/rate/products?category=${encodeURIComponent(category)}&limit=${MAX_COMPARE_AUTOCOMPLETE_ITEMS}&locale=${encodeURIComponent(toFormatLocale(locale))}`,
        { signal, redirect: 'error' }
      )
    );
  } catch (syncErr) {
    fetchPromise = Promise.reject(syncErr);
  }

  try {
    const racedFetch = await raceCompareWithSignal(fetchPromise, signal);
    if (racedFetch.aborted || isCancelled() || isCompareSignalAborted(signal)) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopCompare);
      return { status: 'aborted' };
    }
    const bounded = await readBoundedCompareJsonResponse(
      racedFetch.value,
      signal
    );
    if (!bounded.ok) {
      return bounded.aborted || isCancelled() || isCompareSignalAborted(signal)
        ? { status: 'aborted' }
        : { status: 'error' };
    }
    const parsed = parseCompareAutocompleteAnswer(
      bounded.value,
      category,
      locale
    );
    if (parsed === null) {
      return { status: 'error' };
    }
    return { status: 'ok', products: parsed };
  } catch {
    return isCompareSignalAborted(signal) || isCancelled()
      ? { status: 'aborted' }
      : { status: 'error' };
  }
}

export async function fetchCompareFullProductRow(
  slug: string,
  requestLocale: string,
  signal: AbortSignal,
  isCancelled: () => boolean = () => false
): Promise<CompareProductTitleInput | null> {
  if (isCancelled() || isCompareSignalAborted(signal)) {
    return null;
  }
  let fetchPromise: Promise<Response>;
  try {
    fetchPromise = Promise.resolve(
      fetch(
        `/api/v1/rate/products/${encodeURIComponent(slug)}?locale=${encodeURIComponent(requestLocale)}`,
        { signal, redirect: 'error' }
      )
    );
  } catch (syncErr) {
    fetchPromise = Promise.reject(syncErr);
  }

  try {
    const racedFetch = await raceCompareWithSignal(fetchPromise, signal);
    if (racedFetch.aborted || isCancelled() || isCompareSignalAborted(signal)) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopCompare);
      return null;
    }
    const bounded = await readBoundedCompareJsonResponse(
      racedFetch.value,
      signal
    );
    if (!bounded.ok || isCancelled() || isCompareSignalAborted(signal)) {
      return null;
    }
    return parseCompareFullProductAnswer(bounded.value, slug);
  } catch {
    return null;
  }
}

export interface CompareRemoteSearchOwnership {
  readonly mountedRef: { current: boolean };
  readonly generationRef: { current: number };
}

export interface CompareRemoteSearchCallbacks {
  readonly setRemoteResults: (rows: CompareProductTitleInput[]) => void;
  readonly setIsSearching: (searching: boolean) => void;
}

export async function runCompareRemoteAutocompleteSearch(options: {
  readonly activeCategory: CanonicalCategorySlug;
  readonly q: string;
  readonly locale: string;
  readonly controller: AbortController;
  readonly generation: number;
  readonly ownership: CompareRemoteSearchOwnership;
  readonly callbacks: CompareRemoteSearchCallbacks;
}): Promise<'committed' | 'aborted' | 'error'> {
  const {
    activeCategory,
    q,
    locale,
    controller,
    generation,
    ownership,
    callbacks,
  } = options;
  const isOwner = (): boolean =>
    ownership.mountedRef.current &&
    ownership.generationRef.current === generation &&
    !isCompareSignalAborted(controller.signal);

  if (!isOwner()) {
    return 'aborted';
  }

  callbacks.setIsSearching(true);
  try {
    let fetchPromise: Promise<Response>;
    try {
      fetchPromise = Promise.resolve(
        fetch(
          `/api/v1/rate/products?category=${encodeURIComponent(activeCategory)}&q=${encodeURIComponent(q)}&limit=8&locale=${encodeURIComponent(toFormatLocale(locale))}`,
          { signal: controller.signal, redirect: 'error' }
        )
      );
    } catch (syncErr) {
      fetchPromise = Promise.reject(syncErr);
    }

    const racedFetch = await raceCompareWithSignal(
      fetchPromise,
      controller.signal
    );
    if (racedFetch.aborted || !isOwner()) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noopCompare);
      return 'aborted';
    }
    const bounded = await readBoundedCompareJsonResponse(
      racedFetch.value,
      controller.signal
    );
    if (!bounded.ok) {
      return bounded.aborted || !isOwner() ? 'aborted' : 'error';
    }
    if (!isOwner()) {
      return 'aborted';
    }
    const parsed = parseCompareAutocompleteAnswer(
      bounded.value,
      activeCategory,
      locale
    );
    if (parsed === null) {
      return 'error';
    }
    if (!isOwner()) {
      return 'aborted';
    }
    callbacks.setRemoteResults(parsed);
    return 'committed';
  } catch {
    // Ignore abort and network errors
    return isCompareSignalAborted(controller.signal) || !isOwner()
      ? 'aborted'
      : 'error';
  } finally {
    if (isOwner() && !controller.signal.aborted) {
      callbacks.setIsSearching(false);
    }
  }
}

export function planCompareItemLookupBatch(
  candidateSlugs: readonly string[],
  itemSlugBySlug: Readonly<Record<string, string>> | null | undefined,
  clientItemSlugs: Readonly<Record<string, string>>,
  failures: ReadonlyMap<string, CompareItemLookupFailure>,
  now: number
): { readyToFetch: string[]; earliestRetryAt: number } {
  const readyToFetch: string[] = [];
  let earliestRetryAt = Number.POSITIVE_INFINITY;
  for (const slug of candidateSlugs) {
    if (
      !slug ||
      lookupCompareOwnSlug(itemSlugBySlug, slug) ||
      Object.hasOwn(clientItemSlugs, slug)
    ) {
      continue;
    }
    const failure = failures.get(slug);
    const attempts = failure?.attempts ?? 0;
    if (attempts >= MAX_COMPARE_ITEM_LOOKUP_ATTEMPTS) continue;
    const retryAt = failure?.retryAt ?? 0;
    if (now >= retryAt) {
      readyToFetch.push(slug);
    } else if (retryAt < earliestRetryAt) {
      earliestRetryAt = retryAt;
    }
  }
  return { readyToFetch, earliestRetryAt };
}

export function applyCompareItemLookupOutcomes(
  entries: ReadonlyArray<readonly [string, string | null]>,
  failures: Map<string, CompareItemLookupFailure>,
  finishedAt: number,
  initialEarliestRetryAt = Number.POSITIVE_INFINITY
): { confirmed: Array<[string, string]>; nextRetryAt: number } {
  const confirmed: Array<[string, string]> = [];
  let nextRetryAt = initialEarliestRetryAt;
  for (const [slug, resolved] of entries) {
    if (resolved) {
      failures.delete(slug);
      confirmed.push([slug, resolved]);
    } else {
      const prevAttempts = failures.get(slug)?.attempts ?? 0;
      const attempts = prevAttempts + 1;
      const delayMs = COMPARE_ITEM_LOOKUP_RETRY_MS * 2 ** prevAttempts;
      const retryAt = finishedAt + delayMs;
      failures.set(slug, { attempts, retryAt });
      if (
        attempts < MAX_COMPARE_ITEM_LOOKUP_ATTEMPTS &&
        retryAt < nextRetryAt
      ) {
        nextRetryAt = retryAt;
      }
    }
  }
  return { confirmed, nextRetryAt };
}

export type CompareProductTitleInput = MasterProduct & {
  readonly display_name?: string | null;
};

/**
 * Prefers the API-supplied localized `display_name` when present, falling back
 * to `withFormattedDisplayName` for server-hydrated or mock records.
 */
export function withResolvedCompareDisplayName<
  T extends CompareProductTitleInput,
>(
  product: T,
  locale?: string | null,
  options?: Parameters<typeof withFormattedDisplayName>[2]
): T {
  const apiDisplayName =
    typeof product.display_name === 'string' ? product.display_name.trim() : '';
  if (apiDisplayName) {
    return apiDisplayName === product.name
      ? product
      : { ...product, name: apiDisplayName };
  }
  return withFormattedDisplayName(product, locale, options);
}

export { cancelUnreadResponseBody };

/** A retry render can join an existing lookup. Only its owner may settle it. */
export function startCompareItemLookup(
  slug: string,
  inFlight: Map<string, AbortController>,
  onSettled: (slug: string, itemSlug: string | null) => void,
  fetchProduct: typeof fetch = fetch
): void {
  if (inFlight.has(slug)) return;
  const controller = new AbortController();
  inFlight.set(slug, controller);
  const timeout = setTimeout(() => {
    settle(null);
    controller.abort();
  }, COMPARE_ITEM_LOOKUP_TIMEOUT_MS);

  function settle(itemSlug: string | null) {
    if (inFlight.get(slug) !== controller) return;
    clearTimeout(timeout);
    controller.signal.onabort = null;
    inFlight.delete(slug);
    if (!controller.signal.aborted) onSettled(slug, itemSlug);
  }

  controller.signal.onabort = () => settle(null);
  void (async () => {
    let itemSlug: string | null = null;
    try {
      let fetchPromise: Promise<Response>;
      try {
        fetchPromise = Promise.resolve(
          fetchProduct(`/api/v1/rate/products/${encodeURIComponent(slug)}`, {
            signal: controller.signal,
            redirect: 'error',
          })
        );
      } catch (syncErr) {
        fetchPromise = Promise.reject(syncErr);
      }
      const racedFetch = await raceCompareWithSignal(
        fetchPromise,
        controller.signal
      );
      if (racedFetch.aborted) {
        fetchPromise.then((lateRes) => {
          cancelUnreadResponseBody(lateRes);
        }, noopCompare);
      } else {
        const bounded = await readBoundedCompareJsonResponse(
          racedFetch.value,
          controller.signal
        );
        if (bounded.ok && !isCompareSignalAborted(controller.signal)) {
          itemSlug = parseCompareItemLookupAnswer(true, bounded.value, slug);
        }
      }
    } catch {
      // A failed request or body read follows the same per-slug backoff.
    }
    settle(itemSlug);
  })();
}

export type CompareReplaceTranslate = (key: 'replaceDeviceBtn') => string;

export type CompareAddSlotTranslate = (
  key: 'addSameCategoryTitle',
  values: { unit: string }
) => string;

export function resolveCompareReplaceButtonA11y(
  t: CompareReplaceTranslate,
  options: {
    productName: unknown;
    isReplacing: boolean;
  }
): {
  visibleLabel: string;
  ariaLabel: string;
  ariaPressed: boolean;
} {
  const visibleLabel = t('replaceDeviceBtn')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(COMPARE_CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanName =
    typeof options.productName === 'string'
      ? options.productName
          .replace(/[\r\n\t]+/g, ' ')
          .replace(COMPARE_CONTROL_CHARS_RE, '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  return {
    visibleLabel,
    ariaLabel:
      cleanName && visibleLabel
        ? `${visibleLabel}: ${cleanName}`
        : visibleLabel || cleanName,
    ariaPressed: Boolean(options.isReplacing),
  };
}

export function resolveCompareAddSlotAriaLabel(
  t: CompareAddSlotTranslate,
  unitLabel: string
): string {
  return t('addSameCategoryTitle', { unit: unitLabel })
    .replace(/[\r\n\t]+/g, ' ')
    .replace(COMPARE_CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const COMPARE_AUTOCOMPLETE_LIST_ID = 'compare-autocomplete-listbox';
export const COMPARE_AUTOCOMPLETE_HEADING_ID = 'compare-autocomplete-heading';

export function resolveCompareAutocompleteA11y(options: {
  dropdownOpen: boolean;
  productCount: number;
  activeReplaceIndex: number | null;
  maxItems?: number;
}): {
  role: 'combobox';
  ariaAutocomplete: 'list';
  ariaExpanded: boolean;
  ariaControls: string;
  disabled: boolean;
} {
  const max = options.maxItems ?? MAX_COMPARE_ITEMS;
  const canOpen =
    options.productCount < max || options.activeReplaceIndex !== null;
  return {
    role: 'combobox',
    ariaAutocomplete: 'list',
    ariaExpanded: Boolean(options.dropdownOpen && canOpen),
    ariaControls: COMPARE_AUTOCOMPLETE_LIST_ID,
    disabled: !canOpen,
  };
}

export function shouldDismissCompareOnOutsidePointerDown(
  target: { closest?: (selector: string) => unknown } | null | undefined,
  isInsideSearchBox: boolean
): boolean {
  if (isInsideSearchBox) return false;
  if (
    target &&
    typeof target.closest === 'function' &&
    target.closest('[data-compare-slot-trigger]')
  ) {
    return false;
  }
  return true;
}

export function shouldDismissCompareOnFocusOut(
  relatedTarget: { closest?: (selector: string) => unknown } | null | undefined,
  isInsideSearchBox: boolean
): boolean {
  if (!relatedTarget || isInsideSearchBox) return false;
  if (
    typeof relatedTarget.closest === 'function' &&
    relatedTarget.closest('[data-compare-slot-trigger]')
  ) {
    return false;
  }
  return true;
}

export function nextCompareReplaceState(
  currentReplaceIndex: number | null,
  clickedIndex: number
): {
  replaceIndex: number | null;
  dropdownOpen: boolean;
} {
  if (currentReplaceIndex === clickedIndex) {
    return { replaceIndex: null, dropdownOpen: false };
  }
  return { replaceIndex: clickedIndex, dropdownOpen: true };
}

export const COMPARE_REPLACE_FOCUS_DELAY_MS = 50;

export interface CompareReplaceFocusTimerRef {
  current: ReturnType<typeof setTimeout> | null;
}

export interface CompareReplaceIndexRef {
  current: number | null;
}

export function cancelPendingCompareReplaceFocus(
  timerRef: CompareReplaceFocusTimerRef,
  scheduledReplaceRef?: CompareReplaceIndexRef
): void {
  if (timerRef.current !== null) {
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }
  if (scheduledReplaceRef) {
    scheduledReplaceRef.current = null;
  }
}

export function syncCompareReplaceFocusState(options: {
  timerRef: CompareReplaceFocusTimerRef;
  activeReplaceRef: CompareReplaceIndexRef;
  scheduledReplaceRef: CompareReplaceIndexRef;
  activeReplaceIndex: number | null;
}): void {
  const {
    timerRef,
    activeReplaceRef,
    scheduledReplaceRef,
    activeReplaceIndex,
  } = options;
  activeReplaceRef.current = activeReplaceIndex;
  if (
    activeReplaceIndex === null ||
    activeReplaceIndex !== scheduledReplaceRef.current
  ) {
    cancelPendingCompareReplaceFocus(timerRef, scheduledReplaceRef);
  }
}

export function scheduleCompareReplaceFocus(options: {
  timerRef: CompareReplaceFocusTimerRef;
  activeReplaceRef: CompareReplaceIndexRef;
  scheduledReplaceRef: CompareReplaceIndexRef;
  expectedReplaceIndex: number | null;
  focusInput: () => void;
  delayMs?: number;
}): void {
  const {
    timerRef,
    activeReplaceRef,
    scheduledReplaceRef,
    expectedReplaceIndex,
    focusInput,
    delayMs = COMPARE_REPLACE_FOCUS_DELAY_MS,
  } = options;
  cancelPendingCompareReplaceFocus(timerRef, scheduledReplaceRef);
  activeReplaceRef.current = expectedReplaceIndex;
  if (expectedReplaceIndex === null) {
    return;
  }
  scheduledReplaceRef.current = expectedReplaceIndex;
  timerRef.current = setTimeout(() => {
    timerRef.current = null;
    const stillActive =
      activeReplaceRef.current === expectedReplaceIndex &&
      scheduledReplaceRef.current === expectedReplaceIndex;
    scheduledReplaceRef.current = null;
    if (stillActive) {
      focusInput();
    }
  }, delayMs);
}

export function sanitizeCompareMerchantCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10_000_000, Math.round(num));
}

export const COMPARE_CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const COMPARE_COPIED_LINK_RESET_MS = 2_000;
export const COMPARE_COPIED_MARKDOWN_RESET_MS = 2_200;
export const COMPARE_WATCHED_ALL_TOAST_RESET_MS = 2_200;
export const MAX_COMPARE_EXPORT_URL_LENGTH = 2_048;
export const MAX_COMPARE_EXPORT_FILENAME_LENGTH = 128;

const MAX_COMPARE_CLIPBOARD_TIMEOUT_MS = 60_000;
const MAX_COMPARE_TOAST_RESET_MS = 60_000;
const UNSAFE_COMPARE_FILENAME_CHARS_RE = /[/\\:*?"<>|]+/g;
const COMPARE_UNSET = Symbol('compare-unset');

export interface CompareClipboardLike {
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface CompareClipboardDeps {
  readonly navigator?: unknown;
  readonly clipboard?: unknown;
  readonly timeoutMs?: number;
  readonly setTimeoutFn?: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface CompareDownloadAnchorLike {
  href: string;
  download: string;
  rel?: string;
  style?: { display?: string } | null;
  parentNode?: {
    readonly removeChild?: (node: CompareDownloadAnchorLike) => unknown;
  } | null;
  click: () => void;
  remove?: () => void;
}

export interface CompareDownloadBodyLike {
  readonly appendChild?: (node: CompareDownloadAnchorLike) => unknown;
  readonly removeChild?: (node: CompareDownloadAnchorLike) => unknown;
}

export interface CompareDownloadDocumentLike {
  readonly createElement?: (tagName: string) => CompareDownloadAnchorLike;
  readonly body?: CompareDownloadBodyLike | null;
}

export interface CompareDownloadUrlLike {
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
}

export interface CompareFileDownloadDeps {
  readonly BlobCtor?: typeof Blob;
  readonly URLObj?: CompareDownloadUrlLike | null;
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
  readonly document?: CompareDownloadDocumentLike | null;
}

export function sanitizeCompareMarkdownCell(
  value: unknown,
  fallback = '-'
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = sliceUtf16Safe(
    stripLoneSurrogates(value)
      .replace(COMPARE_CONTROL_CHARS_RE, ' ')
      .replace(/\|/g, '-')
      .replace(/\s+/g, ' ')
      .trim(),
    160
  ).trim();
  return cleaned || fallback;
}

export function sanitizeCompareExportUrl(rawUrl: unknown): string {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_COMPARE_EXPORT_URL_LENGTH * 2 ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return '';
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\\]/u.test(trimmed)) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return '';
    }
    const normalized = parsed.toString().replace(/\|/g, '%7C');
    if (
      normalized.length > MAX_COMPARE_EXPORT_URL_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(normalized) ||
      HAS_LONE_SURROGATE_RE.test(normalized)
    ) {
      return '';
    }
    return normalized;
  } catch {
    return '';
  }
}

function readSafeCompareLocationHref(): string {
  try {
    if (typeof window === 'undefined' || !window) return '';
    const loc = window.location;
    if (!loc || typeof loc !== 'object') return '';
    return typeof loc.href === 'string' ? loc.href : '';
  } catch {
    return '';
  }
}

function trimOuterCompareFilenameChars(value: string): string {
  let start = 0;
  let end = value.length;
  while (
    start < end &&
    (value.charCodeAt(start) === 45 || value.charCodeAt(start) === 46)
  ) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 45 || value.charCodeAt(end - 1) === 46)
  ) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function sanitizeCompareFilenameSegment(
  raw: unknown,
  maxSegmentLen: number
): string {
  if (typeof raw !== 'string') return '';
  const bounded = sliceUtf16Safe(raw, Math.max(maxSegmentLen * 4, 256));
  const cleaned = stripLoneSurrogates(bounded)
    .replace(COMPARE_CONTROL_CHARS_RE, '')
    .replace(UNSAFE_COMPARE_FILENAME_CHARS_RE, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-');
  const trimmed = trimOuterCompareFilenameChars(cleaned);
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return '';
  }
  const sliced = trimOuterCompareFilenameChars(
    sliceUtf16Safe(trimmed, maxSegmentLen)
  );
  return sliced && sliced !== '.' && sliced !== '..' ? sliced : '';
}

function sanitizeCompareExportExtension(ext: unknown): string {
  if (typeof ext !== 'string') return 'txt';
  const cleaned = stripLoneSurrogates(sliceUtf16Safe(ext, 32))
    .replace(COMPARE_CONTROL_CHARS_RE, '')
    .trim()
    .replace(/^\.+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8);
  return cleaned || 'txt';
}

export function sanitizeCompareExportFilename(
  category: unknown,
  slugs: readonly unknown[],
  ext: unknown,
  maxLen: number = MAX_COMPARE_EXPORT_FILENAME_LENGTH
): string {
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 24
      ? Math.min(255, Math.floor(maxLen))
      : MAX_COMPARE_EXPORT_FILENAME_LENGTH;
  const safeCategory = sanitizeCompareFilenameSegment(category, 32) || 'items';
  const safeExt = sanitizeCompareExportExtension(ext);
  const safeSlugs: string[] = [];
  if (safeIsArray(slugs)) {
    forEachOwnArrayEntry(slugs, 16, (entry) => {
      const seg = sanitizeCompareFilenameSegment(entry, 48);
      if (seg) {
        appendItem(safeSlugs, seg);
      }
    });
  }
  const slugPart = safeSlugs.length > 0 ? safeSlugs.join('-vs-') : 'export';
  const extSuffix = `.${safeExt}`;
  const stemCandidate = `rate-compare-${safeCategory}-${slugPart}`;
  const full = `${stemCandidate}${extSuffix}`;
  if (full.length <= safeMaxLen) {
    return full;
  }
  const maxStemLen = Math.max(12, safeMaxLen - extSuffix.length);
  const boundedStem =
    trimOuterCompareFilenameChars(sliceUtf16Safe(stemCandidate, maxStemLen)) ||
    'rate-compare';
  return `${boundedStem}${extSuffix}`;
}

export function clearCompareToastTimer(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void
): void {
  try {
    const pending = timerRef.current;
    timerRef.current = null;
    if (pending === null || pending === undefined) return;
    const clearFn =
      typeof clearTimeoutFn === 'function'
        ? clearTimeoutFn
        : typeof clearTimeout === 'function'
          ? clearTimeout
          : null;
    clearFn?.(pending);
  } catch {
    // Ignore timer cleanup errors
  }
}

export function scheduleCompareToastReset(options: {
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly mountedRef: { readonly current: boolean };
  readonly onReset: () => void;
  readonly delayMs: number;
  readonly setTimeoutFn?: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}): void {
  clearCompareToastTimer(options.timerRef, options.clearTimeoutFn);
  try {
    if (!options.mountedRef.current) return;
  } catch {
    return;
  }
  const safeDelay =
    typeof options.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? Math.min(MAX_COMPARE_TOAST_RESET_MS, Math.floor(options.delayMs))
      : COMPARE_COPIED_LINK_RESET_MS;
  const scheduleFn =
    typeof options.setTimeoutFn === 'function'
      ? options.setTimeoutFn
      : typeof setTimeout === 'function'
        ? (cb: () => void, ms: number) => setTimeout(cb, ms)
        : null;
  if (!scheduleFn) return;
  try {
    let fired = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handle = scheduleFn(() => {
      fired = true;
      if (timer !== null && options.timerRef.current === timer) {
        options.timerRef.current = null;
      }
      try {
        if (!options.mountedRef.current) return;
        options.onReset();
      } catch {
        // Ignore state reset errors
      }
    }, safeDelay);
    if (handle !== null && handle !== undefined) {
      timer = handle;
      if (!fired) {
        options.timerRef.current = handle;
      }
    }
  } catch {
    options.timerRef.current = null;
  }
}

export async function writeCompareClipboardText(
  text: string,
  deps?: CompareClipboardDeps
): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false;

  let hasDeps = false;
  let clipboardOverride: unknown = COMPARE_UNSET;
  let navOverride: unknown = COMPARE_UNSET;
  let safeTimeoutMs = COMPARE_CLIPBOARD_WRITE_TIMEOUT_MS;
  let scheduleTimeout:
    ((cb: () => void, ms: number) => ReturnType<typeof setTimeout>) | null =
    null;
  let clearFn: ((timer: ReturnType<typeof setTimeout>) => void) | null = null;

  try {
    if (deps !== undefined && deps !== null) {
      if (typeof deps !== 'object' || safeIsArray(deps)) {
        return false;
      }
      hasDeps = true;
    }
    if (hasDeps && Object.hasOwn(deps!, 'clipboard')) {
      clipboardOverride = deps!.clipboard;
    }
    if (hasDeps && Object.hasOwn(deps!, 'navigator')) {
      navOverride = deps!.navigator;
    }
    if (hasDeps && Object.hasOwn(deps!, 'timeoutMs')) {
      const rawTimeout = deps!.timeoutMs;
      if (
        typeof rawTimeout === 'number' &&
        Number.isFinite(rawTimeout) &&
        rawTimeout > 0
      ) {
        safeTimeoutMs = Math.max(
          1,
          Math.min(MAX_COMPARE_CLIPBOARD_TIMEOUT_MS, Math.floor(rawTimeout))
        );
      }
    }
    const rawSetTimeoutFn =
      hasDeps && Object.hasOwn(deps!, 'setTimeoutFn')
        ? deps!.setTimeoutFn
        : undefined;
    if (typeof rawSetTimeoutFn === 'function') {
      scheduleTimeout = rawSetTimeoutFn;
    } else if (typeof setTimeout === 'function') {
      scheduleTimeout = (cb, ms) => setTimeout(cb, ms);
    }
    const rawClearTimeoutFn =
      hasDeps && Object.hasOwn(deps!, 'clearTimeoutFn')
        ? deps!.clearTimeoutFn
        : undefined;
    if (typeof rawClearTimeoutFn === 'function') {
      clearFn = rawClearTimeoutFn;
    } else if (typeof clearTimeout === 'function') {
      clearFn = (timer) => clearTimeout(timer);
    }
  } catch {
    return false;
  }

  let clipboard: unknown = null;
  let writeTextFn: CompareClipboardLike['writeText'] | undefined;
  try {
    if (clipboardOverride !== COMPARE_UNSET) {
      clipboard = clipboardOverride;
    } else {
      const nav =
        navOverride !== COMPARE_UNSET
          ? navOverride
          : typeof navigator !== 'undefined'
            ? navigator
            : undefined;
      if (nav === null || typeof nav !== 'object' || safeIsArray(nav)) {
        return false;
      }
      clipboard = (nav as { clipboard?: unknown }).clipboard;
    }
    if (
      clipboard === null ||
      typeof clipboard !== 'object' ||
      safeIsArray(clipboard)
    ) {
      return false;
    }
    const candidate = (clipboard as CompareClipboardLike).writeText;
    if (typeof candidate !== 'function') {
      return false;
    }
    writeTextFn = candidate;
  } catch {
    return false;
  }

  let writePromise: Promise<unknown>;
  try {
    writePromise = Promise.resolve(writeTextFn.call(clipboard, text));
  } catch {
    return false;
  }
  writePromise.catch(() => {
    // Absorb late rejection if timeout settles first
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      if (scheduleTimeout) {
        try {
          let fired = false;
          const handle = scheduleTimeout(() => {
            fired = true;
            timer = null;
            finish(false);
          }, safeTimeoutMs);
          if (!fired && handle !== null && handle !== undefined) {
            timer = handle;
          }
        } catch {
          timer = null;
          finish(false);
          return;
        }
      }

      writePromise.then(
        () => finish(true),
        () => finish(false)
      );
    });
  } catch {
    return false;
  } finally {
    if (timer !== null) {
      const pendingTimer = timer;
      timer = null;
      try {
        clearFn?.(pendingTimer);
      } catch {
        // Ignore timer cleanup errors
      }
    }
  }
}

export function triggerCompareFileDownload(
  content: string,
  mimeType: string,
  filename: string,
  deps?: CompareFileDownloadDeps
): boolean {
  if (
    typeof content !== 'string' ||
    typeof mimeType !== 'string' ||
    !mimeType.trim() ||
    typeof filename !== 'string' ||
    !filename.trim() ||
    filename.length > 255 ||
    filename === '.' ||
    filename === '..' ||
    /[/\\]/.test(filename) ||
    HAS_CONTROL_CHAR_RE.test(filename) ||
    HAS_LONE_SURROGATE_RE.test(filename)
  ) {
    return false;
  }

  let hasDeps = false;
  let BlobCtor: typeof Blob | undefined;
  let doc: CompareDownloadDocumentLike | null | undefined;
  let createElementFn: CompareDownloadDocumentLike['createElement'] | undefined;
  let body: CompareDownloadBodyLike | null = null;
  let appendChildFn: ((node: CompareDownloadAnchorLike) => unknown) | undefined;
  let createUrl: ((blob: Blob) => string) | null = null;
  let revokeUrl: ((url: string) => void) | null = null;

  try {
    if (deps !== undefined && deps !== null) {
      if (typeof deps !== 'object' || safeIsArray(deps)) {
        return false;
      }
      hasDeps = true;
    }

    BlobCtor =
      hasDeps && Object.hasOwn(deps!, 'BlobCtor')
        ? deps!.BlobCtor
        : typeof Blob === 'function'
          ? Blob
          : undefined;
    if (typeof BlobCtor !== 'function') return false;

    doc =
      hasDeps && Object.hasOwn(deps!, 'document')
        ? deps!.document
        : typeof document !== 'undefined'
          ? (document as unknown as CompareDownloadDocumentLike)
          : undefined;
    if (!doc || typeof doc !== 'object' || safeIsArray(doc)) {
      return false;
    }
    const rawCreateElement = doc.createElement;
    if (typeof rawCreateElement !== 'function') {
      return false;
    }
    createElementFn = rawCreateElement;

    body = doc.body ?? null;
    if (!body || typeof body !== 'object' || safeIsArray(body)) {
      return false;
    }
    const rawAppendChild = body.appendChild;
    if (typeof rawAppendChild !== 'function') {
      return false;
    }
    appendChildFn = rawAppendChild;

    let urlObjRef: CompareDownloadUrlLike | null | undefined;
    let hasUrlObj = false;
    if (hasDeps && Object.hasOwn(deps!, 'URLObj')) {
      hasUrlObj = true;
      urlObjRef = deps!.URLObj;
    }

    if (hasDeps && Object.hasOwn(deps!, 'createObjectURL')) {
      const rawCreateUrl = deps!.createObjectURL;
      createUrl = typeof rawCreateUrl === 'function' ? rawCreateUrl : null;
    } else if (hasUrlObj) {
      if (
        urlObjRef &&
        (typeof urlObjRef === 'object' || typeof urlObjRef === 'function') &&
        !safeIsArray(urlObjRef)
      ) {
        const boundCreate = urlObjRef.createObjectURL;
        if (typeof boundCreate === 'function') {
          const targetUrlObj = urlObjRef;
          createUrl = (blob: Blob) => boundCreate.call(targetUrlObj, blob);
        }
      }
    } else if (typeof URL !== 'undefined') {
      const globalCreate = URL.createObjectURL;
      if (typeof globalCreate === 'function') {
        createUrl = (blob: Blob) => globalCreate.call(URL, blob);
      }
    }
    if (!createUrl) return false;

    try {
      if (hasDeps && Object.hasOwn(deps!, 'revokeObjectURL')) {
        const rawRevokeUrl = deps!.revokeObjectURL;
        revokeUrl = typeof rawRevokeUrl === 'function' ? rawRevokeUrl : null;
      } else if (hasUrlObj) {
        if (
          urlObjRef &&
          (typeof urlObjRef === 'object' || typeof urlObjRef === 'function') &&
          !safeIsArray(urlObjRef)
        ) {
          const boundRevoke = urlObjRef.revokeObjectURL;
          if (typeof boundRevoke === 'function') {
            const targetUrlObj = urlObjRef;
            revokeUrl = (url: string) => boundRevoke.call(targetUrlObj, url);
          }
        }
      } else if (typeof URL !== 'undefined') {
        const globalRevoke = URL.revokeObjectURL;
        if (typeof globalRevoke === 'function') {
          revokeUrl = (url: string) => globalRevoke.call(URL, url);
        }
      }
    } catch {
      revokeUrl = null;
    }
  } catch {
    return false;
  }

  let objectUrl: string | null = null;
  let anchor: CompareDownloadAnchorLike | null = null;
  let appended = false;

  try {
    const blob = new BlobCtor([content], { type: mimeType });
    const createdUrl = createUrl(blob);
    if (typeof createdUrl !== 'string' || !createdUrl) return false;
    objectUrl = createdUrl;
    anchor = createElementFn.call(doc, 'a');
    if (!anchor || typeof anchor !== 'object') {
      return false;
    }
    const anchorClick = anchor.click;
    if (typeof anchorClick !== 'function') {
      return false;
    }
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    try {
      const anchorStyle = anchor.style;
      if (anchorStyle && typeof anchorStyle === 'object') {
        anchorStyle.display = 'none';
      }
    } catch {
      // Ignore read-only or hostile anchor.style
    }
    appendChildFn.call(body, anchor);
    appended = true;
    anchorClick.call(anchor);
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended) {
      try {
        const anchorRemove = anchor.remove;
        if (typeof anchorRemove === 'function') {
          anchorRemove.call(anchor);
        } else {
          const parentNode = anchor.parentNode;
          const parentRemoveChild = parentNode?.removeChild;
          if (parentNode && typeof parentRemoveChild === 'function') {
            parentRemoveChild.call(parentNode, anchor);
          } else {
            const bodyRemoveChild = body.removeChild;
            if (typeof bodyRemoveChild === 'function') {
              bodyRemoveChild.call(body, anchor);
            }
          }
        }
      } catch {
        // Ignore DOM cleanup errors
      }
    }
    if (objectUrl) {
      try {
        revokeUrl?.(objectUrl);
      } catch {
        // Ignore revokeObjectURL errors
      }
    }
  }
}

export function buildCompareMatrixRowValues(
  products: readonly MasterProduct[],
  renderValue: (p: MasterProduct) => string
): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  if (!safeIsArray(products) || typeof renderValue !== 'function') {
    return values;
  }
  forEachOwnArrayEntry(products, 32, (entry) => {
    if (!isComparePlainRecord(entry)) return;
    const rawSlug = readCompareOwnField(entry, 'slug');
    if (typeof rawSlug !== 'string') return;
    if (
      !rawSlug.trim() ||
      rawSlug.length > 256 ||
      HAS_CONTROL_CHAR_RE.test(rawSlug) ||
      HAS_LONE_SURROGATE_RE.test(rawSlug) ||
      UNSAFE_OBJECT_KEYS.has(rawSlug.toLowerCase())
    ) {
      return;
    }
    let rendered: unknown;
    try {
      rendered = renderValue(entry as unknown as MasterProduct);
    } catch {
      return;
    }
    const safeVal =
      typeof rendered === 'string' ? stripLoneSurrogates(rendered) : '-';
    setOwnProperty(values, rawSlug, safeVal);
  });
  return values;
}

function readCompareKeySpecString(
  keySpecs: unknown,
  field: keyof KeySpecs
): string {
  if (!isComparePlainRecord(keySpecs)) return '';
  const val = readCompareOwnField(keySpecs, field);
  return typeof val === 'string' ? val : '';
}

export interface CompareMarkdownReportInput {
  readonly title: string;
  readonly auditUrlLabel: string;
  readonly rawUrl: unknown;
  readonly colSpecLabel: string;
  readonly rowUserRatingLabel: string;
  readonly rowExpertRatingLabel: string;
  readonly rowMinPriceLabel: string;
  readonly rowDealRadarLabel: string;
  readonly rowHardwareMemoryLabel: string;
  readonly rowBatteryEnergyLabel: string;
  readonly unratedShortLabel: string;
  readonly expertPrefix: string;
  readonly automatedPrefix: string;
  readonly products: readonly MasterProduct[];
  readonly locale: string;
  readonly getSignal: (slug: string) => RadarSignal | null | undefined;
}

export function buildCompareMarkdownReport(
  input: CompareMarkdownReportInput
): string {
  if (!safeIsArray(input.products) || input.products.length === 0) return '';
  const { products, locale } = input;
  const headerCols = [
    sanitizeCompareMarkdownCell(input.colSpecLabel),
    ...products.map((p) => sanitizeCompareMarkdownCell(p.name)),
  ];
  const sepCols = headerCols.map(() => '---');
  const safeAuditUrl = sanitizeCompareExportUrl(input.rawUrl);
  const lines: string[] = [
    `### ${sanitizeCompareMarkdownCell(input.title)}`,
    ...(safeAuditUrl
      ? [
          `- **${sanitizeCompareMarkdownCell(input.auditUrlLabel)}:** ${safeAuditUrl}`,
        ]
      : []),
    '',
    `| ${headerCols.join(' | ')} |`,
    `| ${sepCols.join(' | ')} |`,
    `| **${sanitizeCompareMarkdownCell(input.rowUserRatingLabel)}** | ${products
      .map((p) => {
        const r = getEffectiveRating(p);
        const cnt = resolveEffectiveReviewCount(p);
        return sanitizeCompareMarkdownCell(
          r > 0
            ? `★ ${formatScoreFixed(shownRating(p), 1)}/5.0 (${cnt} review)`
            : input.unratedShortLabel
        );
      })
      .join(' | ')} |`,
    `| **${sanitizeCompareMarkdownCell(input.rowExpertRatingLabel)}** | ${products
      .map((p) => {
        const exp5 = resolveCompareExpertRating5Shown(p);
        const prefix = isRecordAutomatedBenchmarkOnly(p)
          ? input.automatedPrefix
          : input.expertPrefix;
        return sanitizeCompareMarkdownCell(
          exp5 != null
            ? `${prefix} ${formatScoreFixed(exp5, 1)}/5.0`
            : input.unratedShortLabel
        );
      })
      .join(' | ')} |`,
    buildCompareMarkdownMinPriceRow(input.rowMinPriceLabel, products, locale),
    `| **${sanitizeCompareMarkdownCell(input.rowDealRadarLabel)}** | ${products
      .map((p) =>
        sanitizeCompareMarkdownCell(
          radarMarkdownCell(input.getSignal(p.slug), locale)
        )
      )
      .join(' | ')} |`,
    `| **${sanitizeCompareMarkdownCell(input.rowHardwareMemoryLabel)}** | ${products
      .map((p) => {
        const ram = resolveCompareRamGb(p);
        const rom = resolveCompareStorageGb(p);
        const chipPart = sanitizeCompareMarkdownCell(
          readCompareKeySpecString(p.key_specs, 'chip'),
          ''
        );
        const ramPart = ram
          ? `${ram}GB RAM`
          : sanitizeCompareMarkdownCell(
              readCompareKeySpecString(p.key_specs, 'ram'),
              ''
            );
        const storagePart = rom
          ? `${rom >= 1024 ? `${rom / 1024}TB` : `${rom}GB`}`
          : sanitizeCompareMarkdownCell(
              readCompareKeySpecString(p.key_specs, 'storage'),
              ''
            );
        const parts = [chipPart, ramPart, storagePart].filter(Boolean);
        return sanitizeCompareMarkdownCell(
          parts.length > 0 ? parts.join(' / ') : '-'
        );
      })
      .join(' | ')} |`,
    `| **${sanitizeCompareMarkdownCell(input.rowBatteryEnergyLabel)}** | ${products
      .map((p) => {
        const mah = resolveCompareBatteryMah(p);
        const batterySpec = readCompareKeySpecString(p.key_specs, 'battery');
        return sanitizeCompareMarkdownCell(
          mah ? `${mah} mAh` : batterySpec || '-'
        );
      })
      .join(' | ')} |`,
  ];
  return lines.join('\n');
}

function buildCategoryTabs(t: CompareTranslator): Array<{
  slug: CanonicalCategorySlug;
  label: string;
  unitLabel: string;
}> {
  return [
    {
      slug: 'smartphones',
      label: t('catSmartphones'),
      unitLabel: t('catSmartphonesUnit'),
    },
    {
      slug: 'tablets',
      label: t('catTablets'),
      unitLabel: t('catTabletsUnit'),
    },
    {
      slug: 'laptops',
      label: t('catLaptops'),
      unitLabel: t('catLaptopsUnit'),
    },
    {
      slug: 'smartwatches',
      label: t('catSmartwatches'),
      unitLabel: t('catSmartwatchesUnit'),
    },
    {
      slug: 'earbuds',
      label: t('catEarbuds'),
      unitLabel: t('catEarbudsUnit'),
    },
    {
      slug: 'tvs',
      label: t('catTvs'),
      unitLabel: t('catTvsUnit'),
    },
    {
      slug: 'air-conditioners',
      label: t('catAirConditioners'),
      unitLabel: t('catAirConditionersUnit'),
    },
    {
      slug: 'refrigerators',
      label: t('catRefrigerators'),
      unitLabel: t('catRefrigeratorsUnit'),
    },
    {
      slug: 'washing-machines',
      label: t('catWashingMachines'),
      unitLabel: t('catWashingMachinesUnit'),
    },
    {
      slug: 'air-purifiers',
      label: t('catAirPurifiers'),
      unitLabel: t('catAirPurifiersUnit'),
    },
    {
      slug: 'bank-savings',
      label: t('catBankSavings'),
      unitLabel: t('catBankSavingsUnit'),
    },
    {
      slug: 'internet-telecom',
      label: t('catInternetTelecom'),
      unitLabel: t('catInternetTelecomUnit'),
    },
    {
      slug: 'supplements',
      label: t('catSupplements'),
      unitLabel: t('catSupplementsUnit'),
    },
    {
      slug: 'cosmetics',
      label: t('catCosmetics'),
      unitLabel: t('catCosmeticsUnit'),
    },
    {
      slug: 'mother-baby',
      label: t('catMotherBaby'),
      unitLabel: t('catMotherBabyUnit'),
    },
    {
      slug: 'restaurants',
      label: t('catRestaurants'),
      unitLabel: t('catRestaurantsUnit'),
    },
    {
      slug: 'cafes',
      label: t('catCafes'),
      unitLabel: t('catCafesUnit'),
    },
    {
      slug: 'hotels',
      label: t('catHotels'),
      unitLabel: t('catHotelsUnit'),
    },
    {
      slug: 'homestays',
      label: t('catHomestays'),
      unitLabel: t('catHomestaysUnit'),
    },
    {
      slug: 'dental-clinics',
      label: t('catDentalClinics'),
      unitLabel: t('catDentalClinicsUnit'),
    },
    {
      slug: 'gyms-fitness',
      label: t('catGymsFitness'),
      unitLabel: t('catGymsFitnessUnit'),
    },
    {
      slug: 'spas-aesthetics',
      label: t('catSpasAesthetics'),
      unitLabel: t('catSpasAestheticsUnit'),
    },
    {
      slug: 'english-centers',
      label: t('catEnglishCenters'),
      unitLabel: t('catEnglishCentersUnit'),
    },
    {
      slug: 'credit-cards',
      label: t('catCreditCards'),
      unitLabel: t('catCreditCardsUnit'),
    },
    {
      slug: 'monitors',
      label: t('catMonitors'),
      unitLabel: t('catMonitorsUnit'),
    },
    {
      slug: 'cameras',
      label: t('catCameras'),
      unitLabel: t('catCamerasUnit'),
    },
    {
      slug: 'vps-hosting',
      label: t('catVpsHosting'),
      unitLabel: t('catVpsHostingUnit'),
    },
    {
      slug: 'real-estate-projects',
      label: t('catRealEstateProjects'),
      unitLabel: t('catRealEstateProjectsUnit'),
    },
    {
      slug: 'real-estate-developers',
      label: t('catRealEstateDevelopers'),
      unitLabel: t('catRealEstateDevelopersUnit'),
    },
    {
      slug: 'real-estate-contractors',
      label: t('catRealEstateContractors'),
      unitLabel: t('catRealEstateContractorsUnit'),
    },
    {
      slug: 'property-management',
      label: t('catPropertyManagement'),
      unitLabel: t('catPropertyManagementUnit'),
    },
    {
      slug: 'chains',
      label: t('catChains'),
      unitLabel: t('catChainsUnit'),
    },
    {
      slug: 'banks',
      label: t('catBanks'),
      unitLabel: t('catBanksUnit'),
    },
    {
      slug: 'bank-branches',
      label: t('catBankBranches'),
      unitLabel: t('catBankBranchesUnit'),
    },
    {
      slug: 'hosting-providers',
      label: t('catHostingProviders'),
      unitLabel: t('catHostingProvidersUnit'),
    },
    {
      slug: 'telecom-providers',
      label: t('catTelecomProviders'),
      unitLabel: t('catTelecomProvidersUnit'),
    },
    {
      slug: 'hospitals-clinics',
      label: t('catHospitalsClinics'),
      unitLabel: t('catHospitalsClinicsUnit'),
    },
    {
      slug: 'schools',
      label: t('catSchools'),
      unitLabel: t('catSchoolsUnit'),
    },
  ];
}

// Rows mark their spec values; renderValue hands everything but the matrix
// cells the plain text (DOS/Rate#1392).
function withPlainValues(groups: SpecGroupDef[]): SpecGroupDef[] {
  return groups.map((group) => ({
    ...group,
    rows: group.rows.map((row) => ({
      ...row,
      renderCell: row.renderValue,
      renderValue: (p: MasterProduct) => plainCompareCell(row.renderValue(p)),
    })),
  }));
}

export function buildSpecGroups(
  t: CompareTranslator,
  locale?: string | null,
  options?: { readonly isAutomatedBenchmarkOnly?: boolean }
): SpecGroupDef[] {
  const fmtLocale = toFormatLocale(locale);
  const expertPrefix = fmtLocale === 'vi' ? 'Chuyên gia' : 'Expert';
  const automatedPrefix =
    fmtLocale === 'vi' ? 'Điểm benchmark tự động' : 'Automated benchmark score';
  return withPlainValues([
    {
      id: 'market_trust',
      title: t('group0Title'),
      icon: 'starOutline',
      rows: [
        {
          id: 'rating_weighted',
          label: t('rowRatingWeighted'),
          renderValue: (p) => {
            const r = getEffectiveRating(p);
            const count = resolveEffectiveReviewCount(p);
            return r > 0
              ? t('valAuthenticReviews', {
                  rating: formatRatingValue(r, locale),
                  count,
                })
              : t('valNoReviews');
          },
          // The best mark compares the rating as shown, at one decimal, so
          // 4.89 against 4.87 (both 4.9) is a tie, not a win (#1470).
          numericValue: (p) => {
            const r = getEffectiveRating(p);
            return r > 0 ? shownRating(p) : null;
          },
          higherIsBetter: true,
        },
        {
          id: 'expert_rating',
          label: options?.isAutomatedBenchmarkOnly
            ? t('rowAutomatedBenchmarkRating')
            : t('rowExpertRating'),
          renderValue: (p) => {
            const exp5 = resolveCompareExpertRating5Shown(p);
            const prefix = isRecordAutomatedBenchmarkOnly(p)
              ? automatedPrefix
              : expertPrefix;
            return exp5 != null
              ? `${prefix} ${formatRatingAttr(exp5, locale, 1)} / ${formatDecimalMachine(5, locale, 1)}`
              : '-';
          },
          // On screen the cell is stars (rendered below); this text only
          // feeds the "differences only" check (DOS/Rate#2062).
          screenValue: (p) => {
            const exp5 = resolveCompareExpertRating5Shown(p);
            return exp5 != null
              ? `★ ${formatRatingValue(exp5, locale, 1)}`
              : '-';
          },
          // Compared on the stars as shown (one decimal), so two products
          // that show the same stars are a tie, not a win (#1470, #2062).
          numericValue: (p) => resolveCompareExpertRating5Shown(p),
          higherIsBetter: true,
        },
        {
          id: 'min_price',
          label: t('rowMinPrice'),
          renderValue: (p) => {
            if (isCompareOrganizationEntity(p)) return '-';
            const pCategorySlug = getMasterProductCategorySlug(p);
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: pCategorySlug,
              metadata: p.metadata,
            });
            return formatComparePriceVnd(
              p.min_price,
              locale,
              pCurrency,
              pCategorySlug
            );
          },
          numericValue: (p) => {
            if (isCompareOrganizationEntity(p)) return null;
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: getMasterProductCategorySlug(p),
              metadata: p.metadata,
            });
            const safe = sanitizeComparePriceVnd(p.min_price, pCurrency);
            return safe > 0 ? safe : null;
          },
          higherIsBetter: false,
        },
        {
          id: 'price_range',
          label: t('rowPriceRange'),
          renderValue: (p) => {
            if (isCompareOrganizationEntity(p)) return '-';
            const pCategorySlug = getMasterProductCategorySlug(p);
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: pCategorySlug,
              metadata: p.metadata,
            });
            const min = sanitizeComparePriceVnd(p.min_price, pCurrency);
            const max = sanitizeComparePriceVnd(p.max_price, pCurrency);
            if (min <= 0) return '-';
            if (max > min) {
              return `${formatListingPrice(min, pCurrency, locale, { categorySlug: pCategorySlug, includeUnitSuffix: false })} - ${formatListingPrice(max, pCurrency, locale, { categorySlug: pCategorySlug })}`;
            }
            return formatListingPrice(min, pCurrency, locale, {
              categorySlug: pCategorySlug,
            });
          },
        },
        {
          id: 'merchant_count',
          retailOnly: true,
          label: t('rowMerchantCount'),
          renderValue: (p) =>
            t('valSourcesCount', {
              count: sanitizeCompareMerchantCount(p.merchant_count),
            }),
          numericValue: (p) => sanitizeCompareMerchantCount(p.merchant_count),
          higherIsBetter: true,
        },
        {
          id: 'value_per_point',
          label: t('rowValuePerPoint'),
          renderValue: (p) => {
            const catSlug = getMasterProductCategorySlug(p);
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: catSlug,
              metadata: p.metadata,
            });
            if (
              pCurrency === 'PCT' ||
              isCompareOrganizationEntity(p) ||
              isServiceCategorySlug(catSlug) ||
              isPlaceCategorySlug(catSlug)
            ) {
              return '-';
            }
            const min = sanitizeComparePriceVnd(p.min_price, pCurrency);
            if (min <= 0) return '-';
            const u = getEffectiveRating(p) > 0 ? getEffectiveRating(p) : null;
            const e = resolveCompareExpertRating5(p);
            const combined5 =
              u != null && e != null
                ? u * 0.6 + e * 0.4
                : u != null
                  ? u
                  : (e ?? 0);
            if (combined5 <= 0) return '-';
            const costPerStar = Math.round(min / combined5);
            return t('valPerPoint', {
              cost: formatNumber(costPerStar, locale),
            });
          },
          numericValue: (p) => {
            const catSlug = getMasterProductCategorySlug(p);
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: catSlug,
              metadata: p.metadata,
            });
            if (
              pCurrency === 'PCT' ||
              isCompareOrganizationEntity(p) ||
              isServiceCategorySlug(catSlug) ||
              isPlaceCategorySlug(catSlug)
            ) {
              return null;
            }
            const min = sanitizeComparePriceVnd(p.min_price, pCurrency);
            if (min <= 0) return null;
            const u = getEffectiveRating(p) > 0 ? getEffectiveRating(p) : null;
            const e = resolveCompareExpertRating5(p);
            const combined5 =
              u != null && e != null
                ? u * 0.6 + e * 0.4
                : u != null
                  ? u
                  : (e ?? 0);
            return combined5 > 0 ? Math.round(min / combined5) : null;
          },
          higherIsBetter: false,
        },
        {
          id: 'daily_cost_2y',
          retailOnly: true,
          label: t('rowDailyCost2y'),
          renderValue: (p) => {
            const catSlug = getMasterProductCategorySlug(p);
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: catSlug,
              metadata: p.metadata,
            });
            if (
              pCurrency === 'PCT' ||
              isCompareOrganizationEntity(p) ||
              isServiceCategorySlug(catSlug) ||
              isWaveE3CategorySlug(catSlug) ||
              isPlaceCategorySlug(catSlug)
            ) {
              return '-';
            }
            const min = sanitizeComparePriceVnd(p.min_price, pCurrency);
            if (min <= 0) return '-';
            const daily = Math.round(min / 730);
            return t('valPerDay', { cost: formatNumber(daily, locale) });
          },
          numericValue: (p) => {
            const catSlug = getMasterProductCategorySlug(p);
            const pCurrency = resolveListingPriceCurrency({
              categorySlug: catSlug,
              metadata: p.metadata,
            });
            if (
              pCurrency === 'PCT' ||
              isCompareOrganizationEntity(p) ||
              isServiceCategorySlug(catSlug) ||
              isWaveE3CategorySlug(catSlug) ||
              isPlaceCategorySlug(catSlug)
            ) {
              return null;
            }
            const min = sanitizeComparePriceVnd(p.min_price, pCurrency);
            return min > 0 ? Math.round(min / 730) : null;
          },
          higherIsBetter: false,
        },
      ],
    },
    {
      id: 'display',
      title: '1. Display',
      icon: 'phone',
      rows: [
        {
          id: 'display_size',
          label: t('rowDisplaySize'),
          appliesTo: (tpl) => tpl.screen,
          renderValue: (p) => {
            const size = resolveCompareDisplaySizeInch(p);
            return size != null ? `${size}"` : '-';
          },
          numericValue: (p) => resolveCompareDisplaySizeInch(p),
          higherIsBetter: true,
        },
        {
          id: 'display_type',
          label: t('rowDisplayType'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const keySpecs = (p.key_specs || {}) as KeySpecs;
            return specPart(specs.display?.type || keySpecs.screen || '-');
          },
        },
        {
          id: 'display_resolution',
          label: t('rowDisplayResolution'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const res = specs.display?.resolution || '-';
            // A resolution text that already names its density keeps it
            // once (DOS/Rate#1214).
            const ppi =
              specs.display?.ppi && !/ppi\b/i.test(res)
                ? ` (${specs.display.ppi} ppi)`
                : '';
            return res === '-' && !ppi ? '-' : `${specPart(res)}${ppi}`;
          },
          numericValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.display?.ppi ? Number(specs.display.ppi) : null;
          },
          higherIsBetter: true,
        },
        {
          id: 'display_refresh',
          label: t('rowDisplayRefresh'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.display?.refresh_rate_hz
              ? `${specs.display.refresh_rate_hz} Hz`
              : '-';
          },
          numericValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.display?.refresh_rate_hz
              ? Number(specs.display.refresh_rate_hz)
              : null;
          },
          higherIsBetter: true,
        },
        {
          id: 'display_protection',
          label: t('rowDisplayProtection'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.display?.protection,
              specs.display?.features,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
      ],
    },
    {
      id: 'hardware',
      title: '2. Hardware',
      icon: 'cpu',
      rows: [
        {
          id: 'hw_chipset',
          label: t('rowHwChipset'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const keySpecs = (p.key_specs || {}) as KeySpecs;
            return specPart(specs.hardware?.chipset || keySpecs.chip || '-');
          },
        },
        {
          id: 'hw_cpu_gpu',
          appliesTo: (tpl) => specFieldApplies(tpl, 'hardware', 'cpu'),
          label: t('rowHwCpuGpu'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [specs.hardware?.cpu, specs.hardware?.gpu].filter(
              Boolean
            );
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
        {
          id: 'hw_ram',
          appliesTo: (tpl) => tpl.ram,
          label: t('rowHwRam'),
          renderValue: (p) => {
            const ram = resolveCompareRamGb(p);
            return ram != null ? `${ram} GB` : '-';
          },
          numericValue: (p) => resolveCompareRamGb(p),
          higherIsBetter: true,
        },
        {
          id: 'hw_storage',
          appliesTo: (tpl) => tpl.storage,
          label: t('rowHwStorage'),
          renderValue: (p) => {
            const rom = resolveCompareStorageGb(p);
            if (!rom) return '-';
            return rom >= 1024 ? `${rom / 1024} TB` : `${rom} GB`;
          },
          numericValue: (p) => resolveCompareStorageGb(p),
          higherIsBetter: true,
        },
        {
          id: 'hw_os_exp',
          appliesTo: (tpl) =>
            specFieldApplies(tpl, 'hardware', 'os') ||
            specFieldApplies(tpl, 'hardware', 'storage_expansion'),
          label: t('rowHwOsExp'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specPart(specs.hardware?.os),
              specs.hardware?.storage_expansion
                ? t('valCardSlotPrefix', {
                    value: specPart(
                      normalizeStorageExpansion(
                        specs.hardware.storage_expansion
                      )
                    ),
                  })
                : null,
            ].filter(Boolean);
            return parts.length > 0 ? parts.join(' | ') : '-';
          },
        },
      ],
    },
    {
      id: 'camera',
      title: '3. Camera',
      icon: 'camera',
      rows: [
        {
          id: 'cam_main',
          label: t('rowCamMain'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const keySpecs = (p.key_specs || {}) as KeySpecs;
            return specPart(
              specs.camera?.main_camera || keySpecs.camera || '-'
            );
          },
        },
        {
          id: 'cam_second',
          label: t('rowCamSecond'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specPart(specs.camera?.second_camera || '-');
          },
        },
        {
          id: 'cam_third_fourth',
          label: t('rowCamThirdFourth'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.camera?.third_camera,
              specs.camera?.fourth_camera,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' + ') : '-';
          },
        },
        {
          id: 'cam_video',
          label: t('rowCamVideo'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.camera?.video_recording,
              specs.camera?.flash,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
        {
          id: 'cam_front',
          label: t('rowCamFront'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specPart(specs.camera?.front_camera || '-');
          },
        },
      ],
    },
    {
      id: 'battery',
      title: '4. Battery',
      icon: 'batteryHalf',
      rows: [
        {
          id: 'bat_capacity',
          label: t('rowBatCapacity'),
          renderValue: (p) => {
            const mah = resolveCompareBatteryMah(p);
            return mah != null ? `${mah} mAh` : '-';
          },
          numericValue: (p) => resolveCompareBatteryMah(p),
          higherIsBetter: true,
        },
        {
          id: 'bat_fast_charge',
          label: t('rowBatFastCharge'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.battery?.fast_charging_w
              ? `${specs.battery.fast_charging_w} W`
              : '-';
          },
          numericValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.battery?.fast_charging_w
              ? Number(specs.battery.fast_charging_w)
              : null;
          },
          higherIsBetter: true,
        },
        {
          id: 'bat_details',
          label: t('rowBatDetails'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            // Each part marked on its own, the catalogue prefix left out
            // (DOS/Rate#1392).
            const parts = [
              specPart(specs.battery?.type),
              specPart(specs.battery?.charging),
              specs.battery?.reverse_charging
                ? t('valReverseChargePrefix', {
                    value: formatBoolPart(specs.battery.reverse_charging, t),
                  })
                : null,
            ].filter(Boolean);
            return parts.length > 0 ? parts.join(' | ') : '-';
          },
        },
      ],
    },
    {
      id: 'design',
      title: '5. Design',
      icon: 'aspectRatio',
      rows: [
        {
          id: 'design_dim',
          label: t('rowDesignDim'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specPart(specs.design?.dimensions || '-');
          },
        },
        {
          id: 'design_weight',
          label: t('rowDesignWeight'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.design?.weight_g ? `${specs.design.weight_g} g` : '-';
          },
          numericValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specs.design?.weight_g
              ? Number(specs.design.weight_g)
              : null;
          },
          higherIsBetter: false,
        },
        {
          id: 'design_materials',
          label: t('rowDesignMaterials'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specPart(
              specs.design?.materials || specs.design?.build || '-'
            );
          },
        },
        {
          id: 'design_resistance',
          label: t('rowDesignResistance'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specPart(specs.design?.resistance || '-');
          },
        },
        {
          id: 'design_bio_colors',
          label: t('rowDesignBioColors'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            // Color names in the page's language (DOS/Rate#2634).
            const colorNames = localizeColorNames(
              specs.design?.colors && specs.design.colors.length > 0
                ? specs.design.colors
                : p.colors,
              locale ?? undefined
            );
            const colors = colorNames.length > 0 ? colorNames.join(', ') : null;
            const parts = [
              specPart(specs.design?.biometrics),
              colors ? t('valColorsPrefix', { value: specPart(colors) }) : null,
            ].filter(Boolean);
            return parts.length > 0 ? parts.join(' | ') : '-';
          },
        },
      ],
    },
    {
      id: 'cellular',
      title: '6. Cellular',
      icon: 'reception4',
      rows: [
        {
          id: 'cell_5g',
          appliesTo: (tpl) => tpl.has5g,
          label: t('rowCell5g'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            // Unknown stays empty, not "4G LTE" (DOS/Rate#1193).
            const has5g = known5g(specs.cellular?.has_5g, p.has_5g);
            if (has5g === true) return t('valHas5g');
            return has5g === false ? t('val4gLte') : '-';
          },
        },
        {
          id: 'cell_sim',
          label: t('rowCellSim'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.cellular?.sim_type,
              specs.cellular?.technology,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
        {
          id: 'cell_bands',
          label: t('rowCellBands'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.cellular?.bands_5g,
              specs.cellular?.data_speed,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
      ],
    },
    {
      id: 'connectivity',
      title: '7. Connectivity',
      icon: 'globe',
      rows: [
        {
          id: 'conn_wlan_bt',
          label: t('rowConnWlanBt'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.connectivity?.wlan
                ? `Wi-Fi: ${specs.connectivity.wlan}`
                : null,
              specs.connectivity?.bluetooth
                ? `BT: ${specs.connectivity.bluetooth}`
                : null,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
        {
          id: 'conn_nfc',
          appliesTo: (tpl) => specFieldApplies(tpl, 'connectivity', 'nfc'),
          label: t('rowConnNfc'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return formatBoolPart(specs.connectivity?.nfc, t);
          },
        },
        {
          id: 'conn_usb_gps',
          label: t('rowConnUsbGps'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.connectivity?.usb,
              specs.connectivity?.location,
              specs.connectivity?.sensors,
            ].filter(Boolean);
            return parts.map(specPart).join(' | ') || '-';
          },
        },
      ],
    },
    {
      id: 'multimedia',
      title: '8. Multimedia',
      icon: 'volumeUp',
      rows: [
        {
          id: 'mm_speaker',
          label: t('rowMmSpeaker'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            return specPart(specs.multimedia?.loudspeaker || '-');
          },
        },
        {
          id: 'mm_jack_audio',
          label: t('rowMmJackAudio'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const jack =
              specs.multimedia?.headphone_jack_35mm !== undefined
                ? `3.5mm: ${formatBoolPart(specs.multimedia.headphone_jack_35mm, t)}`
                : null;
            const parts = [
              jack,
              specPart(specs.multimedia?.audio_features),
            ].filter(Boolean);
            return parts.length > 0 ? parts.join(' | ') : '-';
          },
        },
      ],
    },
    {
      id: 'availability',
      title: '9. Availability',
      icon: 'calendar3',
      rows: [
        {
          id: 'avail_announced',
          label: t('rowAvailAnnounced'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [
              specs.availability?.announced,
              specs.availability?.status,
            ].filter(Boolean);
            return parts.length > 0 ? parts.map(specPart).join(' | ') : '-';
          },
        },
        {
          id: 'avail_msrp',
          retailOnly: true,
          label: t('rowAvailMsrp'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            const parts = [specs.availability?.prices_msrp, p.model_key].filter(
              Boolean
            );
            return parts.map(specPart).join(' | ') || '-';
          },
        },
      ],
    },
    {
      id: 'regulatory',
      title: '10. Regulatory',
      icon: 'shieldCheck',
      rows: [
        {
          id: 'reg_cert',
          label: t('rowRegCert'),
          renderValue: (p) => {
            const specs = (p.specifications || {}) as ProductSpecifications;
            // Parts marked one by one: a prefixed "-" stays catalogue text.
            const parts = [
              specPart(specs.regulatory?.certifications),
              specPart(specs.regulatory?.fcc_approval),
              specs.regulatory?.sar_head
                ? t('valSarHeadPrefix', {
                    value: specPart(specs.regulatory.sar_head),
                  })
                : null,
              specs.regulatory?.sar_body
                ? t('valSarBodyPrefix', {
                    value: specPart(specs.regulatory.sar_body),
                  })
                : null,
            ].filter(Boolean);
            return parts.length > 0 ? parts.join(' | ') : '-';
          },
        },
      ],
    },
  ]);
}

/**
 * The spec groups and rows a category's template has, in its order, so an
 * earbud shows no screen, RAM or camera row and a watch no 5G row
 * (DOS/Rate#1142, DOS/Rate#1166). The market group always comes first.
 */
export function filterSpecGroupsForCategory(
  groups: readonly SpecGroupDef[],
  categorySlug: string
): SpecGroupDef[] {
  const template = getCategorySpecTemplate(categorySlug);
  const nonRetail =
    isPlaceCategorySlug(categorySlug) ||
    isOrganizationCategorySlug(categorySlug);
  const order = (id: string) =>
    id === 'market_trust' ? -1 : template.groups.indexOf(id as SpecGroupKey);
  return groups
    .filter((group) => order(group.id) !== -1 || group.id === 'market_trust')
    .sort((a, b) => order(a.id) - order(b.id))
    .map((group) => ({
      ...group,
      rows: group.rows.filter(
        (row) =>
          !(nonRetail && row.retailOnly) && (row.appliesTo?.(template) ?? true)
      ),
    }))
    .filter((group) => group.rows.length > 0);
}

/**
 * Synthesizes a dynamic `custom_fields` compare group from the union of
 * sanitized `specifications.custom_fields` keys across compared products
 * (DOS/Rate#1980). Returns `null` when no product carries custom fields.
 */
export function buildCustomFieldsCompareGroup(
  products: readonly MasterProduct[],
  categorySlug: string,
  locale: string
): SpecGroupDef | null {
  const sanitizedByProduct = new Map<MasterProduct, CustomFields>();
  const entryCache = new Map<
    MasterProduct,
    Map<string, CustomFieldDisplayRow | null>
  >();
  const allKeys = new Set<string>();
  for (const product of products) {
    const safe = sanitizeCustomFields(
      (product.specifications as ProductSpecifications | null | undefined)
        ?.custom_fields
    );
    if (!safe) continue;
    sanitizedByProduct.set(product, safe);
    for (const key of Object.keys(safe)) {
      allKeys.add(key);
    }
  }
  if (allKeys.size === 0) return null;

  const readEntry = (
    p: MasterProduct,
    key: string
  ): CustomFieldDisplayRow | null => {
    const safe = sanitizedByProduct.get(p);
    if (!safe || !Object.hasOwn(safe, key)) return null;
    let perProduct = entryCache.get(p);
    if (!perProduct) {
      perProduct = new Map();
      entryCache.set(p, perProduct);
    }
    if (perProduct.has(key)) return perProduct.get(key) ?? null;
    const entry = formatCustomFieldEntry(key, safe[key], locale);
    perProduct.set(key, entry);
    return entry;
  };

  const orderedKeys = orderCustomFieldKeys(allKeys, categorySlug);
  const rows: SpecRowDef[] = orderedKeys.map((key) => {
    const higherIsBetter = customFieldHigherIsBetter(key);
    return {
      id: `custom_${key}`,
      label: customFieldLabel(key, locale),
      renderValue: (p) => readEntry(p, key)?.value ?? '-',
      renderLocalizedCell: (p) => {
        const entry = readEntry(p, key);
        if (!entry) return { text: '-' };
        return entry.lang
          ? { text: entry.value, lang: entry.lang }
          : { text: entry.value };
      },
      ...(higherIsBetter !== undefined
        ? {
            numericValue: (p: MasterProduct) =>
              readEntry(p, key)?.numericValue ?? null,
            higherIsBetter,
          }
        : {}),
    };
  });

  return {
    id: 'custom_fields',
    title: customFieldsGroupHeading(locale, categorySlug),
    icon: 'cardChecklist',
    rows,
  };
}

/**
 * Inserts a synthesized `custom_fields` group immediately after `market_trust`
 * (and before `availability`/`regulatory`) without altering `filterSpecGroupsForCategory`.
 */
export function mergeCustomFieldsCompareGroup(
  baseGroups: readonly SpecGroupDef[],
  customGroup: SpecGroupDef | null
): SpecGroupDef[] {
  if (!customGroup || customGroup.rows.length === 0) {
    return [...baseGroups];
  }
  const marketIdx = baseGroups.findIndex((g) => g.id === 'market_trust');
  const insertAt = marketIdx >= 0 ? marketIdx + 1 : 0;
  return [
    ...baseGroups.slice(0, insertAt),
    customGroup,
    ...baseGroups.slice(insertAt),
  ];
}

function CompareUrlSelectionSync({
  onSync,
  retryTick,
}: {
  readonly onSync: (
    selection: ParsedCompareUrlSelection,
    forceRetry?: boolean
  ) => void;
  readonly retryTick: number;
}) {
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();
  const lastRetryTickRef = useRef(retryTick);
  useEffect(() => {
    const forceRetry = lastRetryTickRef.current !== retryTick;
    lastRetryTickRef.current = retryTick;
    const parsed = parseCompareUrlSelection(searchKey);
    onSync(parsed, forceRetry);
  }, [searchKey, retryTick, onSync]);
  return null;
}

// Rows already displayed in every desktop column header (<thead>) and mobile
// product card (price, buyer stars, expert stars) are omitted from the matrix
// body while remaining in buildSpecGroups for non-matrix callers (DOS/Rate#7033).
const HEADER_DUPLICATE_MATRIX_ROW_IDS: ReadonlySet<string> = new Set([
  'rating_weighted',
  'expert_rating',
  'min_price',
]);

export default function CompareWorkspace({
  initialProducts,
  catalogCandidates: baseCatalogCandidates,
  initialCategory = 'smartphones',
  hasExplicitCategory = false,
  hasExplicitSlugs = false,
  hasExplicitEmpty = false,
  locale = 'vi',
  itemSlugBySlug,
  layout = 'compare',
  initialWeightMode = 'default',
  initialCategoryWeights,
  initialShowWeightSliders = false,
}: CompareWorkspaceProps) {
  const t = useTranslations('compare');
  const router = useRouter();
  const specDict = useMemo(() => getSpecUiDictionary(locale), [locale]);
  const categoryTabs = useMemo(() => buildCategoryTabs(t), [t]);
  const [urlCategoryCandidates, setUrlCategoryCandidates] = useState<
    MasterProduct[]
  >([]);
  const catalogCandidates = useMemo(() => {
    if (urlCategoryCandidates.length === 0) return baseCatalogCandidates;
    const seen = new Set(baseCatalogCandidates.map((c) => c.slug));
    const merged = [...baseCatalogCandidates];
    for (const candidate of urlCategoryCandidates) {
      if (candidate?.slug && !seen.has(candidate.slug)) {
        seen.add(candidate.slug);
        merged.push(candidate);
      }
    }
    return merged;
  }, [baseCatalogCandidates, urlCategoryCandidates]);
  const lastHandledUrlSelectionKeyRef = useRef<string | null>(null);
  const urlSelectionControllerRef = useRef<AbortController | null>(null);
  const [isUrlSelectionPending, setIsUrlSelectionPending] = useState(() => {
    if (layout !== 'compare' || typeof window === 'undefined') return false;
    const parsed = parseCompareUrlSelection(window.location.search);
    return (
      parsed.slugs.length > 0 ||
      (parsed.category !== null && !parsed.hasExplicitEmpty)
    );
  });
  const [urlSelectionError, setUrlSelectionError] = useState(false);
  const [urlSelectionRetryTick, setUrlSelectionRetryTick] = useState(0);
  const pendingUrlWeightsRef = useRef<{
    rawPreset: string | null;
    rawWeights: string | null;
  }>({ rawPreset: null, rawWeights: null });
  const [activeCategory, setActiveCategory] = useState<CanonicalCategorySlug>(
    () =>
      initialProducts.length > 0
        ? getMasterProductCategorySlug(initialProducts[0]!)
        : initialCategory
  );
  const [storedProducts, setProducts] = useState<MasterProduct[]>(() => {
    const targetCat =
      initialProducts.length > 0
        ? getMasterProductCategorySlug(initialProducts[0]!)
        : initialCategory;
    const sameCat = initialProducts.filter(
      (p) => getMasterProductCategorySlug(p) === targetCat
    );
    if (hasExplicitSlugs) return sameCat;
    return dedupeCompareProductsByItem(
      sameCat,
      buildCompareVersusSlugMap(
        [...catalogCandidates, ...initialProducts],
        itemSlugBySlug
      )
    );
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [categorySearchQuery, setCategorySearchQuery] = useState('');
  const categoryPickerRef = useRef<HTMLDivElement | null>(null);
  const categoryPickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const [remoteResults, setRemoteResults] = useState<MasterProduct[] | null>(
    null
  );
  const [isSearching, setIsSearching] = useState(false);
  const mountedRef = useRef(true);
  const remoteSearchGenerationRef = useRef(0);
  const copiedLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchedAllToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const copiedLinkSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      remoteSearchGenerationRef.current += 1;
      copiedLinkSeqRef.current += 1;
      urlSelectionControllerRef.current?.abort();
      urlSelectionControllerRef.current = null;
      lastHandledUrlSelectionKeyRef.current = null;
      clearCompareToastTimer(copiedLinkTimerRef);
      clearCompareToastTimer(watchedAllToastTimerRef);
    };
  }, []);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [replaceIndex, setReplaceIndex] = useState<number | null>(null);
  const [showDiffOnly, setShowDiffOnly] = useState(false);
  const [highlightWinners, setHighlightWinners] = useState(true);
  const [specsExpanded, setSpecsExpanded] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const [stickyHeaderVisible, setStickyHeaderVisible] = useState(false);
  const [stickyElevated, setStickyElevated] = useState(false);
  const [stickyTopOffset, setStickyTopOffset] = useState(73);
  const [copiedLink, setCopiedLink] = useState(false);
  const specMatrixId = useId();
  const specCollapseBtnRef = useRef<HTMLButtonElement | null>(null);
  const specCollapseRafRef = useRef<number | null>(null);
  const wasSpecsExpandedRef = useRef(false);
  const shouldScrollOnCollapseRef = useRef(false);
  const prevSyncedCategoryRef = useRef<CanonicalCategorySlug>(activeCategory);
  const matrixCardRef = useRef<HTMLDivElement | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const stickyScrollRef = useRef<HTMLDivElement | null>(null);
  const stickyProgressRef = useRef<HTMLSpanElement | null>(null);
  const stickyProgressRatioRef = useRef(0);
  const scrollSyncSourceRef = useRef<'table' | 'sticky' | null>(null);
  const scrollSyncRafRef = useRef<number | null>(null);
  const [weightMode, setWeightMode] =
    useState<ActiveWeightMode>(initialWeightMode);
  const [categoryWeights, setCategoryWeights] =
    useState<CategoryCriterionWeights>(() => {
      const cat =
        initialProducts.length > 0
          ? getMasterProductCategorySlug(initialProducts[0]!)
          : initialCategory;
      if (initialCategoryWeights) {
        return normalizeCategoryWeights(cat, initialCategoryWeights)
          .sliderWeights;
      }
      if (initialWeightMode !== 'default' && initialWeightMode !== 'custom') {
        return normalizeCategoryWeights(
          cat,
          resolveCategoryPreset(cat, initialWeightMode).weights
        ).sliderWeights;
      }
      return defaultCategoryWeights(cat);
    });
  const [showWeightSliders, setShowWeightSliders] = useState(
    initialShowWeightSliders
  );
  const radarIndex = useDealRadarIndex();
  // Every row, verdict and export reads the category's view of a product,
  // like the product page (DOS/Rate#1166).
  const products = useMemo(
    () =>
      storedProducts.map((p) => applyCategorySpecTemplate(activeCategory, p)),
    [storedProducts, activeCategory]
  );
  const scoredCompareCriteria = useMemo(
    () =>
      scoredCategoryCriteriaForProducts(
        activeCategory,
        products.map((p) => ({ product: p }))
      ),
    [activeCategory, products]
  );
  const availableComparePresets = useMemo(
    () =>
      availableCategoryUseCasePresets(activeCategory, scoredCompareCriteria),
    [activeCategory, scoredCompareCriteria]
  );
  const canWeighCompare =
    layout === 'compare' &&
    products.length >= 2 &&
    availableComparePresets.length > 0;

  const replaceCompareWeightQuery = useCallback(
    (
      cat: CanonicalCategorySlug,
      nextMode: ActiveWeightMode,
      nextWeights: CategoryCriterionWeights,
      available: readonly RatingCriterionKey[]
    ) => {
      if (typeof window === 'undefined' || layout !== 'compare') return;
      const merged =
        available.length > 0
          ? mergeUseCaseQueryIntoSearch(
              window.location.search,
              cat,
              nextMode,
              nextWeights,
              available
            )
          : mergeUseCaseQueryIntoSearch(
              window.location.search,
              cat,
              'default',
              defaultCategoryWeights(cat),
              []
            );
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${merged}`
      );
    },
    [layout]
  );

  useEffect(() => {
    if (layout !== 'compare' || isUrlSelectionPending) return;
    if (!canWeighCompare) {
      if (weightMode !== 'default' || showWeightSliders) {
        const defaults = defaultCategoryWeights(activeCategory);
        setWeightMode('default');
        setShowWeightSliders(false);
        setCategoryWeights(defaults);
        replaceCompareWeightQuery(activeCategory, 'default', defaults, []);
      }
      return;
    }
    if (
      weightMode !== 'default' &&
      (isDefaultCategoryWeights(
        activeCategory,
        weightMode,
        categoryWeights,
        scoredCompareCriteria
      ) ||
        (weightMode !== 'custom' &&
          !availableComparePresets.some((p) => p.id === weightMode)))
    ) {
      const defaults = defaultCategoryWeights(activeCategory);
      setWeightMode('default');
      setCategoryWeights(defaults);
      replaceCompareWeightQuery(
        activeCategory,
        'default',
        defaults,
        scoredCompareCriteria
      );
    }
  }, [
    layout,
    isUrlSelectionPending,
    canWeighCompare,
    weightMode,
    categoryWeights,
    showWeightSliders,
    activeCategory,
    availableComparePresets,
    scoredCompareCriteria,
    replaceCompareWeightQuery,
  ]);

  const handleSelectComparePreset = (presetId: UseCasePresetId) => {
    const preset = resolveCategoryPreset(activeCategory, presetId);
    const norm = normalizeCategoryWeights(
      activeCategory,
      preset.weights,
      scoredCompareCriteria
    );
    setWeightMode(preset.id);
    setCategoryWeights(norm.sliderWeights);
    replaceCompareWeightQuery(
      activeCategory,
      preset.id,
      norm.sliderWeights,
      scoredCompareCriteria
    );
  };

  const handleUpdateCompareWeight = (key: RatingCriterionKey, val: number) => {
    const candidate: CategoryCriterionWeights = {
      ...categoryWeights,
      [key]: sanitizeSliderWeight(val, categoryWeights[key] ?? 0),
    };
    const normalized = normalizeCategoryWeights(
      activeCategory,
      candidate,
      scoredCompareCriteria
    );
    const collapsesToDefault =
      normalized.wasAllZeroReset ||
      isDefaultCategoryWeights(
        activeCategory,
        'custom',
        normalized.sliderWeights,
        scoredCompareCriteria
      );
    const nextMode: ActiveWeightMode = collapsesToDefault
      ? 'default'
      : 'custom';
    const nextWeights = collapsesToDefault
      ? defaultCategoryWeights(activeCategory)
      : normalized.sliderWeights;
    setWeightMode(nextMode);
    setCategoryWeights(nextWeights);
    replaceCompareWeightQuery(
      activeCategory,
      nextMode,
      nextWeights,
      scoredCompareCriteria
    );
  };

  const handleResetCompareWeights = () => {
    handleSelectComparePreset('default');
  };
  // RATE_ITEM_MODEL on (the page passed a map): products the client added,
  // restored from the tray, or surfaced in Popular 1v1 Battles are read as
  // Items too, so 1v1 and product links name Canonical Items without a 308
  // (DOS/Rate#1294, #1764). Off: no map, no reads.
  const [clientItemSlugs, setClientItemSlugs] = useState<
    Record<string, string>
  >({});
  const [itemLookupRetryTick, setItemLookupRetryTick] = useState(0);
  const itemLookupFailuresRef = useRef<Map<string, CompareItemLookupFailure>>(
    new Map()
  );
  const itemLookupsRef = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const inFlight = itemLookupsRef.current;
    return () => {
      for (const controller of inFlight.values()) controller.abort();
    };
  }, []);
  const versusSlugMap = useMemo(
    () =>
      buildCompareVersusSlugMap(
        [...catalogCandidates, ...products, ...(remoteResults ?? [])],
        itemSlugBySlug,
        clientItemSlugs
      ),
    [
      catalogCandidates,
      products,
      remoteResults,
      itemSlugBySlug,
      clientItemSlugs,
    ]
  );
  const popularBattles = useMemo(
    () =>
      resolveComparePopularBattles(
        catalogCandidates,
        activeCategory,
        versusSlugMap,
        3
      ),
    [catalogCandidates, activeCategory, versusSlugMap]
  );
  useEffect(() => {
    const candidates = new Set([
      ...products.map((p) => p.slug),
      ...popularBattles.flatMap((b) => [b.productA.slug, b.productB.slug]),
      ...(remoteResults ?? []).map((p) => p.slug),
    ]);
    const inFlight = itemLookupsRef.current;
    for (const [slug, controller] of inFlight) {
      if (
        !itemSlugBySlug ||
        !candidates.has(slug) ||
        lookupCompareOwnSlug(itemSlugBySlug, slug)
      ) {
        controller.abort();
      }
    }
    if (!itemSlugBySlug) return;
    const failures = itemLookupFailuresRef.current;
    const { readyToFetch, earliestRetryAt } = planCompareItemLookupBatch(
      [...candidates],
      itemSlugBySlug,
      clientItemSlugs,
      failures,
      Date.now()
    );
    const replan = () => setItemLookupRetryTick((tick) => tick + 1);
    for (const slug of readyToFetch) {
      startCompareItemLookup(slug, inFlight, (completedSlug, itemSlug) => {
        const { nextRetryAt } = applyCompareItemLookupOutcomes(
          [[completedSlug, itemSlug]],
          failures,
          Date.now()
        );
        if (itemSlug) {
          setClientItemSlugs((prev) => {
            const next = { ...prev };
            setCompareOwnSlug(next, completedSlug, itemSlug);
            return next;
          });
        } else if (Number.isFinite(nextRetryAt)) {
          replan();
        }
      });
    }
    if (Number.isFinite(earliestRetryAt)) {
      const timer = setTimeout(
        replan,
        Math.max(0, earliestRetryAt - Date.now())
      );
      return () => clearTimeout(timer);
    }
  }, [
    itemSlugBySlug,
    products,
    popularBattles,
    remoteResults,
    clientItemSlugs,
    itemLookupRetryTick,
  ]);
  const allExpertScoredAreAutomated = useMemo(() => {
    const expertScored = products.filter(
      (p) => resolveCompareExpertRating5Shown(p) != null
    );
    return (
      expertScored.length > 0 &&
      expertScored.every((p) => isRecordAutomatedBenchmarkOnly(p))
    );
  }, [products]);
  const allSpecGroups = useMemo(
    () =>
      buildSpecGroups(t, locale, {
        isAutomatedBenchmarkOnly: allExpertScoredAreAutomated,
      }),
    [t, locale, allExpertScoredAreAutomated]
  );
  const specGroups = useMemo(() => {
    const baseGroups = filterSpecGroupsForCategory(
      allSpecGroups,
      activeCategory
    );
    const customGroup = buildCustomFieldsCompareGroup(
      products,
      activeCategory,
      locale
    );
    return mergeCustomFieldsCompareGroup(baseGroups, customGroup);
  }, [allSpecGroups, activeCategory, products, locale]);

  // No row that every column leaves empty, no rows already surfaced in the
  // column header, and with `showDiffOnly` no row where every column agrees
  // (DOS/Rate#1186, DOS/Rate#7033).
  const visibleSpecGroups = useMemo(
    () =>
      specGroups
        .map((group) => ({
          ...group,
          rows: group.rows.filter(
            (row) =>
              !HEADER_DUPLICATE_MATRIX_ROW_IDS.has(row.id) &&
              compareRowIsShown(
                // The text the cells show, where "N/A" becomes "-", localized
                // part by part as the cells do (DOS/Rate#1392).
                products.map((p) =>
                  row.renderLocalizedCell
                    ? row.renderLocalizedCell(p).text
                    : compareCellShownText(
                        (row.screenValue ?? row.renderCell ?? row.renderValue)(
                          p
                        ),
                        locale
                      )
                ),
                showDiffOnly
              )
          ),
        }))
        .filter((group) => group.rows.length > 0),
    [specGroups, products, locale, showDiffOnly]
  );

  const progressiveSpecs = useMemo(
    () =>
      sliceProgressiveSpecGroups(
        visibleSpecGroups,
        specsExpanded || isPrinting
      ),
    [visibleSpecGroups, specsExpanded, isPrinting]
  );

  // Expand all filtered spec rows synchronously for Print / Save-as-PDF while
  // keeping the initial on-screen DOM bounded (DOS/Rate#3723).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleBeforePrint = () => {
      flushSync(() => setIsPrinting(true));
    };
    const handleAfterPrint = () => {
      setIsPrinting(false);
    };
    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('print')
        : null;
    const handleMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        flushSync(() => setIsPrinting(true));
      } else {
        setIsPrinting(false);
      }
    };
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
    mediaQuery?.addEventListener?.('change', handleMediaChange);
    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
      mediaQuery?.removeEventListener?.('change', handleMediaChange);
    };
  }, []);

  const handleToggleSpecsExpanded = useCallback(() => {
    shouldScrollOnCollapseRef.current = true;
    setSpecsExpanded((prev) => !prev);
  }, []);

  useEffect(() => {
    const wasExpanded = wasSpecsExpandedRef.current;
    wasSpecsExpandedRef.current = specsExpanded;
    const shouldScroll = shouldScrollOnCollapseRef.current;
    shouldScrollOnCollapseRef.current = false;
    if (!wasExpanded || specsExpanded || !shouldScroll) return;
    if (typeof requestAnimationFrame !== 'function') return;
    if (specCollapseRafRef.current !== null) {
      cancelAnimationFrame(specCollapseRafRef.current);
    }
    specCollapseRafRef.current = requestAnimationFrame(() => {
      specCollapseRafRef.current = null;
      specCollapseBtnRef.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => {
      if (specCollapseRafRef.current !== null) {
        cancelAnimationFrame(specCollapseRafRef.current);
        specCollapseRafRef.current = null;
      }
    };
  }, [specsExpanded]);

  useEffect(() => {
    return () => {
      if (scrollSyncRafRef.current !== null) {
        cancelAnimationFrame(scrollSyncRafRef.current);
        scrollSyncRafRef.current = null;
      }
    };
  }, []);

  const syncHorizontalScroll = useCallback((source: 'table' | 'sticky') => {
    if (
      scrollSyncSourceRef.current !== null &&
      scrollSyncSourceRef.current !== source
    ) {
      return;
    }
    const fromEl =
      source === 'table' ? tableScrollRef.current : stickyScrollRef.current;
    const toEl =
      source === 'table' ? stickyScrollRef.current : tableScrollRef.current;
    if (!fromEl || !toEl) return;

    scrollSyncSourceRef.current = source;
    const nextLeft = computeSyncedScrollLeft(
      fromEl.scrollLeft,
      fromEl.scrollWidth - fromEl.clientWidth,
      toEl.scrollWidth - toEl.clientWidth
    );
    if (Math.abs(toEl.scrollLeft - nextLeft) > 1) {
      toEl.scrollLeft = nextLeft;
    }
    if (scrollSyncRafRef.current !== null) {
      cancelAnimationFrame(scrollSyncRafRef.current);
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollSyncRafRef.current = requestAnimationFrame(() => {
        scrollSyncRafRef.current = null;
        scrollSyncSourceRef.current = null;
      });
    } else {
      scrollSyncSourceRef.current = null;
    }
  }, []);

  const handleTableHorizontalScroll = useCallback(() => {
    syncHorizontalScroll('table');
  }, [syncHorizontalScroll]);

  const handleStickyHorizontalScroll = useCallback(() => {
    syncHorizontalScroll('sticky');
  }, [syncHorizontalScroll]);

  useEffect(() => {
    if (products.length === 0) {
      setStickyHeaderVisible(false);
      setStickyElevated(false);
      stickyProgressRatioRef.current = 0;
      return;
    }
    if (typeof window === 'undefined') return;

    const matrixEl = matrixCardRef.current;
    const theadEl = tableScrollRef.current?.querySelector('thead') ?? null;
    if (!matrixEl || !theadEl) {
      setStickyHeaderVisible(false);
      setStickyElevated(false);
      stickyProgressRatioRef.current = 0;
      return;
    }

    let rafId: number | null = null;
    const navEl = document.querySelector<HTMLElement>('[data-sticky-element]');
    const resolveStickyTopOffset = () => {
      const targetNav =
        navEl && navEl.isConnected
          ? navEl
          : document.querySelector<HTMLElement>('[data-sticky-element]');
      return computeStickyDockTopOffset({
        navRect: targetNav?.getBoundingClientRect() ?? null,
        viewportWidth: window.innerWidth,
      });
    };

    const evaluateSticky = () => {
      const navbarBottom = resolveStickyTopOffset();
      const headRect = theadEl.getBoundingClientRect();
      const matrixRect = matrixEl.getBoundingClientRect();
      const stickyState = computeCompareStickyState({
        headerSentinelBottom: headRect.bottom,
        matrixBottom: matrixRect.bottom,
        navbarHeight: navbarBottom,
      });
      const ratio = Number((stickyState.progressPercent / 100).toFixed(4));
      stickyProgressRatioRef.current = ratio;
      if (stickyProgressRef.current) {
        stickyProgressRef.current.style.transform = `scaleX(${ratio})`;
      }
      setStickyTopOffset((prev) =>
        prev === navbarBottom ? prev : navbarBottom
      );
      setStickyHeaderVisible((prev) =>
        prev === stickyState.visible ? prev : stickyState.visible
      );
      setStickyElevated((prev) =>
        prev === stickyState.elevated ? prev : stickyState.elevated
      );
    };

    const scheduleEvaluate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        evaluateSticky();
      });
    };

    evaluateSticky();

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(scheduleEvaluate, {
        threshold: [0, 0.25, 0.5, 1],
      });
      observer.observe(theadEl);
      observer.observe(matrixEl);
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleEvaluate);
      resizeObserver.observe(matrixEl);
      if (navEl) {
        resizeObserver.observe(navEl);
      }
    }

    // Re-measure when NavbarDarkDynamic toggles `.header-fixed` (`top: -1px`)
    // asynchronously after a scroll frame (DOS/Rate#7238).
    let mutationObserver: MutationObserver | null = null;
    if (navEl && typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(scheduleEvaluate);
      mutationObserver.observe(navEl, {
        attributes: true,
        attributeFilter: ['class', 'style'],
      });
    }

    window.addEventListener('scroll', scheduleEvaluate, { passive: true });
    window.addEventListener('resize', scheduleEvaluate, { passive: true });

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      observer?.disconnect();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('scroll', scheduleEvaluate);
      window.removeEventListener('resize', scheduleEvaluate);
    };
  }, [
    products.length,
    activeCategory,
    progressiveSpecs.shownRows,
    specsExpanded,
    showDiffOnly,
    weightMode,
    showWeightSliders,
    isUrlSelectionPending,
    urlSelectionError,
  ]);

  useEffect(() => {
    if (!stickyHeaderVisible) return;
    syncHorizontalScroll('table');
    if (stickyProgressRef.current) {
      stickyProgressRef.current.style.transform = `scaleX(${stickyProgressRatioRef.current})`;
    }
  }, [stickyHeaderVisible, products.length, syncHorizontalScroll]);

  // A spec group's heading in the page's language, for the table and the
  // exports alike (DOS/Rate#1529); a watch's cellular heading has no "5G"
  // (DOS/Rate#1166).
  const isNonRetailCategory =
    isPlaceCategorySlug(activeCategory) ||
    isOrganizationCategorySlug(activeCategory);
  const headingDict = isNonRetailCategory
    ? getSpecUiDictionary(locale, { nonRetail: true })
    : specDict;
  const groupHeading = (group: { id: string; title: string }) =>
    group.id in headingDict.groups
      ? specGroupHeading(
          headingDict,
          group.id as SpecGroupKey,
          getCategorySpecTemplate(activeCategory).has5g
        )
      : group.title;

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const replaceFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const activeReplaceIndexRef = useRef<number | null>(null);
  const scheduledReplaceIndexRef = useRef<number | null>(null);
  const restoredTrayRef = useRef(false);

  const activeReplaceIndex =
    replaceIndex !== null && replaceIndex >= 0 && replaceIndex < products.length
      ? replaceIndex
      : null;

  useEffect(() => {
    syncCompareReplaceFocusState({
      timerRef: replaceFocusTimerRef,
      activeReplaceRef: activeReplaceIndexRef,
      scheduledReplaceRef: scheduledReplaceIndexRef,
      activeReplaceIndex,
    });
  }, [activeReplaceIndex]);

  useEffect(() => {
    return () => {
      activeReplaceIndexRef.current = null;
      cancelPendingCompareReplaceFocus(
        replaceFocusTimerRef,
        scheduledReplaceIndexRef
      );
    };
  }, []);

  const clearReplaceMode = () => {
    cancelPendingCompareReplaceFocus(
      replaceFocusTimerRef,
      scheduledReplaceIndexRef
    );
    activeReplaceIndexRef.current = null;
    setReplaceIndex(null);
  };

  const activeCategoryMeta = useMemo(
    () =>
      categoryTabs.find((tab) => tab.slug === activeCategory) ||
      categoryTabs[0]!,
    [activeCategory, categoryTabs]
  );

  // Candidates deduplicated per Item under RATE_ITEM_MODEL (#1820), then
  // strictly locked to the active category.
  const dedupedCatalogCandidates = useMemo(
    () => dedupeCompareProductsByItem(catalogCandidates, versusSlugMap),
    [catalogCandidates, versusSlugMap]
  );

  const categoryLockedCandidates = useMemo(
    () =>
      dedupedCatalogCandidates.filter(
        (c) => getMasterProductCategorySlug(c) === activeCategory
      ),
    [dedupedCatalogCandidates, activeCategory]
  );

  // Rows known to carry their full spec sheet: the page's own and the search
  // API's. A picker candidate carries only the ranking fields (DOS/Rate#1515),
  // so a candidate that joins the comparison has its sheet read from the
  // products API.
  const fullRowsRef = useRef(new Map<string, MasterProduct>());
  const fullRowsLocaleRef = useRef(toFormatLocale(locale));
  useEffect(() => {
    for (const p of initialProducts) fullRowsRef.current.set(p.slug, p);
  }, [initialProducts]);
  useEffect(() => {
    for (const p of remoteResults ?? []) fullRowsRef.current.set(p.slug, p);
  }, [remoteResults]);
  useEffect(() => {
    const requestLocale = toFormatLocale(locale);
    const known = fullRowsRef.current;
    if (fullRowsLocaleRef.current !== requestLocale) {
      fullRowsLocaleRef.current = requestLocale;
      known.clear();
      for (const p of initialProducts) known.set(p.slug, p);
    }
    if (
      storedProducts.some((p) => known.has(p.slug) && known.get(p.slug) !== p)
    ) {
      setProducts((prev) => prev.map((p) => known.get(p.slug) ?? p));
      return;
    }
    const missing = storedProducts
      .map((p) => p.slug)
      .filter((slug) => !known.has(slug));
    if (missing.length === 0) return;
    let cancelled = false;
    const controller = new AbortController();
    void Promise.all(
      missing.map((slug) =>
        fetchCompareFullProductRow(
          slug,
          requestLocale,
          controller.signal,
          () => cancelled
        )
      )
    ).then((rows) => {
      if (cancelled || controller.signal.aborted) return;
      for (const row of rows) {
        if (row) {
          known.set(
            row.slug,
            withResolvedCompareDisplayName(row, locale, {
              categorySlug: getMasterProductCategorySlug(row),
            })
          );
        }
      }
      if (rows.some(Boolean)) {
        setProducts((prev) => prev.map((p) => known.get(p.slug) ?? p));
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [storedProducts, locale, initialProducts]);

  const layoutRef = useRef(layout);
  const localeRef = useRef(locale);
  const activeCategoryRef = useRef(activeCategory);
  const initialCategoryRef = useRef(initialCategory);
  const initialProductsRef = useRef(initialProducts);
  const baseCatalogCandidatesRef = useRef(baseCatalogCandidates);
  const versusSlugMapRef = useRef(versusSlugMap);
  const itemSlugBySlugRef = useRef(itemSlugBySlug);
  const clearReplaceModeRef = useRef(clearReplaceMode);
  useEffect(() => {
    layoutRef.current = layout;
    localeRef.current = locale;
    activeCategoryRef.current = activeCategory;
    initialCategoryRef.current = initialCategory;
    initialProductsRef.current = initialProducts;
    baseCatalogCandidatesRef.current = baseCatalogCandidates;
    versusSlugMapRef.current = versusSlugMap;
    itemSlugBySlugRef.current = itemSlugBySlug;
    clearReplaceModeRef.current = clearReplaceMode;
  });

  const handleCompareUrlSelectionSync = useCallback(
    (selection: ParsedCompareUrlSelection, forceRetry = false) => {
      if (layoutRef.current !== 'compare') return;
      pendingUrlWeightsRef.current = {
        rawPreset: selection.rawPreset,
        rawWeights: selection.rawWeights,
      };
      if (!selection.hasSelectionParams) {
        const hadNonEmptySelection =
          lastHandledUrlSelectionKeyRef.current !== null &&
          lastHandledUrlSelectionKeyRef.current !== '';
        lastHandledUrlSelectionKeyRef.current = '';
        urlSelectionControllerRef.current?.abort();
        urlSelectionControllerRef.current = null;
        setIsUrlSelectionPending(false);
        setUrlSelectionError(false);
        if (hadNonEmptySelection) {
          // Navigating from ?slugs= or ?empty=1 back to bare /compare reuses
          // the same ISR RSC props in Next 16, so explicitly restore defaults.
          const defaultProducts = initialProductsRef.current;
          const defaultCat =
            defaultProducts.length > 0
              ? getMasterProductCategorySlug(defaultProducts[0]!)
              : initialCategoryRef.current;
          const dedupedDefaults = dedupeCompareProductsByItem(
            defaultProducts.filter(
              (p) => getMasterProductCategorySlug(p) === defaultCat
            ),
            buildCompareVersusSlugMap(
              [...baseCatalogCandidatesRef.current, ...defaultProducts],
              itemSlugBySlugRef.current
            )
          );
          const parsedWeights = parseUseCaseWeightsFromParams(defaultCat, {
            preset: selection.rawPreset ?? undefined,
            weights: selection.rawWeights ?? undefined,
          });
          clearReplaceModeRef.current();
          prevSyncedCategoryRef.current = defaultCat;
          setSpecsExpanded(false);
          setActiveCategory(defaultCat);
          setWeightMode(parsedWeights.mode);
          setCategoryWeights(parsedWeights.weights);
          setShowWeightSliders(false);
          setProducts(dedupedDefaults);
        } else {
          const parsedWeights = parseUseCaseWeightsFromParams(
            activeCategoryRef.current,
            {
              preset: selection.rawPreset ?? undefined,
              weights: selection.rawWeights ?? undefined,
            }
          );
          setWeightMode(parsedWeights.mode);
          setCategoryWeights(parsedWeights.weights);
        }
        return;
      }
      if (
        !forceRetry &&
        lastHandledUrlSelectionKeyRef.current === selection.selectionKey
      ) {
        const parsedWeights = parseUseCaseWeightsFromParams(
          activeCategoryRef.current,
          {
            preset: selection.rawPreset ?? undefined,
            weights: selection.rawWeights ?? undefined,
          }
        );
        setWeightMode(parsedWeights.mode);
        setCategoryWeights(parsedWeights.weights);
        return;
      }
      lastHandledUrlSelectionKeyRef.current = selection.selectionKey;
      urlSelectionControllerRef.current?.abort();
      const controller = new AbortController();
      urlSelectionControllerRef.current = controller;
      const activeLocale = localeRef.current;

      if (selection.hasExplicitEmpty) {
        const nextCat = selection.category ?? activeCategoryRef.current;
        clearReplaceModeRef.current();
        prevSyncedCategoryRef.current = nextCat;
        setIsUrlSelectionPending(false);
        setUrlSelectionError(false);
        setActiveCategory(nextCat);
        setProducts([]);
        return;
      }

      if (selection.slugs.length > 0) {
        setIsUrlSelectionPending(true);
        setUrlSelectionError(false);
        void (async () => {
          const result = await fetchCompareSelectionFromApi(
            selection.slugs,
            selection.variantHints,
            activeLocale,
            controller.signal,
            () => !mountedRef.current || controller.signal.aborted
          );
          if (controller.signal.aborted || !mountedRef.current) return;
          if (result.status === 'aborted') return;
          if (result.status === 'error') {
            setIsUrlSelectionPending(false);
            setUrlSelectionError(true);
            return;
          }

          setUrlSelectionError(false);
          if (result.products.length === 0) {
            const nextCat = selection.category ?? initialCategoryRef.current;
            const nextWeights = parseUseCaseWeightsFromParams(nextCat, {
              preset: pendingUrlWeightsRef.current.rawPreset ?? undefined,
              weights: pendingUrlWeightsRef.current.rawWeights ?? undefined,
            });
            clearReplaceModeRef.current();
            prevSyncedCategoryRef.current = nextCat;
            setSpecsExpanded(false);
            setActiveCategory(nextCat);
            setWeightMode(nextWeights.mode);
            setCategoryWeights(nextWeights.weights);
            setProducts([]);
            setIsUrlSelectionPending(false);
            return;
          }

          const formattedRows = result.products.map((row) =>
            withResolvedCompareDisplayName(row, activeLocale, {
              categorySlug: getMasterProductCategorySlug(row),
            })
          );
          const targetCat = getMasterProductCategorySlug(formattedRows[0]!);
          const sameCatRows = formattedRows.filter(
            (row) => getMasterProductCategorySlug(row) === targetCat
          );
          const seenSlugs = new Set<string>();
          const uniqueRows: MasterProduct[] = [];
          for (const row of sameCatRows) {
            if (!row.slug || seenSlugs.has(row.slug)) continue;
            seenSlugs.add(row.slug);
            fullRowsRef.current.set(row.slug, row);
            uniqueRows.push(row);
          }

          if (result.itemSlugBySlug) {
            const returnedMap = result.itemSlugBySlug;
            setClientItemSlugs((prev) => ({ ...prev, ...returnedMap }));
          }

          const parsedWeights = parseUseCaseWeightsFromParams(targetCat, {
            preset: pendingUrlWeightsRef.current.rawPreset ?? undefined,
            weights: pendingUrlWeightsRef.current.rawWeights ?? undefined,
          });

          clearReplaceModeRef.current();
          prevSyncedCategoryRef.current = targetCat;
          setSpecsExpanded(false);
          setActiveCategory(targetCat);
          setWeightMode(parsedWeights.mode);
          setCategoryWeights(parsedWeights.weights);
          setProducts(uniqueRows);
          setIsUrlSelectionPending(false);
        })();
        return;
      }

      if (selection.category) {
        const nextCat = selection.category;
        const pool = baseCatalogCandidatesRef.current;
        const localDefaults = pickCompareCategoryDefaults(
          pool,
          nextCat,
          versusSlugMapRef.current,
          3
        );
        const parsedWeights = parseUseCaseWeightsFromParams(nextCat, {
          preset: selection.rawPreset ?? undefined,
          weights: selection.rawWeights ?? undefined,
        });
        clearReplaceModeRef.current();
        prevSyncedCategoryRef.current = nextCat;
        setSpecsExpanded(false);
        setUrlSelectionError(false);
        setActiveCategory(nextCat);
        setWeightMode(parsedWeights.mode);
        setCategoryWeights(parsedWeights.weights);
        setProducts(localDefaults);
        if (localDefaults.length >= 3) {
          setIsUrlSelectionPending(false);
          return;
        }
        setIsUrlSelectionPending(true);
        void (async () => {
          const catResult = await fetchCompareCategoryProducts(
            nextCat,
            activeLocale,
            controller.signal,
            () => !mountedRef.current || controller.signal.aborted
          );
          if (controller.signal.aborted || !mountedRef.current) return;
          if (catResult.status === 'aborted') return;
          if (catResult.status === 'error') {
            setIsUrlSelectionPending(false);
            if (
              shouldShowCompareCategoryErrorBanner(
                catResult.status,
                localDefaults.length
              )
            ) {
              setUrlSelectionError(true);
            }
            return;
          }
          const fetchedRows = catResult.products;
          if (fetchedRows.length > 0) {
            setUrlCategoryCandidates((prev) => {
              const seen = new Set(prev.map((p) => p.slug));
              const next = [...prev];
              for (const row of fetchedRows) {
                if (row.slug && !seen.has(row.slug)) {
                  seen.add(row.slug);
                  next.push(row);
                }
              }
              return next;
            });
            const mergedPool = [
              ...baseCatalogCandidatesRef.current,
              ...fetchedRows,
            ];
            const nextDefaults = pickCompareCategoryDefaults(
              mergedPool,
              nextCat,
              buildCompareVersusSlugMap(mergedPool, itemSlugBySlugRef.current),
              3
            );
            if (nextDefaults.length > 0) {
              setProducts(nextDefaults);
            }
          }
          setIsUrlSelectionPending(false);
        })();
      }
    },
    []
  );

  // Sync local products state when server initialProducts prop updates (e.g. Back/Forward navigation)
  useEffect(() => {
    if (
      layout === 'compare' &&
      typeof window !== 'undefined' &&
      hasCompareUrlSelectionParams(window.location.search)
    ) {
      return;
    }
    const first = initialProducts[0];
    if (!first && !hasExplicitSlugs && !hasExplicitEmpty) return;
    const cat = first ? getMasterProductCategorySlug(first) : initialCategory;
    cancelPendingCompareReplaceFocus(
      replaceFocusTimerRef,
      scheduledReplaceIndexRef
    );
    activeReplaceIndexRef.current = null;
    setReplaceIndex(null);
    setActiveCategory(cat);
    if (prevSyncedCategoryRef.current !== cat) {
      prevSyncedCategoryRef.current = cat;
      shouldScrollOnCollapseRef.current = false;
      setSpecsExpanded(false);
    }
    if (hasExplicitEmpty && initialProducts.length === 0) {
      setProducts([]);
      return;
    }
    const sameCat = initialProducts.filter(
      (p) => getMasterProductCategorySlug(p) === cat
    );
    setProducts(
      hasExplicitSlugs
        ? sameCat
        : dedupeCompareProductsByItem(
            sameCat,
            buildCompareVersusSlugMap(
              [...catalogCandidates, ...initialProducts],
              itemSlugBySlug
            )
          )
    );
  }, [
    layout,
    initialProducts,
    initialCategory,
    hasExplicitSlugs,
    hasExplicitEmpty,
    catalogCandidates,
    itemSlugBySlug,
  ]);

  // If user visits /compare without ?slugs=, restore their saved Compare Tray (strictly filtered to same category)
  useEffect(() => {
    if (restoredTrayRef.current) return;
    restoredTrayRef.current = true;

    const urlSelection =
      layout === 'compare' && typeof window !== 'undefined'
        ? parseCompareUrlSelection(window.location.search)
        : null;
    const hasExplicitUrlSlugsOrEmpty = Boolean(
      urlSelection &&
      (urlSelection.slugs.length > 0 || urlSelection.hasExplicitEmpty)
    );

    if (!hasExplicitSlugs && !hasExplicitEmpty && !hasExplicitUrlSlugsOrEmpty) {
      const explicitCat = hasExplicitCategory
        ? initialCategory
        : (urlSelection?.category ?? null);
      const restored = resolveCompareTrayRestore(
        getCompareTray(),
        catalogCandidates,
        itemSlugBySlug,
        explicitCat
      );
      if (restored) {
        urlSelectionControllerRef.current?.abort();
        urlSelectionControllerRef.current = null;
        setIsUrlSelectionPending(false);
        setUrlSelectionError(false);
        setActiveCategory(restored.activeCategory);
        setProducts(restored.products);
        lastHandledUrlSelectionKeyRef.current = `slugs:${restored.slugsCsv}`;
        let restoredQuery = `?cat=${encodeURIComponent(restored.activeCategory)}&slugs=${restored.slugsCsv}`;
        if (
          typeof window !== 'undefined' &&
          layout === 'compare' &&
          restored.products.length >= 2
        ) {
          const parsedRestored = parseUseCaseWeightsFromParams(
            restored.activeCategory,
            window.location.search
          );
          setWeightMode(parsedRestored.mode);
          setCategoryWeights(parsedRestored.weights);
          restoredQuery = mergeUseCaseQueryIntoSearch(
            restoredQuery,
            restored.activeCategory,
            parsedRestored.mode,
            parsedRestored.weights
          );
        }
        router.replace(`/compare${restoredQuery}`, {
          scroll: false,
        });
        return;
      }
    }

    // Otherwise only show the page's defaults or a shared ?slugs= list: the
    // tray changes on the visitor's own edits (syncSelection), never on load,
    // so it does not follow them site-wide or lose what they saved (#714).
  }, [
    hasExplicitCategory,
    hasExplicitSlugs,
    hasExplicitEmpty,
    initialCategory,
    catalogCandidates,
    itemSlugBySlug,
    layout,
    router,
  ]);

  // Sync URL and localStorage tray whenever compared products change (always locked to 1 category)
  const syncSelection = (
    nextProducts: MasterProduct[],
    explicitCat?: CanonicalCategorySlug
  ) => {
    const targetCat =
      explicitCat ||
      (nextProducts.length > 0
        ? getMasterProductCategorySlug(nextProducts[0]!)
        : activeCategory);
    const sameCategoryProducts = dedupeCompareProductsByItem(
      nextProducts.filter((p) => getMasterProductCategorySlug(p) === targetCat),
      versusSlugMap
    );
    clearReplaceMode();
    prevSyncedCategoryRef.current = targetCat;
    setActiveCategory(targetCat);
    setProducts(sameCategoryProducts);
    setCompareTray(
      sameCategoryProducts.map((p) => {
        const pCurrency = resolveListingPriceCurrency({ master: p });
        return {
          slug: p.slug,
          name: p.name,
          brand: p.brand,
          thumbnail: resolveProductImageUrl(p.slug, productImageUrl(p)),
          min_price: sanitizeComparePriceVnd(p.min_price, pCurrency),
          currency: pCurrency,
          categorySlug: targetCat,
        };
      })
    );
    const slugsCsv = sameCategoryProducts.map((p) => p.slug).join(',');
    const baseQuery = slugsCsv
      ? `?slugs=${slugsCsv}`
      : `?category=${targetCat}&empty=1`;
    lastHandledUrlSelectionKeyRef.current = slugsCsv
      ? `slugs:${slugsCsv}`
      : `empty:${targetCat}`;
    urlSelectionControllerRef.current?.abort();
    urlSelectionControllerRef.current = null;
    setIsUrlSelectionPending(false);
    setUrlSelectionError(false);
    let finalQuery = baseQuery;
    if (targetCat !== activeCategory || sameCategoryProducts.length < 2) {
      const nextDefaults = defaultCategoryWeights(targetCat);
      setWeightMode('default');
      setCategoryWeights(nextDefaults);
      setShowWeightSliders(false);
    } else if (layout === 'compare') {
      finalQuery = mergeUseCaseQueryIntoSearch(
        baseQuery,
        targetCat,
        weightMode,
        categoryWeights
      );
    }
    router.replace(`/compare${finalQuery}`, { scroll: false });
  };

  const handleSwitchCategoryTab = (nextCat: CanonicalCategorySlug) => {
    if (nextCat === activeCategory && products.length > 0) return;
    clearReplaceMode();
    setSearchQuery('');
    setDropdownOpen(false);
    setSpecsExpanded(false);
    const nextDefaults = pickCompareCategoryDefaults(
      catalogCandidates,
      nextCat,
      versusSlugMap,
      3
    );
    const versusCategoryHref = resolveVersusCategorySwitchHref(
      layout,
      nextCat,
      nextDefaults.length
    );
    if (versusCategoryHref) {
      router.push(versusCategoryHref);
      return;
    }
    syncSelection(nextDefaults, nextCat);
  };

  const dropdownOpenRef = useRef(dropdownOpen);
  const productsCountRef = useRef(products.length);
  const suppressNextInputFocusOpenRef = useRef(false);
  useEffect(() => {
    dropdownOpenRef.current = dropdownOpen;
    productsCountRef.current = products.length;
  }, [dropdownOpen, products.length]);

  const focusSearchInputWithoutOpening = useCallback(() => {
    const input = searchInputRef.current;
    if (!input || input.disabled) return;
    suppressNextInputFocusOpenRef.current = true;
    input.focus();
    queueMicrotask(() => {
      suppressNextInputFocusOpenRef.current = false;
    });
  }, []);

  const restoreFocusAfterAutocompleteClose = useCallback(
    (previousReplaceIndex: number | null, nextProductCount: number) => {
      if (nextProductCount >= MAX_COMPARE_ITEMS) {
        const targetIdx =
          previousReplaceIndex !== null
            ? previousReplaceIndex
            : nextProductCount - 1;
        requestAnimationFrame(() => {
          // A phone shows the card controls and hides the header ones (and the
          // reverse on desktop), so index among the visible triggers only.
          const triggers = Array.from(
            document.querySelectorAll<HTMLElement>(
              '[data-compare-slot-trigger="replace"]'
            )
          ).filter(
            (el) =>
              el.getClientRects().length > 0 &&
              window.getComputedStyle(el).visibility !== 'hidden'
          );
          triggers[targetIdx]?.focus();
        });
        return;
      }
      focusSearchInputWithoutOpening();
    },
    [focusSearchInputWithoutOpening]
  );

  const dismissAutocomplete = () => {
    cancelPendingCompareReplaceFocus(
      replaceFocusTimerRef,
      scheduledReplaceIndexRef
    );
    activeReplaceIndexRef.current = null;
    setDropdownOpen(false);
    setReplaceIndex(null);
  };

  // Close autocomplete dropdown on outside pointer down, outside focus loss, or Escape (#1820).
  useEffect(() => {
    const closeAndClearReplace = () => {
      cancelPendingCompareReplaceFocus(
        replaceFocusTimerRef,
        scheduledReplaceIndexRef
      );
      activeReplaceIndexRef.current = null;
      setDropdownOpen(false);
      setReplaceIndex(null);
    };

    const handleOutside = (e: MouseEvent) => {
      if (!searchBoxRef.current) return;
      const isInside = searchBoxRef.current.contains(e.target as Node);
      const targetEl =
        e.target && typeof e.target === 'object'
          ? (e.target as { closest?: (selector: string) => unknown })
          : null;
      if (shouldDismissCompareOnOutsidePointerDown(targetEl, isInside)) {
        closeAndClearReplace();
      }
    };

    const handleFocusOut = (e: FocusEvent) => {
      const box = searchBoxRef.current;
      if (!box) return;
      const next = e.relatedTarget as Node | null;
      const isInside = Boolean(next && box.contains(next));
      const relatedEl =
        next && typeof next === 'object'
          ? (next as { closest?: (selector: string) => unknown })
          : null;
      if (shouldDismissCompareOnFocusOut(relatedEl, isInside)) {
        closeAndClearReplace();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const box = searchBoxRef.current;
      const activeEl =
        typeof document !== 'undefined' ? document.activeElement : null;
      const wasInside = Boolean(box && activeEl && box.contains(activeEl));
      const previousReplaceIndex = activeReplaceIndexRef.current;
      if (
        !wasInside &&
        previousReplaceIndex === null &&
        !dropdownOpenRef.current
      ) {
        return;
      }
      e.preventDefault();
      closeAndClearReplace();
      if (wasInside) {
        restoreFocusAfterAutocompleteClose(
          previousReplaceIndex,
          productsCountRef.current
        );
      }
    };

    const box = searchBoxRef.current;
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    box?.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
      box?.removeEventListener('focusout', handleFocusOut);
    };
  }, [restoreFocusAfterAutocompleteClose]);

  // Debounced remote search via Layer 1 REST API `/api/v1/rate/products` (locked to activeCategory)
  useEffect(() => {
    const generation = remoteSearchGenerationRef.current + 1;
    remoteSearchGenerationRef.current = generation;
    const q = searchQuery.trim();
    if (q.length < 2) {
      setRemoteResults(null);
      setIsSearching(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      void runCompareRemoteAutocompleteSearch({
        activeCategory,
        q,
        locale,
        controller,
        generation,
        ownership: {
          mountedRef,
          generationRef: remoteSearchGenerationRef,
        },
        callbacks: {
          setRemoteResults,
          setIsSearching,
        },
      });
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
      if (remoteSearchGenerationRef.current === generation) {
        remoteSearchGenerationRef.current += 1;
      }
    };
  }, [searchQuery, activeCategory, locale]);

  // Combine instant client-side matches + remote REST API matches, deduplicated per Item (#1820)
  const suggestions = useMemo(
    () =>
      buildCompareAutocompleteSuggestions(
        catalogCandidates,
        remoteResults,
        activeCategory,
        searchQuery,
        versusSlugMap,
        8
      ),
    [
      catalogCandidates,
      remoteResults,
      activeCategory,
      searchQuery,
      versusSlugMap,
    ]
  );

  const handleSelectCandidate = (candidate: MasterProduct) => {
    const previousReplaceIndex = activeReplaceIndex;
    const activeEl =
      typeof document !== 'undefined' ? document.activeElement : null;
    const wasInsideSearchBox = Boolean(
      searchBoxRef.current &&
      activeEl &&
      searchBoxRef.current.contains(activeEl)
    );
    const applied = applyCompareCandidateSelection(
      products,
      candidate,
      activeCategory,
      activeReplaceIndex,
      versusSlugMap
    );
    if (!applied) return;
    syncSelection(applied.nextProducts, applied.nextCategory);
    clearReplaceMode();
    setSearchQuery('');
    setDropdownOpen(false);
    if (wasInsideSearchBox) {
      restoreFocusAfterAutocompleteClose(
        previousReplaceIndex,
        applied.nextProducts.length
      );
    }
  };

  const handleRemoveProduct = (slug: string) => {
    clearReplaceMode();
    syncSelection(
      products.filter((p) => p.slug !== slug),
      activeCategory
    );
  };

  const handleClearAllProducts = () => {
    clearReplaceMode();
    setSearchQuery('');
    setDropdownOpen(false);
    setSpecsExpanded(false);
    syncSelection([], activeCategory);
  };

  const handleStartReplace = (idx: number) => {
    const next =
      idx >= 0 && idx < products.length
        ? nextCompareReplaceState(activeReplaceIndex, idx)
        : { replaceIndex: null, dropdownOpen: false };
    setReplaceIndex(next.replaceIndex);
    setDropdownOpen(next.dropdownOpen);
    scheduleCompareReplaceFocus({
      timerRef: replaceFocusTimerRef,
      activeReplaceRef: activeReplaceIndexRef,
      scheduledReplaceRef: scheduledReplaceIndexRef,
      expectedReplaceIndex: next.dropdownOpen ? next.replaceIndex : null,
      focusInput: () => {
        searchInputRef.current?.focus();
      },
    });
  };

  const [watchedAllToast, setWatchedAllToast] = useState(false);

  const handleCopyShareLink = async () => {
    if (typeof window === 'undefined' || !mountedRef.current) return;
    const safeHref = sanitizeCompareExportUrl(readSafeCompareLocationHref());
    if (!safeHref) return;
    const seq = copiedLinkSeqRef.current + 1;
    copiedLinkSeqRef.current = seq;
    clearCompareToastTimer(copiedLinkTimerRef);
    const copied = await writeCompareClipboardText(safeHref);
    if (!mountedRef.current || copiedLinkSeqRef.current !== seq) return;
    if (!copied) {
      setCopiedLink(false);
      return;
    }
    setCopiedLink(true);
    scheduleCompareToastReset({
      timerRef: copiedLinkTimerRef,
      mountedRef,
      onReset: () => {
        if (copiedLinkSeqRef.current === seq) {
          setCopiedLink(false);
        }
      },
      delayMs: COMPARE_COPIED_LINK_RESET_MS,
    });
  };

  const handleWatchAllCompared = () => {
    const entries = buildCompareWatchlistEntries(products);
    if (entries.length === 0) return;
    for (const entry of entries) {
      const pCur = entry.currency;
      upsertWatchlistItem({
        ...entry,
        currency: pCur,
      });
    }
    if (!mountedRef.current) return;
    setWatchedAllToast(true);
    scheduleCompareToastReset({
      timerRef: watchedAllToastTimerRef,
      mountedRef,
      onReset: () => setWatchedAllToast(false),
      delayMs: COMPARE_WATCHED_ALL_TOAST_RESET_MS,
    });
  };

  const headToHeadSummary = useMemo(
    () => computeCompareHeadToHeadSummary(products),
    [products]
  );

  const autocompleteA11y = resolveCompareAutocompleteA11y({
    dropdownOpen,
    productCount: products.length,
    activeReplaceIndex,
  });

  const hasActiveCompareWeights =
    canWeighCompare &&
    !isDefaultCategoryWeights(
      activeCategory,
      weightMode,
      categoryWeights,
      scoredCompareCriteria
    );

  const customCompareScoresById = useMemo(() => {
    const map = new Map<string, CustomWeightedScoreResult>();
    if (!hasActiveCompareWeights) return map;
    for (const p of products) {
      const critScores = extractCategoryCriteriaScores(p, activeCategory);
      const res = computeCustomWeightedScore5(
        activeCategory,
        critScores,
        categoryWeights,
        {
          onlyCriteria: scoredCompareCriteria,
          officialScore5: getEffectiveRating(p),
          product: p,
        }
      );
      map.set(p.id, res);
    }
    return map;
  }, [
    hasActiveCompareWeights,
    products,
    activeCategory,
    categoryWeights,
    scoredCompareCriteria,
  ]);

  const customCompareWinner = useMemo(() => {
    if (!hasActiveCompareWeights) return null;
    const scoredItems = products
      .map((p) => ({
        product: p,
        score5: customCompareScoresById.get(p.id)?.customScore5 ?? null,
      }))
      .filter(
        (entry): entry is { product: MasterProduct; score5: number } =>
          entry.score5 !== null
      )
      .sort((a, b) => b.score5 - a.score5);
    if (scoredItems.length === 0) return null;
    const top = scoredItems[0]!;
    const runnerUp = scoredItems[1] ?? null;
    const delta5 = runnerUp
      ? roundScore(Math.max(0, top.score5 - runnerUp.score5), 2)
      : null;
    const isTie = runnerUp !== null && top.score5 === runnerUp.score5;
    const winnerIds = new Set<string>(
      scoredItems
        .filter((entry) => entry.score5 === top.score5)
        .map((entry) => entry.product.id)
    );
    return {
      leadProduct: top.product,
      leadScore5: top.score5,
      delta5,
      isTie,
      scoredCount: scoredItems.length,
      winnerIds,
    };
  }, [hasActiveCompareWeights, products, customCompareScoresById]);

  const activeComparePresetTitle = resolveLocalizedPresetName(
    activeCategory,
    weightMode,
    locale,
    undefined,
    t('customWeightsActive')
  );

  // Every comparable category gets a chip; the count is the basket's items in
  // it (0 when empty), not the catalog size (DOS/Rate#2203).
  const categoryChips = useMemo(
    () =>
      buildCompareCategoryChips(
        categoryTabs,
        products,
        (p) => getMasterProductCategorySlug(p),
        activeCategory
      ),
    [categoryTabs, products, activeCategory]
  );

  const groupedCategoryChips = useMemo(
    () => groupCompareCategoryChips(categoryChips, categorySearchQuery),
    [categoryChips, categorySearchQuery]
  );

  const categoryGroupLabel = (key: CompareCategoryGroupKey): string => {
    switch (key) {
      case 'tech':
        return t('categoryGroupTech');
      case 'home':
        return t('categoryGroupHome');
      case 'finance':
        return t('categoryGroupFinance');
      case 'health':
        return t('categoryGroupHealth');
      case 'places':
        return t('categoryGroupPlaces');
      case 'realEstate':
        return t('categoryGroupRealEstate');
    }
  };

  useEffect(() => {
    if (!categoryPickerOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        categoryPickerRef.current &&
        target &&
        !categoryPickerRef.current.contains(target)
      ) {
        setCategoryPickerOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCategoryPickerOpen(false);
        categoryPickerBtnRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [categoryPickerOpen]);

  const activeCategoryBasketCount = useMemo(
    () =>
      categoryChips.find((chip) => chip.slug === activeCategory)?.count ?? 0,
    [categoryChips, activeCategory]
  );

  const quickAddCandidates = useMemo(
    () =>
      categoryLockedCandidates
        .filter(
          (c) => !isCompareCandidateSelected(products, c.slug, versusSlugMap)
        )
        .slice(0, 5),
    [categoryLockedCandidates, products, versusSlugMap]
  );

  const summaryTileCount = countCompareSummaryTiles(headToHeadSummary);
  const summaryGridCls = resolveCompareSummaryGridClass(summaryTileCount);
  const isSingleSummaryTile = summaryTileCount === 1;

  const watchableProducts = useMemo(
    () => products.filter((p) => !isCompareOrganizationEntity(p)),
    [products]
  );

  const comboCartHref = useMemo(
    () => resolveCompareComboCartHref(products, activeCategory),
    [products, activeCategory]
  );

  const dealHuntLowestPriceVnd = useMemo(() => {
    let lowest = Number.POSITIVE_INFINITY;
    for (const p of watchableProducts) {
      const currency = resolveListingPriceCurrency({ master: p });
      if (currency !== 'VND') continue;
      const price = sanitizeComparePriceVnd(p.min_price, currency);
      if (price > 0 && price < lowest) {
        lowest = price;
      }
    }
    return Number.isFinite(lowest) ? lowest : null;
  }, [watchableProducts]);

  const showCompareDealHunt =
    watchableProducts.length > 0 &&
    !isOrganizationCategorySlug(activeCategory) &&
    !isPlaceCategorySlug(activeCategory) &&
    watchableProducts.some(
      (p) => resolveListingPriceCurrency({ master: p }) === 'VND'
    );

  const switchInputCls =
    "relative h-[24px] w-[44px] shrink-0 cursor-pointer appearance-none rounded-[9999px] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface transition-colors before:absolute before:top-[3px] before:left-[3px] before:h-[16px] before:w-[16px] before:rounded-[50%] before:bg-fg-secondary before:transition-transform before:content-[''] checked:border-brand checked:bg-brand checked:before:translate-x-[20px] checked:before:bg-brand-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";
  const removeBtnCls =
    'inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[0px] bg-[transparent] p-[0px] text-fg-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';
  const removeDotCls = `rate-remove-dot ${styles.removeDot} inline-flex h-[24px] w-[24px] items-center justify-center rounded-[50%] text-[14px] leading-none`;
  const tdBaseCls =
    'border-[1px] border-solid border-border-subtle px-[12px] py-[10px] text-left align-middle text-[13px]';
  const tdLabelCls = `${tdBaseCls} bg-elevated text-left! font-semibold text-fg-secondary`;
  const tdWinnerCls = `${tdBaseCls} bg-status-good-bg font-bold text-status-good-fg`;
  const tdDangerCls = `${tdBaseCls} bg-status-bad-bg font-semibold text-status-bad-fg`;
  const hasQuickAddCol = products.length < MAX_COMPARE_ITEMS;
  const totalMatrixCols = products.length + 1 + (hasQuickAddCol ? 1 : 0);

  const controlsBlock = (
    <>
      {/* Compact Grouped Searchable Category Picker & Top Toolbar (v5.3) */}
      <Card className="rate-card mb-[16px] min-w-0 max-w-full p-[16px]">
        <div className={styles.toolbarTop}>
          <div className={styles.toolbarLeft}>
            <div className={styles.catPickerWrap} ref={categoryPickerRef}>
              <button
                ref={categoryPickerBtnRef}
                type="button"
                className={styles.catPickerBtn}
                data-testid="compare-category-picker-btn"
                aria-expanded={categoryPickerOpen}
                aria-controls="compare-category-picker-popover"
                title={t('categoryTabsAria')}
                onClick={() => {
                  setCategoryPickerOpen((prev) => !prev);
                  setCategorySearchQuery('');
                }}
              >
                <span>
                  {`${activeCategoryMeta.label} `}
                  <span className="rate-tabular">
                    ({activeCategoryBasketCount})
                  </span>
                </span>
                <CompareIcon
                  name="chevronDown"
                  aria-hidden="true"
                  style={{
                    transform: categoryPickerOpen
                      ? 'rotate(180deg)'
                      : undefined,
                  }}
                />
              </button>

              <div
                id="compare-category-picker-popover"
                className={styles.catPopover}
                data-testid="compare-category-picker-popover"
                hidden={!categoryPickerOpen}
              >
                <div className={styles.catPopoverSearch}>
                  <Input
                    id="compare-category-search"
                    type="search"
                    value={categorySearchQuery}
                    onChange={(e) => setCategorySearchQuery(e.target.value)}
                    placeholder={t('categoryPickerSearchPlaceholder')}
                    aria-label={t('categoryPickerSearchPlaceholder')}
                    className="min-h-[38px] placeholder:text-fg-muted!"
                  />
                </div>
                {groupedCategoryChips.length === 0 ? (
                  <div className={styles.catEmpty}>
                    {t('categoryPickerEmpty')}
                  </div>
                ) : (
                  <div
                    className={styles.catPopGrid}
                    role="group"
                    aria-label={t('categoryTabsAria')}
                  >
                    {groupedCategoryChips.map((group) => (
                      <div key={group.key}>
                        <div className={styles.catGroupTitle}>
                          {categoryGroupLabel(group.key)}
                        </div>
                        <div className={styles.catGroupList}>
                          {group.chips.map((chip) => (
                            <button
                              key={chip.slug}
                              type="button"
                              className={`${styles.catOption}${
                                chip.isActive
                                  ? ` ${styles.catOptionActive}`
                                  : ''
                              }`}
                              aria-pressed={chip.isActive}
                              onClick={() => {
                                setCategoryPickerOpen(false);
                                setCategorySearchQuery('');
                                handleSwitchCategoryTab(chip.slug);
                              }}
                            >
                              <span className="truncate">
                                {`${chip.label} `}
                                <span className="rate-tabular">
                                  ({chip.count})
                                </span>
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <Badge
              variant="brand"
              className="max-w-full whitespace-normal"
              data-testid="compare-category-badge"
            >
              {t('sameCategoryBadge', { category: activeCategoryMeta.label })}
            </Badge>
          </div>

          <div className={styles.toolbarRight}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              data-testid="compare-add-product-btn"
              data-compare-slot-trigger="add"
              disabled={products.length >= MAX_COMPARE_ITEMS}
              title={resolveCompareAddSlotAriaLabel(
                t,
                activeCategoryMeta.unitLabel
              )}
              onClick={() => {
                clearReplaceMode();
                setDropdownOpen(true);
                searchInputRef.current?.focus();
              }}
            >
              {products.length >= MAX_COMPARE_ITEMS ? (
                t('maxProductsToolbarBtn', {
                  count: products.length,
                  max: MAX_COMPARE_ITEMS,
                })
              ) : (
                <>
                  <span aria-hidden="true">+</span>{' '}
                  {t('addProductToolbarBtn', {
                    count: products.length,
                    max: MAX_COMPARE_ITEMS,
                  })}
                </>
              )}
            </Button>
          </div>
        </div>
      </Card>

      {/* Top Interactive Autocomplete Search & Control Bar */}
      <Card className="rate-card mb-[24px] min-w-0 max-w-full p-[16px] md:p-[24px]">
        <div className="grid grid-cols-1 items-end gap-[16px] lg:grid-cols-12">
          {/* Autocomplete Input */}
          <div
            className="min-w-0 lg:col-span-6"
            ref={searchBoxRef}
            onBlur={(e) => {
              const box = searchBoxRef.current;
              if (!box) return;
              const next = e.relatedTarget as Node | null;
              const isInside = Boolean(next && box.contains(next));
              const relatedEl =
                next && typeof next === 'object'
                  ? (next as { closest?: (selector: string) => unknown })
                  : null;
              if (shouldDismissCompareOnFocusOut(relatedEl, isInside)) {
                dismissAutocomplete();
              }
            }}
          >
            <label
              htmlFor="compare-autocomplete-input"
              className="mb-[6px] block text-[13px] font-bold tracking-[0.02em] text-fg-secondary uppercase"
            >
              {activeReplaceIndex !== null && products[activeReplaceIndex]
                ? t('replacingDeviceLabel', {
                    unit: activeCategoryMeta.unitLabel,
                    name: products[activeReplaceIndex]?.name ?? '',
                  })
                : t('searchAddDeviceLabel', {
                    category: activeCategoryMeta.label,
                    count: products.length,
                    max: MAX_COMPARE_ITEMS,
                  })}
            </label>
            <div className="relative">
              <div className="flex items-center gap-[8px]">
                <div className="relative flex min-w-0 flex-1 items-center">
                  <CompareIcon
                    name="search"
                    aria-hidden="true"
                    className="pointer-events-none absolute left-[12px] text-[14px] text-fg-muted"
                  />
                  <Input
                    ref={searchInputRef}
                    id="compare-autocomplete-input"
                    type="text"
                    role={autocompleteA11y.role}
                    aria-autocomplete={autocompleteA11y.ariaAutocomplete}
                    aria-expanded={autocompleteA11y.ariaExpanded}
                    aria-controls={autocompleteA11y.ariaControls}
                    autoComplete="off"
                    value={searchQuery}
                    onFocus={() => {
                      if (suppressNextInputFocusOpenRef.current) {
                        suppressNextInputFocusOpenRef.current = false;
                        return;
                      }
                      setDropdownOpen(true);
                    }}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setDropdownOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'ArrowDown' &&
                        !autocompleteA11y.disabled &&
                        !dropdownOpen
                      ) {
                        e.preventDefault();
                        setDropdownOpen(true);
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        const previousReplaceIndex = activeReplaceIndex;
                        dismissAutocomplete();
                        if (
                          products.length >= MAX_COMPARE_ITEMS &&
                          previousReplaceIndex !== null
                        ) {
                          restoreFocusAfterAutocompleteClose(
                            previousReplaceIndex,
                            products.length
                          );
                        }
                      }
                    }}
                    placeholder={
                      autocompleteA11y.disabled
                        ? t('maxDevicesPlaceholder')
                        : t('searchDevicePlaceholder', {
                            unit: activeCategoryMeta.unitLabel,
                          })
                    }
                    disabled={autocompleteA11y.disabled}
                    className="min-h-[44px] pl-[36px]! placeholder:text-fg-muted! sm:min-h-10"
                  />
                </div>
                {activeReplaceIndex !== null && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    onClick={() => {
                      const previousReplaceIndex = activeReplaceIndex;
                      dismissAutocomplete();
                      restoreFocusAfterAutocompleteClose(
                        previousReplaceIndex,
                        products.length
                      );
                    }}
                  >
                    {t('cancelReplaceBtn')}
                  </Button>
                )}
              </div>

              {/* Autocomplete Suggestions Dropdown */}
              {autocompleteA11y.ariaExpanded && (
                <Card className="absolute z-[1050] mt-[8px] w-full overflow-hidden shadow-lg">
                  <div
                    id={COMPARE_AUTOCOMPLETE_HEADING_ID}
                    className="flex items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle bg-elevated px-[16px] py-[8px]"
                  >
                    <span className="text-[13px] font-semibold text-fg-secondary">
                      {searchQuery.trim()
                        ? t('searchResultsFor', {
                            category: activeCategoryMeta.label,
                            query: searchQuery.trim(),
                          })
                        : t('sameCategoryList', {
                            unit: activeCategoryMeta.unitLabel,
                          })}
                    </span>
                    {isSearching && (
                      <Badge variant="secondary">{t('searchingBadge')}</Badge>
                    )}
                  </div>

                  <ListGroup
                    id={COMPARE_AUTOCOMPLETE_LIST_ID}
                    role="listbox"
                    aria-labelledby={COMPARE_AUTOCOMPLETE_HEADING_ID}
                    className="max-h-[340px] overflow-y-auto"
                  >
                    {suggestions.length === 0 ? (
                      <div
                        role="option"
                        aria-disabled="true"
                        aria-selected="false"
                        className="p-[24px] text-center text-[13px] text-fg-secondary"
                      >
                        {isSearching
                          ? t('searchingBadge')
                          : t('noMatchingDevices', {
                              unit: activeCategoryMeta.unitLabel,
                              query: searchQuery,
                            })}
                      </div>
                    ) : (
                      suggestions.map((item) => {
                        const alreadySelected = isCompareCandidateSelected(
                          products,
                          item.slug,
                          versusSlugMap
                        );
                        const thumb = resolveProductImageUrl(
                          item.slug,
                          productImageUrl(item)
                        );
                        const thumbFallbacks = resolveCompareFallbackSrcs(
                          item,
                          thumb
                        );
                        const itemCatSlug = getMasterProductCategorySlug(item);
                        const isItemOrganization =
                          isCompareOrganizationEntity(item);
                        const itemCur = resolveListingPriceCurrency({
                          categorySlug: itemCatSlug,
                          metadata: item.metadata,
                        });
                        const priceFormatted = isItemOrganization
                          ? ''
                          : formatComparePriceVnd(
                              item.min_price,
                              locale,
                              itemCur,
                              itemCatSlug
                            );
                        const rating = getEffectiveRating(item);

                        return (
                          <ListGroupItem
                            key={item.id}
                            asChild
                            divider
                            tone={alreadySelected ? 'muted' : 'default'}
                          >
                            <button
                              type="button"
                              role="option"
                              aria-selected={alreadySelected}
                              disabled={alreadySelected}
                              onClick={() => handleSelectCandidate(item)}
                            >
                              <div className="flex min-w-0 items-center gap-[12px] overflow-hidden">
                                <div className="flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                                  <ProductImage
                                    loading="lazy"
                                    decoding="async"
                                    src={thumb}
                                    {...(thumbFallbacks
                                      ? { fallbackSrcs: thumbFallbacks }
                                      : {})}
                                    alt={item.name}
                                    width={36}
                                    height={36}
                                    className="h-auto w-auto max-h-full max-w-full object-contain"
                                    fallback={
                                      <ImagePlaceholder
                                        category={getMasterProductCategorySlug(
                                          item
                                        )}
                                        size="fill"
                                      />
                                    }
                                  />
                                </div>
                                <div className="min-w-0 overflow-hidden text-left">
                                  <div className="truncate text-[13px] font-bold text-fg-primary">
                                    {item.name}
                                  </div>
                                  <div className="mt-[4px] flex flex-wrap items-center gap-[8px]">
                                    <span className="rate-spec-pill">
                                      {formatPlaceBrandLabel(
                                        item.brand,
                                        locale
                                      )}
                                    </span>
                                    <StarRating
                                      value={rating}
                                      size="sm"
                                      emptyLabel={t('unratedShort')}
                                    />
                                    {!isItemOrganization && (
                                      <span className="rate-tabular text-[13px] font-semibold text-fg-secondary">
                                        {priceFormatted}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>

                              <Badge
                                variant={
                                  alreadySelected
                                    ? 'secondary'
                                    : activeReplaceIndex !== null
                                      ? 'default'
                                      : 'brand'
                                }
                                className="shrink-0"
                              >
                                {alreadySelected
                                  ? t('alreadyComparingBadge')
                                  : activeReplaceIndex !== null
                                    ? t('selectReplacementBadge')
                                    : t('addToCompareBadge')}
                              </Badge>
                            </button>
                          </ListGroupItem>
                        );
                      })
                    )}
                  </ListGroup>
                </Card>
              )}
            </div>
          </div>

          {/* Comparison Display Toggles */}
          <div className="min-w-0 lg:col-span-6">
            <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[8px] lg:min-h-[40px] lg:justify-end">
              <div className="flex min-h-[44px] items-center gap-[8px] sm:min-h-[24px]">
                <input
                  id="toggle-diff-only"
                  type="checkbox"
                  className={switchInputCls}
                  checked={showDiffOnly}
                  onChange={(e) => setShowDiffOnly(e.target.checked)}
                />
                <label
                  htmlFor="toggle-diff-only"
                  className="flex min-h-[44px] cursor-pointer items-center text-[13px] font-semibold whitespace-nowrap text-fg-primary select-none sm:min-h-[24px]"
                >
                  {t('showDiffOnlyToggle')}
                </label>
              </div>

              <div className="flex min-h-[44px] items-center gap-[8px] sm:min-h-[24px]">
                <input
                  id="toggle-highlight-winners"
                  type="checkbox"
                  className={switchInputCls}
                  checked={highlightWinners}
                  onChange={(e) => setHighlightWinners(e.target.checked)}
                />
                <label
                  htmlFor="toggle-highlight-winners"
                  className="flex min-h-[44px] cursor-pointer items-center text-[13px] font-semibold whitespace-nowrap text-fg-primary select-none sm:min-h-[24px]"
                >
                  {t('highlightWinnersToggle')}
                </label>
              </div>
            </div>
          </div>
        </div>

        {/* Balanced Action Toolbar Row (prevents orphan dangling buttons) */}
        <div className="mt-[14px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] whitespace-nowrap sm:min-h-9"
              onClick={handleCopyShareLink}
            >
              {copiedLink ? t('copiedLinkToast') : t('copyCompareLinkBtn')}
            </Button>

            {watchableProducts.length > 0 &&
              !isOrganizationCategorySlug(activeCategory) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  onClick={handleWatchAllCompared}
                >
                  {watchedAllToast
                    ? t('savedWatchlistToast')
                    : t('watchAllGroupBtn', {
                        count: watchableProducts.length,
                      })}
                </Button>
              )}

            {products.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                onClick={handleClearAllProducts}
                data-testid="compare-clear-all-btn"
                data-compare-action="clear-all"
              >
                {t('trayClearAll')}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-[8px]">
            {products.length === 2 &&
              products[0] &&
              products[1] &&
              isValidCompareVersusPair(
                products[0].slug,
                products[1].slug,
                versusSlugMap
              ) && (
                <Button
                  variant="outline-primary"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <IntentLink
                    href={versusHref(
                      products[0].slug,
                      products[1].slug,
                      versusSlugMap
                    )}
                  >
                    {t('deep1v1PageBtn')}
                  </IntentLink>
                </Button>
              )}

            {comboCartHref && (
              <Button
                variant="outline-success"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                asChild
              >
                <IntentLink
                  href={comboCartHref}
                  data-testid="compare-combo-cart-link"
                >
                  {t('comboCartBtn', { count: products.length })}
                </IntentLink>
              </Button>
            )}

            {showCompareDealHunt && (
              <AiDealHuntButton
                compareNames={watchableProducts.map((p) => p.name)}
                categorySlug={activeCategory}
                lowestVerifiedPrice={dealHuntLowestPriceVnd}
                currency="VND"
                locale={locale}
                testId="compare-ai-deal-hunt-btn"
              />
            )}
          </div>
        </div>

        {/* Quick Preset Chips strictly from Same Category (hidden when empty) */}
        {quickAddCandidates.length > 0 && (
          <div className="mt-[14px] flex flex-wrap items-center gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
            <span className="mr-[4px] text-[13px] font-medium text-fg-secondary">
              {t('quickAddSameCategory', {
                unit: activeCategoryMeta.unitLabel,
              })}
            </span>
            {quickAddCandidates.map((c) => (
              <Button
                key={c.slug}
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                disabled={products.length >= MAX_COMPARE_ITEMS}
                onClick={() => handleSelectCandidate(c)}
              >
                + {c.name}
              </Button>
            ))}
          </div>
        )}
      </Card>

      {/* RTINGS-style Use-Case Presets & Custom Weight Sliders (#1864) */}
      {canWeighCompare && (
        <Card
          className="rate-card mb-[24px] min-w-0 max-w-full p-[16px] md:p-[24px]"
          data-testid="compare-use-case-card"
        >
          <UseCaseWeightBar
            variant="light"
            categorySlug={activeCategory}
            availableCriteria={scoredCompareCriteria}
            mode={weightMode}
            weights={categoryWeights}
            showSliders={showWeightSliders}
            onToggleSliders={() => setShowWeightSliders((v) => !v)}
            onSelectPreset={handleSelectComparePreset}
            onUpdateWeight={handleUpdateCompareWeight}
            onReset={handleResetCompareWeights}
            locale={locale}
            testIdPrefix="compare-weights"
            copy={{
              groupLabel: t('useCaseLabel'),
              customizeBtn: t('customWeightsBtn'),
              customActiveBadge: t('customWeightsActive'),
              resetBtn: t('resetWeightsBtn'),
              normalizedSummaryPrefix: t('normalizedWeightsPrefix'),
              officialKeepNote: t('officialScoreKeepNote'),
            }}
          />

          <div role="status" aria-live="polite">
            {hasActiveCompareWeights && customCompareWinner && (
              <div
                data-testid="compare-custom-winner-banner"
                className="mt-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
              >
                <div>
                  <Badge
                    variant="default"
                    className="mr-[8px] max-w-full font-semibold whitespace-normal"
                  >
                    {t('yourCustomScoreLabel')}
                  </Badge>
                  <span className="text-[13px] font-medium text-fg-primary">
                    {customCompareWinner.isTie
                      ? t('customWinnerTie', {
                          preset: activeComparePresetTitle,
                          score: formatStarsText(
                            customCompareWinner.leadScore5,
                            locale,
                            2
                          ),
                        })
                      : customCompareWinner.delta5 !== null &&
                          customCompareWinner.scoredCount >= 2
                        ? t('customWinnerSummary', {
                            preset: activeComparePresetTitle,
                            winner: customCompareWinner.leadProduct.name,
                            score: formatStarsText(
                              customCompareWinner.leadScore5,
                              locale,
                              2
                            ),
                            delta: formatStarsText(
                              customCompareWinner.delta5,
                              locale,
                              2
                            ),
                          })
                        : t('customWinnerSingle', {
                            preset: activeComparePresetTitle,
                            winner: customCompareWinner.leadProduct.name,
                            score: formatStarsText(
                              customCompareWinner.leadScore5,
                              locale,
                              2
                            ),
                          })}
                  </span>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
    </>
  );

  const popularBlock = (
    <>
      {/* Popular 1v1 Head-to-Head Battles Hub for Active Category */}
      {popularBattles.length > 0 && (
        <Card
          className={`rate-card mb-[24px] min-w-0 max-w-full p-[16px] md:p-[24px] ${styles.popularSection}${
            layout === 'versus' ? ` ${styles.popularSectionBelowFold}` : ''
          }`}
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <div>
              <div className="rate-eyebrow mb-[4px]">
                {t('popular1v1Eyebrow', {
                  category: activeCategoryMeta.label,
                })}
              </div>
              <h2 className="mt-[0px]! mb-[0px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
                {t('popular1v1Heading', {
                  category: activeCategoryMeta.label,
                })}
              </h2>
            </div>
            <Button
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink href={`/leaderboard?cat=${activeCategory}`}>
                {t('viewLeaderboardCategoryBtn', {
                  category: activeCategoryMeta.label,
                })}
              </IntentLink>
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3">
            {popularBattles.map((battle) => (
              <div key={battle.versusSlug} className="min-w-0">
                <Card
                  tone="elevated"
                  className="flex h-full flex-col justify-between p-[16px]"
                >
                  <div>
                    <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[4px]">
                      <Badge
                        variant="default"
                        className="max-w-full whitespace-normal"
                      >
                        #{battle.productA.rank} vs #{battle.productB.rank}{' '}
                        {activeCategoryMeta.label}
                      </Badge>
                      <Badge
                        variant="danger"
                        className="rate-tabular max-w-full whitespace-normal"
                      >
                        {/* A 0.00 gap is a tie, as on the home page (DOS/Rate#1209). */}
                        {battle.scoreDelta5 > 0.05
                          ? t('scoreDeltaBadge', {
                              delta: formatStarsText(
                                battle.scoreDelta5,
                                locale
                              ),
                            })
                          : t('mdRowTie')}
                      </Badge>
                    </div>

                    <div className="my-[8px] flex items-center justify-between gap-[8px]">
                      <div className="flex min-w-0 flex-1 items-center gap-[8px] overflow-hidden">
                        <ThumbImage
                          src={battle.productA.thumbnail}
                          alt={battle.productA.name}
                          category={battle.productA.categorySlug}
                          className="shrink-0 rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                          size={44}
                        />
                        <div className="min-w-0 overflow-hidden">
                          <div className="truncate text-[13px] font-bold text-fg-primary">
                            {battle.productA.name}
                          </div>
                          <StarRating
                            value={battle.productA.userScore5}
                            digits={1}
                            size="sm"
                          />
                        </div>
                      </div>

                      <Badge variant="secondary" className="shrink-0">
                        VS
                      </Badge>

                      <div className="flex min-w-0 flex-1 items-center justify-end gap-[8px] overflow-hidden text-right">
                        <div className="min-w-0 overflow-hidden">
                          <div className="truncate text-[13px] font-bold text-fg-primary">
                            {battle.productB.name}
                          </div>
                          <StarRating
                            value={battle.productB.userScore5}
                            digits={1}
                            size="sm"
                          />
                        </div>
                        <ThumbImage
                          src={battle.productB.thumbnail}
                          alt={battle.productB.name}
                          category={battle.productB.categorySlug}
                          className="shrink-0 rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                          size={44}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="mt-[8px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      wrap
                      className="min-h-[44px] sm:min-h-9"
                      onClick={() =>
                        syncSelection(
                          [battle.productA.product, battle.productB.product],
                          activeCategory
                        )
                      }
                    >
                      {t('loadIntoMatrixBtn')}
                    </Button>
                    <Button
                      variant="outline-primary"
                      size="sm"
                      wrap
                      className="min-h-[44px] sm:min-h-9"
                      asChild
                    >
                      <IntentLink
                        href={versusHref(
                          battle.productA.slug,
                          battle.productB.slug,
                          versusSlugMap
                        )}
                        data-testid="popular-battle-1v1-link"
                      >
                        {t('go1v1Btn')}
                      </IntentLink>
                    </Button>
                  </div>
                </Card>
              </div>
            ))}
          </div>
        </Card>
      )}
    </>
  );

  const summaryBlock = (
    <>
      {/* Automated Head-to-Head 10-Group Verdict Summary Card */}
      {headToHeadSummary && (
        <Card
          className={`rate-scoreboard-dark mb-[24px] min-w-0 max-w-full p-[16px] shadow-xs md:p-[24px] ${styles.summarySection}`}
        >
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <Badge
                variant="success"
                className="max-w-full font-semibold whitespace-normal"
              >
                {t('verdictBadge', { category: activeCategoryMeta.label })}
              </Badge>
              <span className="font-bold text-fg-primary">
                {t('verdictSummaryHeading', {
                  count: products.length,
                  category: activeCategoryMeta.label,
                })}
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink href={`/${activeCategory}`}>
                {t('viewAllCategoryBtn', {
                  category: activeCategoryMeta.label,
                })}
              </IntentLink>
            </Button>
          </div>
          <div
            className={summaryGridCls}
            data-summary-tiles={String(summaryTileCount)}
          >
            {headToHeadSummary.bestRated && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-ink-success">
                      {t('verdictHighestRatedTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.bestRated.name}
                    </div>
                  </div>
                  <StarRating
                    value={getEffectiveRating(headToHeadSummary.bestRated)}
                    size="sm"
                    title={t('verdictAiFilteredNote')}
                  />
                </div>
              </div>
            )}
            {headToHeadSummary.highestMemory && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-[var(--rate-ink-expert)]">
                      {t('verdictTopHardwareTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.highestMemory.name}
                    </div>
                  </div>
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {(() => {
                      const ram = resolveCompareRamGb(
                        headToHeadSummary.highestMemory
                      );
                      const rom = resolveCompareStorageGb(
                        headToHeadSummary.highestMemory
                      );
                      return `${ram ? `${ram}GB RAM - ` : ''}${
                        rom
                          ? rom >= 1024
                            ? `${rom / 1024}TB`
                            : `${rom}GB`
                          : t('verdictNormalized10Groups')
                      }`;
                    })()}
                  </div>
                </div>
              </div>
            )}
            {headToHeadSummary.bestBattery && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-ink-warning">
                      {t('verdictBestBatteryTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.bestBattery.name}
                    </div>
                  </div>
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {(() => {
                      const mah = resolveCompareBatteryMah(
                        headToHeadSummary.bestBattery
                      );
                      return mah
                        ? `${mah} mAh`
                        : t('verdictNormalized10Groups');
                    })()}
                  </div>
                </div>
              </div>
            )}
            {headToHeadSummary.lowestPrice && (
              <div className="min-w-0">
                <div
                  className={`h-full rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]${isSingleSummaryTile ? ' sm:flex sm:items-center sm:justify-between sm:gap-[16px]' : ''}`}
                >
                  <div className={isSingleSummaryTile ? 'min-w-0' : ''}>
                    <div className="mb-[4px] text-[13px] font-bold text-fg-secondary">
                      {t('verdictLowestPriceTitle')}
                    </div>
                    <div className="truncate font-bold text-fg-primary">
                      {headToHeadSummary.lowestPrice.name}
                    </div>
                  </div>
                  <div className="rate-tabular text-[13px] text-fg-secondary">
                    {(() => {
                      const lp = headToHeadSummary.lowestPrice;
                      const lpCat = getMasterProductCategorySlug(lp);
                      const lpCur = resolveListingPriceCurrency({
                        categorySlug: lpCat,
                        metadata: lp.metadata,
                      });
                      return formatComparePriceVnd(
                        lp.min_price,
                        locale,
                        lpCur,
                        lpCat
                      );
                    })()}
                  </div>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
    </>
  );

  const emptySeedDefaults = useMemo(
    () =>
      pickCompareCategoryDefaults(
        catalogCandidates,
        activeCategory,
        versusSlugMap,
        3
      ),
    [catalogCandidates, activeCategory, versusSlugMap]
  );

  const stickyHeaderItems = useMemo<CompareStickyHeaderItem[]>(
    () =>
      products.map((p) => {
        const colCatSlug = getMasterProductCategorySlug(p);
        const isColOrganization = isCompareOrganizationEntity(p);
        const colCur = resolveListingPriceCurrency({
          categorySlug: colCatSlug,
          metadata: p.metadata,
        });
        const formattedPrice = isColOrganization
          ? ''
          : formatComparePriceVnd(p.min_price, locale, colCur, colCatSlug);
        const href = getMasterProductHref({
          ...p,
          slug:
            lookupCompareOwnSlug(versusSlugMap, p.slug) ||
            catalogRowSlug(p as ItemCatalogRow),
          metadata: {
            ...(p.metadata &&
            typeof p.metadata === 'object' &&
            !Array.isArray(p.metadata)
              ? p.metadata
              : {}),
            category_slug: colCatSlug,
          },
        });
        const expertShown5 = resolveCompareExpertRating5Shown(p);
        const discountDelta =
          !isNonRetailCategory && !isColOrganization
            ? resolveCompareInlineDiscountDelta(
                getRadarSignal(radarIndex, p.slug),
                locale,
                t
              )
            : null;
        const stickyThumb = resolveProductImageUrl(p.slug, productImageUrl(p));
        const stickyFallbacks = resolveCompareFallbackSrcs(p, stickyThumb);
        return {
          id: p.id,
          slug: p.slug,
          name: p.name,
          href,
          reviewsHref: `${href}#jreviews-section`,
          reviewsTitle: t('readReviewsAndScoreBtn'),
          thumbUrl: stickyThumb,
          ...(stickyFallbacks ? { fallbackSrcs: stickyFallbacks } : {}),
          categorySlug: colCatSlug,
          priceFormatted:
            formattedPrice && formattedPrice !== '-' ? formattedPrice : null,
          discountDelta,
          userRating: getEffectiveRating(p),
          reviewCount: resolveEffectiveReviewCount(p),
          expertRating10: expertShown5 != null ? expertShown5 * 2 : null,
          expertReviewCount: readExpertReviewCount(p),
          isAutomatedBenchmark: isRecordAutomatedBenchmarkOnly(p),
        };
      }),
    [products, locale, versusSlugMap, t, radarIndex, isNonRetailCategory]
  );

  const matrixBlock = (
    <>
      {/* Empty State if 0 products */}
      {products.length === 0 ? (
        <Card className="rate-card p-[32px] text-center sm:p-[48px]">
          {/* h2, not h4: the page title is the only heading above it
              (DOS/Rate#2310). */}
          <h2 className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.35]! font-bold! text-fg-primary!">
            {t('emptyMatrixTitle', { unit: activeCategoryMeta.unitLabel })}
          </h2>
          <p className="mt-[0px]! mb-[24px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
            {t('emptyMatrixDesc', { unit: activeCategoryMeta.unitLabel })}
          </p>
          <div className="flex flex-wrap justify-center gap-[8px]">
            {emptySeedDefaults.length >= 2 && (
              <Button
                type="button"
                variant="primary"
                wrap
                data-testid="compare-empty-seed-top3-btn"
                className="min-h-[44px] sm:min-h-9"
                onClick={() => syncSelection(emptySeedDefaults, activeCategory)}
              >
                {t('compareTop3Btn', {
                  count: emptySeedDefaults.length,
                  unit: activeCategoryMeta.unitLabel,
                })}
              </Button>
            )}
            {categoryLockedCandidates.slice(0, 3).map((c) => (
              <Button
                key={c.slug}
                type="button"
                variant="secondary"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={() => handleSelectCandidate(c)}
              >
                {t('addDeviceQuickBtn', { name: c.name })}
              </Button>
            ))}
            <Button
              variant="outline"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <IntentLink href={`/${activeCategory}`}>
                {t('viewCategoryCatalogBtn', {
                  category: activeCategoryMeta.label,
                })}
              </IntentLink>
            </Button>
          </div>
        </Card>
      ) : (
        <div ref={matrixCardRef} className="min-w-0 max-w-full">
          <CompareStickyHeader
            visible={stickyHeaderVisible}
            elevated={stickyElevated}
            progressBarRef={stickyProgressRef}
            topOffsetPx={stickyTopOffset}
            categoryLabel={activeCategoryMeta.label}
            comparingCountLabel={t('stickyHeaderComparingCount', {
              count: products.length,
              unit: activeCategoryMeta.unitLabel,
            })}
            stickyHintLabel={t('stickyHeaderHint')}
            ariaLabel={t('stickyHeaderAria')}
            unratedLabel={t('unratedShort')}
            removeTitle={t('removeDeviceTitle')}
            removeAriaLabel={(name) => t('removeDeviceAria', { name })}
            items={stickyHeaderItems}
            onRemove={handleRemoveProduct}
            scrollRef={stickyScrollRef}
            onScroll={handleStickyHorizontalScroll}
          />
          <Card
            className={`rate-card min-w-0 max-w-full p-[16px] md:p-[24px] ${styles.matrixCard}`}
          >
            {/* Phone card header (DOS/Rate#2337): the table header is clipped
              below 992px, so the Replace, Remove and Add controls get their
              own compact cards here. Desktop keeps the compact sticky table header. */}
            <ul
              className="m-[0px]! mb-[16px]! grid! min-w-0 max-w-full list-none! gap-[8px] p-[0px]! min-[992px]:hidden!"
              data-testid="compare-phone-cards"
              aria-label={t('phoneCardsLabel')}
            >
              {products.map((p, idx) => {
                const cardReplaceA11y = resolveCompareReplaceButtonA11y(t, {
                  productName: p.name,
                  isReplacing: activeReplaceIndex === idx,
                });
                const cardCatSlug = getMasterProductCategorySlug(p);
                const isCardOrganization = isCompareOrganizationEntity(p);
                const cardCur = resolveListingPriceCurrency({
                  categorySlug: cardCatSlug,
                  metadata: p.metadata,
                });
                const cardMinPriceFormatted = isCardOrganization
                  ? ''
                  : formatComparePriceVnd(
                      p.min_price,
                      locale,
                      cardCur,
                      cardCatSlug
                    );
                const cardDiscountDelta =
                  !isNonRetailCategory && !isCardOrganization
                    ? resolveCompareInlineDiscountDelta(
                        getRadarSignal(radarIndex, p.slug),
                        locale,
                        t
                      )
                    : null;
                const cardReviewCount = resolveEffectiveReviewCount(p);
                const cardExpertShown5 = resolveCompareExpertRating5Shown(p);
                const cardExpert10 =
                  cardExpertShown5 != null ? cardExpertShown5 * 2 : null;
                const cardThumb = resolveProductImageUrl(
                  p.slug,
                  productImageUrl(p)
                );
                const cardFallbacks = resolveCompareFallbackSrcs(p, cardThumb);
                return (
                  <li
                    key={p.id}
                    data-testid="compare-phone-card"
                    className="flex min-w-0 max-w-full flex-col gap-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]"
                  >
                    <div className="flex items-start gap-[8px]">
                      <div className="flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                        <ProductImage
                          loading="eager"
                          src={cardThumb}
                          {...(cardFallbacks
                            ? { fallbackSrcs: cardFallbacks }
                            : {})}
                          alt=""
                          width={44}
                          height={44}
                          className="h-auto w-auto max-h-[44px] max-w-[44px] object-contain"
                          fallback={<ImagePlaceholder category={cardCatSlug} />}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <IntentLink
                          href={getMasterProductHref({
                            ...p,
                            slug:
                              lookupCompareOwnSlug(versusSlugMap, p.slug) ||
                              catalogRowSlug(p as ItemCatalogRow),
                            metadata: {
                              ...(p.metadata &&
                              typeof p.metadata === 'object' &&
                              !Array.isArray(p.metadata)
                                ? p.metadata
                                : {}),
                              category_slug: cardCatSlug,
                            },
                          })}
                          data-slot="link"
                          className="block break-words text-[14px] font-bold text-fg-primary no-underline hover:text-crimson"
                        >
                          {p.name}
                        </IntentLink>
                        {!isCardOrganization &&
                          cardMinPriceFormatted &&
                          cardMinPriceFormatted !== '-' && (
                            <div className="mt-[4px] flex flex-wrap items-center gap-[6px]">
                              <span
                                data-testid="compare-phone-price"
                                className="rate-tabular text-[14px] font-bold text-fg-primary"
                              >
                                {cardMinPriceFormatted}
                              </span>
                              {cardDiscountDelta && (
                                <Badge
                                  variant={cardDiscountDelta.variant}
                                  role="img"
                                  data-testid="compare-phone-discount-delta"
                                  title={cardDiscountDelta.ariaLabel}
                                  aria-label={cardDiscountDelta.ariaLabel}
                                  className="rate-tabular shrink-0"
                                >
                                  {cardDiscountDelta.label}
                                </Badge>
                              )}
                            </div>
                          )}
                        <div className="mt-[4px] flex flex-wrap items-center gap-[8px]">
                          <StarRating
                            value={getEffectiveRating(p)}
                            count={cardReviewCount}
                            size="sm"
                            variant="single"
                            emptyLabel={t('unratedShort')}
                          />
                          {cardExpert10 != null && (
                            <ExpertStarRating
                              score10={cardExpert10}
                              count={readExpertReviewCount(p) ?? undefined}
                              size="sm"
                              variant="single"
                              compactLabel
                              isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                                p
                              )}
                            />
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveProduct(p.slug)}
                        className={`rate-remove-target ${styles.removeTarget} ${removeBtnCls}`}
                        title={t('removeDeviceTitle')}
                        aria-label={t('removeDeviceAria', { name: p.name })}
                      >
                        <span className={removeDotCls} aria-hidden="true">
                          ×
                        </span>
                      </button>
                    </div>
                    <Button
                      type="button"
                      variant={
                        cardReplaceA11y.ariaPressed ? 'secondary' : 'outline'
                      }
                      size="sm"
                      wrap
                      className="min-h-[44px]"
                      data-compare-slot-trigger="replace"
                      aria-pressed={cardReplaceA11y.ariaPressed}
                      aria-label={cardReplaceA11y.ariaLabel}
                      onClick={() => handleStartReplace(idx)}
                      title={t('replaceDeviceTitle', {
                        unit: activeCategoryMeta.unitLabel,
                      })}
                    >
                      {cardReplaceA11y.visibleLabel}
                    </Button>
                  </li>
                );
              })}
              {products.length < MAX_COMPARE_ITEMS && (
                <li data-testid="compare-phone-add-card">
                  <Button
                    type="button"
                    variant="outline"
                    wrap
                    className="min-h-[44px] w-full"
                    data-compare-slot-trigger="add"
                    onClick={() => {
                      clearReplaceMode();
                      setDropdownOpen(true);
                      searchInputRef.current?.focus();
                    }}
                    title={resolveCompareAddSlotAriaLabel(
                      t,
                      activeCategoryMeta.unitLabel
                    )}
                  >
                    <span aria-hidden="true">+ </span>
                    {t('addCategorySlotTitle', {
                      category: activeCategoryMeta.label,
                    })}
                  </Button>
                </li>
              )}
            </ul>

            <div
              id={specMatrixId}
              data-collapsible-mode="fade"
              data-spec-collapsed={
                progressiveSpecs.isCollapsible && !specsExpanded
                  ? 'true'
                  : 'false'
              }
              className={`${styles.specFadeWrap}${
                progressiveSpecs.isCollapsible && !specsExpanded
                  ? ` ${styles.specFadeCollapsed}`
                  : ''
              }`}
            >
              <TableContainer
                ref={tableScrollRef}
                onScroll={handleTableHorizontalScroll}
                role="region"
                tabIndex={0}
                aria-label={t('matrixHeaderSubtitle', {
                  count: products.length,
                  unit: activeCategoryMeta.unitLabel,
                })}
                className={styles.tableWrap}
              >
                <table className={styles.specMatrix}>
                  <caption className="sr-only">
                    {t('matrixHeaderSubtitle', {
                      count: products.length,
                      unit: activeCategoryMeta.unitLabel,
                    })}
                  </caption>
                  {/* Compact Product Column Headers (~104px) with desktop quick-add slot when < 4 */}
                  <thead className="bg-elevated">
                    <tr>
                      <th scope="col" className={styles.metaTh}>
                        <div className="rate-eyebrow mb-[4px]">
                          {activeCategoryMeta.label}
                        </div>
                        <div className="text-[13px] font-bold text-fg-primary">
                          {t('matrixHeaderSubtitle', {
                            count: products.length,
                            unit: activeCategoryMeta.unitLabel,
                          })}
                        </div>
                        <div className="text-[13px] font-normal text-fg-secondary">
                          {t('stickyHeaderHint')}
                        </div>
                      </th>

                      {products.map((p, idx) => {
                        const thumb = resolveProductImageUrl(
                          p.slug,
                          productImageUrl(p)
                        );
                        const thumbFallbacks = resolveCompareFallbackSrcs(
                          p,
                          thumb
                        );
                        const colCatSlug = getMasterProductCategorySlug(p);
                        const isColOrganization =
                          isCompareOrganizationEntity(p);
                        const colCur = resolveListingPriceCurrency({
                          categorySlug: colCatSlug,
                          metadata: p.metadata,
                        });
                        const minPriceFormatted = isColOrganization
                          ? ''
                          : formatComparePriceVnd(
                              p.min_price,
                              locale,
                              colCur,
                              colCatSlug
                            );
                        const replaceA11y = resolveCompareReplaceButtonA11y(t, {
                          productName: p.name,
                          isReplacing: activeReplaceIndex === idx,
                        });
                        const userRating = getEffectiveRating(p);
                        // The shown stars, rounded once like the table row (#2203).
                        const expertShown5 =
                          resolveCompareExpertRating5Shown(p);
                        const expertRating =
                          expertShown5 != null ? expertShown5 * 2 : null;
                        const reviewCount = resolveEffectiveReviewCount(p);
                        const colDiscountDelta =
                          !isNonRetailCategory && !isColOrganization
                            ? resolveCompareInlineDiscountDelta(
                                getRadarSignal(radarIndex, p.slug),
                                locale,
                                t
                              )
                            : null;

                        return (
                          <th key={p.id} scope="col" className={styles.prodTh}>
                            <div className={styles.compactHead}>
                              <div className={styles.compactThumb}>
                                <ProductImage
                                  loading="eager"
                                  {...(idx < 2
                                    ? { fetchPriority: 'high' as const }
                                    : {})}
                                  src={thumb}
                                  {...(thumbFallbacks
                                    ? { fallbackSrcs: thumbFallbacks }
                                    : {})}
                                  alt={p.name}
                                  width={36}
                                  height={36}
                                  className={styles.compactThumbImg}
                                  fallback={
                                    <ImagePlaceholder
                                      category={getMasterProductCategorySlug(p)}
                                    />
                                  }
                                />
                              </div>

                              <div className={styles.compactBody}>
                                <IntentLink
                                  href={getMasterProductHref({
                                    ...p,
                                    slug:
                                      lookupCompareOwnSlug(
                                        versusSlugMap,
                                        p.slug
                                      ) || catalogRowSlug(p as ItemCatalogRow),
                                    metadata: {
                                      ...(p.metadata &&
                                      typeof p.metadata === 'object' &&
                                      !Array.isArray(p.metadata)
                                        ? p.metadata
                                        : {}),
                                      category_slug:
                                        getMasterProductCategorySlug(p),
                                    },
                                  })}
                                  data-slot="link"
                                  className={styles.compactTitle}
                                  title={p.name}
                                >
                                  <span className={styles.compactTitleText}>
                                    {p.name}
                                  </span>
                                </IntentLink>

                                <div className={styles.compactMetaRow}>
                                  {!isColOrganization &&
                                    minPriceFormatted !== '-' && (
                                      <span className={styles.compactPrice}>
                                        {minPriceFormatted}
                                      </span>
                                    )}
                                  {colDiscountDelta && (
                                    <Badge
                                      variant={colDiscountDelta.variant}
                                      role="img"
                                      data-testid="compare-col-discount-delta"
                                      title={colDiscountDelta.ariaLabel}
                                      aria-label={colDiscountDelta.ariaLabel}
                                      className="rate-tabular shrink-0"
                                    >
                                      {colDiscountDelta.label}
                                    </Badge>
                                  )}
                                  <IntentLink
                                    href={`${getMasterProductHref({
                                      ...p,
                                      slug:
                                        lookupCompareOwnSlug(
                                          versusSlugMap,
                                          p.slug
                                        ) ||
                                        catalogRowSlug(p as ItemCatalogRow),
                                      metadata: {
                                        ...(p.metadata &&
                                        typeof p.metadata === 'object' &&
                                        !Array.isArray(p.metadata)
                                          ? p.metadata
                                          : {}),
                                        category_slug:
                                          getMasterProductCategorySlug(p),
                                      },
                                    })}#jreviews-section`}
                                    data-slot="link"
                                    className="inline-flex min-h-[24px] items-center no-underline"
                                    title={t('readReviewsAndScoreBtn')}
                                  >
                                    <StarRating
                                      value={userRating}
                                      count={reviewCount}
                                      size="sm"
                                      variant="single"
                                      emptyLabel={t('unratedShort')}
                                    />
                                  </IntentLink>
                                  {expertRating != null && (
                                    <ExpertStarRating
                                      score10={expertRating}
                                      count={
                                        readExpertReviewCount(p) ?? undefined
                                      }
                                      size="sm"
                                      variant="single"
                                      compactLabel
                                      isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                                        p
                                      )}
                                    />
                                  )}
                                </div>

                                <div
                                  className={`rate-compare-head-actions ${styles.compactActionsRow}`}
                                >
                                  <Button
                                    type="button"
                                    variant={
                                      replaceA11y.ariaPressed
                                        ? 'secondary'
                                        : 'outline'
                                    }
                                    size="sm"
                                    className={styles.compactReplaceBtn}
                                    data-compare-slot-trigger="replace"
                                    aria-pressed={replaceA11y.ariaPressed}
                                    aria-label={replaceA11y.ariaLabel}
                                    onClick={() => handleStartReplace(idx)}
                                    title={t('replaceDeviceTitle', {
                                      unit: activeCategoryMeta.unitLabel,
                                    })}
                                  >
                                    {replaceA11y.visibleLabel}
                                  </Button>
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveProduct(p.slug)}
                                    className={`rate-remove-target ${styles.removeTarget} ${styles.desktopRemoveBtn}`}
                                    title={t('removeDeviceTitle')}
                                    aria-label={t('removeDeviceAria', {
                                      name: p.name,
                                    })}
                                  >
                                    <span
                                      className={removeDotCls}
                                      aria-hidden="true"
                                    >
                                      ×
                                    </span>
                                  </button>
                                </div>

                                {hasActiveCompareWeights &&
                                  (() => {
                                    const customEntry =
                                      customCompareScoresById.get(p.id);
                                    const customVal =
                                      customEntry?.customScore5 ?? null;
                                    const isCustomWinner =
                                      highlightWinners &&
                                      customVal !== null &&
                                      customCompareWinner !== null &&
                                      !customCompareWinner.isTie &&
                                      customCompareWinner.scoredCount >= 2 &&
                                      customCompareWinner.winnerIds.has(p.id);
                                    return (
                                      <div
                                        data-testid="compare-col-custom-score"
                                        className={`rate-tabular rounded-[8px] border-[1px] border-solid px-[6px] py-[2px] text-[13px] font-semibold ${
                                          isCustomWinner
                                            ? 'border-status-good-fg/30 bg-status-good-bg text-status-good-fg'
                                            : 'border-border-subtle bg-elevated text-fg-primary'
                                        }`}
                                      >
                                        {t('yourCustomScoreLabel')}:{' '}
                                        {customVal !== null ? (
                                          <StarRating
                                            value={customVal}
                                            digits={2}
                                            size="sm"
                                            variant="single"
                                          />
                                        ) : isRecordAutomatedBenchmarkOnly(p) &&
                                          hasSubjectiveAutomatedBenchmarkCriteria(
                                            activeCategory
                                          ) ? (
                                          t('notRatedYet')
                                        ) : (
                                          t('criterionNoData')
                                        )}
                                        {isCustomWinner && (
                                          <Badge
                                            variant="success"
                                            className="ml-[4px]"
                                          >
                                            {t('bestBadge')}
                                          </Badge>
                                        )}
                                      </div>
                                    );
                                  })()}
                              </div>
                            </div>
                          </th>
                        );
                      })}

                      {hasQuickAddCol && (
                        <th
                          scope="col"
                          className={styles.addSlotTh}
                          data-testid="compare-quick-add-col"
                        >
                          <button
                            type="button"
                            className={styles.addSlotBtn}
                            data-compare-slot-trigger="add"
                            data-testid="compare-quick-add-col-btn"
                            title={resolveCompareAddSlotAriaLabel(
                              t,
                              activeCategoryMeta.unitLabel
                            )}
                            onClick={() => {
                              clearReplaceMode();
                              setDropdownOpen(true);
                              searchInputRef.current?.focus();
                            }}
                          >
                            <span
                              className={styles.addSlotPlus}
                              aria-hidden="true"
                            >
                              +
                            </span>
                            <span>
                              {t('addCategorySlotTitle', {
                                category: activeCategoryMeta.label,
                              })}
                            </span>
                          </button>
                        </th>
                      )}
                    </tr>
                  </thead>

                  <tbody>
                    {hasActiveCompareWeights && (
                      <tr data-testid="compare-custom-score-row">
                        <th
                          scope="row"
                          className={`${tdLabelCls} text-fg-primary!`}
                        >
                          <div>{t('yourCustomScoreLabel')}</div>
                          <div className="font-normal text-fg-secondary">
                            {activeComparePresetTitle}
                          </div>
                        </th>
                        {products.map((p) => {
                          const customVal =
                            customCompareScoresById.get(p.id)?.customScore5 ??
                            null;
                          const isCustomWinner =
                            highlightWinners &&
                            customVal !== null &&
                            customCompareWinner !== null &&
                            !customCompareWinner.isTie &&
                            customCompareWinner.scoredCount >= 2 &&
                            customCompareWinner.winnerIds.has(p.id);
                          return (
                            <td
                              key={`custom-score-${p.id}`}
                              data-label={p.name}
                              data-compare-winner={
                                isCustomWinner ? 'true' : undefined
                              }
                              className={`rate-tabular ${
                                isCustomWinner
                                  ? tdWinnerCls
                                  : customVal !== null
                                    ? `${tdBaseCls} font-semibold text-fg-primary`
                                    : `${tdBaseCls} text-fg-secondary`
                              }`}
                            >
                              {customVal !== null ? (
                                <StarRating
                                  value={customVal}
                                  digits={2}
                                  size="sm"
                                  variant="single"
                                />
                              ) : isRecordAutomatedBenchmarkOnly(p) &&
                                hasSubjectiveAutomatedBenchmarkCriteria(
                                  activeCategory
                                ) ? (
                                t('notRatedYet')
                              ) : (
                                t('criterionNoData')
                              )}
                              {isCustomWinner && (
                                <Badge
                                  variant="success"
                                  className="ml-[4px] border-status-good-fg/40"
                                >
                                  {t('bestBadge')}
                                </Badge>
                              )}
                            </td>
                          );
                        })}
                        {hasQuickAddCol && (
                          <td className={styles.addSlotTd} aria-hidden="true" />
                        )}
                      </tr>
                    )}
                    {!isNonRetailCategory && (
                      <tr data-testid="compare-radar-row">
                        <th scope="row" className={tdLabelCls}>
                          {t('radarRowMatrixTitle')}
                        </th>
                        {products.map((p) => {
                          const sig = getRadarSignal(radarIndex, p.slug);
                          if (sig.verdict === 'none') {
                            return (
                              <td
                                key={`radar-${p.id}`}
                                data-label={p.name}
                                className={`${tdBaseCls} text-fg-secondary`}
                              >
                                {t('radarStableMedian')}
                              </td>
                            );
                          }
                          return (
                            <td
                              key={`radar-${p.id}`}
                              data-label={p.name}
                              data-compare-winner={
                                sig.verdict === 'genuine_deal'
                                  ? 'true'
                                  : undefined
                              }
                              data-compare-danger={
                                sig.verdict === 'fake_sale_trap'
                                  ? 'true'
                                  : undefined
                              }
                              className={
                                sig.verdict === 'genuine_deal'
                                  ? tdWinnerCls
                                  : tdDangerCls
                              }
                            >
                              {sig.verdict === 'genuine_deal'
                                ? t(
                                    isMultiPlatformFloor(sig.genuineDeal)
                                      ? 'radarGenuineFloor'
                                      : 'radarBelowMedian',
                                    {
                                      pct: formatDecimal(
                                        sig.savingsPct,
                                        locale,
                                        1
                                      ),
                                      platform: (
                                        sig.genuineDeal?.platform ?? ''
                                      ).toUpperCase(),
                                    }
                                  )
                                : t('radarFakeMarkup', {
                                    pct: formatDecimal(
                                      sig.fakeMarkupPct,
                                      locale,
                                      1
                                    ),
                                  })}
                            </td>
                          );
                        })}
                        {hasQuickAddCol && (
                          <td className={styles.addSlotTd} aria-hidden="true" />
                        )}
                      </tr>
                    )}
                    {progressiveSpecs.groups.map((group) => {
                      const visibleRows = group.rows;
                      const groupTitle = groupHeading(group);

                      return (
                        <React.Fragment key={group.id}>
                          <tr>
                            <td
                              colSpan={totalMatrixCols}
                              className={styles.groupRowTd}
                            >
                              <CompareIcon
                                name={group.icon}
                                aria-hidden="true"
                                className="mr-[8px] inline-block align-[-2px]"
                              />
                              {groupTitle}
                            </td>
                          </tr>

                          {visibleRows.map((row) => {
                            // Compute best numeric value across compared products if applicable
                            let bestNumeric: number | null = null;
                            if (
                              highlightWinners &&
                              products.length > 1 &&
                              row.numericValue
                            ) {
                              const nums = products
                                .map((p) => row.numericValue?.(p) ?? null)
                                .filter(
                                  (n): n is number =>
                                    n !== null && !Number.isNaN(n)
                                );
                              if (nums.length >= 2) {
                                const uniqueNums = new Set(nums);
                                if (uniqueNums.size > 1) {
                                  bestNumeric =
                                    row.higherIsBetter === false
                                      ? Math.min(...nums)
                                      : Math.max(...nums);
                                }
                              }
                            }

                            return (
                              <tr key={row.id}>
                                <th
                                  scope="row"
                                  className={`${tdLabelCls} font-medium`}
                                >
                                  {row.label}
                                </th>
                                {products.map((p) => {
                                  const numVal = row.numericValue?.(p) ?? null;
                                  const isWinner =
                                    bestNumeric !== null &&
                                    numVal !== null &&
                                    numVal === bestNumeric;

                                  return (
                                    <td
                                      key={`${row.id}-${p.id}`}
                                      data-label={p.name}
                                      data-compare-winner={
                                        isWinner ? 'true' : undefined
                                      }
                                      className={
                                        isWinner
                                          ? tdWinnerCls
                                          : `${tdBaseCls} text-fg-primary`
                                      }
                                    >
                                      {row.screenValue ? (
                                        row.screenValue(p)
                                      ) : row.renderLocalizedCell ? (
                                        (() => {
                                          const localized =
                                            row.renderLocalizedCell(p);
                                          return (
                                            <ContentText
                                              text={localized.text}
                                              lang={localized.lang}
                                              locale={locale}
                                            />
                                          );
                                        })()
                                      ) : (
                                        <CompareCellText
                                          segments={compareCellSegments(
                                            (row.renderCell ?? row.renderValue)(
                                              p
                                            )
                                          )}
                                          locale={locale}
                                        />
                                      )}
                                      {isWinner && (
                                        <Badge
                                          variant="success"
                                          className="ml-[4px] border-status-good-fg/40"
                                        >
                                          {t('bestBadge')}
                                        </Badge>
                                      )}
                                    </td>
                                  );
                                })}
                                {hasQuickAddCol && (
                                  <td
                                    className={styles.addSlotTd}
                                    aria-hidden="true"
                                  />
                                )}
                              </tr>
                            );
                          })}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </TableContainer>
            </div>
            {progressiveSpecs.isCollapsible && (
              <div className={styles.specCollapseFooter}>
                <Button
                  ref={specCollapseBtnRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="compare-spec-collapse-btn"
                  aria-expanded={specsExpanded}
                  aria-controls={specMatrixId}
                  className={styles.specCollapseBtn}
                  onClick={handleToggleSpecsExpanded}
                >
                  {specsExpanded
                    ? t('collapseSpecsBtn')
                    : t('showMoreSpecsBtn', {
                        count: progressiveSpecs.hiddenRows,
                      })}
                  <CompareIcon
                    name="chevronDown"
                    aria-hidden="true"
                    className={`${styles.specCollapseChevron}${
                      specsExpanded ? ` ${styles.specCollapseChevronOpen}` : ''
                    }`}
                  />
                </Button>
              </div>
            )}
          </Card>
        </div>
      )}
    </>
  );

  // The versus page already scores the pair in its hero, so it shows the
  // comparison right after it, then the picker and other pairs; the
  // second summary stays on /compare only (DOS/Rate#1473).
  if (layout === 'versus') {
    return (
      <div className="min-w-0 max-w-full">
        {matrixBlock}
        <div className="mt-[24px] min-w-0 max-w-full">{controlsBlock}</div>
        {popularBlock}
      </div>
    );
  }

  return (
    <div className="min-w-0 max-w-full">
      <Suspense fallback={null}>
        <CompareUrlSelectionSync
          onSync={handleCompareUrlSelectionSync}
          retryTick={urlSelectionRetryTick}
        />
      </Suspense>
      {urlSelectionError ? (
        <div
          role="alert"
          data-testid="compare-url-selection-error"
          className="mb-[16px] flex flex-wrap items-center justify-between gap-[12px] rounded-[12px] border border-border-subtle bg-elevated px-[16px] py-[12px] text-[14px] text-fg-primary"
        >
          <span>{t('urlSelectionLoadError')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setUrlSelectionRetryTick((n) => n + 1)}
          >
            {t('urlSelectionRetry')}
          </Button>
        </div>
      ) : isUrlSelectionPending ? (
        <Card
          data-testid="compare-url-selection-loading"
          aria-busy="true"
          className="min-h-[420px] p-[20px]"
        >
          <div className="mb-[16px] h-[28px] w-[240px] animate-pulse rounded-[8px] bg-elevated" />
          <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-3">
            <div className="h-[220px] animate-pulse rounded-[12px] bg-elevated" />
            <div className="h-[220px] animate-pulse rounded-[12px] bg-elevated" />
            <div className="hidden h-[220px] animate-pulse rounded-[12px] bg-elevated lg:block" />
          </div>
        </Card>
      ) : (
        <>
          {controlsBlock}
          {popularBlock}
          {summaryBlock}
          {matrixBlock}
        </>
      )}
    </div>
  );
}
